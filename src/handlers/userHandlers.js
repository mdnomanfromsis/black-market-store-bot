const { Markup } = require('telegraf');
const {
  escapeHtml,
  parseUsdtToE8,
  formatE8ToUsdt,
  calculateProductPricing,
  formatRemainingTime,
  formatTimestampUtc,
  isUnlimitedQty,
} = require('../utils/formatters');
const {
  cleanSupportUsername,
  copyTextButton,
  getSupportInlineButton,
  buildMainReplyKeyboard,
  buildDeliveryTxtBuffer,
  sendDeliveredAccountsToChat,
  postLiveSaleToGroup,
  notifyAllAdmins,
} = require('../utils/deliveryHelper');

async function safeReplyOrEdit(ctx, html, keyboardMarkup, forceNewMessage = false) {
  const extra = {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...(keyboardMarkup || {}),
  };

  if (!forceNewMessage && ctx.callbackQuery && ctx.callbackQuery.message) {
    try {
      return await ctx.editMessageText(html, extra);
    } catch (err) {
      if (String(err?.description || '').includes('message is not modified')) {
        return null;
      }
    }
  }
  return ctx.reply(html, extra);
}

function registerUserHandlers({ bot, db, binancePay, config, sessions }) {
  function getStoreViewSettings() {
    const s = db.getAllSettings();
    return {
      store_title: s.store_title || 'BLACK MARKET',
      binance_pay_id: s.binance_pay_id || config.binance?.payId || '',
      binance_pay_name: s.binance_pay_name || config.binance?.payName || 'Black Market',
      bybit_uid: s.bybit_uid || config.bybit?.uid || '241960310',
      support_username: s.support_username || config.supportUsername || '',
      group_invite_url: s.group_invite_url || 'https://t.me/+jzDRZLuyZCA0OWM1',
      channel_invite_url: s.channel_invite_url || 'https://t.me/+7hGw5Gwa8DM0YTc9',
      linked_group_id: s.linked_group_id || '',
      auto_post_sales_group: s.auto_post_sales_group !== 'false',
      store_active: s.store_active !== 'false',
    };
  }

  function isBybitRoutedOrder(order) {
    if (!order) return false;
    return (
      order.payment_method === 'BYBIT_PAY' ||
      (order.payment_method === 'USDT_CHAIN' &&
        String(order.payment_network || '').trim().toUpperCase() === 'BSC')
    );
  }

  function getProductCategory(productId) {
    const pid = String(productId || '').toLowerCase();
    if (pid.startsWith('chatgpt')) return 'chatgpt';
    if (pid.startsWith('claude')) return 'claude';
    return 'gemini';
  }

  function getProductIcon(productId) {
    const pid = String(productId || '').toLowerCase();
    if (pid.startsWith('chatgpt')) return '🤖';
    if (pid.startsWith('claude')) return '🟠';
    if (productId === 'pro_12m') return '⚡';
    if (productId === 'pro_18m') return '✨';
    if (productId === 'ultra_1m') return '💎';
    return '📦';
  }

  function buildProductPriceRangeBlock(product) {
    const minQ = Number(product.min_qty || 5);
    const bulkMin = Number(product.bulk_min_qty || 11);
    const stdMax = Math.max(minQ, bulkMin - 1);
    const upperLabel = isUnlimitedQty(product.max_qty)
      ? 'Unlimited'
      : `${product.max_qty} Accounts`;
    const minUnit = minQ === 1 ? 'Account' : 'Accounts';
    const officialLine =
      product.id === 'chatgpt_pro_1m'
        ? `🏷️ <b>Official Price:</b> <s>$500 / month</s>\n`
        : product.id === 'claude_max_1m'
          ? `🏷️ <b>Official Price:</b> <s>$100 / month</s>\n`
          : '';

    return (
      `<blockquote>` +
      officialLine +
      `📌 <b>Minimum Select:</b> ${minQ} ${minUnit}\n` +
      `💵 <b>${minQ} – ${stdMax} Accounts:</b> $${escapeHtml(product.standard_price_usdt)} USDT / acc\n` +
      `🔥 <b>${bulkMin} – ${upperLabel}:</b> $${escapeHtml(product.bulk_price_usdt)} USDT / acc` +
      `</blockquote>`
    );
  }

  function renderHomePayload(userId) {
    const s = getStoreViewSettings();
    const products = db.getProducts(true);
    const wallet = db.getUserWalletBalance(userId);

    const walletBanner =
      wallet.balanceE8 > 0n
        ? `\n<blockquote>👛 <b>Account Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b></blockquote>`
        : '';

    const statusBanner = !s.store_active
      ? `\n<blockquote>⚠️ <b>Notice:</b> Store checkout is temporarily paused.</blockquote>`
      : '';

    const html =
      `🖤 <b>${escapeHtml(s.store_title)} — OFFICIAL STORE</b>\n` +
      `──────────────────────\n` +
      `<blockquote>⚡ <i>24/7 Instant Automated Delivery\n` +
      `💳 Binance Pay, Bybit ID &amp; All-Network USDT Auto-Verify</i></blockquote>` +
      `${walletBanner}${statusBanner}\n\n` +
      `👇 <b>Choose a category below:</b>`;

    const hasGemini = products.some((p) => getProductCategory(p.id) === 'gemini');
    const hasChatgpt = products.some((p) => getProductCategory(p.id) === 'chatgpt');
    const hasClaude = products.some((p) => getProductCategory(p.id) === 'claude');
    const catRows = [];
    if (hasGemini) {
      catRows.push([Markup.button.callback('💎 Gemini', 'buy:cat:gemini')]);
    }
    if (hasChatgpt) {
      catRows.push([Markup.button.callback('🤖 ChatGPT', 'buy:cat:chatgpt')]);
    }
    if (hasClaude) {
      catRows.push([Markup.button.callback('🟠 Claude', 'buy:cat:claude')]);
    }
    if (catRows.length === 0) {
      catRows.push(
        ...products.map((p) => [
          Markup.button.callback(`${getProductIcon(p.id)} ${p.name}`, `buy:prod:${p.id}`),
        ])
      );
    }

    return {
      html,
      keyboard: Markup.inlineKeyboard(catRows),
    };
  }

  function renderCategoryProductsPayload(categoryKey, userId = 0) {
    const s = getStoreViewSettings();
    if (!s.store_active) return renderProductPickerPayload(userId);

    const catTitle =
      categoryKey === 'chatgpt'
        ? '🤖 CHATGPT — PACKAGES'
        : categoryKey === 'claude'
          ? '🟠 CLAUDE — PACKAGES'
          : '💎 GEMINI — PACKAGES';
    const catSubtitle =
      categoryKey === 'chatgpt'
        ? 'Official OpenAI Frontier Pro Plan — Instant Delivery'
        : categoryKey === 'claude'
          ? 'Official Anthropic Claude Max Plan — Instant Delivery'
          : 'Official Google Gemini &amp; AI Pro Plans — Instant Delivery';

    const products = db
      .getProducts(true)
      .filter((p) => getProductCategory(p.id) === categoryKey);

    const html =
      `<b>${catTitle}</b>\n` +
      `──────────────────────\n` +
      `<blockquote>⚡ <i>${catSubtitle}</i></blockquote>\n\n` +
      `👇 <b>Choose a package below:</b>`;

    const rows = products.map((p) => {
      const icon = getProductIcon(p.id);
      return [Markup.button.callback(`${icon} ${p.name}`, `buy:prod:${p.id}`)];
    });
    rows.push([Markup.button.callback('🔙 Back', 'menu:home')]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  function renderProductPickerPayload(userId) {
    const s = getStoreViewSettings();
    if (!s.store_active) {
      return {
        html:
          `🔧 <b>Store Temporarily Paused</b>\n\n` +
          `<blockquote>Checkout is currently paused for maintenance. Please check back shortly or contact Support.</blockquote>`,
        keyboard: Markup.inlineKeyboard([
          [getSupportInlineButton(s.support_username, '💬 Contact Support')],
          [Markup.button.callback('🏠 Back to Home', 'menu:home')],
        ]),
      };
    }
    return renderHomePayload(userId);
  }

  function renderQuantityPickerPayload(productId) {
    const s = getStoreViewSettings();
    if (!s.store_active) return renderProductPickerPayload(0);

    const product = db.getProduct(productId);
    if (!product || Number(product.is_active) !== 1) {
      return renderProductPickerPayload(0);
    }

    const icon = getProductIcon(product.id);
    const minQ = Number(product.min_qty || 5);
    const bulkMin = Number(product.bulk_min_qty || 11);
    const rangeHint = isUnlimitedQty(product.max_qty)
      ? `Min ${minQ} – Unlimited`
      : `${minQ}–${product.max_qty}`;

    const html =
      `${icon} <b>${escapeHtml(product.name)}</b>\n` +
      `──────────────────────\n` +
      `✅ <b>YOUR PLAN</b>\n` +
      `<blockquote>${escapeHtml(product.description)}</blockquote>\n\n` +
      `💰 <b>PRICE &amp; ORDER RULES</b>\n` +
      `${buildProductPriceRangeBlock(product)}\n\n` +
      `Choose quantity (${rangeHint}):`;

    let presetList;
    if (minQ <= 1) {
      // e.g. ChatGPT Pro 1 Month (Min 1, 1-4 std, 5-Unlimited bulk)
      presetList = [1, 2, 3, 4, 5, 10, 15, 20];
    } else if (minQ <= 2 && bulkMin <= 5) {
      // e.g. Gemini Ultra 1 Month (Min 2, 2-4 std, 5-Unlimited bulk)
      presetList = [2, 3, 4, 5, 10, 15, 20, 25];
    } else {
      // e.g. Google AI Pro 12M & 18M (Min 5, 5-10 std, 11-Unlimited bulk)
      presetList = [
        minQ,
        minQ + 1,
        minQ + 3,
        Math.max(minQ, bulkMin - 1),
        bulkMin,
        15,
        20,
        30,
      ];
    }

    const candidateQtys = [...new Set(presetList)]
      .filter((q) => q >= minQ && q <= Number(product.max_qty))
      .sort((a, b) => a - b)
      .slice(0, 8);

    const rows = [];
    for (let i = 0; i < candidateQtys.length; i += 4) {
      rows.push(
        candidateQtys
          .slice(i, i + 4)
          .map((q) => Markup.button.callback(String(q), `buy:preview:${product.id}:${q}`))
      );
    }

    const catKey = getProductCategory(product.id);
    rows.push([Markup.button.callback('✏️ Custom qty', `buy:custom:${product.id}`)]);
    rows.push([Markup.button.callback('🔙 Back', `buy:cat:${catKey}`)]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  function renderReviewPurchasePayload(productId, qty) {
    const product = db.getProduct(productId);
    if (!product) throw new Error('Package not found.');
    const pricing = calculateProductPricing(qty, product);

    const smartTip = pricing.showBulkUpgradeTip
      ? `\n<blockquote>💡 <b>Bulk Savings Tip:</b> ${pricing.bulkMinQty} accounts cost only <b>$${pricing.bulkMinTotalFormatted} USDT</b> ($${pricing.bulkPriceFormatted}/acc) — cheaper than ${pricing.quantity} accounts!</blockquote>\n`
      : '';

    const html =
      `✨ <b>${escapeHtml(product.name)}</b>\n` +
      `Review your purchase\n\n` +
      `<blockquote>` +
      `Quantity: <b>${pricing.quantity}</b>\n` +
      `Unit price: <b>${pricing.unitPriceFormatted} USDT</b>\n` +
      `⏳ Duration: <b>${escapeHtml(product.duration_label)}</b>\n` +
      `Delivery: <b>Instant Account</b>` +
      `</blockquote>\n\n` +
      `💰 <b>Total: ${pricing.totalFormatted} USDT</b>\n` +
      `${smartTip}\n` +
      `<blockquote>✅ <i>Proceed to select Binance Pay, Bybit ID, or USDT Crypto after confirmation.</i></blockquote>`;

    const rows = [
      [
        Markup.button.callback(
          `Confirm & pay ${pricing.totalFormatted} USDT`,
          `buy:pay:${product.id}:${pricing.quantity}`
        ),
      ],
    ];

    if (pricing.showBulkUpgradeTip) {
      rows.push([
        Markup.button.callback(
          `🔥 Upgrade to ${pricing.bulkMinQty} Accounts (${pricing.bulkMinTotalFormatted} USDT)`,
          `buy:preview:${product.id}:${pricing.bulkMinQty}`
        ),
      ]);
    }

    const catKey = getProductCategory(product.id);
    rows.push([
      Markup.button.callback('Change quantity', `buy:prod:${product.id}`),
      Markup.button.callback('Back', `buy:cat:${catKey}`),
    ]);
    rows.push([Markup.button.callback('❌ Cancel', 'menu:home')]);

    return { html, keyboard: Markup.inlineKeyboard(rows) };
  }

  function renderPaymentMethodPayload(productId, qty, userId) {
    const product = db.getProduct(productId);
    if (!product) throw new Error('Package not found.');
    const pricing = calculateProductPricing(qty, product);
    const wallet = db.getUserWalletBalance(userId);

    const walletQuote =
      wallet.balanceE8 > 0n
        ? `\n<blockquote>👛 <b>Your Account Balance:</b> $${escapeHtml(wallet.balanceUsdt)} USDT</blockquote>`
        : '';

    const html =
      `✨ <b>${escapeHtml(product.name)}</b>\n` +
      `Quantity: <b>${pricing.quantity}</b>  •  💰 Total: <b>${pricing.totalFormatted} USDT</b>\n\n` +
      `<blockquote>💎 <b>Choose your preferred payment method:</b></blockquote>\n` +
      `<blockquote>🟡 <b>Binance Pay, Bybit ID &amp; All-Network USDT supported</b></blockquote>\n` +
      `<blockquote>✅ <i>It is Auto Pay, your order is completed within a few minutes.</i></blockquote>` +
      `${walletQuote}`;

    const rows = [
      [
        Markup.button.callback(
          `🟡 Pay via Binance Pay ID`,
          `buy:pay_binance:${product.id}:${pricing.quantity}`
        ),
      ],
      [
        Markup.button.callback(
          `🟠 Pay via Bybit ID`,
          `buy:pay_bybit:${product.id}:${pricing.quantity}`
        ),
      ],
      [
        Markup.button.callback(
          `💎 Pay via Crypto (USDT)`,
          `buy:pay_usdt_nets:${product.id}:${pricing.quantity}`
        ),
      ],
    ];

    if (wallet.balanceE8 >= pricing.totalE8) {
      rows.push([
        Markup.button.callback(
          `👛 Pay from Account Balance ($${wallet.balanceUsdt})`,
          `buy:pay_wallet:${product.id}:${pricing.quantity}`
        ),
      ]);
    }

    rows.push([
      Markup.button.callback('🔙 Back', `buy:preview:${product.id}:${pricing.quantity}`),
      Markup.button.callback('❌ Cancel', 'menu:home'),
    ]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  async function renderUsdtNetworkPickerPayload(productId, qty) {
    const product = db.getProduct(productId);
    if (!product) throw new Error('Package not found.');
    const pricing = calculateProductPricing(qty, product);
    const networks = await binancePay.getUsdtDepositNetworks(false);

    const html =
      `💎 <b>Select USDT Deposit Network</b>\n\n` +
      `<blockquote>` +
      `📦 <b>Package:</b> ${escapeHtml(product.name)}\n` +
      `🔢 <b>Quantity:</b> ${pricing.quantity} Accounts\n` +
      `💰 <b>Total Deposit:</b> <b>${pricing.totalFormatted} USDT</b>` +
      `</blockquote>\n\n` +
      `<blockquote>✅ <i>All major USDT networks supported. Choose your network below:</i></blockquote>`;

    const rows = [];
    for (let i = 0; i < networks.length; i += 2) {
      const pair = networks.slice(i, i + 2);
      rows.push(
        pair.map((net) =>
          Markup.button.callback(
            net.buttonLabel,
            `buy:usdt_net:${product.id}:${pricing.quantity}:${net.network}`
          )
        )
      );
    }

    rows.push([
      Markup.button.callback(
        '🔙 Back to Payment Methods',
        `buy:pay:${product.id}:${pricing.quantity}`
      ),
    ]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  function renderInvoicePayload(order) {
    const s = getStoreViewSettings();
    const remaining = formatRemainingTime(order.expires_at_ms);
    const isTopup = order.product_id === 'wallet_topup';
    const itemLine = isTopup
      ? `💳 <b>Type:</b> Account Balance Topup\n`
      : `📦 <b>Package:</b> ${escapeHtml(order.product_name)}\n`;
    const qtyOrRefLine = isTopup
      ? `🧾 <b>Topup Ref:</b> #${escapeHtml(order.order_code)}\n`
      : `🔢 <b>Quantity:</b> ${order.quantity} Accounts  •  #${escapeHtml(order.order_code)}\n`;

    let html = '';
    let verifyButtonLabel = '✅ Verify Payment (Submit Order ID)';

    if (order.payment_method === 'USDT_CHAIN') {
      const netTitle = order.payment_network_name || order.payment_network || 'USDT Network';
      const netCode = order.payment_network || 'USDT';
      const addrDisplay = order.deposit_address
        ? `<code>${escapeHtml(order.deposit_address)}</code>`
        : '<i>Unavailable</i>';
      const memoBlock = order.deposit_tag
        ? `\n⚠️ <b>Required Memo / Tag:</b> <code>${escapeHtml(order.deposit_tag)}</code>`
        : '';

      html =
        `💎 <b>USDT Crypto Deposit</b>\n\n` +
        `<blockquote>` +
        itemLine +
        `💰 <b>Deposit Amount:</b> <code>${escapeHtml(order.total_usdt)}</code> <b>USDT</b>\n` +
        `🌐 <b>Network:</b> <b>${escapeHtml(netTitle)}</b> (<code>${escapeHtml(netCode)}</code>)\n` +
        qtyOrRefLine +
        `⏳ <b>Time left:</b> ${remaining}` +
        `</blockquote>\n\n` +
        `<b>Wallet Address:</b>\n${addrDisplay}${memoBlock}\n\n` +
        `<blockquote>📌 <b>How to send:</b>\n` +
        `1️⃣ Open your wallet or exchange → <b>Withdraw</b>\n` +
        `2️⃣ Select <b>USDT</b>\n` +
        `3️⃣ Paste the wallet address provided\n` +
        `4️⃣ Choose the matching network (<b>${escapeHtml(netCode)}</b>)\n` +
        `5️⃣ Enter the amount (exclude fee so <b>${escapeHtml(order.total_usdt)} USDT</b> arrives) and confirm</blockquote>\n\n` +
        `<blockquote>✅ <i>It is Auto Pay — after sending, paste your Transaction Hash (TxID) here and your ${isTopup ? 'balance updates' : 'order completes'} within moments.</i></blockquote>`;

      verifyButtonLabel = '✅ Verify USDT Transaction (Submit TxID)';
    } else if (order.payment_method === 'BYBIT_PAY') {
      const bybitUidDisplay = s.bybit_uid
        ? `<code>${escapeHtml(s.bybit_uid)}</code>`
        : `<i>(Not configured)</i>`;

      html =
        `🟠 <b>Bybit ID Pay</b>\n\n` +
        `<blockquote>` +
        itemLine +
        `💰 <b>Exact Amount:</b> <code>${escapeHtml(order.total_usdt)}</code> <b>USDT</b>\n` +
        qtyOrRefLine +
        `📝 <b>Note / Memo:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
        `⏳ <b>Time left:</b> ${remaining}` +
        `</blockquote>\n\n` +
        `Send <b>${escapeHtml(order.total_usdt)} USDT</b> to our <b>Bybit UID</b> via Bybit Internal Transfer (Withdraw → Internal Transfer → UID):\n` +
        `${bybitUidDisplay}\n\n` +
        `<blockquote>⚠️ <b>After paying, send the TXID / Transfer ID</b> from your Bybit transfer receipt here.\n` +
        `The system verifies it immediately and ${isTopup ? 'adds your balance' : 'completes your order'} automatically.</blockquote>`;

      verifyButtonLabel = '✅ Verify Payment (Submit Transfer ID)';
    } else {
      const payIdDisplay = s.binance_pay_id
        ? `<code>${escapeHtml(s.binance_pay_id)}</code>`
        : `<i>(Not configured)</i>`;

      html =
        `🟡 <b>Binance Pay</b>\n\n` +
        `<blockquote>` +
        itemLine +
        `💰 <b>Exact Amount:</b> <code>${escapeHtml(order.total_usdt)}</code> <b>USDT</b>\n` +
        qtyOrRefLine +
        `📝 <b>Note / Memo:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
        `⏳ <b>Time left:</b> ${remaining}` +
        `</blockquote>\n\n` +
        `Send <b>${escapeHtml(order.total_usdt)} USDT</b> to our Management <b>Binance Pay ID</b>:\n` +
        `${payIdDisplay}\n\n` +
        `<blockquote>⚠️ <b>After paying, send the Order ID</b> from your Binance Pay receipt here.\n` +
        `The system looks up that number immediately and ${isTopup ? 'adds your balance' : 'completes your order'} automatically.</blockquote>`;

      verifyButtonLabel = '✅ Verify Payment (Submit Order ID)';
    }

    const copyRows = [];
    if (order.payment_method === 'USDT_CHAIN') {
      if (order.deposit_address) {
        copyRows.push([
          copyTextButton(
            `📋 Copy ${order.payment_network || 'USDT'} Deposit Address`,
            order.deposit_address
          ),
        ]);
      }
      if (order.deposit_tag) {
        copyRows.push([copyTextButton('📋 Copy Memo / Tag', order.deposit_tag)]);
      }
    } else if (order.payment_method === 'BYBIT_PAY') {
      if (s.bybit_uid) {
        copyRows.push([
          copyTextButton(`📋 Copy Bybit UID (${s.bybit_uid})`, s.bybit_uid),
        ]);
      }
      copyRows.push([copyTextButton(`📋 Copy Note (${order.order_code})`, order.order_code)]);
    } else {
      if (s.binance_pay_id) {
        copyRows.push([
          copyTextButton(`📋 Copy Binance Pay ID (${s.binance_pay_id})`, s.binance_pay_id),
        ]);
      }
      copyRows.push([copyTextButton(`📋 Copy Note (${order.order_code})`, order.order_code)]);
    }

    const keyboard = Markup.inlineKeyboard([
      ...copyRows,
      [
        Markup.button.callback(
          verifyButtonLabel,
          `order:verify_prompt:${order.order_code}`
        ),
      ],
      [
        Markup.button.callback('🔄 Refresh Timer', `order:view:${order.order_code}`),
        Markup.button.callback('❌ Cancel Order', `order:cancel:${order.order_code}`),
      ],
      [getSupportInlineButton(s.support_username, '💬 Need Help? Support')],
    ]);

    return { html, keyboard };
  }

  function renderTechnicalIssueBalanceCreditedPayload({
    orderCode,
    creditedUsdt,
    newWalletBalanceUsdt,
    supportUsername,
    isExistingBalanceAttempt = false,
  }) {
    const headerLines = isExistingBalanceAttempt
      ? `👛 <b>Your Account Balance:</b> <b>$${escapeHtml(newWalletBalanceUsdt)} USDT</b> <i>(Safe &amp; Untouched)</i>`
      : `🧾 <b>Order ID:</b> <code>${escapeHtml(orderCode)}</code>\n` +
        `💵 <b>Verified Payment:</b> <b>$${escapeHtml(creditedUsdt)} USDT</b>\n` +
        `💰 <b>Added to Your Account:</b> <b>+$${escapeHtml(creditedUsdt)} USDT</b>\n` +
        `👛 <b>Available Account Balance:</b> <b>$${escapeHtml(newWalletBalanceUsdt)} USDT</b>`;

    const html =
      `⚠️ <b>TEMPORARY TECHNICAL ISSUE — BALANCE CREDITED</b>\n\n` +
      `<blockquote>${headerLines}</blockquote>\n\n` +
      `<blockquote>⚙️ <b>Notice:</b> Your payment has been verified, but automated account delivery encountered a temporary <b>technical issue</b>.\n\n` +
      `✅ Your full funds are safely stored in your <b>Account Balance ($${escapeHtml(newWalletBalanceUsdt)} USDT)</b>.</blockquote>\n\n` +
      `💬 Please contact <b>Customer Support</b> below` +
      (orderCode ? ` with Order ID <code>${escapeHtml(orderCode)}</code>` : '') +
      ` for immediate delivery &amp; resolution!`;

    const keyboard = Markup.inlineKeyboard([
      [getSupportInlineButton(supportUsername, '💬 Contact Customer Support Now')],
      [
        Markup.button.callback('💰 View My Balance', 'menu:balance'),
        Markup.button.callback('📦 My Orders', 'menu:orders'),
      ],
    ]);

    return { html, keyboard };
  }

  async function handleVerifySubmission(ctx, orderCode, rawTxInput) {
    const userId = ctx.from.id;
    const username = ctx.from.username || null;
    const s = getStoreViewSettings();

    const recentFails = db.countRecentVerifyFailures(userId, 10 * 60 * 1000);
    if (recentFails >= config.security.maxVerifyAttemptsPer10Min) {
      db.logSecurityEvent({
        telegramId: userId,
        username,
        orderCode,
        eventType: 'RATE_LIMITED',
        submittedInput: rawTxInput,
        details: `Blocked after ${recentFails} failed attempts in 10m`,
      });
      return ctx.reply(
        `🛡️ <b>Security Cooldown Active</b>\n\n` +
          `Too many failed verification attempts. Please wait <b>10 minutes</b> before trying again, or contact Customer Support with your receipt.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[getSupportInlineButton(s.support_username, '💬 Contact Support')]]),
        }
      );
    }

    const order = db.getOrderByCode(orderCode);
    if (!order || Number(order.telegram_id) !== Number(userId)) {
      sessions.delete(userId);
      return ctx.reply('❌ Order not found. Please start a new order from the menu.', {
        parse_mode: 'HTML',
      });
    }

    if (
      ['COMPLETED', 'TOPUP_COMPLETED', 'CREDITED_TO_BALANCE', 'PAID_AWAITING_STOCK'].includes(
        order.status
      )
    ) {
      sessions.delete(userId);
      return ctx.reply(
        `✅ Order <code>${escapeHtml(order.order_code)}</code> has already been verified! Check <b>📦 My Orders</b> or <b>💰 My Balance</b>.`,
        { parse_mode: 'HTML' }
      );
    }

    if (order.status === 'CANCELLED') {
      sessions.delete(userId);
      return ctx.reply(
        `❌ Order <code>${escapeHtml(order.order_code)}</code> was cancelled. If you already sent funds, please contact Customer Support with your transaction details.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[getSupportInlineButton(s.support_username, '💬 Contact Support')]]),
        }
      );
    }

    const providerLabel = isBybitRoutedOrder(order) ? 'Bybit' : 'Binance';
    const checkingMsg = await ctx.reply(
      `🔍 <b>Verifying your transaction with ${providerLabel}...</b>\n<i>Checking currency, exact USDT amount &amp; anti-duplicate ledger...</i>`,
      { parse_mode: 'HTML' }
    );

    let verifyResult;
    try {
      verifyResult = await binancePay.verifyOrderPayment({
        order,
        rawSubmittedId: rawTxInput,
        isTxAlreadyUsed: (key) => db.isTxKeyUsed(key),
      });
    } catch (err) {
      try {
        await ctx.telegram.deleteMessage(ctx.chat.id, checkingMsg.message_id);
      } catch (_) {}

      const msg =
        (err.code === 'BINANCE_NOT_CONFIGURED' || err.code === 'BYBIT_NOT_CONFIGURED')
          ? '⚠️ Automatic verification is temporarily unavailable. Please contact Customer Support with your receipt!'
          : `⚠️ Temporary connection issue reaching ${providerLabel} API: <code>${escapeHtml(err.message)}</code>\nPlease try again in 10 seconds.`;

      return ctx.reply(msg, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback(
              '🔁 Retry Verification',
              `order:verify_prompt:${order.order_code}`
            ),
          ],
          [getSupportInlineButton(s.support_username, '💬 Contact Support')],
        ]),
      });
    }

    try {
      await ctx.telegram.deleteMessage(ctx.chat.id, checkingMsg.message_id);
    } catch (_) {}

    if (!verifyResult.verified) {
      if (verifyResult.code !== 'IN_FLIGHT_LOCK' && verifyResult.code !== 'DEPOSIT_PENDING') {
        db.logSecurityEvent({
          telegramId: userId,
          username,
          orderCode: order.order_code,
          eventType: verifyResult.code || 'VERIFY_FAILED',
          submittedInput: rawTxInput,
          details: verifyResult.userMessage.replace(/<[^>]+>/g, ''),
        });
      }

      if (verifyResult.isSecurityFlag) {
        await notifyAllAdmins(
          ctx.telegram,
          config.adminIds,
          `🚨 <b>SECURITY ALERT — FLAGGED PAYMENT ATTEMPT</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `👤 <b>User:</b> ${username ? `@${escapeHtml(username)}` : 'No username'} (<code>${userId}</code>)\n` +
            `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code> (${escapeHtml(order.product_name)} • $${escapeHtml(order.total_usdt)})\n` +
            `🚩 <b>Flag:</b> <b>${escapeHtml(verifyResult.code)}</b>\n` +
            `🔑 <b>Submitted ID:</b> <code>${escapeHtml(String(rawTxInput).slice(0, 90))}</code>`
        );
      }

      const idPromptName =
        order.payment_method === 'USDT_CHAIN'
          ? 'USDT Transaction Hash (TxID)'
          : order.payment_method === 'BYBIT_PAY'
            ? 'Bybit Transfer ID (TXID)'
            : 'Binance Pay Order ID';

      return ctx.reply(
        `${verifyResult.userMessage}\n\n` +
          `👇 Paste your valid <b>${idPromptName}</b> below to try again:`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('🧾 Back to Invoice', `order:view:${order.order_code}`)],
            [getSupportInlineButton(s.support_username, '💬 Contact Support')],
          ]),
        }
      );
    }

    let settled;
    try {
      settled = db.settleVerifiedOrder({
        orderCode: order.order_code,
        proof: verifyResult.proof,
      });
    } catch (settleErr) {
      if (settleErr.code === 'DUPLICATE_TX') {
        db.logSecurityEvent({
          telegramId: userId,
          username,
          orderCode: order.order_code,
          eventType: 'RACE_DUPLICATE_BLOCKED',
          submittedInput: rawTxInput,
          details: 'Blocked at atomic SQLite UNIQUE constraint layer',
        });
        return ctx.reply(
          '🚫 Duplicate Transaction blocked! This payment was already claimed.',
          { parse_mode: 'HTML' }
        );
      }
      throw settleErr;
    }

    sessions.delete(userId);

    if (settled.outcome === 'TOPUP_CREDITED') {
      await ctx.reply(
        `✅ <b>TOPUP SUCCESSFUL — BALANCE CREDITED!</b>\n\n` +
          `<blockquote>` +
          `🧾 <b>Topup Ref:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
          `💵 <b>Added Amount:</b> <b>+$${escapeHtml(settled.creditedUsdt)} USDT</b>\n` +
          `👛 <b>New Account Balance:</b> <b>$${escapeHtml(settled.newWalletBalanceUsdt)} USDT</b>` +
          `</blockquote>\n\n` +
          `Your balance has been updated automatically and is ready to use!`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [
              Markup.button.callback('💰 My Balance', 'menu:balance'),
              Markup.button.callback('🛒 Buy Packages', 'menu:buy'),
            ],
          ]),
        }
      );

      await notifyAllAdmins(
        ctx.telegram,
        config.adminIds,
        `💳 <b>NEW VERIFIED WALLET TOPUP!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `🧾 <b>Topup Ref:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
          `👤 <b>User:</b> ${username ? `@${escapeHtml(username)}` : 'User'} (<code>${userId}</code>)\n` +
          `💵 <b>Topped Up:</b> <b>+$${escapeHtml(verifyResult.proof.amountUsdt)} USDT</b> (${escapeHtml(verifyResult.proof.source)})\n` +
          `👛 <b>New Balance:</b> <b>$${escapeHtml(settled.newWalletBalanceUsdt)} USDT</b>\n` +
          `🔑 <b>Tx Ref:</b> <code>${escapeHtml(verifyResult.proof.submittedRaw.slice(0, 64))}</code>`
      );
      return;
    }

    const remainingStock = db.getAvailableStockCount(order.product_id);

    if (settled.outcome === 'DELIVERED') {
      await sendDeliveredAccountsToChat({
        telegram: ctx.telegram,
        chatId: ctx.chat.id,
        order: settled.order,
        credentials: settled.deliveredCredentials,
        supportUsername: s.support_username,
      });

      if (s.linked_group_id && s.auto_post_sales_group) {
        await postLiveSaleToGroup({
          telegram: ctx.telegram,
          groupChatId: s.linked_group_id,
          botUsername: ctx.botInfo?.username || '',
          channelInviteUrl: s.channel_invite_url,
          order: settled.order,
          totalPurchases: db.getCompletedOrderCount(),
          buyerFirstName: ctx.from.first_name,
          buyerUsername: username,
        });
      }

      await notifyAllAdmins(
        ctx.telegram,
        config.adminIds,
        `💰 <b>NEW VERIFIED SALE — AUTO DELIVERED!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
          `📦 <b>Package:</b> ${escapeHtml(order.product_name)}\n` +
          `👤 <b>Buyer:</b> ${username ? `@${escapeHtml(username)}` : 'User'} (<code>${userId}</code>)\n` +
          `🔢 <b>Qty:</b> <b>${order.quantity} Accounts</b> ${order.is_bulk ? '(🔥 Bulk)' : ''}\n` +
          `💵 <b>Paid:</b> <b>${escapeHtml(verifyResult.proof.amountUsdt)} USDT</b> (${escapeHtml(verifyResult.proof.source)})\n` +
          `🔑 <b>Tx Ref:</b> <code>${escapeHtml(verifyResult.proof.submittedRaw.slice(0, 64))}</code>\n` +
          `📊 <b>Remaining Package Stock:</b> <b>${remainingStock}</b>`
      );
    } else {
      const techCard = renderTechnicalIssueBalanceCreditedPayload({
        orderCode: order.order_code,
        creditedUsdt: settled.creditedUsdt,
        newWalletBalanceUsdt: settled.newWalletBalanceUsdt,
        supportUsername: s.support_username,
      });

      await ctx.reply(techCard.html, {
        parse_mode: 'HTML',
        ...techCard.keyboard,
      });

      await notifyAllAdmins(
        ctx.telegram,
        config.adminIds,
        `🚨 <b>PAID ORDER — CREDITED TO USER BALANCE (NO STOCK)</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
          `📦 <b>Package:</b> <b>${escapeHtml(order.product_name)}</b>\n` +
          `👤 <b>Buyer:</b> ${username ? `@${escapeHtml(username)}` : 'User'} (<code>${userId}</code>)\n` +
          `🔢 <b>Ordered Qty:</b> <b>${order.quantity} Accounts</b> (Stock was ${remainingStock})\n` +
          `💵 <b>Verified Paid:</b> <b>$${escapeHtml(verifyResult.proof.amountUsdt)} USDT</b> (${escapeHtml(verifyResult.proof.source)})\n` +
          `👛 <b>User New Balance:</b> <b>$${escapeHtml(settled.newWalletBalanceUsdt)} USDT</b>\n` +
          `🔑 <b>Tx Ref:</b> <code>${escapeHtml(verifyResult.proof.submittedRaw.slice(0, 64))}</code>\n\n` +
          `<i>Add ${escapeHtml(order.product_name)} stock and tap Deliver below to fulfill &amp; deduct their balance automatically!</i>`,
        Markup.inlineKeyboard([
          [
            Markup.button.callback(
              `⚡ Deliver ${order.quantity} Accs & Deduct Balance`,
              `admin:fulfill:${order.order_code}`
            ),
          ],
        ])
      );
    }
  }

  // ==========================================
  // COMMANDS & REPLY KEYBOARD TRIGGERS
  // ==========================================
  // Returns true if the user is a member of every linked chat (fails open if a chat can't be verified)
  async function hasJoinedRequiredChats(ctx) {
    const s = db.getAllSettings();
    const chatIds = [s.linked_channel_id, s.linked_group_id].filter(Boolean);
    for (const chatId of chatIds) {
      try {
        const m = await ctx.telegram.getChatMember(chatId, ctx.from.id);
        if (['left', 'kicked'].includes(m.status)) return false;
        if (m.status === 'restricted' && m.is_member === false) return false;
      } catch (err) {
        console.error(`[Join Check Skipped for ${chatId}]:`, err.message);
      }
    }
    return true;
  }

  function buildJoinGatePayload() {
    const s = getStoreViewSettings();
    const row = [];
    if (s.channel_invite_url.startsWith('https://')) {
      row.push(Markup.button.url('📢 Join Channel', s.channel_invite_url));
    }
    if (s.group_invite_url.startsWith('https://')) {
      row.push(Markup.button.url('💬 Join Group', s.group_invite_url));
    }
    return {
      html:
        `🖤 <b>Welcome to Black Market!</b>\n\n` +
        `To use the bot, please join our private <b>Channel</b> and <b>Group</b> first.\n` +
        `Your join request is <b>approved automatically</b> ✅\n\n` +
        `After joining, tap <b>✅ Check</b> below.`,
      keyboard: Markup.inlineKeyboard([row, [Markup.button.callback('✅ Check', 'join:check')]]),
    };
  }

  async function sendMainInterface(ctx) {
    const isAdm = config.isAdmin(ctx.from.id);
    await ctx.reply('🖤 Welcome to <b>Black Market Official Store</b>!', {
      parse_mode: 'HTML',
      ...buildMainReplyKeyboard(isAdm),
    });
    const { html, keyboard } = renderHomePayload(ctx.from.id);
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  }

  bot.action('join:check', async (ctx) => {
    sessions.delete(ctx.from.id);
    if (!config.isAdmin(ctx.from.id) && !(await hasJoinedRequiredChats(ctx))) {
      await ctx.answerCbQuery('❌ Please join the Channel and Group first, then tap Check again.', {
        show_alert: true,
      });
      return;
    }
    await ctx.answerCbQuery('✅ Verified!');
    await ctx.deleteMessage().catch(() => {});
    await sendMainInterface(ctx);
  });

  bot.start(async (ctx) => {
    sessions.delete(ctx.from.id);
    if (!config.isAdmin(ctx.from.id) && !(await hasJoinedRequiredChats(ctx))) {
      const gate = buildJoinGatePayload();
      await ctx.reply(gate.html, { parse_mode: 'HTML', ...gate.keyboard });
      return;
    }
    const isAdm = config.isAdmin(ctx.from.id);
    await ctx.reply('🖤 Welcome to <b>Black Market Official Store</b>!', {
      parse_mode: 'HTML',
      ...buildMainReplyKeyboard(isAdm),
    });
    const { html, keyboard } = renderHomePayload(ctx.from.id);
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears(['🛒 Products', '🛒 Buy Google AI Pro'], async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderProductPickerPayload(ctx.from.id);
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('💰 My Balance', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderBalancePayload(ctx.from.id, getStoreViewSettings());
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('📊 Pricing Tiers', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPricingTablePayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('📦 My Orders', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderMyOrdersPayload(ctx.from.id);
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('💬 Customer Support', async (ctx) => {
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderSupportPayload(getStoreViewSettings(), ctx.from.id);
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  // ==========================================
  // INLINE CALLBACK ACTIONS
  // ==========================================
  bot.action('menu:home', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderHomePayload(ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:buy', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderProductPickerPayload(ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:balance', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderBalancePayload(ctx.from.id, getStoreViewSettings());
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:pricing', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPricingTablePayload();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:orders', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderMyOrdersPayload(ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('menu:support', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderSupportPayload(getStoreViewSettings(), ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('support:write', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.set(ctx.from.id, { step: 'USER_WRITING_SUPPORT' });
    await safeReplyOrEdit(
      ctx,
      `✉️ <b>Send a Message to Support</b>\n\n` +
        `Type your question or issue below (include your Order ID if applicable), and we will forward it directly to our Support team:`,
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'menu:home')]])
    );
  });

  bot.action(/^buy:cat:(gemini|chatgpt|claude)$/, async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderCategoryProductsPayload(ctx.match[1], ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action(/^buy:prod:([a-z0-9_]+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const productId = ctx.match[1];
    const { html, keyboard } = renderQuantityPickerPayload(productId);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action(/^buy:custom:([a-z0-9_]+)$/, async (ctx) => {
    const productId = ctx.match[1];
    const product = db.getProduct(productId);
    if (!product) {
      await ctx.answerCbQuery('Package unavailable', { show_alert: true });
      return;
    }
    await ctx.answerCbQuery();
    sessions.set(ctx.from.id, { step: 'USER_AWAITING_CUSTOM_QTY', productId: product.id });

    const minQ = Number(product.min_qty || 5);
    const promptRange = isUnlimitedQty(product.max_qty)
      ? `<b>${minQ}</b> or more (Unlimited)`
      : `between <b>${minQ}</b> and <b>${product.max_qty}</b>`;

    await safeReplyOrEdit(
      ctx,
      `✏️ <b>Enter Custom Quantity — ${escapeHtml(product.name)}</b>\n\n` +
        `${buildProductPriceRangeBlock(product)}\n\n` +
        `👇 Type any whole number (${promptRange}):`,
      Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', `buy:prod:${product.id}`)]])
    );
  });

  bot.action(/^buy:preview:([a-z0-9_]+):(\d+)$/, async (ctx) => {
    const productId = ctx.match[1];
    const qty = Number(ctx.match[2]);
    const product = db.getProduct(productId);
    if (!product) {
      await ctx.answerCbQuery('Package unavailable', { show_alert: true });
      return;
    }
    if (qty < Number(product.min_qty || 5)) {
      await ctx.answerCbQuery(`Minimum select is ${product.min_qty} accounts!`, {
        show_alert: true,
      });
      return;
    }
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    try {
      const { html, keyboard } = renderReviewPurchasePayload(productId, qty);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      await ctx.reply(`❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  bot.action(/^buy:pay:([a-z0-9_]+):(\d+)$/, async (ctx) => {
    const productId = ctx.match[1];
    const qty = Number(ctx.match[2]);
    const product = db.getProduct(productId);
    if (!product) {
      await ctx.answerCbQuery('Package unavailable', { show_alert: true });
      return;
    }
    if (qty < Number(product.min_qty || 5)) {
      await ctx.answerCbQuery(`Minimum select is ${product.min_qty} accounts!`, {
        show_alert: true,
      });
      return;
    }
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    try {
      const { html, keyboard } = renderPaymentMethodPayload(productId, qty, ctx.from.id);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      await ctx.reply(`❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  // 1) BINANCE ID PAY & BYBIT ID PAY CHECKOUT
  async function handleDirectIdCheckout(ctx, paymentMethod) {
    await ctx.answerCbQuery();
    const productId = ctx.match[1];
    const qty = Number(ctx.match[2]);
    const s = getStoreViewSettings();
    const product = db.getProduct(productId);

    if (!s.store_active || !product) {
      return ctx.reply('⚠️ Store checkout is temporarily paused.', { parse_mode: 'HTML' });
    }

    try {
      const pricing = calculateProductPricing(qty, product);
      await binancePay.syncServerTime(false);
      const order = db.createOrder({
        telegramId: ctx.from.id,
        username: ctx.from.username || null,
        productId: product.id,
        productName: product.name,
        durationLabel: product.duration_label,
        quantity: pricing.quantity,
        isBulk: pricing.isBulk,
        unitPriceUsdt: pricing.unitPriceFormatted,
        totalUsdt: pricing.totalFormatted,
        paymentMethod,
        binanceNowMs: binancePay.getBinanceNowMs(),
        expiryMinutes: config.security.orderExpiryMinutes,
        maxPendingPerUser: config.security.maxPendingOrdersPerUser,
      });

      sessions.set(ctx.from.id, {
        step: 'USER_AWAITING_TX_ID',
        orderCode: order.order_code,
      });

      const { html, keyboard } = renderInvoicePayload(order);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      const buttons =
        err.code === 'TOO_MANY_PENDING_ORDERS'
          ? Markup.inlineKeyboard([
              [Markup.button.callback('📦 View Pending Orders', 'menu:orders')],
              [Markup.button.callback('🏠 Home', 'menu:home')],
            ])
          : Markup.inlineKeyboard([
              [Markup.button.callback('🔙 Back', `buy:prod:${productId}`)],
            ]);

      await safeReplyOrEdit(
        ctx,
        `⚠️ <b>Cannot Create Order</b>\n\n${escapeHtml(err.message)}`,
        buttons
      );
    }
  }

  bot.action(/^buy:pay_binance:([a-z0-9_]+):(\d+)$/, (ctx) =>
    handleDirectIdCheckout(ctx, 'BINANCE_PAY')
  );

  bot.action(/^buy:pay_bybit:([a-z0-9_]+):(\d+)$/, (ctx) =>
    handleDirectIdCheckout(ctx, 'BYBIT_PAY')
  );

  // 2) USDT ALL-NETWORK SELECTOR
  bot.action(/^buy:pay_usdt_nets:([a-z0-9_]+):(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery('Loading USDT networks...');
    const productId = ctx.match[1];
    const qty = Number(ctx.match[2]);
    try {
      const { html, keyboard } = await renderUsdtNetworkPickerPayload(productId, qty);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      await safeReplyOrEdit(
        ctx,
        `⚠️ <b>Unable to Load USDT Networks</b>\n\n<code>${escapeHtml(err.message)}</code>`,
        Markup.inlineKeyboard([
          [Markup.button.callback('🔙 Back to Payment Options', `buy:pay:${productId}:${qty}`)],
        ])
      );
    }
  });

  // 3) USDT SPECIFIC NETWORK ADDRESS INVOICE
  bot.action(/^buy:usdt_net:([a-z0-9_]+):(\d+):([A-Z0-9_]+)$/, async (ctx) => {
    const productId = ctx.match[1];
    const qty = Number(ctx.match[2]);
    const networkCode = ctx.match[3];
    const s = getStoreViewSettings();
    const product = db.getProduct(productId);

    if (!s.store_active || !product) {
      await ctx.answerCbQuery('Store checkout paused', { show_alert: true });
      return;
    }

    await ctx.answerCbQuery(`Fetching ${networkCode} address...`);

    try {
      const pricing = calculateProductPricing(qty, product);
      const [addrInfo] = await Promise.all([
        binancePay.getUsdtDepositAddress(networkCode),
        binancePay.syncServerTime(false),
      ]);

      const order = db.createOrder({
        telegramId: ctx.from.id,
        username: ctx.from.username || null,
        productId: product.id,
        productName: product.name,
        durationLabel: product.duration_label,
        quantity: pricing.quantity,
        isBulk: pricing.isBulk,
        unitPriceUsdt: pricing.unitPriceFormatted,
        totalUsdt: pricing.totalFormatted,
        paymentMethod: 'USDT_CHAIN',
        paymentNetwork: addrInfo.network,
        paymentNetworkName: addrInfo.networkName,
        depositAddress: addrInfo.address,
        depositTag: addrInfo.tag,
        binanceNowMs: binancePay.getBinanceNowMs(),
        expiryMinutes: config.security.orderExpiryMinutes,
        maxPendingPerUser: config.security.maxPendingOrdersPerUser,
      });

      sessions.set(ctx.from.id, {
        step: 'USER_AWAITING_TX_ID',
        orderCode: order.order_code,
      });

      const { html, keyboard } = renderInvoicePayload(order);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      const buttons =
        err.code === 'TOO_MANY_PENDING_ORDERS'
          ? Markup.inlineKeyboard([
              [Markup.button.callback('📦 View Pending Orders', 'menu:orders')],
              [Markup.button.callback('🏠 Home', 'menu:home')],
            ])
          : Markup.inlineKeyboard([
              [
                Markup.button.callback(
                  '🔙 Choose Another Network',
                  `buy:pay_usdt_nets:${productId}:${qty}`
                ),
              ],
            ]);

      await safeReplyOrEdit(
        ctx,
        `⚠️ <b>Cannot Create USDT Deposit Invoice</b>\n\n${escapeHtml(err.message)}`,
        buttons
      );
    }
  });

  // 4) PAY WITH CREDITED ACCOUNT WALLET BALANCE
  bot.action(/^buy:pay_wallet:([a-z0-9_]+):(\d+)$/, async (ctx) => {
    const productId = ctx.match[1];
    const qty = Number(ctx.match[2]);
    const s = getStoreViewSettings();
    const product = db.getProduct(productId);
    await ctx.answerCbQuery();

    if (!product) {
      return ctx.reply('❌ Package not found.');
    }

    try {
      const pricing = calculateProductPricing(qty, product);
      const res = db.purchaseWithWalletBalance({
        telegramId: ctx.from.id,
        username: ctx.from.username || null,
        productId: product.id,
        productName: product.name,
        durationLabel: product.duration_label,
        quantity: pricing.quantity,
        isBulk: pricing.isBulk,
        unitPriceUsdt: pricing.unitPriceFormatted,
        totalUsdt: pricing.totalFormatted,
      });

      if (res.outcome === 'TECH_ISSUE_BALANCE_KEPT') {
        const techCard = renderTechnicalIssueBalanceCreditedPayload({
          orderCode: null,
          creditedUsdt: '0.00',
          newWalletBalanceUsdt: res.walletBalanceUsdt,
          supportUsername: s.support_username,
          isExistingBalanceAttempt: true,
        });
        return safeReplyOrEdit(ctx, techCard.html, techCard.keyboard);
      }

      await sendDeliveredAccountsToChat({
        telegram: ctx.telegram,
        chatId: ctx.chat.id,
        order: res.order,
        credentials: res.deliveredCredentials,
        supportUsername: s.support_username,
      });

      if (s.linked_group_id && s.auto_post_sales_group) {
        await postLiveSaleToGroup({
          telegram: ctx.telegram,
          groupChatId: s.linked_group_id,
          botUsername: ctx.botInfo?.username || '',
          channelInviteUrl: s.channel_invite_url,
          order: res.order,
          totalPurchases: db.getCompletedOrderCount(),
          buyerFirstName: ctx.from.first_name,
          buyerUsername: ctx.from.username || null,
        });
      }

      await notifyAllAdmins(
        ctx.telegram,
        config.adminIds,
        `👛 <b>WALLET BALANCE PURCHASE DELIVERED!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `🧾 <b>Order:</b> <code>${escapeHtml(res.order.order_code)}</code>\n` +
          `📦 <b>Package:</b> ${escapeHtml(product.name)}\n` +
          `👤 <b>Buyer:</b> <code>${ctx.from.id}</code>\n` +
          `🔢 <b>Qty:</b> ${pricing.quantity} Accounts ($${pricing.totalFormatted} USDT)\n` +
          `👛 <b>Remaining User Balance:</b> $${escapeHtml(res.newWalletBalanceUsdt)} USDT`
      );
    } catch (err) {
      await safeReplyOrEdit(
        ctx,
        `⚠️ ${escapeHtml(err.message)}`,
        Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', `buy:pay:${productId}:${qty}`)]])
      );
    }
  });

  // ==========================================
  // ORDER VIEW, VERIFY PROMPT, CANCEL & TXT
  // ==========================================
  bot.action(/^order:view:(BM-[A-Z0-9]+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const orderCode = ctx.match[1];
    const order = db.getOrderByCode(orderCode);

    if (!order || Number(order.telegram_id) !== Number(ctx.from.id)) {
      return safeReplyOrEdit(
        ctx,
        '❌ Order not found.',
        Markup.inlineKeyboard([[Markup.button.callback('📦 My Orders', 'menu:orders')]])
      );
    }

    if (order.status === 'PENDING') {
      sessions.set(ctx.from.id, {
        step: 'USER_AWAITING_TX_ID',
        orderCode: order.order_code,
      });
      const { html, keyboard } = renderInvoicePayload(order);
      return safeReplyOrEdit(ctx, html, keyboard);
    }

    const s = getStoreViewSettings();
    const creds = JSON.parse(order.delivered_credentials_json || '[]');

    let statusNote = '';
    if (order.status === 'CREDITED_TO_BALANCE') {
      statusNote =
        `\n<blockquote>⚠️ <b>Technical Delivery Hold:</b>\n` +
        `Paid amount (<b>$${escapeHtml(order.credited_balance_usdt || order.total_usdt)} USDT</b>) was safely credited to your <b>Account Balance</b>. Contact Customer Support below for instant delivery!</blockquote>\n`;
    }

    const credSection =
      creds.length > 0
        ? `\n🔐 <b>Delivered Credentials:</b>\n` +
          creds
            .slice(0, 10)
            .map((c, i) => `<b>${i + 1}.</b> <code>${escapeHtml(c)}</code>`)
            .join('\n') +
          (creds.length > 10
            ? `\n<i>(+ ${creds.length - 10} more — tap Download .txt below for full list)</i>`
            : '')
        : '';

    const lateVerifyBtn =
      order.status === 'EXPIRED'
        ? [
            [
              Markup.button.callback(
                '✅ Already Paid? Verify Transaction',
                `order:verify_prompt:${order.order_code}`
              ),
            ],
          ]
        : [];

    const downloadBtn =
      creds.length > 0
        ? [[Markup.button.callback('📄 Download .txt File', `order:txt:${order.order_code}`)]]
        : [];

    const methodLabel =
      order.payment_method === 'USDT_CHAIN'
        ? `USDT (${order.payment_network_name || order.payment_network || 'Chain'})`
        : order.payment_method === 'WALLET_BALANCE'
          ? 'Account Balance'
          : order.payment_method === 'BYBIT_PAY'
            ? 'Bybit ID Pay'
            : 'Binance ID Pay';

    const isTopup = order.product_id === 'wallet_topup';
    const displayStatus =
      order.status === 'TOPUP_COMPLETED' ? 'TOPUP COMPLETED' : order.status;
    const itemAndQtyBlock = isTopup
      ? `💳 <b>Type:</b> Account Balance Topup\n`
      : `📦 <b>Package:</b> ${escapeHtml(order.product_name)}\n` +
        `🔢 <b>Quantity:</b> ${order.quantity} Accounts\n`;

    const html =
      `🧾 <b>ORDER DETAILS — #${escapeHtml(order.order_code)}</b>\n\n` +
      `<blockquote>` +
      `📌 <b>Status:</b> <b>${escapeHtml(displayStatus)}</b>\n` +
      itemAndQtyBlock +
      `💰 <b>Total:</b> $${escapeHtml(order.total_usdt)} USDT\n` +
      `💳 <b>Method:</b> ${escapeHtml(methodLabel)}\n` +
      `🕒 <b>Created:</b> ${formatTimestampUtc(order.created_at_ms)}` +
      `</blockquote>` +
      `${statusNote}${credSection}`;

    await safeReplyOrEdit(
      ctx,
      html,
      Markup.inlineKeyboard([
        ...downloadBtn,
        ...lateVerifyBtn,
        [
          Markup.button.callback('🔙 My Orders', 'menu:orders'),
          getSupportInlineButton(s.support_username, '💬 Support'),
        ],
      ])
    );
  });

  bot.action(/^order:verify_prompt:(BM-[A-Z0-9]+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const orderCode = ctx.match[1];
    const order = db.getOrderByCode(orderCode);

    if (!order || Number(order.telegram_id) !== Number(ctx.from.id)) {
      return ctx.reply('❌ Order not found.');
    }

    if (
      ['COMPLETED', 'TOPUP_COMPLETED', 'CREDITED_TO_BALANCE', 'PAID_AWAITING_STOCK'].includes(
        order.status
      )
    ) {
      return ctx.reply('✅ This order is already verified!');
    }

    sessions.set(ctx.from.id, {
      step: 'USER_AWAITING_TX_ID',
      orderCode: order.order_code,
    });

    const promptInstruction =
      order.payment_method === 'USDT_CHAIN'
        ? `👇 <b>Please paste your USDT Transaction Hash (TxID)</b> (or block explorer link) below:`
        : order.payment_method === 'BYBIT_PAY'
          ? `👇 <b>Please paste your Bybit Transfer ID (TXID)</b> (from your Bybit transfer receipt) below:`
          : `👇 <b>Please paste your Binance Pay Order ID</b> (from your Binance payment receipt) below:`;

    await ctx.reply(
      `🔐 <b>AUTO-VERIFY PAYMENT</b>\n\n` +
        `<blockquote>` +
        `🧾 <b>Order:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
        `📦 <b>Package:</b> ${escapeHtml(order.product_name)}\n` +
        `💰 <b>Expected Amount:</b> <b>${escapeHtml(order.total_usdt)} USDT</b>` +
        `</blockquote>\n\n` +
        `${promptInstruction}`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔙 Back to Invoice', `order:view:${order.order_code}`)],
        ]),
      }
    );
  });

  bot.action(/^order:cancel:(BM-[A-Z0-9]+)$/, async (ctx) => {
    await ctx.answerCbQuery('Order cancelled');
    const orderCode = ctx.match[1];
    db.cancelPendingOrder(orderCode, ctx.from.id);
    sessions.delete(ctx.from.id);

    await safeReplyOrEdit(
      ctx,
      `❌ <b>Order #${escapeHtml(orderCode)} Cancelled</b>\n\n<blockquote>No charges were made. You can create a new order anytime!</blockquote>`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🛒 New Order', 'menu:buy')],
        [Markup.button.callback('🏠 Back to Store', 'menu:home')],
      ])
    );
  });

  bot.action(/^order:txt:(BM-[A-Z0-9]+)$/, async (ctx) => {
    await ctx.answerCbQuery('Generating .txt file...');
    const orderCode = ctx.match[1];
    const order = db.getOrderByCode(orderCode);
    if (!order || Number(order.telegram_id) !== Number(ctx.from.id)) {
      return ctx.reply('❌ Order not found.');
    }
    const creds = JSON.parse(order.delivered_credentials_json || '[]');
    if (creds.length === 0) {
      return ctx.reply('⚠️ No delivered credentials attached to this order yet.');
    }
    const { buffer, filename } = buildDeliveryTxtBuffer(order, creds);
    await ctx.replyWithDocument(
      { source: buffer, filename },
      { caption: `📄 Order #${order.order_code} — ${order.product_name} (${creds.length} Accounts)` }
    );
  });

  // ==========================================
  // WALLET TOPUP & WITHDRAW FLOWS
  // ==========================================
  function renderTopupAmountPickerPayload(userId) {
    const wallet = db.getUserWalletBalance(userId);
    const html =
      `➕ <b>TOPUP ACCOUNT BALANCE</b>\n\n` +
      `<blockquote>` +
      `👛 <b>Current Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>\n` +
      `📌 <b>Minimum Topup:</b> <b>$5.00 USDT</b>\n` +
      `⚡ <b>Credit Speed:</b> Instant Auto-Verify` +
      `</blockquote>\n\n` +
      `👇 <b>Select a topup amount below or enter a custom amount:</b>`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('$5 USDT', 'wallet:topup_amt:5.00'),
        Markup.button.callback('$10 USDT', 'wallet:topup_amt:10.00'),
        Markup.button.callback('$25 USDT', 'wallet:topup_amt:25.00'),
      ],
      [
        Markup.button.callback('$50 USDT', 'wallet:topup_amt:50.00'),
        Markup.button.callback('$100 USDT', 'wallet:topup_amt:100.00'),
      ],
      [Markup.button.callback('✏️ Custom Amount (Min $5)', 'wallet:topup_custom')],
      [Markup.button.callback('🔙 Back', 'menu:balance')],
    ]);

    return { html, keyboard };
  }

  function renderTopupPaymentMethodPayload(amountFormatted, userId) {
    const wallet = db.getUserWalletBalance(userId);
    const html =
      `➕ <b>TOPUP ACCOUNT BALANCE</b>\n` +
      `Amount: <b>$${escapeHtml(amountFormatted)} USDT</b>  •  👛 Current: <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>\n\n` +
      `<blockquote>💎 <b>Choose your preferred payment method:</b></blockquote>\n` +
      `<blockquote>🟡 <b>Binance Pay, Bybit ID &amp; All-Network USDT supported</b></blockquote>\n` +
      `<blockquote>✅ <i>It is Auto Pay — your balance updates automatically right after verification.</i></blockquote>`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback(
          '🟡 Pay via Binance Pay ID',
          `topup:pay_binance:${amountFormatted}`
        ),
      ],
      [
        Markup.button.callback(
          '🟠 Pay via Bybit ID',
          `topup:pay_bybit:${amountFormatted}`
        ),
      ],
      [
        Markup.button.callback(
          '💎 Pay via Crypto (USDT)',
          `topup:pay_usdt_nets:${amountFormatted}`
        ),
      ],
      [
        Markup.button.callback('🔙 Back', 'wallet:topup'),
        Markup.button.callback('❌ Cancel', 'menu:balance'),
      ],
    ]);

    return { html, keyboard };
  }

  async function renderTopupUsdtNetworkPickerPayload(amountFormatted) {
    const networks = await binancePay.getUsdtDepositNetworks(false);
    const html =
      `💎 <b>Select USDT Deposit Network (Topup)</b>\n\n` +
      `<blockquote>` +
      `💳 <b>Type:</b> Account Balance Topup\n` +
      `💰 <b>Topup Amount:</b> <b>$${escapeHtml(amountFormatted)} USDT</b>` +
      `</blockquote>\n\n` +
      `<blockquote>✅ <i>All major USDT networks supported. Choose your network below:</i></blockquote>`;

    const rows = [];
    for (let i = 0; i < networks.length; i += 2) {
      const pair = networks.slice(i, i + 2);
      rows.push(
        pair.map((net) =>
          Markup.button.callback(
            net.buttonLabel,
            `topup:usdt_net:${amountFormatted}:${net.network}`
          )
        )
      );
    }

    rows.push([
      Markup.button.callback('🔙 Back to Payment Methods', `wallet:topup_amt:${amountFormatted}`),
    ]);

    return { html, keyboard: Markup.inlineKeyboard(rows) };
  }

  bot.action('wallet:topup', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderTopupAmountPickerPayload(ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('wallet:topup_custom', async (ctx) => {
    await ctx.answerCbQuery();
    sessions.set(ctx.from.id, { step: 'USER_AWAITING_TOPUP_AMOUNT' });
    await safeReplyOrEdit(
      ctx,
      `✏️ <b>ENTER CUSTOM TOPUP AMOUNT</b>\n\n` +
        `<blockquote>📌 <b>Minimum Topup:</b> <b>$5.00 USDT</b></blockquote>\n\n` +
        `👇 Type the <b>USDT amount</b> you want to add (e.g. <code>15</code> or <code>22.50</code>):`,
      Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'wallet:topup')]])
    );
  });

  bot.action(/^wallet:topup_amt:(\d+(?:\.\d{1,2})?)$/, async (ctx) => {
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const amtE8 = parseUsdtToE8(ctx.match[1]);
    const amountFormatted = formatE8ToUsdt(amtE8, 2);
    const { html, keyboard } = renderTopupPaymentMethodPayload(amountFormatted, ctx.from.id);
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  async function handleDirectTopupCheckout(ctx, paymentMethod) {
    await ctx.answerCbQuery();
    const amountRaw = ctx.match[1];
    const s = getStoreViewSettings();

    if (!s.store_active) {
      return ctx.reply('⚠️ Store checkout is temporarily paused.', { parse_mode: 'HTML' });
    }

    try {
      await binancePay.syncServerTime(false);
      const order = db.createTopupOrder({
        telegramId: ctx.from.id,
        username: ctx.from.username || null,
        amountUsdt: amountRaw,
        paymentMethod,
        binanceNowMs: binancePay.getBinanceNowMs(),
        expiryMinutes: config.security.orderExpiryMinutes,
        maxPendingPerUser: config.security.maxPendingOrdersPerUser,
      });

      sessions.set(ctx.from.id, {
        step: 'USER_AWAITING_TX_ID',
        orderCode: order.order_code,
      });

      const { html, keyboard } = renderInvoicePayload(order);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      const buttons =
        err.code === 'TOO_MANY_PENDING_ORDERS'
          ? Markup.inlineKeyboard([
              [Markup.button.callback('📦 View Pending Orders', 'menu:orders')],
              [Markup.button.callback('🔙 Back', 'menu:balance')],
            ])
          : Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'wallet:topup')]]);

      await safeReplyOrEdit(
        ctx,
        `⚠️ <b>Cannot Create Topup Invoice</b>\n\n${escapeHtml(err.message)}`,
        buttons
      );
    }
  }

  bot.action(/^topup:pay_binance:(\d+(?:\.\d{1,2})?)$/, (ctx) =>
    handleDirectTopupCheckout(ctx, 'BINANCE_PAY')
  );

  bot.action(/^topup:pay_bybit:(\d+(?:\.\d{1,2})?)$/, (ctx) =>
    handleDirectTopupCheckout(ctx, 'BYBIT_PAY')
  );

  bot.action(/^topup:pay_usdt_nets:(\d+(?:\.\d{1,2})?)$/, async (ctx) => {
    await ctx.answerCbQuery('Loading USDT networks...');
    const amountFormatted = formatE8ToUsdt(parseUsdtToE8(ctx.match[1]), 2);
    try {
      const { html, keyboard } = await renderTopupUsdtNetworkPickerPayload(amountFormatted);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      await safeReplyOrEdit(
        ctx,
        `⚠️ <b>Unable to Load USDT Networks</b>\n\n<code>${escapeHtml(err.message)}</code>`,
        Markup.inlineKeyboard([
          [Markup.button.callback('🔙 Back', `wallet:topup_amt:${amountFormatted}`)],
        ])
      );
    }
  });

  bot.action(/^topup:usdt_net:(\d+(?:\.\d{1,2})?):([A-Z0-9_]+)$/, async (ctx) => {
    const amountFormatted = formatE8ToUsdt(parseUsdtToE8(ctx.match[1]), 2);
    const networkCode = ctx.match[2];
    const s = getStoreViewSettings();

    if (!s.store_active) {
      await ctx.answerCbQuery('Store checkout paused', { show_alert: true });
      return;
    }

    await ctx.answerCbQuery(`Fetching ${networkCode} address...`);

    try {
      const [addrInfo] = await Promise.all([
        binancePay.getUsdtDepositAddress(networkCode),
        binancePay.syncServerTime(false),
      ]);

      const order = db.createTopupOrder({
        telegramId: ctx.from.id,
        username: ctx.from.username || null,
        amountUsdt: amountFormatted,
        paymentMethod: 'USDT_CHAIN',
        paymentNetwork: addrInfo.network,
        paymentNetworkName: addrInfo.networkName,
        depositAddress: addrInfo.address,
        depositTag: addrInfo.tag,
        binanceNowMs: binancePay.getBinanceNowMs(),
        expiryMinutes: config.security.orderExpiryMinutes,
        maxPendingPerUser: config.security.maxPendingOrdersPerUser,
      });

      sessions.set(ctx.from.id, {
        step: 'USER_AWAITING_TX_ID',
        orderCode: order.order_code,
      });

      const { html, keyboard } = renderInvoicePayload(order);
      await safeReplyOrEdit(ctx, html, keyboard);
    } catch (err) {
      const buttons =
        err.code === 'TOO_MANY_PENDING_ORDERS'
          ? Markup.inlineKeyboard([
              [Markup.button.callback('📦 View Pending Orders', 'menu:orders')],
              [Markup.button.callback('🔙 Back', 'menu:balance')],
            ])
          : Markup.inlineKeyboard([
              [
                Markup.button.callback(
                  '🔙 Choose Another Network',
                  `topup:pay_usdt_nets:${amountFormatted}`
                ),
              ],
            ]);

      await safeReplyOrEdit(
        ctx,
        `⚠️ <b>Cannot Create USDT Topup Invoice</b>\n\n${escapeHtml(err.message)}`,
        buttons
      );
    }
  });

  bot.action('wallet:withdraw', async (ctx) => {
    await ctx.answerCbQuery();
    const s = getStoreViewSettings();
    const wallet = db.getUserWalletBalance(ctx.from.id);
    const minWithdrawE8 = 10_00000000n; // $10.00 USDT minimum

    if (wallet.balanceE8 < minWithdrawE8) {
      sessions.delete(ctx.from.id);
      const html =
        `💸 <b>WITHDRAW ACCOUNT BALANCE</b>\n\n` +
        `<blockquote>` +
        `👛 <b>Available Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>\n` +
        `📌 <b>Minimum Withdraw:</b> <b>$10.00 USDT</b>` +
        `</blockquote>\n\n` +
        `⚠️ You need at least <b>$10.00 USDT</b> in your Account Balance to request a withdrawal.`;

      return safeReplyOrEdit(
        ctx,
        html,
        Markup.inlineKeyboard([
          [Markup.button.callback('➕ Topup Balance', 'wallet:topup')],
          [
            getSupportInlineButton(s.support_username, '💬 Contact Support'),
            Markup.button.callback('🔙 Back', 'menu:balance'),
          ],
        ])
      );
    }

    sessions.set(ctx.from.id, { step: 'USER_WRITING_WITHDRAW_TICKET' });
    const clean = cleanSupportUsername(s.support_username);
    const rows = [];
    if (clean) {
      rows.push([Markup.button.url(`💬 Message @${clean} Directly`, `https://t.me/${clean}`)]);
    }
    rows.push([Markup.button.callback('🔙 Back', 'menu:balance')]);

    const html =
      `💸 <b>WITHDRAW ACCOUNT BALANCE</b>\n\n` +
      `<blockquote>` +
      `👛 <b>Available Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>\n` +
      `📌 <b>Minimum Withdraw:</b> <b>$10.00 USDT</b>\n` +
      `🆔 <b>Account ID:</b> <code>${ctx.from.id}</code>` +
      `</blockquote>\n\n` +
      `📩 <b>Send Withdrawal Support Ticket:</b>\n` +
      `Type and send a message below to Support with:\n` +
      `• <b>Withdraw Amount</b> (Min $10.00 USDT)\n` +
      `• <b>Receiving Method</b> (Binance Pay ID / Bybit UID / USDT Address &amp; Network)`;

    await safeReplyOrEdit(ctx, html, Markup.inlineKeyboard(rows));
  });

  // ==========================================
  // RENDER HELPERS
  // ==========================================
  function renderBalancePayload(userId, s) {
    const wallet = db.getUserWalletBalance(userId);
    const ledger = db.getUserWalletLedger(userId, 8);

    const historyLines =
      ledger.length === 0
        ? '<i>No balance transactions yet.</i>'
        : ledger
            .map(
              (item) =>
                `• <b>${escapeHtml(item.amount_usdt)} USDT</b> — ${escapeHtml(item.note || item.type)}`
            )
            .join('\n');

    const html =
      `💰 <b>MY ACCOUNT BALANCE</b>\n\n` +
      `<blockquote>` +
      `👛 <b>Available Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>\n` +
      `🆔 <b>Account ID:</b> <code>${userId}</code>` +
      `</blockquote>\n\n` +
      `📜 <b>Recent Balance Activity:</b>\n` +
      `<blockquote>${historyLines}</blockquote>`;

    return {
      html,
      keyboard: Markup.inlineKeyboard([
        [
          Markup.button.callback('➕ Topup', 'wallet:topup'),
          Markup.button.callback('💸 Withdraw', 'wallet:withdraw'),
        ],
        [
          getSupportInlineButton(s.support_username, '💬 Contact Support'),
          Markup.button.callback('🔙 Back', 'menu:home'),
        ],
      ]),
    };
  }

  function renderPricingTablePayload() {
    const products = db.getProducts(true);

    const sections = products
      .map((p) => {
        const icon = getProductIcon(p.id);
        const candidateQtys =
          Number(p.min_qty) <= 1
            ? [1, 2, 4, 5, 10]
            : Number(p.min_qty) <= 2
              ? [2, 4, 5, 10, 20]
              : [5, 10, 11, 15, 25];
        const sampleQtys = candidateQtys.filter(
          (q) => q >= Number(p.min_qty) && q <= Number(p.max_qty)
        );
        const examples = sampleQtys
          .map((q) => {
            const pr = calculateProductPricing(q, p);
            return `${pr.isBulk ? '🔥' : '•'} <b>${q} ${q === 1 ? 'Acc' : 'Accs'}:</b> $${pr.totalFormatted} USDT <i>($${pr.unitPriceFormatted}/acc)</i>`;
          })
          .join('\n');

        return (
          `${icon} <b>${escapeHtml(p.name)}</b>\n` +
          `${buildProductPriceRangeBlock(p)}\n` +
          `<blockquote>${examples}</blockquote>`
        );
      })
      .join('\n\n');

    const html =
      `📊 <b>BLACK MARKET — PRICING TIERS</b>\n` +
      `──────────────────────\n` +
      `${sections}\n\n` +
      `<blockquote>💳 <i>Binance Pay, Bybit ID &amp; All-Network USDT Auto-Pay Supported</i></blockquote>`;

    const buyButtons = products.map((p) => {
      const icon = getProductIcon(p.id);
      return [Markup.button.callback(`${icon} ${p.name}`, `buy:prod:${p.id}`)];
    });

    return {
      html,
      keyboard: Markup.inlineKeyboard([
        ...buyButtons,
        [Markup.button.callback('🏠 Back to Home', 'menu:home')],
      ]),
    };
  }

  function renderMyOrdersPayload(userId) {
    const orders = db.getUserRecentOrders(userId, 10);
    if (orders.length === 0) {
      return {
        html:
          `📦 <b>MY ORDERS</b>\n\n` +
          `<blockquote>You haven't placed any orders yet.\nTap <b>🛒 Buy Now</b> below to order Google AI Pro!</blockquote>`,
        keyboard: Markup.inlineKeyboard([
          [Markup.button.callback('🛒 Buy Now', 'menu:buy')],
          [Markup.button.callback('🏠 Home', 'menu:home')],
        ]),
      };
    }

    const statusIcon = {
      COMPLETED: '✅',
      TOPUP_COMPLETED: '💳',
      CREDITED_TO_BALANCE: '💰',
      PAID_AWAITING_STOCK: '⏳',
      PENDING: '🟡',
      EXPIRED: '⌛',
      CANCELLED: '❌',
    };

    const statusLabel = {
      CREDITED_TO_BALANCE: 'BALANCE CREDITED',
      TOPUP_COMPLETED: 'TOPUP CREDITED',
    };

    const buttons = orders.map((o) => {
      const icon = statusIcon[o.status] || '•';
      const st = statusLabel[o.status] || o.status;
      const summaryLabel =
        o.product_id === 'wallet_topup'
          ? `${icon} #${o.order_code} • Topup $${o.total_usdt} (${st})`
          : `${icon} #${o.order_code} • ${o.quantity}x • $${o.total_usdt} (${st})`;
      return [Markup.button.callback(summaryLabel, `order:view:${o.order_code}`)];
    });

    buttons.push([Markup.button.callback('🏠 Back to Home', 'menu:home')]);

    const html =
      `📦 <b>MY RECENT ORDERS</b>\n\n` +
      `<blockquote>Tap any order below to view details, download <code>.txt</code>, or verify payment:</blockquote>`;

    return {
      html,
      keyboard: Markup.inlineKeyboard(buttons),
    };
  }

  function renderSupportPayload(s, userId) {
    const clean = cleanSupportUsername(s.support_username);
    const wallet = db.getUserWalletBalance(userId);
    const contactLine = clean
      ? `👨‍💻 <b>Direct Telegram Support:</b> @${escapeHtml(clean)}`
      : `👨‍💻 <b>In-Bot Support Ticket:</b> Tap <i>Send Message to Support</i> below`;

    const html =
      `💬 <b>BLACK MARKET SUPPORT</b>\n\n` +
      `<blockquote>` +
      `${contactLine}\n` +
      `🆔 <b>Your Telegram ID:</b> <code>${userId}</code>\n` +
      `👛 <b>Account Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>` +
      `</blockquote>\n\n` +
      `Need help with a technical delivery issue, balance fulfillment, or large wholesale deal? Contact Support below!`;

    const rows = [];
    if (clean) {
      rows.push([Markup.button.url(`💬 Chat with @${clean}`, `https://t.me/${clean}`)]);
    }
    rows.push([Markup.button.callback('✉️ Send Support Ticket via Bot', 'support:write')]);
    rows.push([Markup.button.callback('🏠 Back to Store', 'menu:home')]);

    return {
      html,
      keyboard: Markup.inlineKeyboard(rows),
    };
  }

  return {
    async handleUserSessionText(ctx, session) {
      const text = (ctx.message.text || '').trim();

      if (session.step === 'USER_AWAITING_CUSTOM_QTY') {
        const product = db.getProduct(session.productId);
        if (!product) {
          sessions.delete(ctx.from.id);
          return ctx.reply('❌ Package unavailable. Please select again from the menu.');
        }
        const minQ = Number(product.min_qty || 5);
        const maxQ = Number(product.max_qty || 100000);
        const qty = Number(text);
        if (!Number.isInteger(qty) || qty < minQ || qty > maxQ) {
          const rangeMsg = isUnlimitedQty(maxQ)
            ? `<b>${minQ}</b> or higher`
            : `between <b>${minQ}</b> and <b>${maxQ}</b>`;
          const unitWord = minQ === 1 ? 'account' : 'accounts';
          return ctx.reply(
            `❌ Minimum select for <b>${escapeHtml(product.name)}</b> is <b>${minQ} ${unitWord}</b>. Please enter a whole number (${rangeMsg}):`,
            { parse_mode: 'HTML' }
          );
        }
        sessions.delete(ctx.from.id);
        const { html, keyboard } = renderReviewPurchasePayload(product.id, qty);
        return ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
      }

      if (session.step === 'USER_AWAITING_TOPUP_AMOUNT') {
        const cleanedAmt = text.replace(/^\$/, '').replace(/\s*usdt$/i, '').trim();
        let amtE8;
        try {
          if (!/^\d+(?:\.\d{1,2})?$/.test(cleanedAmt)) {
            throw new Error('Invalid amount format');
          }
          amtE8 = parseUsdtToE8(cleanedAmt);
        } catch (_) {
          return ctx.reply(
            `❌ Please enter a valid USDT number (minimum <b>$5.00 USDT</b>, e.g. <code>10</code> or <code>15.50</code>):`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'wallet:topup')]]),
            }
          );
        }

        if (amtE8 < 5_00000000n) {
          return ctx.reply(
            `❌ Minimum topup amount is <b>$5.00 USDT</b>. Please enter <b>5</b> or higher:`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'wallet:topup')]]),
            }
          );
        }
        if (amtE8 > 50000_00000000n) {
          return ctx.reply(
            `❌ Maximum single topup is <b>$50,000.00 USDT</b>. Please enter a smaller amount:`,
            { parse_mode: 'HTML' }
          );
        }

        sessions.delete(ctx.from.id);
        const amountFormatted = formatE8ToUsdt(amtE8, 2);
        const { html, keyboard } = renderTopupPaymentMethodPayload(amountFormatted, ctx.from.id);
        return ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
      }

      if (session.step === 'USER_WRITING_WITHDRAW_TICKET') {
        sessions.delete(ctx.from.id);
        const wallet = db.getUserWalletBalance(ctx.from.id);
        if (wallet.balanceE8 < 10_00000000n) {
          return ctx.reply(
            `⚠️ Minimum withdraw limit is <b>$10.00 USDT</b> (Your balance: <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>).`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back', 'menu:balance')]]),
            }
          );
        }

        const username = ctx.from.username ? `@${escapeHtml(ctx.from.username)}` : 'No username';
        await notifyAllAdmins(
          ctx.telegram,
          config.adminIds,
          `💸 <b>NEW WITHDRAWAL SUPPORT TICKET</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `👤 <b>User:</b> ${escapeHtml(ctx.from.first_name || 'User')} (${username})\n` +
            `🆔 <b>User ID:</b> <code>${ctx.from.id}</code>\n` +
            `👛 <b>Available Balance:</b> <b>$${escapeHtml(wallet.balanceUsdt)} USDT</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `${escapeHtml(text)}\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `<i>Deduct balance:</i> <code>/balance ${ctx.from.id} -10</code>\n` +
            `<i>Reply to user:</i> <code>/reply ${ctx.from.id} your message</code>`
        );

        return ctx.reply(
          `✅ <b>Withdrawal Ticket Sent to Support!</b>\nOur team has received your withdrawal request and will process it shortly.`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Back to My Balance', 'menu:balance')]]),
          }
        );
      }

      if (session.step === 'USER_AWAITING_TX_ID') {
        return handleVerifySubmission(ctx, session.orderCode, text);
      }

      if (session.step === 'USER_WRITING_SUPPORT') {
        sessions.delete(ctx.from.id);
        const username = ctx.from.username ? `@${escapeHtml(ctx.from.username)}` : 'No username';
        const wallet = db.getUserWalletBalance(ctx.from.id);
        await notifyAllAdmins(
          ctx.telegram,
          config.adminIds,
          `📩 <b>NEW BLACK MARKET SUPPORT MESSAGE</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `👤 <b>From:</b> ${escapeHtml(ctx.from.first_name || 'User')} (${username})\n` +
            `🆔 <b>User ID:</b> <code>${ctx.from.id}</code>\n` +
            `👛 <b>User Balance:</b> $${escapeHtml(wallet.balanceUsdt)} USDT\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `${escapeHtml(text)}\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `<i>Reply with:</i> <code>/reply ${ctx.from.id} your message</code>`
        );
        return ctx.reply(
          `✅ <b>Message Sent to Support!</b>\nOur team has received your message and will respond shortly.`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([[Markup.button.callback('🏠 Back to Store', 'menu:home')]]),
          }
        );
      }

      return false;
    },
  };
}

module.exports = { registerUserHandlers, safeReplyOrEdit };
