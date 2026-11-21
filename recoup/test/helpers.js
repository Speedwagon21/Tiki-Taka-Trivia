"use strict";
const Stripe = require("stripe");

const realStripe = Stripe("sk_test_fake");

// A stand-in for the Stripe SDK with just the calls Recoup makes.
function createFakeStripe() {
  const invoices = new Map();
  const payOutcomes = new Map(); // invoice id -> array of "decline" | "succeed"
  const calls = [];

  const fake = {
    calls,
    invoicesById: invoices,
    addInvoice(invoice) {
      const full = {
        object: "invoice",
        status: "open",
        attempt_count: 1,
        currency: "usd",
        amount_paid: 0,
        customer: "cus_123",
        customer_email: "dana@customer.test",
        customer_name: "Dana Smith",
        hosted_invoice_url: `https://invoice.stripe.test/${invoice.id}`,
        created: Math.floor(Date.now() / 1000),
        ...invoice,
      };
      invoices.set(full.id, full);
      return full;
    },
    setPayOutcomes(id, outcomes) { payOutcomes.set(id, [...outcomes]); },
    markPaid(id) {
      const inv = invoices.get(id);
      Object.assign(inv, { status: "paid", amount_paid: inv.amount_remaining, amount_remaining: 0 });
      return inv;
    },
    invoices: {
      async retrieve(id, params, opts) {
        calls.push(["invoices.retrieve", id, opts?.stripeAccount]);
        const inv = invoices.get(id);
        if (!inv) throw Object.assign(new Error("No such invoice"), { code: "resource_missing" });
        return { ...inv };
      },
      async pay(id, params, opts) {
        calls.push(["invoices.pay", id, opts?.stripeAccount]);
        const outcome = (payOutcomes.get(id) || []).shift() || "decline";
        if (outcome === "succeed") return { ...fake.markPaid(id) };
        invoices.get(id).attempt_count += 1;
        throw Object.assign(new Error("Your card was declined."), { type: "StripeCardError", code: "card_declined", decline_code: "insufficient_funds" });
      },
      list(params, opts) {
        calls.push(["invoices.list", params, opts?.stripeAccount]);
        const items = [...invoices.values()].filter(i => i.created >= params.created.gte);
        return {
          async *[Symbol.asyncIterator]() { for (const i of items) yield { ...i }; },
        };
      },
    },
    oauth: {
      authorizeUrl: params => `https://connect.stripe.com/oauth/authorize?${new URLSearchParams(params)}`,
      async token({ code }) {
        if (code !== "good_code") throw new Error("invalid_grant");
        return { stripe_user_id: "acct_merchant1" };
      },
    },
    accounts: {
      async retrieve(id) {
        return { id, email: "owner@acme.test", business_profile: { name: "Acme Analytics", support_email: "help@acme.test" } };
      },
    },
    webhooks: realStripe.webhooks,
  };
  return fake;
}

function signedWebhook(payload, secret) {
  const body = JSON.stringify(payload);
  const header = realStripe.webhooks.generateTestHeaderString({ payload: body, secret });
  return { body, header };
}

module.exports = { createFakeStripe, signedWebhook };
