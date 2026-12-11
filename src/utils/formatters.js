const E8 = 100_000_000n;
const UNLIMITED_QTY = 100000;

function isUnlimitedQty(maxQty) {
  return Number(maxQty) >= 1000;
}

function formatQtyUpper(maxQty) {
  return isUnlimitedQty(maxQty) ? 'Unlimited' : String(maxQty);
}

function formatQtyRange(minQty, maxQty) {
  return isUnlimitedQty(maxQty) ? `${minQty} – Unlimited` : `${minQty} – ${maxQty}`;
}

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseUsdtToE8(input) {
  if (typeof input === 'bigint') return input;
  if (input === null || input === undefined) {
    throw new Error('Invalid amount: empty');
  }
  const str = String(input).trim();
  const match = str.match(/^([+-])?(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new Error(`Invalid decimal amount: "${str}"`);
  }
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = BigInt(match[2]);
  const fracRaw = (match[3] || '').slice(0, 8).padEnd(8, '0');
  const frac = BigInt(fracRaw);
  return sign * (whole * E8 + frac);
}

function formatE8ToUsdt(valueE8, minDecimals = 2) {
  const val = BigInt(valueE8);
  const negative = val < 0n;
  const abs = negative ? -val : val;
  const whole = abs / E8;
  let fracStr = (abs % E8).toString().padStart(8, '0');
  fracStr = fracStr.replace(/0+$/, '');
  if (fracStr.length < minDecimals) {
    fracStr = fracStr.padEnd(minDecimals, '0');
  }
  const prefix = negative ? '-' : '';
  return fracStr.length > 0 ? `${prefix}${whole}.${fracStr}` : `${prefix}${whole}`;
}

/**
 * Calculates tiered pricing for a product (e.g. min 5: 5-10 standard, 11-Unlimited bulk).
 */
function calculateProductPricing(quantity, product = {}) {
  const qty = Number(quantity);
  const minQty = Math.max(1, Number(product.min_qty ?? 5));
  const maxQty = Math.max(minQty, Number(product.max_qty ?? UNLIMITED_QTY));
  const bulkMinQty = Math.max(minQty + 1, Number(product.bulk_min_qty ?? 11));
  const standardPriceStr = String(product.standard_price_usdt ?? '6.00');
  const bulkPriceStr = String(product.bulk_price_usdt ?? '4.00');

  if (!Number.isInteger(qty) || qty < minQty || qty > maxQty) {
    const unitWord = minQty === 1 ? 'account' : 'accounts';
    throw new Error(
      isUnlimitedQty(maxQty)
        ? `Minimum order is ${minQty} ${unitWord}.`
        : `Minimum order is ${minQty} ${unitWord} (allowed range: ${minQty}–${maxQty}).`
    );
  }

  const standardE8 = parseUsdtToE8(standardPriceStr);
  const bulkE8 = parseUsdtToE8(bulkPriceStr);
  const isBulk = qty >= bulkMinQty;
  const unitPriceE8 = isBulk ? bulkE8 : standardE8;
  const totalE8 = unitPriceE8 * BigInt(qty);
  const regularTotalE8 = standardE8 * BigInt(qty);
  const savingsE8 = regularTotalE8 > totalE8 ? regularTotalE8 - totalE8 : 0n;

  const bulkMinTotalE8 = bulkE8 * BigInt(bulkMinQty);
  const showBulkUpgradeTip = !isBulk && totalE8 >= bulkMinTotalE8;

  return {
    quantity: qty,
    minQty,
    bulkMinQty,
    maxQty,
    isBulk,
    unitPriceE8,
    totalE8,
    savingsE8,
    unitPriceFormatted: formatE8ToUsdt(unitPriceE8, 2),
    totalFormatted: formatE8ToUsdt(totalE8, 2),
    savingsFormatted: formatE8ToUsdt(savingsE8, 2),
    bulkMinTotalFormatted: formatE8ToUsdt(bulkMinTotalE8, 2),
    bulkPriceFormatted: formatE8ToUsdt(bulkE8, 2),
    standardPriceFormatted: formatE8ToUsdt(standardE8, 2),
    showBulkUpgradeTip,
  };
}

function formatTimestampUtc(ms) {
  if (!ms) return 'N/A';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return 'N/A';
  return d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function formatRemainingTime(expiresAtMs) {
  const diffMs = Number(expiresAtMs) - Date.now();
  if (diffMs <= 0) return 'Expired';
  const mins = Math.floor(diffMs / 60000);
  const secs = Math.floor((diffMs % 60000) / 1000);
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

module.exports = {
  E8,
  UNLIMITED_QTY,
  isUnlimitedQty,
  formatQtyUpper,
  formatQtyRange,
  escapeHtml,
  parseUsdtToE8,
  formatE8ToUsdt,
  calculateProductPricing,
  formatTimestampUtc,
  formatRemainingTime,
};
