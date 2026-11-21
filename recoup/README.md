# Recoup

Recoup wins back subscription revenue lost to failed card payments. A business connects its Stripe account and gets a free scan showing how much money failed payments have left unpaid. When it switches recovery on, Recoup works through each failed invoice: it retries the card at better times and sends three emails, in the business's name, with a one-click link to pay with a new card. Recoup charges 15% of what it recovers.

![Dashboard](docs/dashboard.png)

## How it works

1. **Connect.** The business logs in with Stripe Connect (OAuth). Recoup never sees card numbers. Money stays in the business's own Stripe account.
2. **Scan.** Recoup reads the last 90 days of invoices and totals the ones still unpaid after a failed charge, plus what Stripe's own retries already collected.
3. **Recover.** Every new failed payment (from the `invoice.payment_failed` webhook), and any scanned invoice the business imports, gets this schedule:

   | When | Step |
   |---|---|
   | Right away | "Your payment didn't go through" email |
   | Day 1 | Retry the card |
   | Day 3 | Reminder email |
   | Day 4 | Retry the card |
   | Day 7 | Final-notice email |
   | Day 8 | Retry the card |
   | Day 11 | Last retry, then the case closes as not recovered |

   Retries run at 15:00 UTC. Before each step Recoup checks the invoice's live state, so a case stops as soon as the invoice is paid or voided.
4. **Credit.** A recovery counts toward the fee only when Recoup caused it: a successful retry, or a payment made after the customer clicked the email link. Payments made any other way close the case at no charge.

## Run it locally

You need Node 20.6+ and Postgres (a free [Neon](https://neon.tech) database works).

```bash
cp .env.example .env    # then fill it in
npm install
npm run dev             # http://localhost:3000
```

The database schema is created on start. Without `RESEND_API_KEY`, emails are only printed to the console.

## Stripe setup (test mode first)

1. In your Stripe dashboard, turn on **Connect** and copy the **test-mode client ID** (`ca_...`) into `STRIPE_CLIENT_ID`.
2. Under Connect → OAuth settings, add the redirect URI `BASE_URL/connect/callback`.
3. Create a webhook endpoint at `BASE_URL/webhooks/stripe` that listens to **events on connected accounts**: `invoice.payment_failed`, `invoice.paid`, `invoice.voided` and `account.application.deauthorized`. Put its signing secret in `STRIPE_WEBHOOK_SECRET`.
   For local development: `stripe listen --forward-connect-to localhost:3000/webhooks/stripe`.
4. Put your platform's secret key in `STRIPE_SECRET_KEY`.

Tell merchants (the dashboard shows this tip) to set failed subscriptions to stay *past due* rather than cancel, and to turn off Stripe's own failed-payment emails, so customers don't get two sets of reminders.

## Tests

```bash
npm test                                                   # unit tests
TEST_DATABASE_URL=postgres://localhost/recoup_test npm test # plus end-to-end tests on Postgres
```

The end-to-end tests run the real server and database against a fake Stripe. They cover the webhook flows, retries, email links, fee credit, the connect flow, CSRF and HTML escaping.

## Deploy

`render.yaml` deploys a web service on Render (blueprint path `recoup/render.yaml`). The server also runs the recovery worker every 5 minutes (`WORKER_INTERVAL_MS`); run a single instance, or set `RUN_WORKER=false` on all but one. Steps are claimed with `FOR UPDATE SKIP LOCKED`, so several workers would not double-send.

## Layout

```
src/server.js    boot: config, database, worker loop
src/app.js       HTTP routes: landing, Stripe connect, dashboard, /pay links, webhooks
src/engine.js    opens cases, runs retries and emails, handles webhook events
src/store.js     all SQL
src/schedule.js  the recovery sequence
src/scan.js      the free revenue scan
src/emails.js    email copy
src/views.js     server-rendered pages
src/schema.sql   database schema
```

## Not built yet

- **Billing merchants.** The dashboard shows the fee owed each month; charging it (for example, a monthly Stripe invoice from the platform account) is the next step.
- **Updating the saved card.** The email link opens Stripe's hosted invoice page, which pays the invoice with a new card. The new card isn't saved as the subscription's default, so a Billing Portal link would prevent the next renewal from failing too.
- Per-merchant email copy and timing, and email open/click tracking.
