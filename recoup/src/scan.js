"use strict";

const DAY = 24 * 60 * 60;
const MAX_INVOICES = 3000;

// A failed invoice: still open (or written off) and Stripe has tried at least once.
function isFailedUnpaid(invoice) {
  return (
    (invoice.status === "open" || invoice.status === "uncollectible") &&
    (invoice.attempt_count || 0) > 0 &&
    (invoice.amount_remaining || 0) > 0
  );
}

// Paid, but only after one or more declines: revenue that was at risk and came back.
function isRecoveredAfterFailure(invoice) {
  return invoice.status === "paid" && (invoice.attempt_count || 0) > 1;
}

function add(totals, currency, amount) {
  totals[currency] = (totals[currency] || 0) + amount;
}

function summarizeInvoices(invoices, { days = 90, now = new Date() } = {}) {
  const atRisk = {};
  const alreadyRecovered = {};
  const customers = new Set();
  let failedCount = 0;
  let recoveredCount = 0;
  const failed = [];

  for (const invoice of invoices) {
    if (isFailedUnpaid(invoice)) {
      failedCount++;
      add(atRisk, invoice.currency, invoice.amount_remaining);
      if (invoice.customer) customers.add(typeof invoice.customer === "string" ? invoice.customer : invoice.customer.id);
      failed.push(invoice.id);
    } else if (isRecoveredAfterFailure(invoice)) {
      recoveredCount++;
      add(alreadyRecovered, invoice.currency, invoice.amount_paid || 0);
    }
  }

  return {
    days,
    scannedAt: now.toISOString(),
    invoicesScanned: invoices.length,
    failedCount,
    customersAffected: customers.size,
    atRisk,
    recoveredCount,
    alreadyRecovered,
    failedInvoiceIds: failed,
    truncated: invoices.length >= MAX_INVOICES,
  };
}

async function fetchRecentInvoices(stripe, stripeAccount, { days = 90, now = new Date() } = {}) {
  const since = Math.floor(now.getTime() / 1000) - days * DAY;
  const invoices = [];
  const iterator = stripe.invoices.list({ created: { gte: since }, limit: 100 }, { stripeAccount });
  for await (const invoice of iterator) {
    invoices.push(invoice);
    if (invoices.length >= MAX_INVOICES) break;
  }
  return invoices;
}

async function scanAccount(stripe, stripeAccount, options = {}) {
  const invoices = await fetchRecentInvoices(stripe, stripeAccount, options);
  return { summary: summarizeInvoices(invoices, options), invoices };
}

module.exports = { summarizeInvoices, scanAccount, isFailedUnpaid };
