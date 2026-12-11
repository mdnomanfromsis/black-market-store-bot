const { Markup } = require('telegraf');
const crypto = require('node:crypto');
const {
  escapeHtml,
  parseUsdtToE8,
  formatE8ToUsdt,
  formatTimestampUtc,
  formatQtyUpper,
  UNLIMITED_QTY,
} = require('../utils/formatters');
const {
  sendDeliveredAccountsToChat,
  buildMainReplyKeyboard,
  buildRandomDemoPurchaseCard,
  postLiveSaleToGroup,
} = require('../utils/deliveryHelper');
const { executeBroadcast } = require('../services/broadcastService');
const { safeReplyOrEdit } = require('./userHandlers');

function registerAdminHandlers({ bot, db, binancePay, config, sessions }) {
  function ensureAdmin(ctx) {
    if (!ctx.from || !config.isAdmin(ctx.from.id)) {
      if (ctx.callbackQuery) {
        ctx.answerCbQuery('⛔ Admin access required.', { show_alert: true }).catch(() => {});
      }
      return false;
    }
    return true;
  }

  function hasBinanceApiConfigured(s) {
    const k = config.binance?.apiKey || s.binance_api_key;
    const sec = config.binance?.apiSecret || s.binance_api_secret;
    return Boolean(k && sec);
  }

  function hasBybitApiConfigured(s) {
    const k = config.bybit?.apiKey || s.bybit_api_key;
    const sec = config.bybit?.apiSecret || s.bybit_api_secret;
    return Boolean(k && sec);
  }

  function renderAdminDashboardPayload() {
    const stats = db.getDashboardStats();
    const s = db.getAllSettings();
    const products = db.getProducts(false);
    const storeStatus = s.store_active !== 'false' ? '🟢 Active' : '🔴 Paused';
    const strictNote = s.strict_note_match === 'true' ? 'ON' : 'OFF';
    const payId = s.binance_pay_id || config.binance?.payId || 'Not Set';
    const bybitUid = s.bybit_uid || config.bybit?.uid || 'Not Set';
    const support = s.support_username || config.supportUsername || 'Not Set';
    const binanceReady = hasBinanceApiConfigured(s) ? '🟢 Live' : '🔴 Not Set';
    const bybitReady = hasBybitApiConfigured(s) ? '🟢 Live' : '🔴 Not Set';

    const awaitingWarn =
      stats.awaitingStockOrders > 0
        ? `\n🚨 <b>Balance-Credited / Awaiting Delivery:</b> <b>${stats.awaitingStockOrders} Order(s)</b>`
        : '';

    const stockLines = stats.stockByProduct
      .map((sp) => `• <b>${escapeHtml(sp.shortName)}:</b> <b>${sp.available}</b> avail (${sp.sold} sold)`)
      .join('\n');

    const prodPricingLines = products
      .map((p) => {
        const stdMax = Math.max(p.min_qty, p.bulk_min_qty - 1);
        return (
          `• <b>${escapeHtml(p.short_name)}:</b> ` +
          `${p.min_qty}–${stdMax}=$${escapeHtml(p.standard_price_usdt)} | ` +
          `${p.bulk_min_qty}–${formatQtyUpper(p.max_qty)}=$${escapeHtml(p.bulk_price_usdt)}`
        );
      })
      .join('\n');

    const html =
      `🖤 <b>BLACK MARKET — ADMIN PANEL</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `💰 <b>Verified Revenue:</b> <b>$${escapeHtml(stats.totalRevenueUsdt)} USDT</b>\n` +
      `👛 <b>Total User Balances:</b> <b>$${escapeHtml(stats.totalUserBalancesUsdt)} USDT</b>\n` +
      `✅ <b>Delivered Sales:</b> <b>${stats.completedOrders}</b> (${stats.unitsSold} Accs)\n` +
      `🟡 <b>Pending Invoices:</b> ${stats.pendingOrders}${awaitingWarn}\n` +
      `👥 <b>Total Users:</b> ${stats.totalUsers}  |  🚩 <b>Flags:</b> ${stats.securityFlags}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📦 <b>Internal Stock by Package:</b>\n${stockLines}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `⚙️ <b>Pricing &amp; Config:</b>\n` +
      `${prodPricingLines}\n` +
      `• <b>Status:</b> ${storeStatus}\n` +
      `• <b>Binance Pay ID:</b> <code>${escapeHtml(payId)}</code> (${binanceReady}, Note: ${strictNote})\n` +
      `• <b>Bybit UID + BSC:</b> <code>${escapeHtml(bybitUid)}</code> (${bybitReady})\n` +
      `• <b>Support:</b> @${escapeHtml(support.replace(/^@+/, ''))}`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('📥 Add Stock', 'admin:stock_menu'),
        Markup.button.callback('📋 Manage Stock', 'admin:stock_list'),
      ],
      [
        Markup.button.callback('📣 Channel & Group', 'admin:community_menu'),
        Markup.button.callback('🧪 Demo Order Card', 'admin:demo_purchase_dm'),
      ],
      [
        Markup.button.callback('📢 Broadcast Users', 'admin:broadcast'),
        Markup.button.callback('🧾 Recent Orders', 'admin:orders'),
      ],
      [
        Markup.button.callback('💲 Edit Package Prices', 'admin:pricing_menu'),
        Markup.button.callback('🏦 Payments & Security', 'admin:security_menu'),
      ],
      [
        Markup.button.callback('🔌 Test Payment APIs', 'admin:test_binance'),
        Markup.button.callback('🔍 Lookup Order / TxID', 'admin:lookup'),
      ],
      [Markup.button.callback('🔄 Refresh Dashboard', 'admin:home')],
    ]);

    return { html, keyboard };
  }

  // ==========================================
  // ADMIN COMMANDS
  // ==========================================
  bot.command('myid', async (ctx) => {
    const isAdm = config.isAdmin(ctx.from.id);
    await ctx.reply(
      `🆔 <b>Your Telegram ID:</b> <code>${ctx.from.id}</code>\n` +
        `👮 <b>Role:</b> ${isAdm ? '<b>Admin</b>' : 'Customer'}`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('claimadmin', async (ctx) => {
    try {
      await ctx.deleteMessage();
    } catch (_) {}

    const expectedSecret = (config.adminClaimSecret || '').trim();
    if (!expectedSecret) {
      return ctx.reply('⚠️ Admin claim secret is not enabled on this server.');
    }

    const parts = (ctx.message.text || '').trim().split(/\s+/);
    const provided = (parts[1] || '').trim();
    const bufA = Buffer.from(provided);
    const bufB = Buffer.from(expectedSecret);
    const matches = bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);

    if (!matches) {
      return ctx.reply('🚫 Invalid admin claim code.');
    }

    db.addDynamicAdmin(ctx.from.id);
    config.adminIds.add(Number(ctx.from.id));
    sessions.delete(ctx.from.id);

    await ctx.reply(
      `✅ <b>Admin Access Granted!</b>\nYour Telegram ID (<code>${ctx.from.id}</code>) is now registered as Black Market Admin.`,
      {
        parse_mode: 'HTML',
        ...buildMainReplyKeyboard(true),
      }
    );

    const { html, keyboard } = renderAdminDashboardPayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.command('balance', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const parts = (ctx.message.text || '').trim().split(/\s+/);
    const targetId = Number(parts[1]);
    if (!Number.isInteger(targetId)) {
      return ctx.reply(
        'Usage:\n' +
          '• Check balance: <code>/balance &lt;user_id&gt;</code>\n' +
          '• Adjust balance: <code>/balance &lt;user_id&gt; +30</code> or <code>/balance &lt;user_id&gt; -25</code>',
        { parse_mode: 'HTML' }
      );
    }

    if (!parts[2]) {
      const bal = db.getUserWalletBalance(targetId);
      return ctx.reply(
        `👛 User <code>${targetId}</code> Balance: <b>$${escapeHtml(bal.balanceUsdt)} USDT</b>`,
        { parse_mode: 'HTML' }
      );
    }

    try {
      const updated = db.adjustUserWalletBalance({
        telegramId: targetId,
        deltaUsdt: parts[2],
        note: `Admin manual adjustment (${parts[2]} USDT)`,
      });
      return ctx.reply(
        `✅ Updated User <code>${targetId}</code> Balance: <b>$${escapeHtml(updated.balanceUsdt)} USDT</b>`,
        { parse_mode: 'HTML' }
      );
    } catch (err) {
      return ctx.reply(`❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  bot.command('admin', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderAdminDashboardPayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.hears('🛡️ Admin Panel', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderAdminDashboardPayload();
    await ctx.reply(html, { parse_mode: 'HTML', ...keyboard });
  });

  bot.command('reply', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const parts = (ctx.message.text || '').trim().split(/\s+/);
    if (parts.length < 3) {
      return ctx.reply('Usage: <code>/reply &lt;user_id&gt; &lt;your message&gt;</code>', {
        parse_mode: 'HTML',
      });
    }
    const targetId = Number(parts[1]);
    const replyBody = ctx.message.text.replace(/^\/reply\s+\S+\s+/i, '').trim();
    if (!Number.isInteger(targetId) || !replyBody) {
      return ctx.reply('❌ Invalid user ID or empty message.');
    }

    try {
      await ctx.telegram.sendMessage(
        targetId,
        `👨‍💻 <b>Black Market Support Reply</b>\n━━━━━━━━━━━━━━━━━━━━━━\n${escapeHtml(replyBody)}`,
        { parse_mode: 'HTML' }
      );
      await ctx.reply(`✅ Reply delivered to user <code>${targetId}</code>.`, {
        parse_mode: 'HTML',
      });
    } catch (err) {
      await ctx.reply(`❌ Could not deliver message: ${escapeHtml(err.message)}`, {
        parse_mode: 'HTML',
      });
    }
  });

  bot.command('ban', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const id = Number((ctx.message.text || '').split(/\s+/)[1]);
    if (!Number.isInteger(id)) {
      return ctx.reply('Usage: <code>/ban &lt;telegram_id&gt;</code>', { parse_mode: 'HTML' });
    }
    if (config.isAdmin(id)) return ctx.reply('❌ Cannot ban an Admin ID.');
    const ok = db.setUserBan(id, true);
    await ctx.reply(
      ok ? `🚫 User <code>${id}</code> has been banned.` : `⚠️ User <code>${id}</code> not found.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('unban', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const id = Number((ctx.message.text || '').split(/\s+/)[1]);
    if (!Number.isInteger(id)) {
      return ctx.reply('Usage: <code>/unban &lt;telegram_id&gt;</code>', { parse_mode: 'HTML' });
    }
    const ok = db.setUserBan(id, false);
    await ctx.reply(
      ok ? `✅ User <code>${id}</code> has been unbanned.` : `⚠️ User <code>${id}</code> not found.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('delstock', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const stockId = Number((ctx.message.text || '').split(/\s+/)[1]);
    if (!Number.isInteger(stockId)) {
      return ctx.reply('Usage: <code>/delstock &lt;stock_id&gt;</code>', { parse_mode: 'HTML' });
    }
    const deleted = db.deleteAvailableStockById(stockId);
    await ctx.reply(
      deleted
        ? `🗑️ Stock item #${stockId} deleted.`
        : `⚠️ Stock item #${stockId} not found or already sold.`,
      { parse_mode: 'HTML' }
    );
  });

  // ==========================================
  // ADMIN CALLBACK ROUTES
  // ==========================================
  bot.action('admin:home', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderAdminDashboardPayload();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  // ---- PER-PRODUCT STOCK MANAGEMENT ----
  bot.action('admin:stock_menu', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const stats = db.getStockStatsByProduct();

    const lines = stats
      .map((sp) => `• <b>${escapeHtml(sp.name)}:</b> <b>${sp.available}</b> available (${sp.sold} sold)`)
      .join('\n');

    const rows = stats.map((sp) => [
      Markup.button.callback(`📥 Add ${sp.shortName} Stock`, `admin:stock_add:${sp.productId}`),
    ]);
    rows.push([Markup.button.callback('🔙 Admin Dashboard', 'admin:home')]);

    await safeReplyOrEdit(
      ctx,
      `📥 <b>SELECT PACKAGE TO ADD STOCK</b>\n━━━━━━━━━━━━━━━━━━━━━━\n${lines}\n\n👇 Choose which package you are uploading accounts for:`,
      Markup.inlineKeyboard(rows)
    );
  });

  bot.action(/^admin:stock_add:([a-z0-9_]+)$/, async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const productId = ctx.match[1];
    const product = db.getProduct(productId);
    if (!product) {
      await ctx.answerCbQuery('Product not found', { show_alert: true });
      return;
    }
    await ctx.answerCbQuery();
    sessions.set(ctx.from.id, { step: 'ADMIN_ADDING_STOCK', productId: product.id });

    await safeReplyOrEdit(
      ctx,
      `📥 <b>ADD STOCK — ${escapeHtml(product.name)}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Send account credentials with <b>one account per line</b>, OR upload a <code>.txt</code> file!\n\n` +
        `<b>Example format:</b>\n` +
        `<code>account1@gmail.com:Pass123! | Recovery: rec1@mail.com</code>\n` +
        `<code>account2@gmail.com:Pass456! | Recovery: rec2@mail.com</code>\n\n` +
        `<i>• Duplicate accounts are automatically skipped.</i>`,
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:stock_menu')]])
    );
  });

  bot.action('admin:stock_list', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const stats = db.getStockStatsByProduct();

    const sections = stats
      .map((sp) => {
        const items = db.listAvailableStock(sp.productId, 8);
        const preview =
          items.length === 0
            ? '  <i>No unsold accounts.</i>'
            : items
                .map((i) => `  <b>#${i.id}</b> — <code>${escapeHtml(i.credentials.slice(0, 55))}</code>`)
                .join('\n');
        return `📦 <b>${escapeHtml(sp.name)}</b> (Avail: <b>${sp.available}</b> | Sold: ${sp.sold})\n${preview}`;
      })
      .join('\n\n');

    const clearRows = stats
      .filter((sp) => sp.available > 0)
      .map((sp) => [
        Markup.button.callback(
          `🗑️ Clear Unsold ${sp.shortName} (${sp.available})`,
          `admin:stock_clear_confirm:${sp.productId}`
        ),
      ]);

    await safeReplyOrEdit(
      ctx,
      `📋 <b>STOCK INVENTORY BY PACKAGE</b>\n━━━━━━━━━━━━━━━━━━━━━━\n${sections}\n\n<i>Delete a single item anytime:</i> <code>/delstock &lt;id&gt;</code>`,
      Markup.inlineKeyboard([
        [Markup.button.callback('📥 Add Stock', 'admin:stock_menu')],
        ...clearRows,
        [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
      ])
    );
  });

  bot.action(/^admin:stock_clear_confirm:([a-z0-9_]+)$/, async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const product = db.getProduct(ctx.match[1]);
    if (!product) return;
    const count = db.getAvailableStockCount(product.id);
    await safeReplyOrEdit(
      ctx,
      `⚠️ <b>CONFIRM CLEAR STOCK</b>\n\nDelete all <b>${count}</b> unsold stock item(s) for <b>${escapeHtml(product.name)}</b>?`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🗑️ Yes, Clear Unsold Stock', `admin:stock_clear_do:${product.id}`)],
        [Markup.button.callback('❌ Cancel', 'admin:stock_list')],
      ])
    );
  });

  bot.action(/^admin:stock_clear_do:([a-z0-9_]+)$/, async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const removed = db.clearAvailableStockForProduct(ctx.match[1]);
    await ctx.answerCbQuery('Cleared');
    await safeReplyOrEdit(
      ctx,
      `✅ Cleared <b>${removed}</b> unsold stock item(s).`,
      Markup.inlineKeyboard([[Markup.button.callback('🔙 Stock Inventory', 'admin:stock_list')]])
    );
  });

  // ---- CHANNEL & GROUP COMMUNITY POSTING MENU ----
  function buildOfficialChannelPromoPost(botUsername) {
    const products = db.getProducts(true);
    const s = db.getAllSettings();

    const cards = products
      .map((p) => {
        const icon = String(p.id).startsWith('chatgpt')
          ? '🤖'
          : String(p.id).startsWith('claude')
            ? '🟠'
            : p.id === 'pro_12m'
              ? '⚡'
              : p.id === 'pro_18m'
                ? '✨'
                : '💎';
        const stdMax = Math.max(p.min_qty, p.bulk_min_qty - 1);
        const upper = formatQtyUpper(p.max_qty);
        const minUnit = Number(p.min_qty) === 1 ? 'Account' : 'Accounts';
        const officialTag =
          p.id === 'chatgpt_pro_1m'
            ? `🏷️ <b>Official Price:</b> <s>$500 / month</s>\n`
            : p.id === 'claude_max_1m'
              ? `🏷️ <b>Official Price:</b> <s>$100 / month</s>\n`
              : '';
        return (
          `${icon} <b>${escapeHtml(p.name)}</b>\n` +
          `<blockquote>` +
          officialTag +
          `📌 <b>Minimum Order:</b> ${p.min_qty} ${minUnit}\n` +
          `💵 <b>${p.min_qty} – ${stdMax} Accounts:</b> $${escapeHtml(p.standard_price_usdt)} USDT / acc\n` +
          `🔥 <b>${p.bulk_min_qty} – ${upper}:</b> $${escapeHtml(p.bulk_price_usdt)} USDT / acc` +
          `</blockquote>`
        );
      })
      .join('\n\n');

    const html =
      `🖤 <b>BLACK MARKET — OFFICIAL STORE</b>\n` +
      `──────────────────────\n` +
      `${cards}\n\n` +
      `<blockquote>⚡ <b>24/7 Instant Automated Delivery</b>\n` +
      `💳 <b>Auto-Pay:</b> Binance Pay, Bybit UID &amp; All-Network USDT</blockquote>\n\n` +
      `👇 <b>Tap below to order instantly via our automated store bot:</b>`;

    const rows = [];
    if (botUsername) {
      rows.push([Markup.button.url('🛒 Order Now — Black Market Bot', `https://t.me/${botUsername}`)]);
    }
    const socialRow = [];
    if (s.channel_invite_url && s.channel_invite_url.startsWith('https://')) {
      socialRow.push(Markup.button.url('📢 Official Channel', s.channel_invite_url));
    }
    if (s.group_invite_url && s.group_invite_url.startsWith('https://')) {
      socialRow.push(Markup.button.url('💬 Official Group', s.group_invite_url));
    }
    if (socialRow.length > 0) rows.push(socialRow);

    return {
      html,
      keyboard: rows.length > 0 ? Markup.inlineKeyboard(rows) : {},
    };
  }

  function renderCommunityMenu() {
    const s = db.getAllSettings();
    const chanId = s.linked_channel_id;
    const grpId = s.linked_group_id;
    const autoFeed = s.auto_post_sales_group !== 'false';

    const chanStatus = chanId
      ? `🟢 Linked: <b>${escapeHtml(s.linked_channel_title || 'Channel')}</b> (<code>${escapeHtml(chanId)}</code>)`
      : `🟡 Pending Chat ID <i>(Forward any 1 post from your Channel to this bot to link instantly!)</i>`;

    const grpStatus = grpId
      ? `🟢 Linked: <b>${escapeHtml(s.linked_group_title || 'Group')}</b> (<code>${escapeHtml(grpId)}</code>)`
      : `🟡 Pending Chat ID <i>(Send any 1 message inside your Group so the bot detects its ID!)</i>`;

    const html =
      `📣 <b>CHANNEL &amp; GROUP MANAGEMENT</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📢 <b>Channel Link:</b> ${escapeHtml(s.channel_invite_url || 'Not set')}\n` +
      `• Status: ${chanStatus}\n\n` +
      `💬 <b>Group Link:</b> ${escapeHtml(s.group_invite_url || 'Not set')}\n` +
      `• Status: ${grpStatus}\n\n` +
      `🔔 <b>Auto-Post Real Verified Orders to Group:</b> <b>${autoFeed ? '🟢 ON' : '⚪ OFF'}</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `<i>Tip: Posting from below creates a brand-new clean package post with zero "edited" mark!</i>`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('📢 Post Packages to Channel', 'admin:post_channel'),
        Markup.button.callback('💬 Post Packages to Group', 'admin:post_group'),
      ],
      [
        Markup.button.callback('🧪 Demo Order Card (My Chat)', 'admin:demo_purchase_dm'),
        Markup.button.callback('🧪 Test Card in Group', 'admin:demo_purchase_group'),
      ],
      [
        Markup.button.callback(
          `🔔 Real Sale Feed in Group: ${autoFeed ? 'ON' : 'OFF'}`,
          'admin:toggle_group_feed'
        ),
      ],
      [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
    ]);

    return { html, keyboard };
  }

  bot.action('admin:community_menu', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderCommunityMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:toggle_group_feed', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const curr = db.getSetting('auto_post_sales_group', 'true') !== 'false';
    db.setSetting('auto_post_sales_group', curr ? 'false' : 'true');
    await ctx.answerCbQuery(`Real Sale Feed: ${!curr ? 'ON' : 'OFF'}`);
    const { html, keyboard } = renderCommunityMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:post_channel', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const chanId = db.getSetting('linked_channel_id', '');
    if (!chanId) {
      await ctx.answerCbQuery('Forward 1 post from your Channel here first!', { show_alert: true });
      return;
    }
    try {
      const promo = buildOfficialChannelPromoPost(ctx.botInfo?.username || '');
      await ctx.telegram.sendMessage(chanId, promo.html, {
        parse_mode: 'HTML',
        ...promo.keyboard,
      });
      await ctx.answerCbQuery('Posted to Channel!');
      await ctx.reply('✅ Official Black Market packages card posted to your Channel!');
    } catch (err) {
      await ctx.answerCbQuery('Failed to post', { show_alert: true });
      await ctx.reply(
        `❌ Could not post to Channel: <code>${escapeHtml(err.message)}</code>\nMake sure the bot is an Admin in the Channel with "Post Messages" permission.`,
        { parse_mode: 'HTML' }
      );
    }
  });

  bot.action('admin:post_group', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const grpId = db.getSetting('linked_group_id', '');
    if (!grpId) {
      await ctx.answerCbQuery('Send 1 message in your Group first so bot detects ID!', {
        show_alert: true,
      });
      return;
    }
    try {
      const promo = buildOfficialChannelPromoPost(ctx.botInfo?.username || '');
      await ctx.telegram.sendMessage(grpId, promo.html, {
        parse_mode: 'HTML',
        ...promo.keyboard,
      });
      await ctx.answerCbQuery('Posted to Group!');
      await ctx.reply('✅ Official Black Market packages card posted to your Group!');
    } catch (err) {
      await ctx.answerCbQuery('Failed to post', { show_alert: true });
      await ctx.reply(
        `❌ Could not post to Group: <code>${escapeHtml(err.message)}</code>`,
        { parse_mode: 'HTML' }
      );
    }
  });

  bot.action('admin:demo_purchase_dm', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery('Generated random demo!');
    const s = db.getAllSettings();
    const demoCard = buildRandomDemoPurchaseCard({
      products: db.getProducts(true),
      realCompletedCount: db.getCompletedOrderCount(),
      botUsername: ctx.botInfo?.username || '',
      channelInviteUrl: s.channel_invite_url || '',
    });

    await ctx.reply(demoCard.html, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🎲 Randomize Another Plan', 'admin:demo_purchase_dm')],
        [
          Markup.button.callback('🧪 Send Test Card to Group', 'admin:demo_purchase_group'),
          Markup.button.callback('🔙 Admin Panel', 'admin:home'),
        ],
      ]),
    });
  });

  bot.action('admin:demo_purchase_group', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const s = db.getAllSettings();
    const grpId = s.linked_group_id || '';
    if (!grpId) {
      await ctx.answerCbQuery('Send 1 message in your Group first so bot detects Group ID!', {
        show_alert: true,
      });
      return;
    }
    try {
      const demoCard = buildRandomDemoPurchaseCard({
        products: db.getProducts(true),
        realCompletedCount: db.getCompletedOrderCount(),
        botUsername: ctx.botInfo?.username || '',
        channelInviteUrl: s.channel_invite_url || '',
      });
      await ctx.telegram.sendMessage(grpId, demoCard.html, {
        parse_mode: 'HTML',
        ...demoCard.keyboard,
      });
      await ctx.answerCbQuery('Sent test card to Group!');
      await ctx.reply('✅ Test purchase card sent to your Group!', {
        parse_mode: 'HTML',
      });
    } catch (err) {
      await ctx.answerCbQuery('Failed to send to Group', { show_alert: true });
      await ctx.reply(
        `❌ Could not post to Group: <code>${escapeHtml(err.message)}</code>`,
        { parse_mode: 'HTML' }
      );
    }
  });

  // ---- BROADCAST ----
  bot.action('admin:broadcast', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const activeUsers = db.getAllActiveUserIds();
    sessions.set(ctx.from.id, { step: 'ADMIN_BROADCAST_COMPOSE' });

    await safeReplyOrEdit(
      ctx,
      `📢 <b>BROADCAST MESSAGE TO ALL USERS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `👥 <b>Active Recipients:</b> <b>${activeUsers.length} User(s)</b>\n\n` +
        `Send the message you want to broadcast now (Text, Photo, Video, or File with Caption).`,
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:home')]])
    );
  });

  bot.action('admin:broadcast_send', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const session = sessions.get(ctx.from.id);
    if (!session || session.step !== 'ADMIN_BROADCAST_CONFIRM') {
      await ctx.answerCbQuery('Broadcast session expired.', { show_alert: true });
      return;
    }

    await ctx.answerCbQuery('Starting broadcast...');
    sessions.delete(ctx.from.id);

    const userIds = db.getAllActiveUserIds();
    if (userIds.length === 0) {
      return safeReplyOrEdit(
        ctx,
        '⚠️ No active users in database to broadcast to.',
        Markup.inlineKeyboard([[Markup.button.callback('🔙 Admin Dashboard', 'admin:home')]])
      );
    }

    const statusMsg = await ctx.reply(
      `🚀 <b>Broadcasting to ${userIds.length} user(s)...</b>\n⏳ Progress: 0 / ${userIds.length}`,
      { parse_mode: 'HTML' }
    );

    const result = await executeBroadcast({
      telegram: ctx.telegram,
      sourceChatId: session.sourceChatId,
      sourceMessageId: session.sourceMessageId,
      userIds,
      onProgress: async (p) => {
        await ctx.telegram.editMessageText(
          ctx.chat.id,
          statusMsg.message_id,
          undefined,
          `🚀 <b>Broadcasting in progress...</b>\n` +
            `⏳ Processed: <b>${p.processed} / ${p.total}</b>\n` +
            `✅ Delivered: ${p.sent} | 🚫 Blocked: ${p.blocked} | ⚠️ Failed: ${p.failed}`,
          { parse_mode: 'HTML' }
        );
      },
    });

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      undefined,
      `✅ <b>BROADCAST COMPLETED!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━━\n` +
        `👥 <b>Total Targeted:</b> ${result.total}\n` +
        `✅ <b>Delivered:</b> <b>${result.sent}</b>\n` +
        `🚫 <b>Blocked / Inactive:</b> ${result.blocked}\n` +
        `⚠️ <b>Errors:</b> ${result.failed}`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Admin Dashboard', 'admin:home')]]),
      }
    );
  });

  // ---- MULTI-PRODUCT PRICING & STORE MENU ----
  function renderPricingAdminMenu() {
    const s = db.getAllSettings();
    const products = db.getProducts(false);
    const active = s.store_active !== 'false';

    const prodBlocks = products
      .map((p) => {
        const stdMax = Math.max(p.min_qty, p.bulk_min_qty - 1);
        return (
          `📦 <b>${escapeHtml(p.name)}</b>\n` +
          `• Min Order: <b>${p.min_qty}</b>\n` +
          `• Standard (${p.min_qty}–${stdMax}): <b>$${escapeHtml(p.standard_price_usdt)} USDT</b>\n` +
          `• Bulk (${p.bulk_min_qty}–${formatQtyUpper(p.max_qty)}): <b>$${escapeHtml(p.bulk_price_usdt)} USDT</b>`
        );
      })
      .join('\n\n');

    const html =
      `💲 <b>PACKAGES &amp; STORE CONFIGURATION</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `${prodBlocks}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `💬 <b>Support Username:</b> @${escapeHtml((s.support_username || '').replace(/^@+/, ''))}\n` +
      `🏪 <b>Store Checkout:</b> ${active ? '🟢 Active' : '🔴 Paused'}`;

    const prodRows = [];
    for (const p of products) {
      prodRows.push([
        Markup.button.callback(`💵 ${p.short_name} Std Price`, `admin:pset:${p.id}:std_price`),
        Markup.button.callback(`🔥 ${p.short_name} Bulk Price`, `admin:pset:${p.id}:bulk_price`),
      ]);
      prodRows.push([
        Markup.button.callback(`🔢 ${p.short_name} Min/Bulk Qty`, `admin:pset:${p.id}:ranges`),
        Markup.button.callback(`📝 ${p.short_name} Description`, `admin:pset:${p.id}:desc`),
      ]);
    }

    const keyboard = Markup.inlineKeyboard([
      ...prodRows,
      [Markup.button.callback('💬 Edit Support @Username', 'admin:set:support')],
      [
        Markup.button.callback(
          active ? '⏸️ Pause Store Checkout' : '▶️ Resume Store Checkout',
          'admin:toggle_store'
        ),
      ],
      [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
    ]);

    return { html, keyboard };
  }

  bot.action('admin:pricing_menu', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderPricingAdminMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:toggle_store', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const curr = db.getSetting('store_active', 'true') !== 'false';
    db.setSetting('store_active', curr ? 'false' : 'true');
    await ctx.answerCbQuery(curr ? 'Store Paused' : 'Store Activated');
    const { html, keyboard } = renderPricingAdminMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action(/^admin:pset:([a-z0-9_]+):([a-z_]+)$/, async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const productId = ctx.match[1];
    const field = ctx.match[2];
    const product = db.getProduct(productId);
    if (!product) {
      await ctx.answerCbQuery('Product not found', { show_alert: true });
      return;
    }
    await ctx.answerCbQuery();

    const promptMap = {
      std_price: `💵 Enter new <b>Standard Price (USDT)</b> for <b>${escapeHtml(product.name)}</b> (current: $${escapeHtml(product.standard_price_usdt)}):`,
      bulk_price: `🔥 Enter new <b>Bulk Price (USDT)</b> for <b>${escapeHtml(product.name)}</b> (current: $${escapeHtml(product.bulk_price_usdt)}):`,
      ranges:
        `🔢 Enter <b>Min Order Qty</b> and <b>Bulk Start Qty</b> separated by a space for <b>${escapeHtml(product.name)}</b>\n` +
        `(e.g. <code>5 11</code> means 5–10 is Standard, 11–Unlimited is Bulk):`,
      desc: `📝 Enter new <b>Description</b> for <b>${escapeHtml(product.name)}</b>:`,
    };
    if (!promptMap[field]) return;

    sessions.set(ctx.from.id, { step: 'ADMIN_EDIT_PRODUCT', productId: product.id, field });
    await safeReplyOrEdit(
      ctx,
      promptMap[field],
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:pricing_menu')]])
    );
  });

  bot.action(/^admin:set:([a-z_]+)$/, async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const field = ctx.match[1];

    const prompts = {
      support:
        '💬 Enter your <b>Support Telegram Username</b> without @ (e.g. <code>BlackMarketSupport</code>):',
      pay_id: '🟡 Enter your <b>Binance Pay ID / Binance UID</b> (e.g. <code>1278406017</code>):',
      bybit_uid: '🟠 Enter your <b>Bybit UID</b> (e.g. <code>241960310</code>):',
      pay_name: '🏷️ Enter your <b>Merchant Display Name</b>:',
      binance_keys:
        '🔑 <b>Set Read-Only Binance API Key &amp; Secret</b>\n\n' +
        'Send your <b>Binance API Key</b> and <b>API Secret</b> separated by a space or newline:\n' +
        '<code>YOUR_API_KEY YOUR_API_SECRET</code>\n\n' +
        '🔒 <i>Your message is automatically deleted from chat immediately after saving!</i>',
      bybit_keys:
        '🔑 <b>Set Read-Only Bybit API Key &amp; Secret</b>\n\n' +
        'Send your <b>Bybit API Key</b> and <b>API Secret</b> separated by a space or newline:\n' +
        '<code>YOUR_API_KEY YOUR_API_SECRET</code>\n\n' +
        '🔒 <i>Your message is automatically deleted from chat immediately after saving!</i>',
    };
    if (!prompts[field]) return;

    sessions.set(ctx.from.id, { step: 'ADMIN_EDIT_SETTING', field });
    const backTarget = ['pay_id', 'bybit_uid', 'pay_name', 'binance_keys', 'bybit_keys'].includes(
      field
    )
      ? 'admin:security_menu'
      : 'admin:pricing_menu';

    await safeReplyOrEdit(
      ctx,
      prompts[field],
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', backTarget)]])
    );
  });

  // ---- BINANCE + BYBIT & SECURITY MENU ----
  function renderSecurityMenu() {
    const s = db.getAllSettings();
    const strictNote = s.strict_note_match === 'true';
    const onchain = s.enable_onchain_deposit === 'true';
    const payId = s.binance_pay_id || config.binance?.payId || 'Not Set';
    const bybitUid = s.bybit_uid || config.bybit?.uid || 'Not Set';
    const payName = s.binance_pay_name || config.binance?.payName || 'Black Market';
    const hasBinance = hasBinanceApiConfigured(s);
    const hasBybit = hasBybitApiConfigured(s);

    const html =
      `🏦 <b>BINANCE + BYBIT PAY &amp; SECURITY SETTINGS</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━━\n` +
      `• <b>Binance Pay ID:</b> <code>${escapeHtml(payId)}</code>\n` +
      `• <b>Binance API (ID Pay + Non-BSC USDT):</b> ${hasBinance ? '🟢 Configured & Ready' : '🔴 Not set yet'}\n` +
      `• <b>Bybit UID:</b> <code>${escapeHtml(bybitUid)}</code>\n` +
      `• <b>Bybit API (UID Pay + USDT BSC):</b> ${hasBybit ? '🟢 Configured & Ready' : '🔴 Not set yet'}\n` +
      `• <b>Merchant Name:</b> ${escapeHtml(payName)}\n` +
      `• <b>Strict Order Note Check:</b> <b>${strictNote ? '🟢 ON' : '⚪ OFF (Cross-Order Protected)'}</b>\n` +
      `• <b>All-Network USDT Deposits:</b> <b>${onchain ? '🟢 ON' : '⚪ OFF'}</b>`;

    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('🟡 Set Binance Pay ID', 'admin:set:pay_id'),
        Markup.button.callback('🟠 Set Bybit UID', 'admin:set:bybit_uid'),
      ],
      [
        Markup.button.callback('🔑 Set Binance API Keys', 'admin:set:binance_keys'),
        Markup.button.callback('🔑 Set Bybit API Keys', 'admin:set:bybit_keys'),
      ],
      [
        Markup.button.callback('🏷️ Set Merchant Name', 'admin:set:pay_name'),
        Markup.button.callback(
          `📝 Strict Note: ${strictNote ? 'ON' : 'OFF'}`,
          'admin:toggle_strict_note'
        ),
      ],
      [
        Markup.button.callback(
          `⛓️ USDT Networks: ${onchain ? 'ON' : 'OFF'}`,
          'admin:toggle_onchain'
        ),
        Markup.button.callback('🔌 Test Both APIs', 'admin:test_binance'),
      ],
      [
        Markup.button.callback('🚩 Security Audit Logs', 'admin:sec_logs'),
        Markup.button.callback('🔙 Admin Dashboard', 'admin:home'),
      ],
    ]);

    return { html, keyboard };
  }

  bot.action('admin:security_menu', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.delete(ctx.from.id);
    const { html, keyboard } = renderSecurityMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:toggle_strict_note', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const curr = db.getSetting('strict_note_match', 'false') === 'true';
    db.setSetting('strict_note_match', curr ? 'false' : 'true');
    await ctx.answerCbQuery(`Strict Note: ${!curr ? 'ON' : 'OFF'}`);
    const { html, keyboard } = renderSecurityMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:toggle_onchain', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const curr = db.getSetting('enable_onchain_deposit', 'true') === 'true';
    db.setSetting('enable_onchain_deposit', curr ? 'false' : 'true');
    await ctx.answerCbQuery(`USDT Networks: ${!curr ? 'ON' : 'OFF'}`);
    const { html, keyboard } = renderSecurityMenu();
    await safeReplyOrEdit(ctx, html, keyboard);
  });

  bot.action('admin:test_binance', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery('Testing Binance & Bybit APIs...');

    try {
      const diag = await binancePay.testConnection();
      const binLine = diag.binance
        ? diag.binance.ok
          ? `🟢 <b>Binance API:</b> OK (${diag.binance.latencyMs} ms • Pay History + Non-BSC USDT Nets)`
          : `🔴 <b>Binance API:</b> <code>${escapeHtml(diag.binance.error)}</code>`
        : `🟢 <b>API Status:</b> OK (${diag.latencyMs} ms)`;
      const bybLine = diag.bybit
        ? diag.bybit.ok
          ? `🟢 <b>Bybit API:</b> OK (${diag.bybit.latencyMs} ms • UID + BSC: <code>${escapeHtml(diag.bybit.bscAddress || '')}</code>)`
          : `🔴 <b>Bybit API:</b> <code>${escapeHtml(diag.bybit.error)}</code>`
        : '';

      await safeReplyOrEdit(
        ctx,
        `✅ <b>PAYMENT GATEWAY DIAGNOSTICS</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━━\n` +
          `${binLine}\n` +
          (bybLine ? `${bybLine}\n` : '') +
          `🌐 <b>Combined USDT Networks:</b> <b>${diag.usdtNetworkCount || 0} Networks Live</b> (BSC via Bybit, others via Binance)\n` +
          `⚡ <b>Total Check Time:</b> ${diag.latencyMs} ms\n` +
          `🕒 <b>Server Clock Drift Offset:</b> ${diag.clockOffsetMs} ms (Auto-Synced)`,
        Markup.inlineKeyboard([
          [Markup.button.callback('🏦 Security Menu', 'admin:security_menu')],
          [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
        ])
      );
    } catch (err) {
      await safeReplyOrEdit(
        ctx,
        `❌ <b>PAYMENT API TEST FAILED</b>\n\n<b>Error:</b> <code>${escapeHtml(err.message)}</code>`,
        Markup.inlineKeyboard([
          [Markup.button.callback('🔁 Retry Test', 'admin:test_binance')],
          [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
        ])
      );
    }
  });

  bot.action('admin:sec_logs', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const logs = db.getRecentSecurityLogs(12);

    const body =
      logs.length === 0
        ? `<i>No suspicious or failed verification attempts logged yet.</i>`
        : logs
            .map(
              (l) =>
                `• <b>[${escapeHtml(l.event_type)}]</b> User <code>${l.telegram_id}</code>` +
                (l.order_code ? ` (${escapeHtml(l.order_code)})` : '') +
                `\n  Input: <code>${escapeHtml(l.submitted_input || 'N/A')}</code>`
            )
            .join('\n');

    await safeReplyOrEdit(
      ctx,
      `🚩 <b>RECENT SECURITY &amp; AUDIT LOGS</b>\n━━━━━━━━━━━━━━━━━━━━━━\n${body}`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Refresh Logs', 'admin:sec_logs')],
        [Markup.button.callback('🔙 Security Menu', 'admin:security_menu')],
      ])
    );
  });

  // ---- RECENT ORDERS & FULFILLMENT ----
  bot.action('admin:orders', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    const orders = db.getRecentOrders(12);

    const lines =
      orders.length === 0
        ? '<i>No orders created yet.</i>'
        : orders
            .map(
              (o) =>
                `• <code>${escapeHtml(o.order_code)}</code> | <b>${escapeHtml(o.status)}</b> | ${o.quantity}x ${escapeHtml(o.product_id)} ($${escapeHtml(o.total_usdt)}) | <code>${o.telegram_id}</code>`
            )
            .join('\n');

    const awaitingButtons = orders
      .filter((o) => ['CREDITED_TO_BALANCE', 'PAID_AWAITING_STOCK'].includes(o.status))
      .map((o) => [
        Markup.button.callback(
          `⚡ Deliver ${o.order_code} (${o.shortfall_qty || o.quantity}x) & Deduct Bal`,
          `admin:fulfill:${o.order_code}`
        ),
      ]);

    await safeReplyOrEdit(
      ctx,
      `🧾 <b>RECENT STORE ORDERS</b>\n━━━━━━━━━━━━━━━━━━━━━━\n${lines}`,
      Markup.inlineKeyboard([
        ...awaitingButtons,
        [Markup.button.callback('🔍 Lookup Specific Order / TxID', 'admin:lookup')],
        [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
      ])
    );
  });

  bot.action(/^admin:fulfill:(BM-[A-Z0-9]+)$/, async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    const orderCode = ctx.match[1];
    try {
      const res = db.fulfillAwaitingOrderFromStock(orderCode);
      const supportUser = db.getSetting('support_username', config.supportUsername);

      await sendDeliveredAccountsToChat({
        telegram: ctx.telegram,
        chatId: res.order.telegram_id,
        order: res.order,
        credentials: res.allCredentials,
        supportUsername: supportUser,
        sendTxtDocument: res.allCredentials.length >= 3,
      });

      const grpId = db.getSetting('linked_group_id', '');
      const autoFeed = db.getSetting('auto_post_sales_group', 'true') !== 'false';
      if (grpId && autoFeed && res.order.status === 'COMPLETED') {
        await postLiveSaleToGroup({
          telegram: ctx.telegram,
          groupChatId: grpId,
          botUsername: ctx.botInfo?.username || '',
          channelInviteUrl: db.getSetting('channel_invite_url', ''),
          order: res.order,
          totalPurchases: db.getCompletedOrderCount(),
          buyerFirstName: null,
          buyerUsername: res.order.username || null,
        });
      }

      await ctx.answerCbQuery('Order fulfilled & delivered!');
      await ctx.reply(
        `✅ Order <code>${escapeHtml(orderCode)}</code> fulfilled and delivered to buyer <code>${res.order.telegram_id}</code>!`,
        { parse_mode: 'HTML' }
      );
    } catch (err) {
      await ctx.answerCbQuery('Cannot fulfill yet', { show_alert: true });
      await ctx.reply(`⚠️ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  });

  bot.action('admin:lookup', async (ctx) => {
    if (!ensureAdmin(ctx)) return;
    await ctx.answerCbQuery();
    sessions.set(ctx.from.id, { step: 'ADMIN_LOOKUP_QUERY' });

    await safeReplyOrEdit(
      ctx,
      `🔍 <b>FORENSIC ORDER / PAYMENT LOOKUP</b>\n\n` +
        `Paste an <b>Order Code</b> (e.g. <code>BM-8K4M2P</code>) OR a <b>Binance Pay Order ID / Bybit Transfer ID / USDT TxHash</b> to inspect:`,
      Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'admin:home')]])
    );
  });

  return {
    async handleAdminSessionMessage(ctx, session) {
      if (!ensureAdmin(ctx)) return false;

      if (session.step === 'ADMIN_BROADCAST_COMPOSE') {
        const activeCount = db.getAllActiveUserIds().length;
        sessions.set(ctx.from.id, {
          step: 'ADMIN_BROADCAST_CONFIRM',
          sourceChatId: ctx.chat.id,
          sourceMessageId: ctx.message.message_id,
        });

        await ctx.reply('👁️ <b>BROADCAST PREVIEW:</b>', { parse_mode: 'HTML' });
        await ctx.telegram.copyMessage(ctx.chat.id, ctx.chat.id, ctx.message.message_id);

        await ctx.reply(
          `📢 Ready to send the message above to <b>${activeCount}</b> active user(s)?`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [Markup.button.callback(`🚀 Confirm & Send (${activeCount} Users)`, 'admin:broadcast_send')],
              [Markup.button.callback('❌ Cancel Broadcast', 'admin:home')],
            ]),
          }
        );
        return true;
      }

      if (session.step === 'ADMIN_ADDING_STOCK') {
        const product = db.getProduct(session.productId);
        if (!product) {
          sessions.delete(ctx.from.id);
          await ctx.reply('❌ Package not found.');
          return true;
        }

        let rawContent = '';
        if (ctx.message.document) {
          const doc = ctx.message.document;
          if (doc.file_size > 2 * 1024 * 1024) {
            await ctx.reply('❌ File too large (max 2MB).');
            return true;
          }
          const fileLink = await ctx.telegram.getFileLink(doc.file_id);
          const resp = await fetch(fileLink.href, { signal: AbortSignal.timeout(15000) });
          rawContent = await resp.text();
        } else if (ctx.message.text) {
          rawContent = ctx.message.text;
        } else {
          await ctx.reply('❌ Please paste text lines or upload a .txt file.');
          return true;
        }

        const lines = rawContent.split(/\r?\n/);
        const result = db.addStockBulk(product.id, lines, ctx.from.id);
        sessions.delete(ctx.from.id);

        await ctx.reply(
          `✅ <b>STOCK UPDATED — ${escapeHtml(product.name)}</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `📥 <b>New Accounts Added:</b> <b>${result.added}</b>\n` +
            `♻️ <b>Duplicates Skipped:</b> ${result.duplicates}\n` +
            `🟢 <b>Total Available (${escapeHtml(product.short_name)}):</b> <b>${result.availableNow}</b>`,
          {
            parse_mode: 'HTML',
            ...Markup.inlineKeyboard([
              [
                Markup.button.callback(`📥 Add More ${product.short_name}`, `admin:stock_add:${product.id}`),
                Markup.button.callback('📋 View All Stock', 'admin:stock_list'),
              ],
              [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
            ]),
          }
        );
        return true;
      }

      const text = (ctx.message.text || '').trim();
      if (!text) return false;

      if (session.step === 'ADMIN_EDIT_PRODUCT') {
        const { productId, field } = session;
        try {
          if (field === 'std_price') {
            const e8 = parseUsdtToE8(text);
            if (e8 <= 0n) throw new Error('Price must be > 0.');
            db.updateProduct(productId, { standard_price_usdt: formatE8ToUsdt(e8, 2) });
          } else if (field === 'bulk_price') {
            const e8 = parseUsdtToE8(text);
            if (e8 <= 0n) throw new Error('Price must be > 0.');
            db.updateProduct(productId, { bulk_price_usdt: formatE8ToUsdt(e8, 2) });
          } else if (field === 'ranges') {
            const parts = text.split(/[\s,\-]+/);
            const minQty = Number(parts[0]);
            const bulkMinQty = Number(parts[1]);
            const rawMax = (parts[2] || 'unlimited').toLowerCase();
            const maxQty =
              rawMax === 'unlimited' || rawMax === 'inf' || rawMax === '+'
                ? UNLIMITED_QTY
                : Number(rawMax);
            if (
              !Number.isInteger(minQty) ||
              minQty < 1 ||
              !Number.isInteger(bulkMinQty) ||
              bulkMinQty <= minQty ||
              !Number.isInteger(maxQty) ||
              maxQty < bulkMinQty
            ) {
              throw new Error('Enter MinQty and BulkStartQty separated by space, e.g. "5 11"');
            }
            db.updateProduct(productId, {
              min_qty: minQty,
              bulk_min_qty: bulkMinQty,
              max_qty: maxQty,
            });
          } else if (field === 'desc') {
            db.updateProduct(productId, { description: text.slice(0, 2000) });
          }
        } catch (err) {
          await ctx.reply(`❌ ${escapeHtml(err.message)} Please try again:`, { parse_mode: 'HTML' });
          return true;
        }

        sessions.delete(ctx.from.id);
        const view = renderPricingAdminMenu();
        await ctx.reply(`✅ Package updated!\n\n${view.html}`, {
          parse_mode: 'HTML',
          ...view.keyboard,
        });
        return true;
      }

      if (session.step === 'ADMIN_EDIT_SETTING') {
        const field = session.field;
        try {
          if (field === 'support') {
            const clean = text.replace(/^@+/, '').replace(/^https?:\/\/t\.me\//i, '').trim();
            db.setSetting('support_username', clean);
          } else if (field === 'pay_id') {
            db.setSetting('binance_pay_id', text.replace(/\s+/g, ''));
          } else if (field === 'bybit_uid') {
            db.setSetting('bybit_uid', text.replace(/\s+/g, ''));
          } else if (field === 'pay_name') {
            db.setSetting('binance_pay_name', text.slice(0, 80));
          } else if (field === 'binance_keys') {
            try {
              await ctx.deleteMessage();
            } catch (_) {}
            const tokens = text.split(/\s+/).filter(Boolean);
            if (tokens.length !== 2 || tokens[0].length < 16 || tokens[1].length < 16) {
              throw new Error('Send exact Binance API_KEY and API_SECRET separated by a space.');
            }
            db.setSetting('binance_api_key', tokens[0]);
            db.setSetting('binance_api_secret', tokens[1]);
          } else if (field === 'bybit_keys') {
            try {
              await ctx.deleteMessage();
            } catch (_) {}
            const tokens = text.split(/\s+/).filter(Boolean);
            if (tokens.length !== 2 || tokens[0].length < 12 || tokens[1].length < 16) {
              throw new Error('Send exact Bybit API_KEY and API_SECRET separated by a space.');
            }
            db.setSetting('bybit_api_key', tokens[0]);
            db.setSetting('bybit_api_secret', tokens[1]);
          }
        } catch (err) {
          await ctx.reply(`❌ ${escapeHtml(err.message)} Please try again:`, { parse_mode: 'HTML' });
          return true;
        }

        sessions.delete(ctx.from.id);
        const isSecField = ['pay_id', 'bybit_uid', 'pay_name', 'binance_keys', 'bybit_keys'].includes(
          field
        );
        const view = isSecField ? renderSecurityMenu() : renderPricingAdminMenu();
        await ctx.reply(`✅ Setting updated!\n\n${view.html}`, {
          parse_mode: 'HTML',
          ...view.keyboard,
        });
        return true;
      }

      if (session.step === 'ADMIN_LOOKUP_QUERY') {
        sessions.delete(ctx.from.id);
        const query = text.replace(/\s+/g, '').toUpperCase();
        const payment = db.getVerifiedPaymentByAnyId(query);
        const order = db.getOrderByCode(payment ? payment.order_code : query);

        if (!order && !payment) {
          await ctx.reply(
            `❌ No order or verified payment found matching <code>${escapeHtml(text)}</code>.`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([
                [Markup.button.callback('🔍 Search Again', 'admin:lookup')],
                [Markup.button.callback('🔙 Admin Dashboard', 'admin:home')],
              ]),
            }
          );
          return true;
        }

        let html = `🔍 <b>LOOKUP RESULT</b>\n━━━━━━━━━━━━━━━━━━━━━━\n`;
        if (order) {
          html +=
            `🧾 <b>Order Code:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
            `📌 <b>Status:</b> <b>${escapeHtml(order.status)}</b>\n` +
            `📦 <b>Package:</b> ${escapeHtml(order.product_name)}\n` +
            `👤 <b>Buyer ID:</b> <code>${order.telegram_id}</code> (${order.username ? '@' + escapeHtml(order.username) : 'no username'})\n` +
            `🔢 <b>Quantity:</b> ${order.quantity} Accounts ($${escapeHtml(order.total_usdt)} USDT)\n` +
            `🕒 <b>Created:</b> ${formatTimestampUtc(order.created_at_ms)}\n`;
        }
        if (payment) {
          html +=
            `━━━━━━━━━━━━━━━━━━━━━━\n` +
            `✅ <b>VERIFIED PAYMENT LEDGER</b>\n` +
            `• <b>Source:</b> ${escapeHtml(payment.source)}\n` +
            `• <b>Order ID:</b> <code>${escapeHtml(payment.binance_order_id)}</code>\n` +
            `• <b>Tx ID:</b> <code>${escapeHtml(payment.binance_transaction_id)}</code>\n` +
            `• <b>Paid Amount:</b> <b>${escapeHtml(payment.amount_usdt)} ${escapeHtml(payment.currency)}</b>\n` +
            `• <b>Payer:</b> ${escapeHtml(payment.payer_name || 'N/A')}\n` +
            `• <b>Tx Time:</b> ${formatTimestampUtc(payment.transaction_time_ms)}`;
        }

        const extraRows = [];
        if (order && ['CREDITED_TO_BALANCE', 'PAID_AWAITING_STOCK'].includes(order.status)) {
          extraRows.push([
            Markup.button.callback(
              `⚡ Deliver (${order.shortfall_qty || order.quantity}x) & Deduct Balance`,
              `admin:fulfill:${order.order_code}`
            ),
          ]);
        }
        extraRows.push([Markup.button.callback('🔍 Lookup Another', 'admin:lookup')]);
        extraRows.push([Markup.button.callback('🔙 Admin Dashboard', 'admin:home')]);

        await ctx.reply(html, {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard(extraRows),
        });
        return true;
      }

      return false;
    },
  };
}

module.exports = { registerAdminHandlers };
