const { BinancePayService, NETWORK_PRIORITY } = require('./binancePay');
const { BybitPayService } = require('./bybitPay');

/**
 * Unified Hybrid Payment Gateway:
 *  - BINANCE_PAY               -> Binance Pay ID (via BinancePayService)
 *  - BYBIT_PAY                 -> Bybit UID Internal Transfer (via BybitPayService)
 *  - USDT_CHAIN (network=BSC)  -> Bybit USDT BSC (BEP20) Deposit Address & Auto-Verify
 *  - USDT_CHAIN (all others)   -> Binance USDT Deposit Addresses & Auto-Verify (TRC20, SOL, TON, Arbitrum, Polygon, ERC20, etc.)
 */
class HybridPayService {
  constructor({ getBinanceCredentials, getBybitCredentials, binanceFetchImpl, bybitFetchImpl }) {
    this.binance = new BinancePayService({
      getCredentials: getBinanceCredentials,
      fetchImpl: binanceFetchImpl,
    });
    this.bybit = new BybitPayService({
      getCredentials: getBybitCredentials,
      fetchImpl: bybitFetchImpl,
    });
  }

  get timeOffsetMs() {
    return this.binance.lastTimeSyncAt >= this.bybit.lastTimeSyncAt
      ? this.binance.timeOffsetMs
      : this.bybit.timeOffsetMs;
  }

  getBinanceNowMs() {
    if (this.binance.lastTimeSyncAt > 0) {
      return this.binance.getBinanceNowMs();
    }
    if (this.bybit.lastTimeSyncAt > 0) {
      return this.bybit.getNowMs();
    }
    return Date.now();
  }

  async syncServerTime(force = false) {
    await Promise.allSettled([
      this.binance.syncServerTime(force),
      this.bybit.syncServerTime(force),
    ]);
    return this.timeOffsetMs;
  }

  isBybitOrder(order) {
    if (!order) return false;
    if (order.payment_method === 'BYBIT_PAY') return true;
    if (
      order.payment_method === 'USDT_CHAIN' &&
      String(order.payment_network || '').trim().toUpperCase() === 'BSC'
    ) {
      return true;
    }
    return false;
  }

  async getUsdtDepositNetworks(forceRefresh = false) {
    let binanceNets = [];
    let binanceErr = null;
    try {
      binanceNets = await this.binance.getUsdtDepositNetworks(forceRefresh);
    } catch (err) {
      binanceErr = err;
    }

    // Remove Binance's BSC and inject Bybit's BSC network in priority order
    const nonBscBinanceNets = binanceNets
      .filter((n) => String(n.network || '').toUpperCase() !== 'BSC')
      .map((n) => ({ ...n, provider: 'BINANCE' }));

    const bybitCreds = this.bybit.getCredentials() || {};
    const hasBybitKeys = Boolean(bybitCreds.apiKey && bybitCreds.apiSecret);
    const merged = hasBybitKeys
      ? [...nonBscBinanceNets, this.bybit.getBscNetworkMeta()]
      : nonBscBinanceNets;

    if (merged.length === 0 && binanceErr) {
      throw binanceErr;
    }

    merged.sort((a, b) => {
      const idxA = NETWORK_PRIORITY.indexOf(a.network);
      const idxB = NETWORK_PRIORITY.indexOf(b.network);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.name.localeCompare(b.name);
    });

    return merged;
  }

  async getUsdtDepositAddress(networkCode) {
    const code = String(networkCode || '').trim().toUpperCase();
    if (code === 'BSC') {
      return this.bybit.getUsdtDepositAddress('BSC');
    }
    return this.binance.getUsdtDepositAddress(code);
  }

  async prewarmUsdtNetworks() {
    await Promise.allSettled([
      this.bybit.prewarmUsdtNetworks(),
      (async () => {
        const creds = this.binance.getCredentials() || {};
        if (!creds.apiKey || !creds.apiSecret) return;
        const nets = await this.binance.getUsdtDepositNetworks(true);
        for (const topCode of ['TRX', 'SOL', 'TON']) {
          if (nets.some((n) => n.network === topCode)) {
            await this.binance.getUsdtDepositAddress(topCode).catch(() => {});
          }
        }
      })(),
    ]);
  }

  async verifyOrderPayment({ order, rawSubmittedId, isTxAlreadyUsed }) {
    if (this.isBybitOrder(order)) {
      return this.bybit.verifyOrderPayment({ order, rawSubmittedId, isTxAlreadyUsed });
    }
    return this.binance.verifyOrderPayment({ order, rawSubmittedId, isTxAlreadyUsed });
  }

  async testConnection() {
    const started = Date.now();
    const [binRes, bybRes] = await Promise.allSettled([
      this.binance.testConnection(),
      this.bybit.testConnection(),
    ]);

    const binanceDiag =
      binRes.status === 'fulfilled'
        ? binRes.value
        : { ok: false, error: binRes.reason?.message || 'Failed' };
    const bybitDiag =
      bybRes.status === 'fulfilled'
        ? bybRes.value
        : { ok: false, error: bybRes.reason?.message || 'Failed' };

    const mergedNets = await this.getUsdtDepositNetworks(false).catch(() => []);

    if (!binanceDiag.ok && !bybitDiag.ok) {
      throw new Error(
        `Binance: ${binanceDiag.error} | Bybit: ${bybitDiag.error}`
      );
    }

    return {
      ok: binanceDiag.ok && bybitDiag.ok,
      latencyMs: Date.now() - started,
      clockOffsetMs: this.timeOffsetMs,
      usdtNetworkCount: mergedNets.length,
      binance: binanceDiag,
      bybit: bybitDiag,
    };
  }
}

module.exports = { HybridPayService };
