"use strict";
const { formatMoney } = require("./money");
const { escapeHtml } = require("./html");

const COPY = {
  first: {
    subject: biz => `Your payment to ${biz} didn't go through`,
    lead: "We tried to charge your card for your latest payment, but it was declined. This happens all the time, often because a card expired or was replaced.",
    ask: "Please update your payment details so your account stays active.",
  },
  reminder: {
    subject: biz => `Reminder: your ${biz} payment is still outstanding`,
    lead: "Just a quick reminder that your last payment is still unpaid. We'll try your card again, but updating it now is the fastest way to sort it out.",
    ask: "It takes less than a minute.",
  },
  final: {
    subject: biz => `Final notice: action needed for your ${biz} account`,
    lead: "We still haven't been able to collect your last payment, and this is our last reminder before your account may be interrupted.",
    ask: "Please update your payment details today to avoid losing access.",
  },
};

function renderEmail({ template, businessName, customerName, amount, currency, link, supportEmail }) {
  const copy = COPY[template];
  if (!copy) throw new Error(`Unknown email template: ${template}`);
  const biz = businessName || "us";
  const owed = formatMoney(amount, currency);
  const greeting = customerName ? `Hi ${customerName.split(" ")[0]},` : "Hi there,";
  const help = supportEmail
    ? `Questions? Just reply to this email or write to ${supportEmail}.`
    : "Questions? Just reply to this email.";

  const subject = copy.subject(biz);
  const text = [
    greeting,
    "",
    copy.lead,
    "",
    `Amount due: ${owed}`,
    "",
    `${copy.ask} Update your payment here:`,
    link,
    "",
    help,
    "",
    `Thanks,`,
    biz,
  ].join("\n");

  const e = escapeHtml;
  const htmlBody = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f5f5f4;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1c1917">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px">
    <p style="margin:0 0 16px">${e(greeting)}</p>
    <p style="margin:0 0 16px;line-height:1.5">${e(copy.lead)}</p>
    <p style="margin:0 0 24px;font-size:18px"><strong>Amount due: ${e(owed)}</strong></p>
    <p style="margin:0 0 24px;line-height:1.5">${e(copy.ask)}</p>
    <p style="margin:0 0 32px"><a href="${e(link)}" style="display:inline-block;background:#1c1917;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600">Update payment</a></p>
    <p style="margin:0 0 8px;color:#57534e;font-size:14px;line-height:1.5">${e(help)}</p>
    <p style="margin:0;color:#57534e;font-size:14px">Thanks,<br>${e(biz)}</p>
  </div>
</body></html>`;

  return { subject, text, html: htmlBody };
}

module.exports = { renderEmail, TEMPLATES: Object.keys(COPY) };
