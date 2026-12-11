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

test('All 5 Packages Order & Pricing Tiers (Pro 12M, Pro 18M, Gemini Ultra 1M, ChatGPT Pro 1M, Claude Max 1M)', () => {
  const db = new StoreDatabase(':memory:');
  const allProducts = db.getProducts(true);
  assert.deepEqual(
    allProducts.map((p) => p.id),
    ['pro_12m', 'pro_18m', 'ultra_1m', 'chatgpt_pro_1m', 'claude_max_1m']
  );

  const p18 = db.getProduct('pro_18m');
  const p12 = db.getProduct('pro_12m');
  const pUltra = db.getProduct('ultra_1m');
  const pChatgpt = db.getProduct('chatgpt_pro_1m');
  const pClaude = db.getProduct('claude_max_1m');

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

  // ChatGPT Pro 1 Month ($500/mo official): min 1, 1-4 = $35, 5-Unlimited = $30
  assert.throws(() => calculateProductPricing(0, pChatgpt), /Minimum order is 1 account/);
  assert.equal(calculateProductPricing(1, pChatgpt).totalFormatted, '35.00');
  assert.equal(calculateProductPricing(4, pChatgpt).totalFormatted, '140.00');
  assert.equal(calculateProductPricing(4, pChatgpt).isBulk, false);
  assert.equal(calculateProductPricing(5, pChatgpt).totalFormatted, '150.00');
  assert.equal(calculateProductPricing(5, pChatgpt).isBulk, true);
  assert.equal(calculateProductPricing(10, pChatgpt).totalFormatted, '300.00');

  // Claude Max 1 Month ($100/mo official): min 1, 1-4 = $32, 5-Unlimited = $28
  assert.throws(() => calculateProductPricing(0, pClaude), /Minimum order is 1 account/);
  assert.equal(calculateProductPricing(1, pClaude).totalFormatted, '32.00');
  assert.equal(calculateProductPricing(4, pClaude).totalFormatted, '128.00');
  assert.equal(calculateProductPricing(4, pClaude).isBulk, false);
  assert.equal(calculateProductPricing(5, pClaude).totalFormatted, '140.00');
  assert.equal(calculateProductPricing(5, pClaude).isBulk, true);
  assert.equal(calculateProductPricing(10, pClaude).totalFormatted, '280.00');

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
  assert.ok(realCard.html.includes('Gemini Ultra — 1 Month'));
  assert.ok(realCard.html.includes('892***71'));

  // Demo card is never labeled DEMO PREVIEW and picks from the 3 plans
  const demoCard = buildRandomDemoPurchaseCard({
    products: db.getProducts(true),
    realCompletedCount: 0,
    botUsername: 'black_market_LXD_bot',
  });
  assert.ok(!demoCard.html.includes('DEMO PREVIEW'));
  assert.ok(demoCard.html.includes('BM-'));

  db.close();
});

test('HybridPayService routes BSC + Bybit ID to Bybit and Binance ID + all other USDT nets to Binance', async () => {
  const { HybridPayService } = require('../src/services/hybridPay');
  const db = new StoreDatabase(':memory:');
  const baseTime = 1765300000000;

  const mockBinanceFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/v3/time') {
      return { ok: true, status: 200, async json() { return { serverTime: baseTime }; } };
    }
    if (u.pathname === '/sapi/v1/capital/config/getall') {
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            {
              coin: 'USDT',
              networkList: [
                { network: 'TRX', name: 'Tron (TRC20)', depositEnable: true },
                { network: 'BSC', name: 'BNB Smart Chain (BEP20) [BINANCE-SHOULD-BE-REPLACED]', depositEnable: true },
                { network: 'SOL', name: 'Solana', depositEnable: true },
              ],
            },
          ];
        },
      };
    }
    if (u.pathname === '/sapi/v1/capital/deposit/address') {
      const net = u.searchParams.get('network');
      if (net === 'BSC') throw new Error('BSC must NEVER be requested from Binance!');
      return {
        ok: true,
        status: 200,
        async json() { return { coin: 'USDT', address: `BINANCE_${net}_ADDR`, tag: '' }; },
      };
    }
    if (u.pathname === '/sapi/v1/pay/transactions') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            code: '000000',
            data: [
              {
                orderId: '991122334455',
                transactionId: 'BP_TX_1',
                transactionTime: baseTime + 5000,
                amount: '25.00',
                currency: 'USDT',
                receiverInfo: { binanceId: '1278406017' },
                note: '',
              },
            ],
          };
        },
      };
    }
    if (u.pathname === '/sapi/v1/capital/deposit/hisrec') {
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            {
              id: 'dep_trx_1',
              coin: 'USDT',
              network: 'TRX',
              status: 1,
              amount: '25.00',
              txId: 'TRX_HASH_ABCDEF123456',
              insertTime: baseTime + 8000,
            },
          ];
        },
      };
    }
    throw new Error(`Unexpected Binance URL: ${url}`);
  };

  const mockBybitFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/v5/market/time') {
      return { ok: true, status: 200, async json() { return { retCode: 0, time: baseTime }; } };
    }
    if (u.pathname === '/v5/asset/deposit/query-address') {
      assert.equal(u.searchParams.get('chainType'), 'BSC');
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retCode: 0,
            result: {
              coin: 'USDT',
              chains: [{ chain: 'BSC', chainType: 'BSC (BEP20)', addressDeposit: '0xBYBIT_BSC_ADDR', tagDeposit: '' }],
            },
          };
        },
      };
    }
    if (u.pathname === '/v5/asset/deposit/query-internal-record') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retCode: 0,
            result: {
              rows: [
                {
                  id: '7701',
                  txID: 'Internal transfer BYBIT_UID_TX_999',
                  coin: 'USDT',
                  amount: '25',
                  status: 2,
                  fromMemberId: '111222333',
                  // 10-digit seconds timestamp as returned by Bybit internal deposit endpoint!
                  createdTime: String(Math.floor((baseTime + 6000) / 1000)),
                },
              ],
            },
          };
        },
      };
    }
    if (u.pathname === '/v5/asset/deposit/query-record') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            retCode: 0,
            result: {
              rows: [
                {
                  coin: 'USDT',
                  chain: 'BSC',
                  amount: '25.00',
                  txID: '0xbsc_tx_hash_987654321',
                  status: 3,
                  toAddress: '0xBYBIT_BSC_ADDR',
                  successAt: String(baseTime + 9000),
                },
              ],
            },
          };
        },
      };
    }
    throw new Error(`Unexpected Bybit URL: ${url}`);
  };

  const hybrid = new HybridPayService({
    getBinanceCredentials: () => ({ payId: '1278406017', apiKey: 'bk', apiSecret: 'bs' }),
    getBybitCredentials: () => ({ uid: '241960310', apiKey: 'yk', apiSecret: 'ys' }),
    binanceFetchImpl: mockBinanceFetch,
    bybitFetchImpl: mockBybitFetch,
  });

  const nets = await hybrid.getUsdtDepositNetworks(true);
  assert.deepEqual(nets.map((n) => `${n.network}:${n.provider}`), [
    'TRX:BINANCE',
    'BSC:BYBIT',
    'SOL:BINANCE',
  ]);

  const bscAddr = await hybrid.getUsdtDepositAddress('BSC');
  assert.equal(bscAddr.address, '0xBYBIT_BSC_ADDR');

  const trxAddr = await hybrid.getUsdtDepositAddress('TRX');
  assert.equal(trxAddr.address, 'BINANCE_TRX_ADDR');

  // Verify all 4 order types
  const mkOrd = (code, method, net = null, addr = null) => ({
    order_code: code,
    total_usdt: '25.00',
    payment_method: method,
    payment_network: net,
    deposit_address: addr,
    binance_created_ms: baseTime,
  });

  const vBinPay = await hybrid.verifyOrderPayment({
    order: mkOrd('BM-TEST01', 'BINANCE_PAY'),
    rawSubmittedId: '991122334455',
    isTxAlreadyUsed: () => false,
  });
  assert.equal(vBinPay.verified, true);
  assert.equal(vBinPay.proof.source, 'BINANCE_PAY');

  const vBybPay = await hybrid.verifyOrderPayment({
    order: mkOrd('BM-TEST02', 'BYBIT_PAY'),
    rawSubmittedId: 'BYBIT_UID_TX_999',
    isTxAlreadyUsed: () => false,
  });
  assert.equal(vBybPay.verified, true);
  assert.equal(vBybPay.proof.source, 'BYBIT_UID');

  const vBybBsc = await hybrid.verifyOrderPayment({
    order: mkOrd('BM-TEST03', 'USDT_CHAIN', 'BSC', '0xBYBIT_BSC_ADDR'),
    rawSubmittedId: '0xbsc_tx_hash_987654321',
    isTxAlreadyUsed: () => false,
  });
  assert.equal(vBybBsc.verified, true);
  assert.equal(vBybBsc.proof.source, 'USDT_BSC_BYBIT');

  const vBinTrx = await hybrid.verifyOrderPayment({
    order: mkOrd('BM-TEST04', 'USDT_CHAIN', 'TRX', 'BINANCE_TRX_ADDR'),
    rawSubmittedId: 'TRX_HASH_ABCDEF123456',
    isTxAlreadyUsed: () => false,
  });
  assert.equal(vBinTrx.verified, true);
  assert.equal(vBinTrx.proof.source, 'USDT_TRX');

  // Wallet Auto-Topup ($5 minimum enforced, TOPUP_CREDITED outcome, does not pollute product sale stats)
  db.upsertUser({ id: 9009, username: 'topup_user', first_name: 'Topup' });
  assert.throws(
    () =>
      db.createTopupOrder({
        telegramId: 9009,
        username: 'topup_user',
        amountUsdt: '4.99',
        paymentMethod: 'BYBIT_PAY',
        binanceNowMs: baseTime,
        expiryMinutes: 30,
        maxPendingPerUser: 3,
      }),
    /Minimum topup amount is \$5\.00 USDT/
  );

  const topupOrd = db.createTopupOrder({
    telegramId: 9009,
    username: 'topup_user',
    amountUsdt: '25.00',
    paymentMethod: 'BYBIT_PAY',
    binanceNowMs: baseTime,
    expiryMinutes: 30,
    maxPendingPerUser: 3,
  });
  assert.equal(topupOrd.product_id, 'wallet_topup');
  assert.equal(topupOrd.total_usdt, '25.00');

  const vTopup = await hybrid.verifyOrderPayment({
    order: topupOrd,
    rawSubmittedId: 'BYBIT_UID_TX_999',
    isTxAlreadyUsed: (k) => db.isTxKeyUsed(k),
  });
  assert.equal(vTopup.verified, true);

  const settledTopup = db.settleVerifiedOrder({
    orderCode: topupOrd.order_code,
    proof: vTopup.proof,
  });
  assert.equal(settledTopup.outcome, 'TOPUP_CREDITED');
  assert.equal(settledTopup.newWalletBalanceUsdt, '25.00');
  assert.equal(db.getUserWalletBalance(9009).balanceUsdt, '25.00');
  assert.equal(db.getCompletedOrderCount(), 0);
  assert.equal(db.getDashboardStats().awaitingStockOrders, 0);

  db.close();
});
