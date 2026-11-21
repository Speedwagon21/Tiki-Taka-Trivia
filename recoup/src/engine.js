"use strict";
const { buildSchedule } = require("./schedule");
const { renderEmail } = require("./emails");
const { isFailedUnpaid } = require("./scan");

// The recovery engine: opens cases when payments fail, works through each
// case's schedule of emails and retries, and closes cases when money arrives.
function createEngine({ store, stripe, mailer, baseUrl, log = console }) {
  const opts = stripeAccount => ({ stripeAccount });

  async function openCase(account, invoice, failedAt = new Date()) {
    if (!isFailedUnpaid(invoice)) return { created: false, skipped: "invoice is not an unpaid failed invoice" };
    const result = await store.openCase(account.id, invoice, buildSchedule(failedAt), failedAt);
    return result;
  }

  // Imports the failed invoices found by a scan, so recovery starts on them now.
  async function importInvoices(account, invoices) {
    let created = 0;
    for (const invoice of invoices) {
      if (!isFailedUnpaid(invoice)) continue;
      const result = await openCase(account, invoice);
      if (result.created) created++;
    }
    return created;
  }

  function linkFor(kase) {
    return `${baseUrl}/pay/${kase.link_token}`;
  }

  // Checks the invoice's live state before acting. Returns true if the case is closed.
  async function reconcile(kase, invoice) {
    if (invoice.status === "paid") {
      const by = (await store.hasEvent(kase.id, "link_clicked")) ? "customer" : "other";
      await store.markRecovered(kase.id, { amount: invoice.amount_paid, by });
      return true;
    }
    if (invoice.status === "void") {
      await store.markLost(kase.id, "Invoice was voided");
      return true;
    }
    return false;
  }

  async function runStep(step) {
    const kase = await store.getStepContext(step.case_id);
    if (!kase || kase.status !== "active") {
      await store.finishStep(step.id, "skipped", "Case closed");
      return "skipped";
    }

    let invoice;
    try {
      invoice = await stripe.invoices.retrieve(kase.stripe_invoice_id, {}, opts(kase.stripe_account_id));
    } catch (err) {
      // Leave it for the next pass (Stripe may be briefly unavailable), but give up eventually.
      const final = step.attempts >= 5;
      await store.finishStep(step.id, final ? "failed" : "pending", `Could not load invoice: ${err.message}`);
      if (final) await store.closeIfExhausted(kase.id);
      return final ? "failed" : "deferred";
    }

    if (await reconcile(kase, invoice)) {
      await store.finishStep(step.id, "skipped", `Invoice already ${invoice.status}`);
      return "closed";
    }

    if (step.kind === "email") {
      const to = invoice.customer_email || kase.customer_email;
      if (!to) {
        await store.finishStep(step.id, "skipped", "Customer has no email address");
        await store.closeIfExhausted(kase.id);
        return "skipped";
      }
      const message = renderEmail({
        template: step.template,
        businessName: kase.business_name,
        customerName: invoice.customer_name || kase.customer_name,
        amount: invoice.amount_remaining,
        currency: invoice.currency,
        link: linkFor(kase),
        supportEmail: kase.support_email,
      });
      try {
        await mailer.send({
          to,
          ...message,
          fromName: kase.sender_name || kase.business_name,
          replyTo: kase.support_email,
        });
      } catch (err) {
        const final = step.attempts >= 3;
        await store.finishStep(step.id, final ? "failed" : "pending", err.message);
        if (final) await store.closeIfExhausted(kase.id);
        return final ? "failed" : "deferred";
      }
      await store.finishStep(step.id, "done", `Sent ${step.template} email`);
      await store.addEvent(kase.id, "email_sent", `${step.template} email to ${to}`);
      await store.closeIfExhausted(kase.id);
      return "done";
    }

    // Retry the charge with whatever payment method the customer has on file now.
    try {
      const paid = await stripe.invoices.pay(kase.stripe_invoice_id, {}, opts(kase.stripe_account_id));
      if (paid.status === "paid") {
        await store.finishStep(step.id, "done", "Charge succeeded");
        await store.markRecovered(kase.id, { amount: paid.amount_paid, by: "retry" });
        return "recovered";
      }
      await store.finishStep(step.id, "done", `Invoice is ${paid.status} after retry`);
    } catch (err) {
      const reason = err.decline_code || err.code || err.message;
      await store.finishStep(step.id, "done", `Declined: ${reason}`);
      await store.addEvent(kase.id, "retry_failed", String(reason));
    }
    await store.closeIfExhausted(kase.id);
    return "done";
  }

  async function processDueSteps({ limit = 25 } = {}) {
    const steps = await store.claimDueSteps(limit);
    const results = [];
    for (const step of steps) {
      try {
        results.push(await runStep(step));
      } catch (err) {
        log.error(`[engine] step ${step.id} crashed:`, err);
        await store.finishStep(step.id, "pending", `Crashed: ${err.message}`).catch(() => {});
        results.push("error");
      }
    }
    return results;
  }

  // Handles a verified Connect webhook event. Safe to call more than once per event.
  async function handleEvent(event) {
    const stripeAccountId = event.account;
    if (event.type === "account.application.deauthorized") {
      if (stripeAccountId) await store.setConnected(stripeAccountId, false);
      return "disconnected";
    }
    if (!stripeAccountId) return "ignored";
    const account = await store.getAccountByStripeId(stripeAccountId);
    if (!account || !account.connected) return "ignored";

    const invoice = event.data.object;
    switch (event.type) {
      case "invoice.payment_failed": {
        if (!account.recovery_enabled) return "ignored";
        const result = await openCase(account, invoice, new Date(event.created * 1000));
        return result.created ? "opened" : "exists";
      }
      case "invoice.paid": {
        const kase = await store.getCaseByInvoice(account.id, invoice.id);
        if (!kase || kase.status !== "active") return "ignored";
        const by = (await store.hasEvent(kase.id, "link_clicked")) ? "customer" : "other";
        await store.markRecovered(kase.id, { amount: invoice.amount_paid, by });
        return "recovered";
      }
      case "invoice.voided": {
        const kase = await store.getCaseByInvoice(account.id, invoice.id);
        if (!kase) return "ignored";
        await store.markLost(kase.id, "Invoice was voided");
        return "lost";
      }
      default:
        return "ignored";
    }
  }

  // Where the "Update payment" button in emails goes. Returns { url } or { status }.
  async function resolvePaymentLink(token) {
    const kase = await store.getCaseByToken(token);
    if (!kase) return { status: "not_found" };
    const invoice = await stripe.invoices.retrieve(kase.stripe_invoice_id, {}, opts(kase.stripe_account_id));
    if (invoice.status === "paid") {
      await reconcile(kase, invoice);
      return { status: "paid", businessName: kase.business_name };
    }
    if (invoice.status === "void" || !invoice.hosted_invoice_url) {
      return { status: "unavailable", businessName: kase.business_name };
    }
    await store.addEvent(kase.id, "link_clicked", null);
    return { url: invoice.hosted_invoice_url };
  }

  return { openCase, importInvoices, runStep, processDueSteps, handleEvent, resolvePaymentLink };
}

module.exports = { createEngine };
