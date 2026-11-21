"use strict";
const path = require("node:path");
const express = require("express");
const views = require("./views");
const { scanAccount } = require("./scan");
const session = require("./session");

const SESSION_COOKIE = "recoup_session";
const STATE_COOKIE = "recoup_oauth_state";
const MONTH_SECONDS = 30 * 24 * 60 * 60;

function startOfMonthUtc(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function createApp({ config, store, stripe, engine, log = console }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use((req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self' https://connect.stripe.com; frame-ancestors 'none'",
    });
    next();
  });

  app.get("/healthz", (req, res) => res.send("ok"));

  // Stripe Connect webhooks need the raw body for signature checks, so this
  // route is registered before any body parser.
  app.post("/webhooks/stripe", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.get("stripe-signature"), config.stripeWebhookSecret);
    } catch (err) {
      return res.status(400).send(`Webhook signature check failed`);
    }
    if (!(await store.claimEvent(event.id))) return res.json({ received: true, duplicate: true });
    try {
      const outcome = await engine.handleEvent(event);
      res.json({ received: true, outcome });
    } catch (err) {
      log.error("[webhook] failed", event.type, err);
      await store.releaseEvent(event.id).catch(() => {});
      res.status(500).json({ error: "processing failed" });
    }
  });

  app.use(express.static(path.join(__dirname, "..", "public"), { maxAge: "1h" }));
  app.use(express.urlencoded({ extended: false, limit: "20kb" }));

  // Load the logged-in account, if any.
  app.use(async (req, res, next) => {
    try {
      const cookies = session.parseCookies(req.get("cookie"));
      const accountId = session.decodeSession(cookies[SESSION_COOKIE], config.sessionSecret);
      if (accountId) {
        const account = await store.getAccount(accountId);
        if (account) {
          account.csrf = session.csrfToken(account.id, config.sessionSecret);
          req.account = account;
        }
      }
      req.cookies = cookies;
      next();
    } catch (err) {
      next(err);
    }
  });

  const requireAccount = (req, res, next) => (req.account ? next() : res.redirect("/connect"));
  const requireCsrf = (req, res, next) =>
    session.checkCsrf(req.account.id, req.body.csrf, config.sessionSecret)
      ? next()
      : res.status(403).send(views.message({ title: "Session expired", text: "Please go back, reload the page and try again." }));

  const notice = req => (typeof req.query.notice === "string" ? req.query.notice : null);

  app.get("/", (req, res) => res.send(views.landing({ loggedIn: Boolean(req.account), noticeKey: notice(req) })));

  app.get("/connect", (req, res) => {
    const state = session.randomToken();
    res.set("Set-Cookie", session.cookie(STATE_COOKIE, state, { secure: config.secureCookies, maxAge: 600 }));
    res.redirect(
      stripe.oauth.authorizeUrl({
        response_type: "code",
        client_id: config.stripeClientId,
        scope: "read_write",
        redirect_uri: `${config.baseUrl}/connect/callback`,
        state,
      }),
    );
  });

  app.get("/connect/callback", async (req, res) => {
    const clearState = session.cookie(STATE_COOKIE, "", { secure: config.secureCookies, maxAge: 0 });
    const { code, state, error } = req.query;
    const expected = req.cookies[STATE_COOKIE];
    if (error || !code || !state || !expected || state !== expected) {
      res.set("Set-Cookie", clearState);
      return res.redirect("/?notice=connect_failed");
    }
    try {
      const token = await stripe.oauth.token({ grant_type: "authorization_code", code: String(code) });
      const stripeAccountId = token.stripe_user_id;
      let details = {};
      try {
        const acct = await stripe.accounts.retrieve(stripeAccountId);
        details = {
          businessName: acct.business_profile?.name || acct.settings?.dashboard?.display_name,
          supportEmail: acct.business_profile?.support_email || acct.email,
        };
      } catch (err) {
        log.warn("[connect] could not load account details", err.message);
      }
      const account = await store.upsertAccount(stripeAccountId, details);
      if (!account.last_scan) {
        try {
          const { summary } = await scanAccount(stripe, stripeAccountId);
          await store.saveScan(account.id, summary);
        } catch (err) {
          log.warn("[connect] first scan failed", err.message);
        }
      }
      res.set("Set-Cookie", [
        clearState,
        session.cookie(SESSION_COOKIE, session.encodeSession(account.id, config.sessionSecret), {
          secure: config.secureCookies,
          maxAge: MONTH_SECONDS,
        }),
      ]);
      res.redirect("/app?notice=connected");
    } catch (err) {
      log.error("[connect] failed", err.message);
      res.set("Set-Cookie", clearState);
      res.redirect("/?notice=connect_failed");
    }
  });

  app.post("/logout", requireAccount, requireCsrf, (req, res) => {
    res.set("Set-Cookie", session.cookie(SESSION_COOKIE, "", { secure: config.secureCookies, maxAge: 0 }));
    res.redirect("/?notice=logged_out");
  });

  app.get("/app", requireAccount, async (req, res, next) => {
    try {
      const [stats, cases] = await Promise.all([
        store.stats(req.account.id, startOfMonthUtc()),
        store.listCases(req.account.id),
      ]);
      res.send(views.dashboard({ account: req.account, stats, cases, noticeKey: notice(req) }));
    } catch (err) {
      next(err);
    }
  });

  app.post("/app/settings", requireAccount, requireCsrf, async (req, res, next) => {
    try {
      const clean = (v, max) => String(v || "").trim().slice(0, max);
      await store.updateSettings(req.account.id, {
        businessName: clean(req.body.business_name, 80),
        senderName: clean(req.body.sender_name, 80),
        supportEmail: clean(req.body.support_email, 200),
        recoveryEnabled: req.body.recovery_enabled === "1",
      });
      res.redirect("/app?notice=saved");
    } catch (err) {
      next(err);
    }
  });

  app.post("/app/scan", requireAccount, requireCsrf, async (req, res) => {
    try {
      const { summary } = await scanAccount(stripe, req.account.stripe_account_id);
      await store.saveScan(req.account.id, summary);
      res.redirect("/app?notice=scanned");
    } catch (err) {
      log.error("[scan] failed", err.message);
      res.redirect("/app?notice=scan_failed");
    }
  });

  app.post("/app/import", requireAccount, requireCsrf, async (req, res) => {
    if (!req.account.recovery_enabled) return res.redirect("/app?notice=enable_first");
    try {
      const { summary, invoices } = await scanAccount(stripe, req.account.stripe_account_id);
      await store.saveScan(req.account.id, summary);
      const created = await engine.importInvoices(req.account, invoices);
      res.redirect(`/app?notice=${created ? "imported" : "nothing_to_import"}`);
    } catch (err) {
      log.error("[import] failed", err.message);
      res.redirect("/app?notice=scan_failed");
    }
  });

  // The link in recovery emails. Sends the customer to Stripe's hosted invoice page.
  app.get("/pay/:token", async (req, res, next) => {
    try {
      const result = await engine.resolvePaymentLink(req.params.token);
      if (result.url) return res.redirect(303, result.url);
      if (result.status === "paid") {
        return res.send(views.message({ title: "You're all set", text: "This payment has already been made. Thank you!" }));
      }
      if (result.status === "unavailable") {
        return res.send(views.message({ title: "Nothing to pay", text: "This invoice can no longer be paid online. Please reply to the email you received if you have questions." }));
      }
      res.status(404).send(views.message({ title: "Link not found", text: "This payment link isn't valid." }));
    } catch (err) {
      next(err);
    }
  });

  app.use((req, res) => res.status(404).send(views.message({ title: "Not found", text: "That page doesn't exist." })));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    log.error("[http]", err);
    res.status(500).send(views.message({ title: "Something went wrong", text: "Please try again in a moment." }));
  });

  return app;
}

module.exports = { createApp, startOfMonthUtc };
