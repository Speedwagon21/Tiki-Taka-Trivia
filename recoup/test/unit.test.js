"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildSchedule, alignRetry, PLAN } = require("../src/schedule");
const { formatMoney, formatTotals, feeFor } = require("../src/money");
const session = require("../src/session");
const { renderEmail, TEMPLATES } = require("../src/emails");
const { summarizeInvoices } = require("../src/scan");
const { html, raw } = require("../src/html");
const { loadConfig, assertConfig } = require("../src/config");

test("schedule follows the plan, emails first and retries aligned to 15:00 UTC", () => {
  const failedAt = new Date("2026-03-02T09:30:00Z");
  const steps = buildSchedule(failedAt);
  assert.equal(steps.length, PLAN.length);
  assert.equal(steps[0].kind, "email");
  assert.equal(steps[0].template, "first");
  assert.equal(steps[0].dueAt.toISOString(), failedAt.toISOString());
  for (const step of steps.filter(s => s.kind === "retry")) {
    assert.equal(step.dueAt.getUTCHours(), 15);
    assert.equal(step.dueAt.getUTCMinutes(), 0);
  }
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i].dueAt >= steps[i - 1].dueAt, "steps stay in order");
  assert.deepEqual(steps.filter(s => s.kind === "email").map(s => s.template), ["first", "reminder", "final"]);
});

test("retry alignment never moves a retry earlier", () => {
  assert.equal(alignRetry(new Date("2026-03-03T09:00:00Z")).toISOString(), "2026-03-03T15:00:00.000Z");
  assert.equal(alignRetry(new Date("2026-03-03T15:00:00Z")).toISOString(), "2026-03-03T15:00:00.000Z");
  assert.equal(alignRetry(new Date("2026-03-03T15:30:00Z")).toISOString(), "2026-03-04T15:00:00.000Z");
  assert.equal(alignRetry(new Date("2026-03-31T22:00:00Z")).toISOString(), "2026-04-01T15:00:00.000Z");
});

test("money formatting handles minor units and zero-decimal currencies", () => {
  assert.equal(formatMoney(123456, "usd"), "$1,234.56");
  assert.equal(formatMoney(5000, "jpy"), "¥5,000");
  assert.equal(formatTotals({ usd: 1000, eur: 50000 }), "€500.00 + $10.00");
  assert.equal(formatTotals({}), "$0.00");
  assert.equal(feeFor(10000, 1500), 1500);
  assert.equal(feeFor(333, 1500), 50);
});

test("sessions and CSRF tokens can't be forged", () => {
  const secret = "s".repeat(32);
  const cookie = session.encodeSession("acct-1", secret);
  assert.equal(session.decodeSession(cookie, secret), "acct-1");
  assert.equal(session.decodeSession(cookie.replace("acct-1", "acct-2"), secret), null);
  assert.equal(session.decodeSession(cookie, "t".repeat(32)), null);
  assert.equal(session.decodeSession("garbage", secret), null);
  assert.equal(session.decodeSession(undefined, secret), null);
  const csrf = session.csrfToken("acct-1", secret);
  assert.ok(session.checkCsrf("acct-1", csrf, secret));
  assert.ok(!session.checkCsrf("acct-2", csrf, secret));
  assert.ok(!session.checkCsrf("acct-1", "", secret));
  assert.deepEqual(session.parseCookies("a=1; b=x%20y"), { a: "1", b: "x y" });
});

test("every email template includes the amount, link and business name, and escapes HTML", () => {
  for (const template of TEMPLATES) {
    const email = renderEmail({
      template,
      businessName: "Acme <Pro>",
      customerName: "Dana Smith",
      amount: 4900,
      currency: "usd",
      link: "https://recoup.test/pay/abc",
      supportEmail: "help@acme.test",
    });
    assert.match(email.subject, /Acme <Pro>/);
    assert.match(email.text, /\$49\.00/);
    assert.match(email.text, /https:\/\/recoup\.test\/pay\/abc/);
    assert.match(email.text, /^Hi Dana,/);
    assert.match(email.html, /Acme &lt;Pro&gt;/);
    assert.doesNotMatch(email.html, /Acme <Pro>/);
    assert.match(email.html, /href="https:\/\/recoup\.test\/pay\/abc"/);
  }
  assert.throws(() => renderEmail({ template: "nope" }), /Unknown email template/);
});

test("scan summary separates unpaid failures from payments that recovered", () => {
  const invoices = [
    { id: "in_1", status: "open", attempt_count: 2, amount_remaining: 4900, currency: "usd", customer: "cus_a" },
    { id: "in_2", status: "uncollectible", attempt_count: 4, amount_remaining: 9900, currency: "usd", customer: "cus_b" },
    { id: "in_3", status: "open", attempt_count: 1, amount_remaining: 2000, currency: "eur", customer: "cus_a" },
    { id: "in_4", status: "open", attempt_count: 0, amount_remaining: 2000, currency: "usd", customer: "cus_c" },
    { id: "in_5", status: "paid", attempt_count: 3, amount_paid: 4900, currency: "usd", customer: "cus_d" },
    { id: "in_6", status: "paid", attempt_count: 1, amount_paid: 4900, currency: "usd", customer: "cus_e" },
    { id: "in_7", status: "void", attempt_count: 2, amount_remaining: 4900, currency: "usd", customer: "cus_f" },
  ];
  const s = summarizeInvoices(invoices, { now: new Date("2026-01-01T00:00:00Z") });
  assert.equal(s.failedCount, 3);
  assert.equal(s.customersAffected, 2);
  assert.deepEqual(s.atRisk, { usd: 14800, eur: 2000 });
  assert.equal(s.recoveredCount, 1);
  assert.deepEqual(s.alreadyRecovered, { usd: 4900 });
  assert.deepEqual(s.failedInvoiceIds, ["in_1", "in_2", "in_3"]);
  assert.equal(s.invoicesScanned, 7);
});

test("html template escapes values unless marked raw", () => {
  const name = "<script>alert(1)</script>";
  assert.equal(html`<p>${name}</p>`.toString(), "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
  assert.equal(html`<p>${raw("<b>ok</b>")}</p>`.toString(), "<p><b>ok</b></p>");
  assert.equal(html`<ul>${["a", "<b>"].map(x => html`<li>${x}</li>`)}</ul>`.toString(), "<ul><li>a</li><li>&lt;b&gt;</li></ul>");
});

test("config requires the essentials and a long session secret", () => {
  assert.throws(() => assertConfig(loadConfig({})), /DATABASE_URL.*STRIPE_SECRET_KEY.*SESSION_SECRET/);
  const ok = loadConfig({
    DATABASE_URL: "x", STRIPE_SECRET_KEY: "x", STRIPE_CLIENT_ID: "x", STRIPE_WEBHOOK_SECRET: "x",
    SESSION_SECRET: "short", BASE_URL: "https://app.test/",
  });
  assert.throws(() => assertConfig(ok), /at least 32/);
  assert.equal(ok.baseUrl, "https://app.test");
  assert.equal(ok.secureCookies, true);
});
