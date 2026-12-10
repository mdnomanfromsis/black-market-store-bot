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
  return Markup.keyboard(rows).resize();
}

function maskBuyerDisplay(firstName, username) {
  const raw = String(username || firstName || 'Buyer').replace(/[^A-Za-z0-9_]/g, '');
  if (raw.length <= 2) return `${raw[0] || 'U'}***`;
  return `${raw.slice(0, 2)}***${raw.slice(-1)}`;
}

async function postLiveSaleToGroup({
  telegram,
  groupChatId,
  botUsername,
  channelInviteUrl,
  order,
  paymentSource,
  buyerFirstName,
  buyerUsername,
}) {
  if (!groupChatId) return;
  const maskedBuyer = maskBuyerDisplay(buyerFirstName, buyerUsername);
  const methodDisplay =
    paymentSource === 'WALLET_BALANCE'
      ? 'Account Balance'
      : String(paymentSource || '').startsWith('USDT_')
        ? `USDT (${String(paymentSource).replace('USDT_', '')})`
        : 'Binance Pay';

  const html =
    `🖤 <b>BLACK MARKET — ORDER COMPLETED</b>\n\n` +
    `<blockquote>` +
    `✅ <b>Status:</b> Verified &amp; Processed\n` +
    `📦 <b>Package:</b> <b>${escapeHtml(order.product_name)}</b>\n` +
    `🔢 <b>Quantity:</b> <b>${order.quantity} Accounts</b>\n` +
    `💰 <b>Amount:</b> <b>$${escapeHtml(order.total_usdt)} USDT</b>\n` +
    `💳 <b>Payment:</b> ${escapeHtml(methodDisplay)}\n` +
    `👤 <b>Buyer:</b> <code>${escapeHtml(maskedBuyer)}</code>` +
    `</blockquote>`;

  const btnRow = [];
  if (botUsername) {
    btnRow.push(Markup.button.url('🛒 Order Now', `https://t.me/${botUsername}`));
  }
  if (channelInviteUrl && channelInviteUrl.startsWith('https://')) {
    btnRow.push(Markup.button.url('📢 Official Channel', channelInviteUrl));
  }

  try {
    await telegram.sendMessage(groupChatId, html, {
      parse_mode: 'HTML',
      ...(btnRow.length > 0 ? Markup.inlineKeyboard([btnRow]) : {}),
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
  postLiveSaleToGroup,
  notifyAllAdmins,
};
