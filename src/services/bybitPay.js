const crypto = require('node:crypto');
const { parseUsdtToE8, formatE8ToUsdt } = require('../utils/formatters');
const { sanitizeSubmittedTxId, normalizeLookupKey } = require('./binancePay');

const BYBIT_BSC_NETWORK = {
  network: 'BSC',
  chain: 'BSC',
  name: 'BNB Smart Chain (BEP20)',
  buttonLabel: '🟡 BEP20 (BNB Chain)',
  minConfirm: 15,
  requiresMemo: false,
  provider: 'BYBIT',
};

function normalizeEpochMs(val) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

/**
 * Bybit V5 Payment Verifier dedicated to:
 *  1) BYBIT_PAY   -> Bybit UID internal transfers (/v5/asset/deposit/query-internal-record)
 *  2) USDT_CHAIN  -> USDT on BSC (BEP20) only (/v5/asset/deposit/query-address & /v5/asset/deposit/query-record)
 */
class BybitPayService {
  constructor(options = {}) {
    this.getCredentials = options.getCredentials;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeOffsetMs = 0;
    this.lastTimeSyncAt = 0;
    this.bscAddressCache = null;
    this.inFlightTxKeys = new Set();
    this.inFlightOrderCodes = new Set();
  }

  getNowMs() {
    return Date.now() + this.timeOffsetMs;
  }

  getBinanceNowMs() {
    return this.getNowMs();
  }

  baseUrl() {
    return (this.getCredentials().baseUrl || 'https://api.bybit.com').replace(/\/+$/, '');
  }

  async syncServerTime(force = false) {
    const now = Date.now();
    if (!force && this.lastTimeSyncAt > 0 && now - this.lastTimeSyncAt < 300_000) {
      return this.timeOffsetMs;
    }
    try {
      const res = await this.fetchImpl(`${this.baseUrl()}/v5/market/time`, {
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const data = await res.json();
        const serverMs = Number(data?.time || Number(data?.result?.timeNano || 0) / 1e6);
        if (serverMs > 0) {
          this.timeOffsetMs = Math.round(serverMs - Date.now());
          this.lastTimeSyncAt = Date.now();
        }
      }
    } catch (_) {}
    return this.timeOffsetMs;
  }

  async signedGet(endpoint, params = {}, retried = false) {
    const creds = this.getCredentials();
    if (!creds.apiKey || !creds.apiSecret) {
      const err = new Error('Bybit API credentials are not configured yet.');
      err.code = 'BYBIT_NOT_CONFIGURED';
      throw err;
    }

    await this.syncServerTime(false);

    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.append(k, String(v));
    }
    const queryString = qs.toString();
    const timestamp = String(this.getNowMs());
    const recvWindow = '15000';
    const signature = crypto
      .createHmac('sha256', creds.apiSecret)
      .update(`${timestamp}${creds.apiKey}${recvWindow}${queryString}`)
      .digest('hex');

    const url = `${this.baseUrl()}${endpoint}${queryString ? `?${queryString}` : ''}`;
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-BAPI-API-KEY': creds.apiKey,
        'X-BAPI-TIMESTAMP': timestamp,
        'X-BAPI-RECV-WINDOW': recvWindow,
        'X-BAPI-SIGN': signature,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });

    let payload;
    try {
      payload = await response.json();
    } catch (_) {
      const err = new Error(`Invalid response from Bybit API (HTTP ${response.status}).`);
      err.code = 'BYBIT_HTTP_ERROR';
      throw err;
    }

    if (payload && payload.retCode === 10002 && !retried) {
      await this.syncServerTime(true);
      return this.signedGet(endpoint, params, true);
    }

    if (!response.ok || !payload || payload.retCode !== 0) {
      const err = new Error(payload?.retMsg || `Bybit API error (HTTP ${response.status})`);
      err.code = 'BYBIT_API_ERROR';
      err.bybitCode = payload?.retCode;
      throw err;
    }
    return payload.result || {};
  }

  getBscNetworkMeta() {
    return { ...BYBIT_BSC_NETWORK };
  }

  async getUsdtDepositNetworks() {
    return [this.getBscNetworkMeta()];
  }

  async getUsdtDepositAddress(networkCode = 'BSC') {
    const code = String(networkCode || 'BSC').trim().toUpperCase();
    if (code !== 'BSC') {
      throw new Error(`Bybit deposit service only handles BSC (requested "${code}").`);
    }

    const now = Date.now();
    if (this.bscAddressCache && now - this.bscAddressCache.cachedAt < 30 * 60 * 1000) {
      return this.bscAddressCache.data;
    }

    const res = await this.signedGet('/v5/asset/deposit/query-address', {
      coin: 'USDT',
      chainType: 'BSC',
    });
    const chain = Array.isArray(res.chains)
      ? res.chains.find((c) => String(c.chain || '').toUpperCase() === 'BSC') || res.chains[0]
      : null;

    if (!chain || !chain.addressDeposit) {
      throw new Error('No USDT BSC (BEP20) deposit address returned by Bybit.');
    }

    const data = {
      network: 'BSC',
      networkName: BYBIT_BSC_NETWORK.name,
      buttonLabel: BYBIT_BSC_NETWORK.buttonLabel,
      minConfirm: BYBIT_BSC_NETWORK.minConfirm,
      address: String(chain.addressDeposit).trim(),
      tag: String(chain.tagDeposit || '').trim(),
      url: '',
      provider: 'BYBIT',
    };
    this.bscAddressCache = { data, cachedAt: now };
    return data;
  }

  async prewarmUsdtNetworks() {
    try {
      const creds = this.getCredentials();
      if (!creds.apiKey || !creds.apiSecret) return;
      await this.getUsdtDepositAddress('BSC');
    } catch (_) {}
  }

  async testConnection() {
    const started = Date.now();
    await this.syncServerTime(true);
    const [internalRec, bscAddr] = await Promise.all([
      this.signedGet('/v5/asset/deposit/query-internal-record', { coin: 'USDT', limit: 5 }),
      this.getUsdtDepositAddress('BSC'),
    ]);
    return {
      ok: true,
      latencyMs: Date.now() - started,
      clockOffsetMs: this.timeOffsetMs,
      recentTxCount: Array.isArray(internalRec.rows) ? internalRec.rows.length : 0,
      bscAddress: bscAddr.address,
      usdtNetworkCount: 1,
    };
  }

  async _fetchRecentRecords(endpoint, maxPages = 3) {
    const rows = [];
    let cursor = '';
    for (let page = 0; page < maxPages; page++) {
      const res = await this.signedGet(endpoint, {
        coin: 'USDT',
        limit: 50,
        cursor,
      });
      if (Array.isArray(res.rows)) rows.push(...res.rows);
      cursor = res.nextPageCursor || '';
      if (!cursor) break;
    }
    return rows;
  }

  _matchesInternalRecord(tr, lookupKey) {
    const rawId = normalizeLookupKey(tr.id);
    const rawTxId = String(tr.txID || tr.txId || '').trim();
    const normTxId = normalizeLookupKey(rawTxId);
    const strippedTxId = normalizeLookupKey(
      rawTxId.replace(/^(?:Internal|Off-chain)\s+transfer\s+/i, '')
    );
    return (
      (rawId && rawId === lookupKey) ||
      (normTxId && normTxId === lookupKey) ||
      (strippedTxId && strippedTxId === lookupKey)
    );
  }

  async verifyOrderPayment({ order, rawSubmittedId, isTxAlreadyUsed }) {
    const parsed = sanitizeSubmittedTxId(rawSubmittedId);
    if (!parsed.valid) {
      return { verified: false, code: 'INVALID_FORMAT', userMessage: `❌ ${parsed.reason}` };
    }

    const { cleaned, lookupKey } = parsed;
    const orderCode = String(order.order_code);

    if (this.inFlightTxKeys.has(lookupKey) || this.inFlightOrderCodes.has(orderCode)) {
      return {
        verified: false,
        code: 'IN_FLIGHT_LOCK',
        userMessage:
          '⏳ This transaction or order is currently being verified. Please wait a few seconds.',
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
          userMessage:
            '🚫 Duplicate Transaction ID! This payment has already been used and claimed.',
        };
      }

      const expectedE8 = parseUsdtToE8(order.total_usdt);
      const minAllowedTimeMs = Math.max(0, Number(order.binance_created_ms) - 60_000);
      const isChainOrder = order.payment_method === 'USDT_CHAIN';

      if (isChainOrder) {
        const deps = await this._fetchRecentRecords('/v5/asset/deposit/query-record');
        const cleanLookupNo0x = lookupKey.replace(/^0X/, '');
        const dep = deps.find((d) => {
          const tx = normalizeLookupKey(d.txID || d.txId);
          return tx && (tx === lookupKey || tx.replace(/^0X/, '') === cleanLookupNo0x);
        });

        if (dep) {
          return this._validateOnchainBscDeposit({
            dep,
            cleaned,
            lookupKey,
            order,
            expectedE8,
            minAllowedTimeMs,
            isTxAlreadyUsed,
          });
        }

        return {
          verified: false,
          code: 'TX_NOT_FOUND',
          userMessage:
            `❌ <b>USDT (BSC / BEP20) Deposit Not Found Yet</b>\n\n` +
            `• Network: <b>BNB Smart Chain (BEP20)</b>\n` +
            `• Make sure you sent exact <b>USDT</b> on <b>BSC (BEP20)</b> to the shown deposit address.\n` +
            `• Paste your blockchain <b>Transaction Hash (TxID)</b> (BSC deposits usually confirm within 1–2 minutes).`,
        };
      }

      const transfers = await this._fetchRecentRecords('/v5/asset/deposit/query-internal-record');
      const tr = transfers.find((t) => this._matchesInternalRecord(t, lookupKey));
      if (tr) {
        return this._validateInternalTransfer({
          tr,
          cleaned,
          lookupKey,
          order,
          expectedE8,
          minAllowedTimeMs,
          isTxAlreadyUsed,
        });
      }

      return {
        verified: false,
        code: 'TX_NOT_FOUND',
        userMessage:
          '❌ <b>Transfer Not Found in Bybit History Yet</b>\n\n' +
          '• Make sure you sent <b>USDT</b> via <b>Bybit Internal Transfer</b> to the exact <b>Bybit UID</b> shown.\n' +
          '• Copy the <b>TXID / Transfer ID</b> from your Bybit withdrawal/transfer receipt.\n' +
          '• If you just paid, wait 10–15 seconds and try again.',
      };
    } finally {
      this.inFlightTxKeys.delete(lookupKey);
      this.inFlightOrderCodes.delete(orderCode);
    }
  }

  _validateInternalTransfer({
    tr,
    cleaned,
    lookupKey,
    order,
    expectedE8,
    minAllowedTimeMs,
    isTxAlreadyUsed,
  }) {
    const rawId = normalizeLookupKey(tr.id);
    const rawTxId = normalizeLookupKey(
      String(tr.txID || tr.txId || '').replace(/^(?:Internal|Off-chain)\s+transfer\s+/i, '')
    );
    const idKey = rawId ? `BYBIT_INT_${rawId}` : `BYBIT_INT_${lookupKey}`;
    const txKey = rawTxId || rawId || lookupKey;

    if (
      (rawId && isTxAlreadyUsed(rawId)) ||
      (rawTxId && isTxAlreadyUsed(rawTxId)) ||
      isTxAlreadyUsed(idKey) ||
      isTxAlreadyUsed(txKey) ||
      isTxAlreadyUsed(lookupKey)
    ) {
      return {
        verified: false,
        code: 'DUPLICATE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 Duplicate Transaction! This Bybit transfer has already been claimed.',
      };
    }

    if (String(tr.coin || '').toUpperCase() !== 'USDT') {
      return {
        verified: false,
        code: 'WRONG_CURRENCY',
        isSecurityFlag: true,
        userMessage: `🚫 Wrong currency (<b>${tr.coin || 'UNKNOWN'}</b>). Only <b>USDT</b> is accepted.`,
      };
    }

    const status = Number(tr.status);
    if (status === 1) {
      return {
        verified: false,
        code: 'DEPOSIT_PENDING',
        userMessage:
          '⏳ Your Bybit transfer is still processing. Please wait 15–30 seconds and retry.',
      };
    }
    if (status !== 2) {
      return {
        verified: false,
        code: 'DEPOSIT_FAILED_STATUS',
        userMessage: `❌ This Bybit transfer has a non-successful status (${status}). Please contact Customer Support.`,
      };
    }

    const timeMs = normalizeEpochMs(tr.createdTime);
    if (!timeMs || timeMs < minAllowedTimeMs) {
      return {
        verified: false,
        code: 'STALE_TX',
        isSecurityFlag: true,
        userMessage:
          '🚫 This payment was made <b>before</b> your current order was created. Old payments cannot be reused.',
      };
    }

    const payerLabel = tr.fromMemberId
      ? `Bybit UID:${tr.fromMemberId}`
      : tr.address
        ? `Bybit ${tr.address}`
        : 'Bybit User';

    return this._finalize({
      idKey,
      txKey,
      amount: tr.amount,
      tr,
      source: 'BYBIT_UID',
      timeMs,
      cleaned,
      lookupKey,
      order,
      expectedE8,
      payer: payerLabel,
      note: tr.txID || '',
    });
  }

  _validateOnchainBscDeposit({
    dep,
    cleaned,
    lookupKey,
    order,
    expectedE8,
    minAllowedTimeMs,
    isTxAlreadyUsed,
  }) {
    const txKey = normalizeLookupKey(dep.txID || dep.txId || lookupKey);
    const idKey = normalizeLookupKey(`BYBIT_BSC_${txKey}`);

    if (isTxAlreadyUsed(idKey) || isTxAlreadyUsed(txKey) || isTxAlreadyUsed(lookupKey)) {
      return {
        verified: false,
        code: 'DUPLICATE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 Duplicate USDT Deposit TxID! This transaction has already been claimed.',
      };
    }

    if (String(dep.coin || '').toUpperCase() !== 'USDT') {
      return {
        verified: false,
        code: 'WRONG_CURRENCY',
        isSecurityFlag: true,
        userMessage: `🚫 Wrong token (${dep.coin}). Only USDT deposits are accepted.`,
      };
    }

    if (dep.chain && String(dep.chain).toUpperCase() !== 'BSC') {
      return {
        verified: false,
        code: 'WRONG_NETWORK',
        isSecurityFlag: true,
        userMessage: `🚫 Wrong network (${dep.chain}). BSC (BEP20) orders must be sent on BNB Smart Chain.`,
      };
    }

    const expectedAddr = String(order.deposit_address || '').trim().toLowerCase();
    if (expectedAddr && dep.toAddress && String(dep.toAddress).trim().toLowerCase() !== expectedAddr) {
      return {
        verified: false,
        code: 'WRONG_RECEIVER',
        isSecurityFlag: true,
        userMessage: '🚫 This deposit was not sent to our official BSC deposit address.',
      };
    }

    const status = Number(dep.status);
    if (status === 0 || status === 1 || status === 2 || status === 10011 || status === 10012) {
      const confInfo = dep.confirmations ? ` (${dep.confirmations} confirmations)` : '';
      return {
        verified: false,
        code: 'DEPOSIT_PENDING',
        userMessage:
          `⏳ <b>USDT Deposit Detected on BSC${confInfo}!</b>\n\n` +
          `Waiting for final network confirmations. Please wait ~30–60 seconds and retry.`,
      };
    }

    if (status !== 3) {
      return {
        verified: false,
        code: 'DEPOSIT_FAILED_STATUS',
        userMessage: `❌ This deposit has an uncredited status (${status}). Please contact Customer Support.`,
      };
    }

    const timeMs = normalizeEpochMs(dep.successAt);
    if (!timeMs || timeMs < minAllowedTimeMs) {
      return {
        verified: false,
        code: 'STALE_TX',
        isSecurityFlag: true,
        userMessage:
          '🚫 This USDT deposit occurred before your order was created and cannot be reused.',
      };
    }

    return this._finalize({
      idKey,
      txKey,
      amount: dep.amount,
      tr: dep,
      source: 'USDT_BSC_BYBIT',
      timeMs,
      cleaned,
      lookupKey,
      order,
      expectedE8,
      payer: 'Network: BSC (Bybit)',
      note: dep.toAddress || '',
    });
  }

  _finalize({
    idKey,
    txKey,
    amount,
    tr,
    source,
    timeMs,
    cleaned,
    lookupKey,
    order,
    expectedE8,
    payer,
    note,
  }) {
    let amountE8;
    try {
      amountE8 = parseUsdtToE8(amount);
    } catch (_) {
      return {
        verified: false,
        code: 'INVALID_TX_AMOUNT',
        isSecurityFlag: true,
        userMessage: '❌ Unable to parse transaction amount from payment response.',
      };
    }

    if (amountE8 < expectedE8) {
      return {
        verified: false,
        code: 'UNDERPAID',
        isSecurityFlag: true,
        userMessage:
          `🚫 Underpayment detected (check withdrawal network fees)!\n` +
          `• Required: <b>${formatE8ToUsdt(expectedE8)} USDT</b>\n` +
          `• Received: <b>${formatE8ToUsdt(amountE8)} USDT</b>\n\n` +
          `Please contact Customer Support for assistance.`,
      };
    }

    const integrityHash = crypto
      .createHash('sha256')
      .update(`${idKey}|${txKey}|${amountE8.toString()}|USDT|${order.order_code}`)
      .digest('hex');

    return {
      verified: true,
      proof: {
        source,
        binanceOrderId: idKey,
        binanceTransactionId: txKey,
        submittedKey: lookupKey,
        submittedRaw: cleaned,
        amountUsdt: formatE8ToUsdt(amountE8, 2),
        amountE8: amountE8.toString(),
        currency: 'USDT',
        transactionTimeMs: timeMs,
        payerName: payer,
        note,
        integrityHash,
        rawPayload: JSON.stringify(tr),
      },
    };
  }
}

module.exports = {
  BybitPayService,
  BYBIT_BSC_NETWORK,
  normalizeEpochMs,
};
