const { Markup } = require('telegraf');
const { escapeHtml, formatTimestampUtc } = require('./formatters');

function cleanSupportUsername(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/^https?:\/\/t\.me\//i, '');
  if (!s || s.toLowerCase() === 'yoursupportusername') return '';
  return s;
}

function copyTextButton(label, valueToCopy) {
  return {
    text: String(label),
    copy_text: { text: String(valueToCopy).slice(0, 256) },
  };
}

function getSupportInlineButton(rawSupportUsername, label = '💬 Customer Support') {
  const clean = cleanSupportUsername(rawSupportUsername);
  if (clean && /^[A-Za-z0-9_]{4,32}$/.test(clean)) {
    return Markup.button.url(label, `https://t.me/${clean}`);
  }
  return Markup.button.callback(label, 'menu:support');
}

function buildMainReplyKeyboard(isAdminUser = false) {
  const rows = [
    ['🛒 Products', '💰 My Balance'],
    ['📦 My Orders', '💬 Customer Support'],
  ];
  if (isAdminUser) {
    rows.push(['🛡️ Admin Panel']);
  }
  return Markup.keyboard(rows).resize().persistent();
}

function maskBuyerIdDisplay(telegramId, firstName, username) {
  const idStr = String(telegramId || '').replace(/\D/g, '');
  if (idStr.length >= 5) {
    return `${idStr.slice(0, 3)}***${idStr.slice(-2)}`;
  }
  const raw = String(username || firstName || 'Buyer').replace(/[^A-Za-z0-9_]/g, '');
  if (raw.length <= 2) return `${raw[0] || 'U'}***`;
  return `${raw.slice(0, 2)}***${raw.slice(-1)}`;
}

function getServiceInfoForProduct(productId, productName) {
  const pid = String(productId || '').toLowerCase();
  const pname = String(productName || '');
  if (pid.includes('chatgpt') || pname.toLowerCase().includes('chatgpt')) {
    return { icon: '🤖', serviceName: 'OpenAI ChatGPT' };
  }
  if (pid.includes('claude') || pname.toLowerCase().includes('claude')) {
    return { icon: '🟠', serviceName: 'Anthropic Claude' };
  }
  if (pid.includes('ultra') || pname.toLowerCase().includes('ultra')) {
    return { icon: '💎', serviceName: 'Google Gemini' };
  }
  if (pid.includes('18m') || pname.includes('18')) {
    return { icon: '✨', serviceName: 'Google AI' };
  }
  return { icon: '⚡', serviceName: 'Google AI' };
}

function buildPurchaseNotificationCard({
  productId,
  productName,
  buyerMasked,
  orderCode,
  quantity,
  totalPurchases,
  botUsername,
  channelInviteUrl,
  isDemo = false,
}) {
  const { icon, serviceName } = getServiceInfoForProduct(productId, productName);
  const headerLine = isDemo
    ? `🎉 <b>New Purchase!</b>`
    : `🎉 <b>New Purchase!</b>`;

  const totalLine = isDemo
    ? `📈 <b>Total Purchase!:</b> ${Number(totalPurchases || 0)}`
    : `📈 <b>Total Purchase!:</b> ${Math.max(1, Number(totalPurchases || 1))}`;

  const html =
    `<blockquote>${headerLine}\n\n` +
    `${icon} <b>Service:</b> ${escapeHtml(serviceName)}\n` +
    `👤 <b>By:</b> (<code>${escapeHtml(buyerMasked)}</code>)\n` +
    `🛍️ <b>Plan:</b> ${escapeHtml(productName)}\n` +
    `🏷️ <b>Order No.:</b> <code>${escapeHtml(orderCode)}</code>\n` +
    `   <b>QTY:</b> ${Number(quantity)}\n` +
    `${totalLine}</blockquote>`;

  const btnRow = [];
  if (botUsername) {
    btnRow.push(Markup.button.url('🛒 Order Now', `https://t.me/${botUsername}`));
  }
  if (channelInviteUrl && channelInviteUrl.startsWith('https://')) {
    btnRow.push(Markup.button.url('📢 Official Channel', channelInviteUrl));
  }

  return {
    html,
    keyboard: btnRow.length > 0 ? Markup.inlineKeyboard([btnRow]) : {},
  };
}

function buildRandomDemoPurchaseCard({
  products,
  realCompletedCount = 0,
  botUsername = '',
  channelInviteUrl = '',
}) {
  const activeList = Array.isArray(products) && products.length > 0 ? products : [
    { id: 'pro_12m', name: 'Google AI Pro — 12 Months', min_qty: 5 },
    { id: 'pro_18m', name: 'Google AI Pro — 18 Months', min_qty: 5 },
    { id: 'ultra_1m', name: 'Gemini Ultra — 1 Month', min_qty: 2 },
    { id: 'chatgpt_pro_1m', name: 'ChatGPT Pro — 1 Month', min_qty: 1 },
    { id: 'claude_max_1m', name: 'Claude Max — 1 Month', min_qty: 1 },
  ];
  const picked = activeList[Math.floor(Math.random() * activeList.length)];
  const qtyPool =
    Number(picked.min_qty) <= 1
      ? [1, 2, 3, 5, 10]
      : Number(picked.min_qty) <= 2
        ? [2, 3, 4, 5, 10]
        : [5, 6, 8, 10, 11, 15, 20];
  const qty = qtyPool[Math.floor(Math.random() * qtyPool.length)];

  const randPrefix = String(100 + Math.floor(Math.random() * 899));
  const randSuffix = String(10 + Math.floor(Math.random() * 89));
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let randCode = 'BM-';
  for (let i = 0; i < 8; i++) {
    randCode += chars[Math.floor(Math.random() * chars.length)];
  }

  return buildPurchaseNotificationCard({
    productId: picked.id,
    productName: picked.name,
    buyerMasked: `${randPrefix}***${randSuffix}`,
    orderCode: randCode,
    quantity: qty,
    totalPurchases: realCompletedCount,
    botUsername,
    channelInviteUrl,
    isDemo: true,
  });
}

async function postLiveSaleToGroup({
  telegram,
  groupChatId,
  botUsername,
  channelInviteUrl,
  order,
  totalPurchases,
  buyerFirstName,
  buyerUsername,
}) {
  if (!groupChatId || !order) return;
  const buyerMasked = maskBuyerIdDisplay(order.telegram_id, buyerFirstName, buyerUsername);
  const card = buildPurchaseNotificationCard({
    productId: order.product_id,
    productName: order.product_name,
    buyerMasked,
    orderCode: order.order_code,
    quantity: order.quantity,
    totalPurchases: totalPurchases || 1,
    botUsername,
    channelInviteUrl,
    isDemo: false,
  });

  try {
    await telegram.sendMessage(groupChatId, card.html, {
      parse_mode: 'HTML',
      ...card.keyboard,
    });
  } catch (_) {}
}

function buildDeliveryTxtBuffer(order, credentials) {
  const lines = [
    '====================================================',
    '            BLACK MARKET — OFFICIAL STORE           ',
    '====================================================',
    `Order ID       : ${order.order_code}`,
    `Package        : ${order.product_name}`,
    `Quantity       : ${credentials.length} Account(s)`,
    `Total Paid     : ${order.total_usdt} USDT`,
    `Payment Ref    : ${order.binance_order_id || order.payment_method || 'Verified'}`,
    `Delivered At   : ${formatTimestampUtc(order.completed_at_ms || Date.now())}`,
    '====================================================',
    '               DELIVERED CREDENTIALS                ',
    '====================================================',
    '',
    ...credentials.map((cred, idx) => `${idx + 1}. ${cred}`),
    '',
    '====================================================',
    'Thank you for shopping at Black Market!',
    '====================================================',
  ];

  return {
    buffer: Buffer.from(lines.join('\r\n'), 'utf8'),
    filename: `BlackMarket_${order.order_code}.txt`,
  };
}

async function sendDeliveredAccountsToChat({
  telegram,
  chatId,
  order,
  credentials,
  supportUsername,
  sendTxtDocument = false,
}) {
  const inlinePreviewLimit = 10;
  const shown = credentials.slice(0, inlinePreviewLimit);

  const accountLines = shown
    .map((cred, idx) => `<b>${idx + 1}.</b> <code>${escapeHtml(cred)}</code>`)
    .join('\n');

  const moreNote =
    credentials.length > inlinePreviewLimit
      ? `\n\n📎 <i>Showing first ${inlinePreviewLimit} of ${credentials.length} accounts above. All ${credentials.length} accounts are in the attached .txt file below!</i>`
      : '';

  const html =
    `🎉 <b>PAYMENT VERIFIED — INSTANT DELIVERY!</b>\n\n` +
    `<blockquote>` +
    `🧾 <b>Order ID:</b> <code>${escapeHtml(order.order_code)}</code>\n` +
    `📦 <b>Package:</b> ${escapeHtml(order.product_name)}\n` +
    `🔢 <b>Delivered:</b> <b>${credentials.length} Accounts</b>\n` +
    `💰 <b>Paid Amount:</b> <b>${escapeHtml(order.total_usdt)} USDT</b>` +
    `</blockquote>\n\n` +
    `🔐 <b>Your Account Credentials (tap to copy):</b>\n\n` +
    `${accountLines}${moreNote}\n\n` +
    `<blockquote>💡 <i>You can always re-download your accounts anytime from <b>📦 My Orders</b>.</i></blockquote>`;

  const joinedCreds = credentials.join('\n');
  const topActionRow =
    joinedCreds.length > 0 && joinedCreds.length <= 256
      ? [
          copyTextButton('📋 Copy Credentials', joinedCreds),
          Markup.button.callback('📄 Download .txt', `order:txt:${order.order_code}`),
        ]
      : [Markup.button.callback('📄 Download .txt File', `order:txt:${order.order_code}`)];

  const keyboard = Markup.inlineKeyboard([
    topActionRow,
    [
      Markup.button.callback('🛒 Buy More', 'menu:buy'),
      getSupportInlineButton(supportUsername, '💬 Support'),
    ],
  ]);

  await telegram.sendMessage(chatId, html, {
    parse_mode: 'HTML',
    ...keyboard,
  });

  if (sendTxtDocument || credentials.length >= 5) {
    const { buffer, filename } = buildDeliveryTxtBuffer(order, credentials);
    await telegram.sendDocument(
      chatId,
      { source: buffer, filename },
      {
        caption: `📄 Black Market Credentials — #${order.order_code} (${order.product_name} • ${credentials.length} Accounts)`,
      }
    );
  }
}

async function notifyAllAdmins(telegram, adminIds, htmlText, extra = {}) {
  for (const adminId of adminIds) {
    try {
      await telegram.sendMessage(adminId, htmlText, {
        parse_mode: 'HTML',
        ...extra,
      });
    } catch (_) {}
  }
}

module.exports = {
  cleanSupportUsername,
  copyTextButton,
  getSupportInlineButton,
  buildMainReplyKeyboard,
  buildDeliveryTxtBuffer,
  sendDeliveredAccountsToChat,
  buildPurchaseNotificationCard,
  buildRandomDemoPurchaseCard,
  postLiveSaleToGroup,
  notifyAllAdmins,
};
