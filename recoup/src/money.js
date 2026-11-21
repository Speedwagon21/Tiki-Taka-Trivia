"use strict";

// Stripe amounts are in the currency's smallest unit. These currencies have none.
const ZERO_DECIMAL = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg",
  "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);

function formatMoney(amount, currency) {
  const code = String(currency || "usd").toLowerCase();
  const major = ZERO_DECIMAL.has(code) ? Number(amount) : Number(amount) / 100;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: code.toUpperCase() }).format(major);
  } catch {
    return `${major.toFixed(2)} ${code.toUpperCase()}`;
  }
}

// [{currency, amount}] -> "$1,200.00 + €90.00"
function formatTotals(totals) {
  const parts = Object.entries(totals || {})
    .filter(([, amount]) => Number(amount) > 0)
    .sort(([, a], [, b]) => Number(b) - Number(a))
    .map(([currency, amount]) => formatMoney(amount, currency));
  return parts.length ? parts.join(" + ") : formatMoney(0, "usd");
}

function feeFor(amount, feeBps) {
  return Math.round((Number(amount) * Number(feeBps)) / 10000);
}

module.exports = { formatMoney, formatTotals, feeFor };
