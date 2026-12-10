const crypto = require('node:crypto');
const { parseUsdtToE8, formatE8ToUsdt } = require('../utils/formatters');
const { sanitizeSubmittedTxId, normalizeLookupKey } = require('./binancePay');

const BSC_NETWORK = {
  network: 'BSC',
  name: 'BSC (BEP20)',
  buttonLabel: '🟡 USDT BEP20 (BSC)',
  minConfirm: 15,
  requiresMemo: false,
};

/**
 * Bybit V5 payment verifier. Same public interface as BinancePayService so the
 * rest of the bot works unchanged:
 *  - USDT_CHAIN orders  -> on-chain USDT (BSC / BEP20) deposits to the Bybit deposit address
 *  - other orders       -> Bybit UID internal transfers (Bybit ID Pay)
 */
class BybitPayService {
  constructor(options = {}) {
    this.getCredentials = options.getCredentials;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeOffsetMs = 0;
    this.lastTimeSyncAt = 0;
    this.depositAddressCache = null;
    this.inFlightTxKeys = new Set();
    this.inFlightOrderCodes = new Set();
  }

  getBinanceNowMs() {
    return Date.now() + this.timeOffsetMs;
  }

  getNowMs() {
    return this.getBinanceNowMs();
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

  async getUsdtDepositNetworks() {
    return [{ ...BSC_NETWORK }];
  }

  async getUsdtDepositAddress(networkCode = 'BSC') {
    const code = String(networkCode || 'BSC').trim().toUpperCase();
    if (code !== 'BSC') {
      throw new Error('Only USDT on BSC (BEP20) is supported.');
    }
    const now = Date.now();
    if (this.depositAddressCache && now - this.depositAddressCache.cachedAt < 30 * 60 * 1000) {
      return this.depositAddressCache.data;
    }

    const res = await this.signedGet('/v5/asset/deposit/query-address', {
      coin: 'USDT',
      chainType: 'BSC',
    });
    const chain = Array.isArray(res.chains)
      ? res.chains.find((c) => String(c.chain || '').toUpperCase() === 'BSC') || res.chains[0]
      : null;
    if (!chain || !chain.addressDeposit) {
      throw new Error('No USDT BSC deposit address returned by Bybit.');
    }

    const data = {
      network: 'BSC',
      networkName: BSC_NETWORK.name,
      buttonLabel: BSC_NETWORK.buttonLabel,
      minConfirm: BSC_NETWORK.minConfirm,
      address: String(chain.addressDeposit).trim(),
      tag: String(chain.tagDeposit || '').trim(),
      url: '',
    };
    this.depositAddressCache = { data, cachedAt: now };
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
    const rec = await this.signedGet('/v5/asset/deposit/query-record', { coin: 'USDT', limit: 5 });
    await this.getUsdtDepositAddress('BSC');
    return {
      ok: true,
      latencyMs: Date.now() - started,
      clockOffsetMs: this.timeOffsetMs,
      recentTxCount: Array.isArray(rec.rows) ? rec.rows.length : 0,
      usdtNetworkCount: 1,
    };
  }

  async _fetchRecords(endpoint, startTime) {
    const rows = [];
    let cursor = '';
    for (let page = 0; page < 5; page++) {
      const res = await this.signedGet(endpoint, {
        coin: 'USDT',
        startTime,
        endTime: this.getNowMs() + 60_000,
        limit: 50,
        cursor,
      });
      if (Array.isArray(res.rows)) rows.push(...res.rows);
      cursor = res.nextPageCursor || '';
      if (!cursor) break;
    }
    return rows;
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

      const expectedE8 = parseUsdtToE8(order.total_usdt);
      const minAllowedTimeMs = Math.max(0, Number(order.binance_created_ms) - 60_000);
      const startTime = Math.max(0, this.getNowMs() - 24 * 60 * 60 * 1000);
      const isChainOrder = order.payment_method === 'USDT_CHAIN';

      if (isChainOrder) {
        const deps = await this._fetchRecords('/v5/asset/deposit/query-record', startTime);
        const dep = deps.find((d) => {
          const tx = normalizeLookupKey(d.txID || d.txId);
          const tail = tx.replace(/^0X/, '');
          return tx === lookupKey || tail === lookupKey.replace(/^0X/, '');
        });
        if (dep) {
          return this._validateOnchainDeposit({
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
            `❌ <b>USDT Deposit Not Found on Bybit Yet</b>\n\n` +
            `• Network: <b>BSC (BEP20)</b>\n` +
            `• Make sure you sent exact <b>USDT</b> on <b>BEP20 (BSC)</b> to the shown address.\n` +
            `• Paste your blockchain <b>Transaction Hash (TxID)</b> (deposits usually appear within 1–3 minutes).`,
        };
      }

      const transfers = await this._fetchRecords('/v5/asset/deposit/query-internal-record', startTime);
      const tr = transfers.find((t) => normalizeLookupKey(t.id) === lookupKey);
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
          '• Make sure you sent <b>USDT</b> to our <b>Bybit UID</b> using Bybit internal transfer.\n' +
          '• Copy the <b>Transfer ID / Order ID</b> from your Bybit transfer receipt.\n' +
          '• If you just paid, wait 10–15 seconds and try again.',
      };
    } finally {
      this.inFlightTxKeys.delete(lookupKey);
      this.inFlightOrderCodes.delete(orderCode);
    }
  }

  _validateInternalTransfer({ tr, cleaned, lookupKey, order, expectedE8, minAllowedTimeMs, isTxAlreadyUsed }) {
    const idKey = normalizeLookupKey(tr.id);
    if (isTxAlreadyUsed(idKey) || isTxAlreadyUsed(lookupKey)) {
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
        userMessage: '⏳ Transfer is still processing on Bybit. Please wait a few seconds and retry.',
      };
    }
    if (status !== 2) {
      return {
        verified: false,
        code: 'DEPOSIT_FAILED_STATUS',
        userMessage: `❌ This transfer has a non-successful status (${status}). Please contact Customer Support.`,
      };
    }
    const timeMs = Number(tr.createdTime || 0);
    if (!timeMs || timeMs < minAllowedTimeMs) {
      return {
        verified: false,
        code: 'STALE_TX',
        isSecurityFlag: true,
        userMessage:
          '🚫 This payment was made <b>before</b> your current order was created. Old payments cannot be reused.',
      };
    }
    return this._finalize({ idKey, txKey: idKey, amount: tr.amount, tr, source: 'BYBIT_UID', timeMs, cleaned, lookupKey, order, expectedE8, payer: tr.address ? `Bybit ${tr.address}` : 'Bybit User', note: '' });
  }

  _validateOnchainDeposit({ dep, cleaned, lookupKey, order, expectedE8, minAllowedTimeMs, isTxAlreadyUsed }) {
    const txKey = normalizeLookupKey(dep.txID || dep.txId || lookupKey);
    const idKey = normalizeLookupKey(`DEP_${txKey}`);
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
        userMessage: `🚫 Wrong network (${dep.chain}). Only <b>BSC (BEP20)</b> is accepted.`,
      };
    }
    const expectedAddr = String(order.deposit_address || '').toLowerCase();
    if (expectedAddr && dep.toAddress && String(dep.toAddress).toLowerCase() !== expectedAddr) {
      return {
        verified: false,
        code: 'WRONG_RECEIVER',
        isSecurityFlag: true,
        userMessage: '🚫 This deposit was not sent to our official deposit address.',
      };
    }
    const status = Number(dep.status);
    if (status === 1 || status === 2 || status === 0) {
      return {
        verified: false,
        code: 'DEPOSIT_PENDING',
        userMessage:
          `⏳ <b>USDT Deposit Detected on BSC!</b>\n\n` +
          `Bybit is waiting for network confirmations. Please wait ~1 minute and retry.`,
      };
    }
    if (status !== 3 && status !== 11) {
      return {
        verified: false,
        code: 'DEPOSIT_FAILED_STATUS',
        userMessage: `❌ This deposit has an uncredited status (${status}) on Bybit. Please contact Customer Support.`,
      };
    }
    const timeMs = Number(dep.successAt || 0);
    if (!timeMs || timeMs < minAllowedTimeMs) {
      return {
        verified: false,
        code: 'STALE_TX',
        isSecurityFlag: true,
        userMessage: '🚫 This USDT deposit occurred before your order was created and cannot be reused.',
      };
    }
    return this._finalize({ idKey, txKey, amount: dep.amount, tr: dep, source: 'USDT_BSC', timeMs, cleaned, lookupKey, order, expectedE8, payer: 'Network: BSC', note: dep.toAddress || '' });
  }

  _finalize({ idKey, txKey, amount, tr, source, timeMs, cleaned, lookupKey, order, expectedE8, payer, note }) {
    const amountE8 = parseUsdtToE8(amount);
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

module.exports = { BybitPayService };
