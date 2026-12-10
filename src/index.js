const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { Telegraf } = require('telegraf');
const config = require('./config');
const { StoreDatabase } = require('./db/database');
const { HybridPayService } = require('./services/hybridPay');
const { registerUserHandlers } = require('./handlers/userHandlers');
const { registerAdminHandlers } = require('./handlers/adminHandlers');

const telegramHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  timeout: 25_000,
});

function deriveWebhookSecret(botToken, explicitSecret) {
  if (explicitSecret && /^[A-Za-z0-9_-]{16,256}$/.test(explicitSecret)) {
    return explicitSecret;
  }
  return crypto
    .createHmac('sha256', botToken)
    .update('black-market-store-webhook-v1')
    .digest('hex');
}

function createBotApp() {
  if (!config.botToken || config.botToken === 'your_telegram_bot_token_here') {
    console.error('\n❌ ERROR: BOT_TOKEN is missing in your .env file!\n');
    process.exit(1);
  }

  const db = new StoreDatabase(config.dbPath, config);

  for (const dynId of db.getDynamicAdminIds()) {
    config.adminIds.add(Number(dynId));
  }

  // Restore Binance Pay ID if an earlier Bybit-only deploy overwrote binance_pay_id with BYBIT_UID
  if (
    config.binance.payId &&
    (!db.getSetting('binance_pay_id', '') ||
      db.getSetting('binance_pay_id', '') === config.bybit.uid)
  ) {
    db.setSetting('binance_pay_id', config.binance.payId);
  }
  if (config.bybit.uid && !db.getSetting('bybit_uid', '')) {
    db.setSetting('bybit_uid', config.bybit.uid);
  }

  const binancePay = new HybridPayService({
    getBinanceCredentials: () => ({
      payId: db.getSetting('binance_pay_id', config.binance.payId),
      apiKey: config.binance.apiKey || db.getSetting('binance_api_key', ''),
      apiSecret: config.binance.apiSecret || db.getSetting('binance_api_secret', ''),
      baseUrl: config.binance.baseUrl,
      strictNoteMatch: db.getSetting('strict_note_match', 'false') === 'true',
      enableOnchainDepositCheck: db.getSetting('enable_onchain_deposit', 'true') === 'true',
    }),
    getBybitCredentials: () => ({
      uid: db.getSetting('bybit_uid', config.bybit.uid),
      apiKey: config.bybit.apiKey || db.getSetting('bybit_api_key', ''),
      apiSecret: config.bybit.apiSecret || db.getSetting('bybit_api_secret', ''),
      baseUrl: config.bybit.baseUrl,
    }),
  });

  const bot = new Telegraf(config.botToken, {
    telegram: {
      agent: telegramHttpsAgent,
      webhookReply: false,
    },
    handlerTimeout: 60_000,
  });

  const sessions = new Map();

  // Auto-approve join requests for the private Channel / Group (must run before the discovery middleware below)
  bot.on('chat_join_request', async (ctx) => {
    const req = ctx.chatJoinRequest;
    if (!req) return;
    const chat = req.chat;
    try {
      await ctx.telegram.approveChatJoinRequest(chat.id, req.from.id);
      if (chat.type === 'channel' && !db.getSetting('linked_channel_id', '')) {
        db.setSetting('linked_channel_id', String(chat.id));
        db.setSetting('linked_channel_title', String(chat.title || 'Official Channel'));
      } else if (
        (chat.type === 'group' || chat.type === 'supergroup') &&
        !db.getSetting('linked_group_id', '')
      ) {
        db.setSetting('linked_group_id', String(chat.id));
        db.setSetting('linked_group_title', String(chat.title || 'Official Group'));
      }
      console.log(`✅ Approved join request: user ${req.from.id} -> ${chat.title || chat.id}`);
    } catch (err) {
      console.error('[Join Request Approve Failed]:', err.message);
    }
  });

  // Auto-discover Group & Channel numeric Chat IDs (-100...) when added or when posts/messages arrive
  bot.use(async (ctx, next) => {
    const chat = ctx.chat || ctx.myChatMember?.chat || ctx.channelPost?.chat;
    if (chat && chat.type === 'channel') {
      const prevId = db.getSetting('linked_channel_id', '');
      if (prevId !== String(chat.id)) {
        db.setSetting('linked_channel_id', String(chat.id));
        db.setSetting('linked_channel_title', String(chat.title || 'Official Channel'));
      }
      return;
    }

    if (chat && (chat.type === 'group' || chat.type === 'supergroup')) {
      const prevId = db.getSetting('linked_group_id', '');
      if (prevId !== String(chat.id)) {
        db.setSetting('linked_group_id', String(chat.id));
        db.setSetting('linked_group_title', String(chat.title || 'Official Group'));
      }
      return;
    }

    if (!ctx.from || ctx.from.is_bot) return;
    if (ctx.chat && ctx.chat.type !== 'private') return;

    // Allow Admin to link a private Channel in 1 second simply by forwarding any post from that Channel to the bot!
    if (config.isAdmin(ctx.from.id) && ctx.message && !sessions.has(ctx.from.id)) {
      const fwdChat =
        ctx.message.forward_origin?.type === 'channel'
          ? ctx.message.forward_origin.chat
          : ctx.message.forward_from_chat?.type === 'channel'
            ? ctx.message.forward_from_chat
            : null;
      if (fwdChat && fwdChat.id) {
        db.setSetting('linked_channel_id', String(fwdChat.id));
        db.setSetting('linked_channel_title', String(fwdChat.title || 'Official Channel'));
        await ctx.reply(
          `✅ <b>Channel Linked Automatically!</b>\n` +
            `📢 <b>Title:</b> ${fwdChat.title || 'Channel'}\n` +
            `🆔 <b>Chat ID:</b> <code>${fwdChat.id}</code>\n\n` +
            `Open <code>/admin</code> → <b>📣 Channel &amp; Group</b> to post your clean Packages Card with 1 click!`,
          { parse_mode: 'HTML' }
        );
        return;
      }
    }

    const user = db.upsertUser(ctx.from);
    if (user && user.is_banned === 1 && !config.isAdmin(ctx.from.id)) {
      if (ctx.callbackQuery) {
        await ctx
          .answerCbQuery('🚫 Your access to this store is restricted.', { show_alert: true })
          .catch(() => {});
      } else {
        await ctx.reply('🚫 Your access to this store has been restricted.').catch(() => {});
      }
      return;
    }

    return next();
  });

  const adminRouter = registerAdminHandlers({
    bot,
    db,
    binancePay,
    config,
    sessions,
  });

  const userRouter = registerUserHandlers({
    bot,
    db,
    binancePay,
    config,
    sessions,
  });

  bot.on('message', async (ctx) => {
    const userId = ctx.from?.id;
    if (!userId) return;

    const session = sessions.get(userId);
    if (!session) {
      const text = (ctx.message.text || '').trim();
      if (text.length >= 10 && text.length <= 220 && !text.startsWith('/')) {
        const pending = db.getUserPendingOrders(userId);
        if (pending.length === 1) {
          sessions.set(userId, {
            step: 'USER_AWAITING_TX_ID',
            orderCode: pending[0].order_code,
          });
          return userRouter.handleUserSessionText(ctx, sessions.get(userId));
        }
      }
      return;
    }

    if (String(session.step).startsWith('ADMIN_')) {
      const handled = await adminRouter.handleAdminSessionMessage(ctx, session);
      if (handled) return;
    }

    if (ctx.message.text && String(session.step).startsWith('USER_')) {
      await userRouter.handleUserSessionText(ctx, session);
    }
  });

  bot.catch((err, ctx) => {
    console.error(`[Black Market Bot Error] Update ${ctx?.update?.update_id}:`, err);
  });

  const cleanupTimer = setInterval(() => {
    try {
      db.expireStaleOrders();
    } catch (_) {}
  }, 60_000);
  cleanupTimer.unref();

  return { bot, db, binancePay, cleanupTimer };
}

function startHttpServer({ port, bot, binancePay, botUsername, webhookSecret, useWebhook }) {
  const secretBuf = Buffer.from(webhookSecret);

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/health'))) {
      const body = JSON.stringify({
        ok: true,
        service: 'black-market-store-bot',
        bot: `@${botUsername}`,
        mode: useWebhook ? 'webhook' : 'polling',
        binanceClockOffsetMs: binancePay.binance?.timeOffsetMs ?? binancePay.timeOffsetMs,
        bybitClockOffsetMs: binancePay.bybit?.timeOffsetMs ?? 0,
        uptimeSec: Math.round(process.uptime()),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (useWebhook && req.method === 'POST' && req.url === '/telegram/webhook') {
      const headerToken = String(req.headers['x-telegram-bot-api-secret-token'] || '');
      const headerBuf = Buffer.from(headerToken);
      if (headerBuf.length !== secretBuf.length || !crypto.timingSafeEqual(headerBuf, secretBuf)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"ok":false}');
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      req.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > 1_048_576) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');

        try {
          const update = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          bot.handleUpdate(update).catch((err) => {
            console.error('[Webhook Update Error]:', err);
          });
        } catch (parseErr) {
          console.error('[Webhook JSON Parse Error]:', parseErr);
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"Not Found"}');
  });

  server.on('connection', (socket) => {
    socket.setNoDelay(true);
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => resolve(server));
  });
}

async function main() {
  const { bot, db, binancePay, cleanupTimer } = createBotApp();

  console.log('🔄 Syncing server clock & pre-warming Binance USDT networks...');
  await binancePay.syncServerTime(true);
  binancePay.prewarmUsdtNetworks().catch(() => {});

  await bot.telegram.setMyCommands([
    { command: 'start', description: '🖤 Open Black Market Store' },
    { command: 'myid', description: '🆔 View Your Telegram ID' },
    { command: 'admin', description: '🛡️ Open Admin Control Panel (Admins Only)' },
  ]);

  const botInfo = await bot.telegram.getMe();
  bot.botInfo = botInfo;

  const port = config.webhook.port;
  const webhookDomain = config.webhook.domain;
  const useWebhook = Boolean(port > 0 && webhookDomain.startsWith('https://'));
  const webhookSecret = deriveWebhookSecret(config.botToken, config.webhook.secret);

  let httpServer = null;
  if (port > 0) {
    httpServer = await startHttpServer({
      port,
      bot,
      binancePay,
      botUsername: botInfo.username,
      webhookSecret,
      useWebhook,
    });
  }

  if (useWebhook) {
    const webhookUrl = `${webhookDomain}/telegram/webhook`;
    const registerWebhook = async (attempt = 1) => {
      try {
        await bot.telegram.setWebhook(webhookUrl, {
          secret_token: webhookSecret,
          max_connections: 100,
          allowed_updates: ['message', 'callback_query', 'channel_post', 'my_chat_member', 'chat_join_request'],
          drop_pending_updates: false,
        });
        console.log(`⚡ High-Speed Webhook active at ${webhookUrl}`);
      } catch (err) {
        console.error(`[Webhook Setup Attempt ${attempt} Failed]:`, err.message);
        if (attempt < 4) {
          setTimeout(() => registerWebhook(attempt + 1), attempt * 3000).unref();
        }
      }
    };
    await registerWebhook(1);
  } else {
    await bot.telegram.deleteWebhook({ drop_pending_updates: false });
  }

  console.log('====================================================');
  console.log(`🖤 Black Market Store Bot is LIVE as @${botInfo.username}`);
  console.log(`⚡ Transport Mode  : ${useWebhook ? 'HIGH-SPEED WEBHOOK (100 max conn)' : 'LONG POLLING'}`);
  console.log(`👮 Admin IDs       : ${[...config.adminIds].join(', ') || '(Use /claimadmin in Telegram)'}`);
  console.log('====================================================');

  const shutdown = (signal) => {
    console.log(`\n🛑 Received ${signal}, shutting down cleanly...`);
    clearInterval(cleanupTimer);
    if (!useWebhook) {
      try {
        bot.stop(signal);
      } catch (_) {}
    }
    if (httpServer) {
      try {
        httpServer.close();
      } catch (_) {}
    }
    try {
      db.close();
    } catch (_) {}
    process.exit(0);
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  if (!useWebhook) {
    await bot.launch();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = { createBotApp };
