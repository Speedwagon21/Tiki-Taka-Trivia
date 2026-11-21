"use strict";
const { html, raw } = require("./html");
const { formatMoney, formatTotals, feeFor } = require("./money");

const NOTICES = {
  connected: "Your Stripe account is connected.",
  saved: "Settings saved.",
  scanned: "Scan finished.",
  scan_failed: "We couldn't finish the scan. Please try again in a minute.",
  imported: "Recovery has started on those invoices.",
  nothing_to_import: "There are no failed invoices to recover right now.",
  enable_first: "Turn on recovery in the settings below first.",
  connect_failed: "Connecting to Stripe didn't work. Please try again.",
  logged_out: "You're logged out.",
};

function layout({ title, body, account }) {
  return html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title ? `${title} · Recoup` : "Recoup"}</title>
  <link rel="stylesheet" href="/style.css">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
</head>
<body>
  <header class="top">
    <a class="brand" href="/"><span class="mark" aria-hidden="true">↺</span> Recoup</a>
    ${account
      ? html`<form method="post" action="/logout"><input type="hidden" name="csrf" value="${account.csrf}"><button class="link">Log out</button></form>`
      : html`<a class="link" href="/connect">Log in with Stripe</a>`}
  </header>
  <main>${body}</main>
</body>
</html>`.toString();
}

function notice(key) {
  const text = NOTICES[key];
  return text ? html`<p class="notice" role="status">${text}</p>` : "";
}

function landing({ loggedIn, noticeKey }) {
  return layout({
    title: null,
    body: html`
      ${notice(noticeKey)}
      <section class="hero">
        <p class="eyebrow">For subscription businesses on Stripe</p>
        <h1>Get back the revenue you lose to failed card payments.</h1>
        <p class="sub">Expired cards and bank declines quietly cancel paying customers. Recoup retries charges at better times and sends friendly emails with a one-click link to update their card.</p>
        <a class="button" href="${loggedIn ? "/app" : "/connect"}">${loggedIn ? "Open your dashboard" : "Connect Stripe for a free scan"}</a>
        <p class="fine">The scan only reads your invoices and is free. You only pay a share of the money we actually recover.</p>
      </section>
      <section class="how">
        <div><h2>1. Free scan</h2><p>See how much revenue failed payments have put at risk in the last 90 days.</p></div>
        <div><h2>2. Turn on recovery</h2><p>Smart retries plus a three-email sequence, sent in your business's name.</p></div>
        <div><h2>3. Pay on results</h2><p>15% of what we recover. Nothing if we don't recover anything.</p></div>
      </section>`,
  });
}

function message({ title, text }) {
  return layout({ title, body: html`<section class="hero small"><h1>${title}</h1><p class="sub">${text}</p></section>` });
}

function stat(label, value, detail) {
  return html`<div class="stat"><p class="label">${label}</p><p class="value">${value}</p>${detail ? html`<p class="detail">${detail}</p>` : ""}</div>`;
}

const DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" });
const when = d => (d ? `${DATE.format(new Date(d))} UTC` : "");

function describeStep(step) {
  if (!step) return "";
  const what = step.kind === "retry" ? "Retry charge" : `${step.template[0].toUpperCase()}${step.template.slice(1)} email`;
  return `${what} · ${when(step.due_at)}`;
}

function scanCard(account) {
  const scan = account.last_scan;
  if (!scan) {
    return html`<section class="card"><h2>Free scan</h2><p>We haven't scanned your account yet.</p>
      <form method="post" action="/app/scan"><input type="hidden" name="csrf" value="${account.csrf}"><button class="button">Run scan</button></form></section>`;
  }
  return html`<section class="card scan">
    <h2>Last ${scan.days} days</h2>
    <p class="big">${formatTotals(scan.atRisk)} <span>unpaid after failed payments</span></p>
    <p>${scan.failedCount} failed invoice${scan.failedCount === 1 ? "" : "s"} from ${scan.customersAffected} customer${scan.customersAffected === 1 ? "" : "s"}.
      ${scan.recoveredCount ? `Stripe's own retries later collected ${formatTotals(scan.alreadyRecovered)} on ${scan.recoveredCount} more.` : ""}</p>
    ${scan.truncated ? html`<p class="detail">We looked at your most recent ${scan.invoicesScanned} invoices.</p>` : ""}
    <div class="row">
      ${scan.failedCount
        ? html`<form method="post" action="/app/import"><input type="hidden" name="csrf" value="${account.csrf}"><button class="button">Start recovering these</button></form>`
        : ""}
      <form method="post" action="/app/scan"><input type="hidden" name="csrf" value="${account.csrf}"><button class="button ghost">Scan again</button></form>
    </div>
    <p class="detail">Scanned ${when(account.last_scan_at)}.</p>
  </section>`;
}

const STATUS_LABEL = { active: "In progress", recovered: "Recovered", lost: "Not recovered" };
const BY_LABEL = { retry: "by retry", customer: "by customer", other: "outside Recoup" };

function casesTable(cases) {
  if (!cases.length) {
    return html`<p class="empty">No recoveries yet. New failed payments show up here as soon as they happen.</p>`;
  }
  return html`<div class="table-wrap"><table>
    <thead><tr><th>Customer</th><th>Amount</th><th>Status</th><th>Next step</th></tr></thead>
    <tbody>${cases.map(c => html`<tr>
      <td data-label="Customer"><strong>${c.customer_name || c.customer_email || c.stripe_customer_id || "Unknown"}</strong>
        ${c.customer_name && c.customer_email ? html`<br><span class="detail">${c.customer_email}</span>` : ""}</td>
      <td data-label="Amount">${formatMoney(c.status === "recovered" ? c.recovered_amount : c.amount_due, c.currency)}</td>
      <td data-label="Status"><span class="pill ${c.status}">${STATUS_LABEL[c.status]}</span>
        ${c.recovered_by ? html`<br><span class="detail">${BY_LABEL[c.recovered_by]}</span>` : ""}</td>
      <td data-label="${c.status === "active" ? "Next step" : "Closed"}" class="detail">${c.status === "active" ? describeStep(c.next_step) : when(c.recovered_at || c.updated_at)}</td>
    </tr>`)}</tbody>
  </table></div>`;
}

function dashboard({ account, stats, cases, noticeKey }) {
  const finished = stats.recoveredAllTime + stats.lostAllTime;
  const rate = finished ? `${Math.round((stats.recoveredAllTime / finished) * 100)}%` : "—";
  const fees = {};
  for (const [cur, amt] of Object.entries(stats.billableThisMonth)) fees[cur] = feeFor(amt, account.fee_bps);

  return layout({
    title: "Dashboard",
    account,
    body: html`
      ${notice(noticeKey)}
      <div class="heading">
        <h1>${account.business_name || "Your account"}</h1>
        <span class="pill ${account.recovery_enabled && account.connected ? "recovered" : "lost"}">
          ${!account.connected ? "Stripe disconnected" : account.recovery_enabled ? "Recovery on" : "Recovery off"}</span>
      </div>
      ${!account.recovery_enabled
        ? html`<p class="callout">Recovery is off, so nothing is sent to your customers yet. Check the email settings below, then switch it on.</p>`
        : ""}
      ${scanCard(account)}
      <section class="stats">
        ${stat("In recovery", formatTotals(stats.active.totals), `${stats.active.count} invoice${stats.active.count === 1 ? "" : "s"}`)}
        ${stat("Recovered this month", formatTotals(stats.recoveredThisMonth.totals), `${stats.recoveredThisMonth.count} invoice${stats.recoveredThisMonth.count === 1 ? "" : "s"}`)}
        ${stat("Recovery rate", rate, "of finished cases")}
        ${stat("Fee this month", formatTotals(fees), `${account.fee_bps / 100}% of what we recovered`)}
      </section>
      <section class="card">
        <h2>Recoveries</h2>
        ${casesTable(cases)}
      </section>
      <section class="card">
        <h2>Settings</h2>
        <form method="post" action="/app/settings" class="settings">
          <input type="hidden" name="csrf" value="${account.csrf}">
          <label>Business name <span class="detail">Shown in subjects and sign-offs</span>
            <input name="business_name" maxlength="80" value="${account.business_name || ""}" required></label>
          <label>Sender name <span class="detail">Who emails appear to come from</span>
            <input name="sender_name" maxlength="80" value="${account.sender_name || ""}" placeholder="${account.business_name || ""} Billing"></label>
          <label>Reply-to email <span class="detail">Where customer replies go</span>
            <input name="support_email" type="email" maxlength="200" value="${account.support_email || ""}" required></label>
          <label class="check"><input type="checkbox" name="recovery_enabled" value="1" ${raw(account.recovery_enabled ? "checked" : "")}>
            Recover failed payments automatically (retries and emails)</label>
          <button class="button">Save settings</button>
        </form>
        <details class="tip"><summary>Tip: let Recoup handle retries</summary>
          <p>In your Stripe dashboard under <em>Billing → Revenue recovery</em>, set failed subscriptions to stay <em>past due</em> rather than cancel, and turn off Stripe's customer emails for failed payments, so customers don't get two sets of reminders.</p>
        </details>
      </section>`,
  });
}

module.exports = { landing, dashboard, message, NOTICES };
