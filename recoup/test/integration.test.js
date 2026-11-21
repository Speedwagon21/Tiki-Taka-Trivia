"use strict";
// End-to-end tests against a real Postgres database with a fake Stripe.
// Run with TEST_DATABASE_URL=postgres://... npm test (skipped otherwise).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPool, migrate } = require("../src/db");
const { createStore } = require("../src/store");
const { createEngine } = require("../src/engine");
const { createMailer } = require("../src/mailer");
const { createApp } = require("../src/app");
const { loadConfig } = require("../src/config");
const session = require("../src/session");
const { createFakeStripe, signedWebhook } = require("./helpers");

const DB = process.env.TEST_DATABASE_URL;
const WEBHOOK_SECRET = "whsec_test_secret";
const quiet = { log() {}, warn() {}, error() {} };

test("recovery flows", { skip: !DB && "set TEST_DATABASE_URL to run" }, async t => {
  const pool = createPool(DB);
  await migrate(pool);
  await migrate(pool); // idempotent
  t.after(() => pool.end());

  const config = loadConfig({
    BASE_URL: "http://recoup.test",
    STRIPE_CLIENT_ID: "ca_test",
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    SESSION_SECRET: "x".repeat(40),
  });

  async function setup() {
    await pool.query("TRUNCATE accounts, processed_events CASCADE");
    const stripe = createFakeStripe();
    const store = createStore(pool);
    const mailer = createMailer({ log() {} });
    const engine = createEngine({ store, stripe, mailer, baseUrl: config.baseUrl, log: quiet });
    const app = createApp({ config, store, stripe, engine, log: quiet });
    const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    const http = (path, init = {}) => fetch(base + path, { redirect: "manual", ...init });
    const webhook = async (event) => {
      const full = { id: `evt_${Math.random().toString(36).slice(2)}`, created: Math.floor(Date.now() / 1000), ...event };
      const { body, header } = signedWebhook(full, WEBHOOK_SECRET);
      const res = await http("/webhooks/stripe", {
        method: "POST", body, headers: { "content-type": "application/json", "stripe-signature": header },
      });
      return { status: res.status, json: await res.json().catch(() => null), event: full };
    };
    const account = await store.upsertAccount("acct_merchant1", { businessName: "Acme", supportEmail: "help@acme.test" });
    const enable = () => store.updateSettings(account.id, { businessName: "Acme", supportEmail: "help@acme.test", recoveryEnabled: true });
    const makeDue = caseId => pool.query("UPDATE recovery_steps SET due_at = now() - interval '1 minute' WHERE case_id = $1 AND status = 'pending'", [caseId]);
    const steps = async caseId => (await pool.query("SELECT kind, status, result FROM recovery_steps WHERE case_id = $1 ORDER BY step_index", [caseId])).rows;
    return { stripe, store, mailer, engine, http, webhook, account, enable, makeDue, steps };
  }

  await t.test("a failed payment opens a case only when recovery is on, and duplicates are ignored", async () => {
    const { stripe, store, webhook, account, enable, steps } = await setup();
    const invoice = stripe.addInvoice({ id: "in_a", amount_remaining: 4900 });
    const failed = { type: "invoice.payment_failed", account: "acct_merchant1", data: { object: invoice } };

    assert.equal((await webhook(failed)).json.outcome, "ignored");
    await enable();
    const first = await webhook(failed);
    assert.equal(first.json.outcome, "opened");

    // Same event delivered twice
    const { body, header } = signedWebhook(first.event, WEBHOOK_SECRET);
    assert.ok(body && header);
    const again = await webhook({ ...failed });
    assert.equal(again.json.outcome, "exists");

    const kase = await store.getCaseByInvoice(account.id, "in_a");
    assert.equal(kase.status, "active");
    assert.equal(Number(kase.amount_due), 4900);
    assert.equal((await steps(kase.id)).length, 7);
  });

  await t.test("replayed webhook events are processed once", async () => {
    const { stripe, http, enable } = await setup();
    await enable();
    const invoice = stripe.addInvoice({ id: "in_r", amount_remaining: 1000 });
    const event = { id: "evt_fixed", created: Math.floor(Date.now() / 1000), type: "invoice.payment_failed", account: "acct_merchant1", data: { object: invoice } };
    const send = () => {
      const { body, header } = signedWebhook(event, WEBHOOK_SECRET);
      return http("/webhooks/stripe", { method: "POST", body, headers: { "content-type": "application/json", "stripe-signature": header } }).then(r => r.json());
    };
    assert.equal((await send()).outcome, "opened");
    assert.equal((await send()).duplicate, true);
  });

  await t.test("bad webhook signatures are rejected", async () => {
    const { http } = await setup();
    const res = await http("/webhooks/stripe", {
      method: "POST", body: "{}", headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=bad" },
    });
    assert.equal(res.status, 400);
  });

  await t.test("emails go out, a declined retry is logged, and a later retry recovers the money", async () => {
    const { stripe, store, mailer, engine, webhook, account, enable, makeDue, steps } = await setup();
    await enable();
    const invoice = stripe.addInvoice({ id: "in_b", amount_remaining: 9900 });
    await webhook({ type: "invoice.payment_failed", account: "acct_merchant1", data: { object: invoice } });
    const kase = await store.getCaseByInvoice(account.id, "in_b");

    // Only the first email is due right away
    assert.deepEqual(await engine.processDueSteps(), ["done"]);
    assert.equal(mailer.outbox.length, 1);
    const email = mailer.outbox[0];
    assert.equal(email.to, "dana@customer.test");
    assert.equal(email.replyTo, "help@acme.test");
    assert.match(email.subject, /Acme/);
    assert.ok(email.text.includes(`http://recoup.test/pay/${kase.link_token}`));
    assert.deepEqual(await engine.processDueSteps(), []);

    // Next retry declines, the one after succeeds
    stripe.setPayOutcomes("in_b", ["decline", "succeed"]);
    await pool.query(
      "UPDATE recovery_steps SET due_at = now() - interval '1 minute' WHERE case_id = $1 AND step_index = 1", [kase.id]);
    assert.deepEqual(await engine.processDueSteps(), ["done"]);
    assert.ok(await store.hasEvent(kase.id, "retry_failed"));

    await makeDue(kase.id);
    const results = await engine.processDueSteps();
    assert.ok(results.includes("recovered"), `results: ${results}`);
    const done = await store.getCaseByInvoice(account.id, "in_b");
    assert.equal(done.status, "recovered");
    assert.equal(done.recovered_by, "retry");
    assert.equal(Number(done.recovered_amount), 9900);
    assert.ok((await steps(kase.id)).every(s => s.status !== "pending"));

    // Stripe's own invoice.paid webhook afterwards changes nothing
    assert.equal((await webhook({ type: "invoice.paid", account: "acct_merchant1", data: { object: stripe.invoicesById.get("in_b") } })).json.outcome, "ignored");
  });

  await t.test("a customer who clicks the email link and pays is credited to the customer", async () => {
    const { stripe, store, http, webhook, account, enable } = await setup();
    await enable();
    const invoice = stripe.addInvoice({ id: "in_c", amount_remaining: 2500 });
    await webhook({ type: "invoice.payment_failed", account: "acct_merchant1", data: { object: invoice } });
    const kase = await store.getCaseByInvoice(account.id, "in_c");

    const res = await http(`/pay/${kase.link_token}`);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "https://invoice.stripe.test/in_c");

    const paid = stripe.markPaid("in_c");
    assert.equal((await webhook({ type: "invoice.paid", account: "acct_merchant1", data: { object: paid } })).json.outcome, "recovered");
    const done = await store.getCaseByInvoice(account.id, "in_c");
    assert.equal(done.recovered_by, "customer");

    // The link now shows a thank-you page instead of redirecting
    const after = await http(`/pay/${kase.link_token}`);
    assert.equal(after.status, 200);
    assert.match(await after.text(), /already been made/);
    assert.equal((await http("/pay/not-a-token")).status, 404);
  });

  await t.test("payments made outside Recoup close the case without a fee", async () => {
    const { stripe, store, engine, webhook, account, enable } = await setup();
    await enable();
    const invoice = stripe.addInvoice({ id: "in_d", amount_remaining: 3000 });
    await webhook({ type: "invoice.payment_failed", account: "acct_merchant1", data: { object: invoice } });
    stripe.markPaid("in_d");
    assert.deepEqual(await engine.processDueSteps(), ["closed"]);
    const done = await store.getCaseByInvoice(account.id, "in_d");
    assert.equal(done.status, "recovered");
    assert.equal(done.recovered_by, "other");
    const stats = await store.stats(account.id, new Date(0));
    assert.deepEqual(stats.billableThisMonth, {});
    assert.deepEqual(stats.recoveredThisMonth.totals, { usd: 3000 });
  });

  await t.test("a case is marked lost after the whole sequence fails", async () => {
    const { stripe, store, mailer, engine, webhook, account, enable, makeDue } = await setup();
    await enable();
    const invoice = stripe.addInvoice({ id: "in_e", amount_remaining: 1500 });
    await webhook({ type: "invoice.payment_failed", account: "acct_merchant1", data: { object: invoice } });
    const kase = await store.getCaseByInvoice(account.id, "in_e");
    await makeDue(kase.id);
    const results = await engine.processDueSteps();
    assert.equal(results.length, 7);
    assert.equal(mailer.outbox.length, 3);
    assert.equal((await store.getCaseByInvoice(account.id, "in_e")).status, "lost");
    const stats = await store.stats(account.id, new Date(0));
    assert.equal(stats.lostAllTime, 1);
  });

  await t.test("nothing runs while recovery is switched off or Stripe is disconnected", async () => {
    const { stripe, store, engine, webhook, account, enable, makeDue } = await setup();
    await enable();
    const invoice = stripe.addInvoice({ id: "in_f", amount_remaining: 1500 });
    await webhook({ type: "invoice.payment_failed", account: "acct_merchant1", data: { object: invoice } });
    const kase = await store.getCaseByInvoice(account.id, "in_f");
    await makeDue(kase.id);

    await store.updateSettings(account.id, { businessName: "Acme", supportEmail: "help@acme.test", recoveryEnabled: false });
    assert.deepEqual(await engine.processDueSteps(), []);

    await enable();
    assert.equal((await webhook({ type: "account.application.deauthorized", account: "acct_merchant1", data: { object: {} } })).json.outcome, "disconnected");
    assert.deepEqual(await engine.processDueSteps(), []);
    assert.equal((await store.getAccount(account.id)).connected, false);
  });

  await t.test("a voided invoice stops the sequence", async () => {
    const { stripe, store, webhook, account, enable } = await setup();
    await enable();
    const invoice = stripe.addInvoice({ id: "in_g", amount_remaining: 1500 });
    await webhook({ type: "invoice.payment_failed", account: "acct_merchant1", data: { object: invoice } });
    await webhook({ type: "invoice.voided", account: "acct_merchant1", data: { object: { ...invoice, status: "void" } } });
    assert.equal((await store.getCaseByInvoice(account.id, "in_g")).status, "lost");
  });

  await t.test("connect, scan, dashboard, settings and import over HTTP", async () => {
    const { stripe, store, http } = await setup();
    await pool.query("TRUNCATE accounts CASCADE");
    stripe.addInvoice({ id: "in_h", amount_remaining: 4900, attempt_count: 2 });
    stripe.addInvoice({ id: "in_i", amount_remaining: 0, amount_paid: 9900, status: "paid", attempt_count: 3 });

    const start = await http("/connect");
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("location"));
    assert.equal(location.host, "connect.stripe.com");
    assert.equal(location.searchParams.get("redirect_uri"), "http://recoup.test/connect/callback");
    const state = location.searchParams.get("state");
    const stateCookie = start.headers.get("set-cookie").split(";")[0];

    // Forged state is refused
    const forged = await http(`/connect/callback?code=good_code&state=wrong`, { headers: { cookie: stateCookie } });
    assert.equal(forged.headers.get("location"), "/?notice=connect_failed");

    const cb = await http(`/connect/callback?code=good_code&state=${state}`, { headers: { cookie: stateCookie } });
    assert.equal(cb.headers.get("location"), "/app?notice=connected");
    const sessionCookie = cb.headers.getSetCookie().find(c => c.startsWith("recoup_session=")).split(";")[0];
    const cookie = { cookie: sessionCookie };

    const account = await store.getAccountByStripeId("acct_merchant1");
    assert.equal(account.business_name, "Acme Analytics");
    assert.equal(account.recovery_enabled, false);
    assert.equal(account.last_scan.failedCount, 1);

    const page = await (await http("/app", { headers: cookie })).text();
    assert.match(page, /\$49\.00/);
    assert.match(page, /Recovery is off/);
    assert.match(page, /Stripe&#39;s own retries later collected \$99\.00/);

    // Logged-out visitors are sent to connect
    assert.equal((await http("/app")).headers.get("location"), "/connect");

    const csrf = session.csrfToken(account.id, config.sessionSecret);
    const form = body => ({ method: "POST", headers: { ...cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });

    // Import refuses while recovery is off
    assert.equal((await http("/app/import", form({ csrf }))).headers.get("location"), "/app?notice=enable_first");

    // Settings need a valid CSRF token
    assert.equal((await http("/app/settings", form({ csrf: "nope", business_name: "X" }))).status, 403);
    const saved = await http("/app/settings", form({ csrf, business_name: "Acme", sender_name: "Acme Billing", support_email: "billing@acme.test", recovery_enabled: "1" }));
    assert.equal(saved.headers.get("location"), "/app?notice=saved");
    const updated = await store.getAccount(account.id);
    assert.equal(updated.recovery_enabled, true);
    assert.equal(updated.sender_name, "Acme Billing");

    const imported = await http("/app/import", form({ csrf }));
    assert.equal(imported.headers.get("location"), "/app?notice=imported");
    assert.equal((await store.getCaseByInvoice(account.id, "in_h")).status, "active");
    assert.equal(await store.getCaseByInvoice(account.id, "in_i"), null);
    assert.equal((await http("/app/import", form({ csrf }))).headers.get("location"), "/app?notice=nothing_to_import");

    const after = await (await http("/app", { headers: cookie })).text();
    assert.match(after, /Dana Smith/);
    assert.match(after, /In progress/);

    // Names from Stripe are escaped on the page
    await pool.query("UPDATE recovery_cases SET customer_name = '<img src=x onerror=alert(1)>'");
    assert.doesNotMatch(await (await http("/app", { headers: cookie })).text(), /<img src=x/);

    const out = await http("/logout", form({ csrf }));
    assert.match(out.headers.get("set-cookie"), /recoup_session=;.*Max-Age=0/);
  });
});
