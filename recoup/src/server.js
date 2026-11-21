"use strict";
const Stripe = require("stripe");
const { loadConfig, assertConfig } = require("./config");
const { createPool, migrate } = require("./db");
const { createStore } = require("./store");
const { createMailer } = require("./mailer");
const { createEngine } = require("./engine");
const { createApp } = require("./app");

async function main() {
  const config = loadConfig();
  assertConfig(config);

  const pool = createPool(config.databaseUrl);
  await migrate(pool);

  const stripe = Stripe(config.stripeSecretKey, { maxNetworkRetries: 2 });
  const store = createStore(pool);
  const mailer = createMailer(config);
  const engine = createEngine({ store, stripe, mailer, baseUrl: config.baseUrl });
  const app = createApp({ config, store, stripe, engine });

  const server = app.listen(config.port, () => console.log(`Recoup listening on ${config.baseUrl}`));

  let timer;
  if (config.runWorker) {
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const results = await engine.processDueSteps();
        if (results.length) console.log(`[worker] ran ${results.length} step(s): ${results.join(", ")}`);
      } catch (err) {
        console.error("[worker]", err);
      } finally {
        busy = false;
      }
    };
    timer = setInterval(tick, config.workerIntervalMs);
    setTimeout(tick, 5000);
  }

  const shutdown = () => {
    clearInterval(timer);
    server.close(() => pool.end().finally(() => process.exit(0)));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
