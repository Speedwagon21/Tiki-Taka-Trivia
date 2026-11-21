"use strict";

// All settings come from the environment. See .env.example.
function loadConfig(env = process.env) {
  const baseUrl = (env.BASE_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, "");
  return {
    port: Number(env.PORT || 3000),
    baseUrl,
    secureCookies: baseUrl.startsWith("https://"),
    databaseUrl: env.DATABASE_URL,
    stripeSecretKey: env.STRIPE_SECRET_KEY,
    stripeClientId: env.STRIPE_CLIENT_ID,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,
    sessionSecret: env.SESSION_SECRET,
    resendApiKey: env.RESEND_API_KEY,
    emailFrom: env.EMAIL_FROM || "billing@example.com",
    workerIntervalMs: Number(env.WORKER_INTERVAL_MS || 5 * 60 * 1000),
    runWorker: env.RUN_WORKER !== "false",
  };
}

function assertConfig(config) {
  const required = ["databaseUrl", "stripeSecretKey", "stripeClientId", "stripeWebhookSecret", "sessionSecret"];
  const missing = required.filter(key => !config[key]);
  if (missing.length) {
    const names = missing.map(k => k.replace(/[A-Z]/g, c => "_" + c).toUpperCase());
    throw new Error(`Missing environment variables: ${names.join(", ")}`);
  }
  if (config.sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
}

module.exports = { loadConfig, assertConfig };
