const crypto = require('node:crypto');
const { parseUsdtToE8, formatE8ToUsdt } = require('../utils/formatters');

const NETWORK_PRIORITY = [
  'TRX',
  'BSC',
  'SOL',
  'TON',
  'ARBITRUM',
  'MATIC',
  'ETH',
  'OPTIMISM',
  'OPBNB',
  'AVAXC',
  'APT',
  'NEAR',
  'CELO',
  'KAIA',
  'SCROLL',
  'PLASMA',
  'STATEMINT',
  'XTZ',
];

const NETWORK_SHORT_LABELS = {
  TRX: '🟢 TRC20 (Tron)',
  BSC: '🟡 BEP20 (BNB Chain)',
  SOL: '🟣 Solana (SOL)',
  TON: '🔵 TON Network',
  ARBITRUM: '🔷 Arbitrum One',
  MATIC: '🟣 Polygon POS',
  ETH: '🔵 Ethereum (ERC20)',
  OPTIMISM: '🔴 Optimism',
  OPBNB: '🟡 opBNB',
  AVAXC: '🔺 AVAX C-Chain',
  APT: '⚪ Aptos (APT)',
  NEAR: '⚪ NEAR Protocol',
  CELO: '🟢 CELO',
  KAIA: '⚪ Kaia',
  SCROLL: '📜 Scroll',
  PLASMA: '⚡ Plasma',
  STATEMINT: '⚪ Polkadot (Asset Hub)',
  XTZ: '⚪ Tezos (XTZ)',
};

function normalizeLookupKey(raw) {
  if (!raw) return '';
  return String(raw).replace(/\s+/g, '').trim().toUpperCase();
}

function sanitizeSubmittedTxId(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    return {
      valid: false,
      reason: 'Please enter a valid Binance Pay Order ID or USDT Transaction Hash (TxID).',
    };
  }

  let cleaned = rawInput.trim();

  const urlHashMatch = cleaned.match(
    /(?:\/tx\/|\/transaction\/|\/extrinsic\/|\/txs\/)([A-Za-z0-9_\-+=/%]{10,140})/i
  );
  if (urlHashMatch && urlHashMatch[1]) {
    try {
      cleaned = decodeURIComponent(urlHashMatch[1]).split(/[?#]/)[0].trim();
    } catch (_) {
      cleaned = urlHashMatch[1].split(/[?#]/)[0].trim();
    }
  }

  cleaned = cleaned
    .replace(
      /^(?:(?:binance(?:\s*pay)?|bybit)\s*)?(?:internal\s*transfer|transfer\s*id|order\s*id|transaction\s*hash|transaction\s*id|tx\s*hash|txhash|trx\s*id|tx\s*id|txid|hash|order|id)\s*[:#\-]?\s*/i,
      ''
    )
    .trim();

  cleaned = cleaned.replace(/\s+/g, ' ');

  if (cleaned.length < 6 || cleaned.length > 140) {
    return {
      valid: false,
      reason:
        'Invalid ID/Hash length. Please copy the exact Order ID (Binance Pay) or Transaction Hash / TxID (USDT Deposit).',
    };
  }

  if (!/^[A-Za-z0-9_\-+=/ ]+$/.test(cleaned)) {
    return {
      valid: false,
      reason: 'Invalid characters detected in Transaction ID / Hash.',
    };
  }

  return {
    valid: true,
    cleaned,
    lookupKey: normalizeLookupKey(cleaned),
  };
}

class BinancePayService {
  constructor(options = {}) {
    this.getCredentials = options.getCredentials;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeOffsetMs = 0;
    this.lastTimeSyncAt = 0;

    this.networksCache = null;
    this.networksCacheAt = 0;
    this.depositAddressCache = new Map();

    this.inFlightTxKeys = new Set();
    this.inFlightOrderCodes = new Set();
  }

  getBinanceNowMs() {
    return Date.now() + this.timeOffsetMs;
  }

  async syncServerTime(force = false) {
    const now = Date.now();
    if (!force && this.lastTimeSyncAt > 0 && now - this.lastTimeSyncAt < 300_000) {
      return this.timeOffsetMs;
    }

    const creds = this.getCredentials();
    const baseUrl = creds.baseUrl || 'https://api.binance.com';

    try {
      const response = await this.fetchImpl(`${baseUrl}/api/v3/time`, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) {
        const data = await response.json();
        if (data && typeof data.serverTime === 'number') {
          this.timeOffsetMs = data.serverTime - Date.now();
          this.lastTimeSyncAt = Date.now();
        }
      }
    } catch (_) {}
    return this.timeOffsetMs;
  }

  signQuery(queryString, apiSecret) {
    return crypto.createHmac('sha256', apiSecret).update(queryString).digest('hex');
  }

  async signedGet(endpoint, params = {}, retriedTimeSync = false) {
    const creds = this.getCredentials();
    if (!creds.apiKey || !creds.apiSecret) {
      const err = new Error('Binance API credentials are not configured yet.');
      err.code = 'BINANCE_NOT_CONFIGURED';
      throw err;
    }

    await this.syncServerTime(false);

    const baseUrl = creds.baseUrl || 'https://api.binance.com';
    const searchParams = new URLSearchParams();

    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        searchParams.append(key, String(value));
      }
    }

    searchParams.append('recvWindow', '15000');
    searchParams.append('timestamp', String(this.getBinanceNowMs()));

    const queryString = searchParams.toString();
    const signature = this.signQuery(queryString, creds.apiSecret);
    const url = `${baseUrl}${endpoint}?${queryString}&signature=${signature}`;

    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-MBX-APIKEY': creds.apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });

    let payload;
    try {
      payload = await response.json();
    } catch (_) {
      const err = new Error(`Invalid response from Binance API (HTTP ${response.status}).`);
      err.code = 'BINANCE_HTTP_ERROR';
      throw err;
    }

    if (payload && Number(payload.code) === -1021 && !retriedTimeSync) {
      await this.syncServerTime(true);
      return this.signedGet(endpoint, params, true);
    }

    if (!response.ok || (payload && typeof payload.code === 'number' && payload.code < 0)) {
      const err = new Error(payload?.msg || `Binance API error (HTTP ${response.status})`);
      err.code = 'BINANCE_API_ERROR';
      err.binanceCode = payload?.code;
      throw err;
    }

    return payload;
  }

  async getUsdtDepositNetworks(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.networksCache && now - this.networksCacheAt < 15 * 60 * 1000) {
      return this.networksCache;
    }

    const allCoins = await this.signedGet('/sapi/v1/capital/config/getall');
    const usdt = Array.isArray(allCoins)
      ? allCoins.find((c) => String(c.coin || '').toUpperCase() === 'USDT')
      : null;

    if (!usdt || !Array.isArray(usdt.networkList)) {
      throw new Error('Unable to load USDT deposit networks from Binance.');
    }

    const activeNets = usdt.networkList
      .filter((n) => Boolean(n.depositEnable))
      .map((n) => {
        const code = String(n.network).toUpperCase();
        return {
          network: code,
          name: n.name || code,
          buttonLabel: NETWORK_SHORT_LABELS[code] || `💠 ${n.name || code}`,
          minConfirm: Number(n.minConfirm || 1),
          requiresMemo: Boolean(n.memoRegex),
        };
      });

    activeNets.sort((a, b) => {
      const idxA = NETWORK_PRIORITY.indexOf(a.network);
      const idxB = NETWORK_PRIORITY.indexOf(b.network);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.name.localeCompare(b.name);
    });

    this.networksCache = activeNets;
    this.networksCacheAt = now;
    return activeNets;
  }

  async getUsdtDepositAddress(networkCode) {
    const code = String(networkCode || '').trim().toUpperCase();
    const now = Date.now();
    const cached = this.depositAddressCache.get(code);
    if (cached && now - cached.cachedAt < 30 * 60 * 1000) {
      return cached.data;
    }

    const nets = await this.getUsdtDepositNetworks(false);
    const netMeta = nets.find((n) => n.network === code);
    if (!netMeta) {
      throw new Error(`USDT deposits on network "${code}" are currently unavailable.`);
    }

    const addrRes = await this.signedGet('/sapi/v1/capital/deposit/address', {
      coin: 'USDT',
      network: code,
    });

    if (!addrRes || !addrRes.address) {
      throw new Error(`No USDT deposit address returned by Binance for ${netMeta.name}.`);
    }

    const data = {
      network: code,
      networkName: netMeta.name,
      buttonLabel: netMeta.buttonLabel,
      minConfirm: netMeta.minConfirm,
      address: String(addrRes.address).trim(),
      tag: String(addrRes.tag || '').trim(),
      url: String(addrRes.url || '').trim(),
    };

    this.depositAddressCache.set(code, { data, cachedAt: now });
    return data;
  }

  async prewarmUsdtNetworks() {
    try {
      const creds = this.getCredentials();
      if (!creds.apiKey || !creds.apiSecret) return;
      const nets = await this.getUsdtDepositNetworks(true);
      for (const topCode of ['TRX', 'BSC', 'SOL', 'TON']) {
        if (nets.some((n) => n.network === topCode)) {
          await this.getUsdtDepositAddress(topCode).catch(() => {});
        }
      }
    } catch (_) {}
  }

  async testConnection() {
    const started = Date.now();
    await this.syncServerTime(true);
    const res = await this.signedGet('/sapi/v1/pay/transactions', { limit: 5 });
    const nets = await this.getUsdtDepositNetworks(true).catch(() => []);
    const latencyMs = Date.now() - started;

    if (res?.code !== '000000' && !Array.isArray(res?.data)) {
      throw new Error(res?.message || 'Unexpected response from Binance Pay History endpoint.');
    }

    return {
      ok: true,
      latencyMs,
      clockOffsetMs: this.timeOffsetMs,
      recentTxCount: Array.isArray(res.data) ? res.data.length : 0,
      usdtNetworkCount: nets.length,
    };
  }

  _findMatchingOnchainDeposit(deposits, lookupKey) {
    if (!Array.isArray(deposits)) return null;
    return deposits.find((dep) => {
      const rawTxId = String(dep.txId || '').trim();
      const strippedTransfer = rawTxId
        .replace(/^(?:Internal|Off-chain)\s+transfer\s+/i, '')
        .trim();
      const depId = String(dep.id || '').trim();
      return (
        (rawTxId && normalizeLookupKey(rawTxId) === lookupKey) ||
        (strippedTransfer && normalizeLookupKey(strippedTransfer) === lookupKey) ||
        (depId && normalizeLookupKey(depId) === lookupKey)
      );
    });
  }

  _findMatchingPayTx(payList, lookupKey) {
    if (!Array.isArray(payList)) return null;
    return payList.find((tx) => {
      const oKey = normalizeLookupKey(tx.orderId);
      const tKey = normalizeLookupKey(tx.transactionId);
      return (oKey && oKey === lookupKey) || (tKey && tKey === lookupKey);
    });
  }

  async verifyOrderPayment({ order, rawSubmittedId, isTxAlreadyUsed }) {
    const parsed = sanitizeSubmittedTxId(rawSubmittedId);
    if (!parsed.valid) {
      return {
        verified: false,
        code: 'INVALID_FORMAT',
        userMessage: `❌ ${parsed.reason}`,
      };
    }

    const { cleaned, lookupKey } = parsed;
    const orderCode = String(order.order_code);

    if (this.inFlightTxKeys.has(lookupKey) || this.inFlightOrderCodes.has(orderCode)) {
      return {
        verified: false,
        code: 'IN_FLIGHT_LOCK',
        userMessage: '⏳ This transaction or order is currently being verified. Please wait a few seconds.',
      };
    }

    this.inFlightTxKeys.add(lookupKey);
    this.inFlightOrderCodes.add(orderCode);

    try {
      if (isTxAlreadyUsed(lookupKey)) {
        return {
          verified: false,
          code: 'DUPLICATE_TX',
          isSecurityFlag: true,
          userMessage: '🚫 Duplicate Transaction ID! This payment has already been used and claimed.',
        };
      }

      const creds = this.getCredentials();
      const expectedE8 = parseUsdtToE8(order.total_usdt);
      const minAllowedTimeMs = Math.max(0, Number(order.binance_created_ms) - 60_000);
      const queryStartTimeMs = Math.max(0, Number(order.binance_created_ms) - 300_000);
      const lookback24h = Math.max(0, this.getBinanceNowMs() - 24 * 60 * 60 * 1000);
      const isUsdtChainOrder = order.payment_method === 'USDT_CHAIN';

      const checkUsdtDeposits = async () => {
        const deposits = await this.signedGet('/sapi/v1/capital/deposit/hisrec', {
          coin: 'USDT',
          startTime: queryStartTimeMs,
          limit: 100,
        });
        let matchedDep = this._findMatchingOnchainDeposit(deposits, lookupKey);

        if (!matchedDep && lookback24h < queryStartTimeMs) {
          const widerDeps = await this.signedGet('/sapi/v1/capital/deposit/hisrec', {
            coin: 'USDT',
            startTime: lookback24h,
            limit: 100,
          });
          matchedDep = this._findMatchingOnchainDeposit(widerDeps, lookupKey);
        }

        if (matchedDep) {
          return this._validateMatchedOnchainDeposit({
            dep: matchedDep,
            cleanedInput: cleaned,
            lookupKey,
            order,
            expectedE8,
            minAllowedTimeMs,
            isTxAlreadyUsed,
          });
        }
        return null;
      };

      const checkBinancePay = async () => {
        const payHistory = await this.signedGet('/sapi/v1/pay/transactions', {
          startTime: queryStartTimeMs,
          limit: 100,
        });
        let matchedPayTx = this._findMatchingPayTx(payHistory?.data, lookupKey);

        if (!matchedPayTx && lookback24h < queryStartTimeMs) {
          const widerHistory = await this.signedGet('/sapi/v1/pay/transactions', {
            startTime: lookback24h,
            limit: 100,
          });
          matchedPayTx = this._findMatchingPayTx(widerHistory?.data, lookupKey);
        }

        if (matchedPayTx) {
          return this._validateMatchedBinancePayTx({
            tx: matchedPayTx,
            cleanedInput: cleaned,
            lookupKey,
            order,
            expectedE8,
            minAllowedTimeMs,
            creds,
            isTxAlreadyUsed,
          });
        }
        return null;
      };

      if (isUsdtChainOrder) {
        const depRes = await checkUsdtDeposits();
        if (depRes) return depRes;
        const payRes = await checkBinancePay();
        if (payRes) return payRes;
      } else {
        const payRes = await checkBinancePay();
        if (payRes) return payRes;
        if (creds.enableOnchainDepositCheck !== false) {
          const depRes = await checkUsdtDeposits();
          if (depRes) return depRes;
        }
      }

      if (isUsdtChainOrder) {
        return {
          verified: false,
          code: 'TX_NOT_FOUND',
          userMessage:
            `❌ <b>USDT Deposit Not Found on Binance Yet</b>\n\n` +
            `• Network selected: <b>${order.payment_network_name || order.payment_network || 'USDT'}</b>\n` +
            `• Make sure your withdrawal succeeded and sent exact <b>USDT</b> to the shown deposit address.\n` +
            `• Paste your blockchain <b>Transaction Hash (TxID)</b> (on-chain deposits usually take 30–90 seconds to appear on Binance).`,
        };
      }

      return {
        verified: false,
        code: 'TX_NOT_FOUND',
        userMessage:
          '❌ <b>Transaction Not Found in Binance Pay History Yet</b>\n\n' +
          '• Make sure you sent <b>USDT</b> via <b>Binance Pay ID</b> to the exact UID shown.\n' +
          '• Copy the numeric <b>Order ID</b> from your Binance Pay receipt.\n' +
          '• If you just paid a few seconds ago, wait 10–15 seconds and try again.',
      };
    } finally {
      this.inFlightTxKeys.delete(lookupKey);
      this.inFlightOrderCodes.delete(orderCode);
    }
  }

  _validateMatchedBinancePayTx({
    tx,
    cleanedInput,
    lookupKey,
    order,
    expectedE8,
    minAllowedTimeMs,
    creds,
    isTxAlreadyUsed,
  }) {
    const canonicalOrderId = normalizeLookupKey(tx.orderId);
    const canonicalTransactionId = normalizeLookupKey(tx.transactionId);

    if (
      (canonicalOrderId && isTxAlreadyUsed(canonicalOrderId)) ||
      (canonicalTransactionId && isTxAlreadyUsed(canonicalTransactionId)) ||
      isTxAlreadyUsed(lookupKey)
    ) {
      return {
        verified: false,
        code: 'DUPLICATE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 Duplicate Transaction! This Binance Pay payment has already been claimed.',
      };
    }

    let amountE8;
    try {
      amountE8 = parseUsdtToE8(tx.amount);
    } catch (_) {
      return {
        verified: false,
        code: 'INVALID_TX_AMOUNT',
        isSecurityFlag: true,
        userMessage: '❌ Unable to parse transaction amount from Binance response.',
      };
    }

    if (amountE8 <= 0n) {
      return {
        verified: false,
        code: 'OUTGOING_TX',
        isSecurityFlag: true,
        userMessage: '🚫 Invalid transaction direction: this is an outgoing transfer, not a received payment.',
      };
    }

    const expectedPayId = String(creds.payId || '').trim();
    const receiverBinanceId = tx.receiverInfo?.binanceId
      ? String(tx.receiverInfo.binanceId).trim()
      : '';
    if (expectedPayId && receiverBinanceId && receiverBinanceId !== expectedPayId) {
      return {
        verified: false,
        code: 'WRONG_RECEIVER',
        isSecurityFlag: true,
        userMessage: '🚫 Payment receiver ID does not match our official Binance Pay ID.',
      };
    }

    const currency = String(tx.currency || '').trim().toUpperCase();
    if (currency !== 'USDT') {
      return {
        verified: false,
        code: 'WRONG_CURRENCY',
        isSecurityFlag: true,
        userMessage: `🚫 Wrong currency detected (<b>${currency || 'UNKNOWN'}</b>). Only <b>USDT</b> payments are accepted.`,
      };
    }

    const txTimeMs = Number(tx.transactionTime || 0);
    if (!txTimeMs || txTimeMs < minAllowedTimeMs) {
      return {
        verified: false,
        code: 'STALE_TX',
        isSecurityFlag: true,
        userMessage:
          '🚫 This payment was made <b>before</b> your current order was created. Old payments cannot be reused.',
      };
    }

    // Blocks cross-order AND cross-store (BM-* and GS-*) memo spoofing!
    const note = String(tx.note || '').trim();
    const embeddedCodeMatch = note.match(/\b((?:BM|GS)-[A-Z0-9]{6,12})\b/i);
    if (
      embeddedCodeMatch &&
      embeddedCodeMatch[1].toUpperCase() !== String(order.order_code).toUpperCase()
    ) {
      return {
        verified: false,
        code: 'CROSS_ORDER_NOTE_MISMATCH',
        isSecurityFlag: true,
        userMessage: '🚫 This payment memo belongs to a different order reference code.',
      };
    }

    if (creds.strictNoteMatch) {
      if (!note.toUpperCase().includes(String(order.order_code).toUpperCase())) {
        return {
          verified: false,
          code: 'MISSING_REQUIRED_NOTE',
          userMessage: `❌ Payment Note/Memo is missing your Order Reference Code (<code>${order.order_code}</code>). Please contact Support with your receipt.`,
        };
      }
    }

    if (amountE8 < expectedE8) {
      return {
        verified: false,
        code: 'UNDERPAID',
        isSecurityFlag: true,
        userMessage:
          `🚫 Underpayment detected!\n` +
          `• Required: <b>${formatE8ToUsdt(expectedE8)} USDT</b>\n` +
          `• Received: <b>${formatE8ToUsdt(amountE8)} USDT</b>\n\n` +
          `Please contact Customer Support for assistance.`,
      };
    }

    const finalOrderKey = canonicalOrderId || `PAY_ORD_${lookupKey}`;
    const finalTxKey = canonicalTransactionId || `PAY_TX_${lookupKey}`;
    const integrityHash = crypto
      .createHash('sha256')
      .update(`${finalOrderKey}|${finalTxKey}|${amountE8.toString()}|USDT|${order.order_code}`)
      .digest('hex');

    return {
      verified: true,
      proof: {
        source: 'BINANCE_PAY',
        binanceOrderId: finalOrderKey,
        binanceTransactionId: finalTxKey,
        submittedKey: lookupKey,
        submittedRaw: cleanedInput,
        amountUsdt: formatE8ToUsdt(amountE8, 2),
        amountE8: amountE8.toString(),
        currency: 'USDT',
        transactionTimeMs: txTimeMs,
        payerName:
          tx.payerInfo?.name ||
          (tx.payerInfo?.binanceId ? `UID:${tx.payerInfo.binanceId}` : 'Binance User'),
        note,
        integrityHash,
        rawPayload: JSON.stringify(tx),
      },
    };
  }

  _validateMatchedOnchainDeposit({
    dep,
    cleanedInput,
    lookupKey,
    order,
    expectedE8,
    minAllowedTimeMs,
    isTxAlreadyUsed,
  }) {
    const depIdKey = normalizeLookupKey(`DEP_${dep.id || lookupKey}`);
    const depTxKey = normalizeLookupKey(dep.txId || lookupKey);

    if (isTxAlreadyUsed(depIdKey) || isTxAlreadyUsed(depTxKey) || isTxAlreadyUsed(lookupKey)) {
      return {
        verified: false,
        code: 'DUPLICATE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 Duplicate USDT Deposit TxID! This transaction has already been claimed.',
      };
    }

    const coin = String(dep.coin || '').trim().toUpperCase();
    if (coin !== 'USDT') {
      return {
        verified: false,
        code: 'WRONG_CURRENCY',
        isSecurityFlag: true,
        userMessage: `🚫 Wrong token (${coin}). Only USDT deposits are accepted.`,
      };
    }

    const depStatus = Number(dep.status);
    if (depStatus === 0) {
      const confInfo = dep.confirmTimes ? ` (${dep.confirmTimes} confirmations)` : '';
      return {
        verified: false,
        code: 'DEPOSIT_PENDING',
        userMessage:
          `⏳ <b>USDT Deposit Detected on ${dep.network || 'Blockchain'}${confInfo}!</b>\n\n` +
          `Binance is waiting for final network confirmations. Please wait ~30–60 seconds and submit/retry again.`,
      };
    }

    if (depStatus !== 1 && depStatus !== 6) {
      return {
        verified: false,
        code: 'DEPOSIT_FAILED_STATUS',
        userMessage: `❌ This deposit has an uncredited status (${depStatus}) on Binance. Please contact Customer Support.`,
      };
    }

    const insertTimeMs = Number(dep.insertTime || 0);
    if (!insertTimeMs || insertTimeMs < minAllowedTimeMs) {
      return {
        verified: false,
        code: 'STALE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 This USDT deposit occurred before your order was created and cannot be reused.',
      };
    }

    const amountE8 = parseUsdtToE8(dep.amount);
    if (amountE8 < expectedE8) {
      return {
        verified: false,
        code: 'UNDERPAID',
        isSecurityFlag: true,
        userMessage:
          `🚫 Underpayment detected (check withdrawal network fees)!\n` +
          `• Required: <b>${formatE8ToUsdt(expectedE8)} USDT</b>\n` +
          `• Credited on Binance: <b>${formatE8ToUsdt(amountE8)} USDT</b>\n\n` +
          `Please contact Customer Support for assistance.`,
      };
    }

    const integrityHash = crypto
      .createHash('sha256')
      .update(`${depIdKey}|${depTxKey}|${amountE8.toString()}|USDT|${order.order_code}`)
      .digest('hex');

    return {
      verified: true,
      proof: {
        source: `USDT_${dep.network || 'CHAIN'}`,
        binanceOrderId: depIdKey,
        binanceTransactionId: depTxKey,
        submittedKey: lookupKey,
        submittedRaw: cleanedInput,
        amountUsdt: formatE8ToUsdt(amountE8, 2),
        amountE8: amountE8.toString(),
        currency: 'USDT',
        transactionTimeMs: insertTimeMs,
        payerName: dep.network ? `Network: ${dep.network}` : 'On-Chain USDT',
        note: dep.address || '',
        integrityHash,
        rawPayload: JSON.stringify(dep),
      },
    };
  }
}

module.exports = {
  BinancePayService,
  NETWORK_PRIORITY,
  normalizeLookupKey,
  sanitizeSubmittedTxId,
};
