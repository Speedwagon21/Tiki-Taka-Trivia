"use strict";

// Sends through Resend when RESEND_API_KEY is set; otherwise keeps messages
// in memory and logs them, which is what you want in development.
function createMailer({ resendApiKey, emailFrom, fetchImpl = fetch, log = console.log }) {
  if (!resendApiKey) {
    const outbox = [];
    return {
      outbox,
      async send(message) {
        outbox.push(message);
        log(`[mail:dev] to=${message.to} subject="${message.subject}"`);
        return { id: `dev_${outbox.length}` };
      },
    };
  }
  return {
    async send({ to, subject, text, html, fromName, replyTo }) {
      const res = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${resendApiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: fromName ? `${fromName.replace(/["<>]/g, "")} <${emailFrom}>` : emailFrom,
          to: [to],
          subject,
          text,
          html,
          ...(replyTo ? { reply_to: replyTo } : {}),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Resend ${res.status}: ${body.message || "send failed"}`);
      return { id: body.id };
    },
  };
}

module.exports = { createMailer };
