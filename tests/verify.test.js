const test = require('node:test');
const assert = require('node:assert/strict');

const { calculateProductPricing } = require('../src/utils/formatters');
const { StoreDatabase } = require('../src/db/database');
const { BinancePayService } = require('../src/services/binancePay');

function createMockFetch({ payTransactionsFn, depositsFn, serverTimeMs = 1765300000000 }) {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/v3/time') {
      return { ok: true, status: 200, async json() { return { serverTime: serverTimeMs }; } };
    }
    if (u.pathname === '/sapi/v1/pay/transactions') {
      const list = payTransactionsFn ? await payTransactionsFn(u.searchParams) : [];
      return { ok: true, status: 200, async json() { return { code: '000000', data: list }; } };
    }
    if (u.pathname === '/sapi/v1/capital/deposit/hisrec') {
      const list = depositsFn ? await depositsFn(u.searchParams) : [];
      return { ok: true, status: 200, async json() { return list; } };
    }
    if (u.pathname === '/sapi/v1/capital/config/getall') {
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ coin: 'USDT', networkList: [{ network: 'TRX', name: 'Tron (TRC20)', depositEnable: true }] }];
        },
      };
    }
    if (u.pathname === '/sapi/v1/capital/deposit/address') {
      return {
        ok: true,
        status: 200,
        async json() { return { coin: 'USDT', address: 'TQ4PMaaTsdGW7wVoPdWPcZKBdZUVAbtjke', tag: '' }; },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
}

test('All 3 Packages Order & Pricing Tiers (Pro 12M, Pro 18M, Gemini Ultra 1M)', () => {
  const db = new StoreDatabase(':memory:');
  const allProducts = db.getProducts(true);
  assert.deepEqual(
    allProducts.map((p) => p.id),
    ['pro_12m', 'pro_18m', 'ultra_1m']
  );

  const p18 = db.getProduct('pro_18m');
  const p12 = db.getProduct('pro_12m');
  const pUltra = db.getProduct('ultra_1m');

  // 18 Months: min 5, 5-10 = $6, 11-Unlimited = $4
  assert.throws(() => calculateProductPricing(4, p18), /Minimum order is 5 accounts/);
  assert.equal(calculateProductPricing(5, p18).totalFormatted, '30.00');
  assert.equal(calculateProductPricing(10, p18).totalFormatted, '60.00');
  assert.equal(calculateProductPricing(10, p18).showBulkUpgradeTip, true);
  assert.equal(calculateProductPricing(11, p18).totalFormatted, '44.00');
  assert.equal(calculateProductPricing(11, p18).isBulk, true);
  assert.equal(calculateProductPricing(100, p18).totalFormatted, '400.00');

  // 12 Months: min 5, 5-10 = $5, 11-Unlimited = $3
  assert.throws(() => calculateProductPricing(4, p12), /Minimum order is 5 accounts/);
  assert.equal(calculateProductPricing(5, p12).totalFormatted, '25.00');
  assert.equal(calculateProductPricing(10, p12).totalFormatted, '50.00');
  assert.equal(calculateProductPricing(10, p12).showBulkUpgradeTip, true);
  assert.equal(calculateProductPricing(11, p12).totalFormatted, '33.00');
  assert.equal(calculateProductPricing(11, p12).isBulk, true);
  assert.equal(calculateProductPricing(100, p12).totalFormatted, '300.00');

  // Gemini Ultra 1 Month: min 2, 2-4 = $35, 5-Unlimited = $22
  assert.throws(() => calculateProductPricing(1, pUltra), /Minimum order is 2 accounts/);
  assert.equal(calculateProductPricing(2, pUltra).totalFormatted, '70.00');
  assert.equal(calculateProductPricing(4, pUltra).totalFormatted, '140.00');
  assert.equal(calculateProductPricing(4, pUltra).showBulkUpgradeTip, true);
  assert.equal(calculateProductPricing(5, pUltra).totalFormatted, '110.00');
  assert.equal(calculateProductPricing(5, pUltra).isBulk, true);
  assert.equal(calculateProductPricing(10, pUltra).totalFormatted, '220.00');

  db.close();
});

test('Per-Product Stock Isolation, Zero-Stock Balance Credit & Cross-Store Memo Protection', async () => {
  const db = new StoreDatabase(':memory:', { binance: { payId: '1278406017' } });
  db.upsertUser({ id: 7001, username: 'buyer_one', first_name: 'Buyer' });

  // Upload 6 accounts ONLY to 12-Month package; leave 18-Month stock at 0!
  db.addStockBulk(
    'pro_12m',
    Array.from({ length: 6 }, (_, i) => `pro12m_${i + 1}@gmail.com:Pass${i + 1}`),
    8920052271
  );
  assert.equal(db.getAvailableStockCount('pro_12m'), 6);
  assert.equal(db.getAvailableStockCount('pro_18m'), 0);

  const baseTime = 1765300000000;
  let mockPayTxs = [];
  let mockDeposits = [];

  const binancePay = new BinancePayService({
    getCredentials: () => ({
      payId: '1278406017',
      apiKey: 'k',
      apiSecret: 's',
      baseUrl: 'https://api.binance.com',
      enableOnchainDepositCheck: true,
    }),
    fetchImpl: createMockFetch({
      payTransactionsFn: async () => mockPayTxs,
      depositsFn: async () => mockDeposits,
      serverTimeMs: baseTime,
    }),
  });

  // 1) Order 5x 18-Month ($30.00) while 18M stock is 0 (must NOT touch 12M stock!)
  const ord18 = db.createOrder({
    telegramId: 7001,
    username: 'buyer_one',
    productId: 'pro_18m',
    productName: 'Google AI Pro — 18 Months',
    durationLabel: '18 Months',
    quantity: 5,
    isBulk: false,
    unitPriceUsdt: '6.00',
    totalUsdt: '30.00',
    paymentMethod: 'BINANCE_PAY',
    binanceNowMs: baseTime,
    expiryMinutes: 30,
    maxPendingPerUser: 3,
  });
  assert.ok(ord18.order_code.startsWith('BM-'));

  // Cross-store memo from Gemini Ultra Store (GS-XXXXXX) MUST be rejected!
  mockPayTxs = [
    {
      orderType: 'C2C',
      orderId: '320000000000000111',
      transactionId: 'M_P_111',
      transactionTime: baseTime + 5000,
      amount: '30.00000000',
      currency: 'USDT',
      receiverInfo: { binanceId: '1278406017' },
      note: 'GS-998877',
    },
  ];
  const crossStoreAttempt = await binancePay.verifyOrderPayment({
    order: ord18,
    rawSubmittedId: '320000000000000111',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(crossStoreAttempt.verified, false);
  assert.equal(crossStoreAttempt.code, 'CROSS_ORDER_NOTE_MISMATCH');

  // Valid $30.00 payment for 18M order
  mockPayTxs = [
    {
      orderType: 'C2C',
      orderId: '320000000000000222',
      transactionId: 'M_P_222',
      transactionTime: baseTime + 10000,
      amount: '30.00000000',
      currency: 'USDT',
      receiverInfo: { binanceId: '1278406017' },
      note: ord18.order_code,
    },
  ];
  const v18 = await binancePay.verifyOrderPayment({
    order: ord18,
    rawSubmittedId: '320000000000000222',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(v18.verified, true);

  const s18 = db.settleVerifiedOrder({ orderCode: ord18.order_code, proof: v18.proof });
  assert.equal(s18.outcome, 'CREDITED_TO_BALANCE');
  assert.equal(db.getUserWalletBalance(7001).balanceUsdt, '30.00');
  // 12-Month stock remained 100% untouched!
  assert.equal(db.getAvailableStockCount('pro_12m'), 6);

  // 2) Buyer uses $25.00 of their $30.00 credited Account Balance to buy 5x 12-Month Pro (which IS in stock!)
  const walletBuy12 = db.purchaseWithWalletBalance({
    telegramId: 7001,
    username: 'buyer_one',
    productId: 'pro_12m',
    productName: 'Google AI Pro — 12 Months',
    durationLabel: '12 Months',
    quantity: 5,
    isBulk: false,
    unitPriceUsdt: '5.00',
    totalUsdt: '25.00',
  });
  assert.equal(walletBuy12.outcome, 'DELIVERED');
  assert.equal(walletBuy12.deliveredCredentials.length, 5);
  assert.ok(walletBuy12.deliveredCredentials[0].startsWith('pro12m_'));
  assert.equal(db.getUserWalletBalance(7001).balanceUsdt, '5.00');
  assert.equal(db.getAvailableStockCount('pro_12m'), 1);

  db.close();
});

test('Black Market Bot Handlers & Copy Buttons wire up cleanly', () => {
  const { Telegraf, Markup } = require('telegraf');
  const { registerUserHandlers } = require('../src/handlers/userHandlers');
  const { registerAdminHandlers } = require('../src/handlers/adminHandlers');
  const {
    copyTextButton,
    buildPurchaseNotificationCard,
    buildRandomDemoPurchaseCard,
  } = require('../src/utils/deliveryHelper');

  const db = new StoreDatabase(':memory:');
  const binancePay = new BinancePayService({
    getCredentials: () => ({ payId: '1278406017', apiKey: 'k', apiSecret: 's' }),
  });
  const bot = new Telegraf('123456789:AAH_dummy_token_black_market_test');
  const sessions = new Map();
  const mockConfig = {
    adminIds: new Set([8920052271]),
    isAdmin: (id) => id === 8920052271,
    supportUsername: 'Support',
    binance: { payId: '1278406017', payName: 'Black Market', apiKey: 'k', apiSecret: 's' },
    security: { orderExpiryMinutes: 30, maxPendingOrdersPerUser: 3, maxVerifyAttemptsPer10Min: 5 },
  };

  registerAdminHandlers({ bot, db, binancePay, config: mockConfig, sessions });
  registerUserHandlers({ bot, db, binancePay, config: mockConfig, sessions });

  const kb = Markup.inlineKeyboard([[copyTextButton('📋 Copy ID', '1278406017')]]);
  assert.deepEqual(kb.reply_markup.inline_keyboard[0][0], {
    text: '📋 Copy ID',
    copy_text: { text: '1278406017' },
  });

  // Real verified purchase card uses clean quote style
  const realCard = buildPurchaseNotificationCard({
    productId: 'ultra_1m',
    productName: 'Gemini Ultra — 1 Month',
    buyerMasked: '892***71',
    orderCode: 'BM-9A8B7C',
    quantity: 2,
    totalPurchases: 7,
    botUsername: 'black_market_LXD_bot',
    isDemo: false,
  });
  assert.ok(realCard.html.includes('🎉 <b>New Purchase!</b>'));
  assert.ok(!realCard.html.includes('DEMO PREVIEW'));
  assert.ok(realCard.html.includes('Gemini Ultra — 1 Month'));
  assert.ok(realCard.html.includes('892***71'));

  // Demo card is always explicitly labeled [DEMO PREVIEW] and picks from the 3 plans
  const demoCard = buildRandomDemoPurchaseCard({
    products: db.getProducts(true),
    realCompletedCount: 0,
    botUsername: 'black_market_LXD_bot',
  });
  assert.ok(demoCard.html.includes('[DEMO PREVIEW]'));
  assert.ok(demoCard.html.includes('DEMO-'));

  db.close();
});
