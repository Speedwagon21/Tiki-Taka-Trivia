"use strict";
const { randomToken } = require("./session");

const STALE_CLAIM = "15 minutes";

function createStore(pool) {
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0] || null;
  const many = async (sql, params) => (await pool.query(sql, params)).rows;

  async function transaction(fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    pool,

    upsertAccount(stripeAccountId, { businessName, supportEmail } = {}) {
      return one(
        `INSERT INTO accounts (stripe_account_id, business_name, support_email)
         VALUES ($1, $2, $3)
         ON CONFLICT (stripe_account_id) DO UPDATE
           SET connected = true,
               business_name = COALESCE(accounts.business_name, EXCLUDED.business_name),
               support_email = COALESCE(accounts.support_email, EXCLUDED.support_email),
               updated_at = now()
         RETURNING *`,
        [stripeAccountId, businessName || null, supportEmail || null],
      );
    },

    getAccount: id => one("SELECT * FROM accounts WHERE id = $1", [id]),
    getAccountByStripeId: id => one("SELECT * FROM accounts WHERE stripe_account_id = $1", [id]),

    updateSettings(id, { businessName, senderName, supportEmail, recoveryEnabled }) {
      return one(
        `UPDATE accounts
            SET business_name = $2, sender_name = $3, support_email = $4,
                recovery_enabled = $5, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [id, businessName || null, senderName || null, supportEmail || null, Boolean(recoveryEnabled)],
      );
    },

    setConnected(stripeAccountId, connected) {
      return one(
        `UPDATE accounts SET connected = $2, updated_at = now()
          WHERE stripe_account_id = $1 RETURNING *`,
        [stripeAccountId, connected],
      );
    },

    saveScan(id, summary) {
      return one(
        `UPDATE accounts SET last_scan = $2, last_scan_at = now(), updated_at = now()
          WHERE id = $1 RETURNING *`,
        [id, JSON.stringify(summary)],
      );
    },

    // Opens a case with its full schedule. Returns { case, created }.
    openCase(accountId, invoice, schedule, failedAt) {
      return transaction(async client => {
        const customerId = typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id;
        const inserted = await client.query(
          `INSERT INTO recovery_cases
             (account_id, stripe_invoice_id, stripe_customer_id, customer_email, customer_name,
              amount_due, currency, failed_at, link_token)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (account_id, stripe_invoice_id) DO NOTHING
           RETURNING *`,
          [
            accountId, invoice.id, customerId || null, invoice.customer_email || null,
            invoice.customer_name || null, invoice.amount_remaining, invoice.currency,
            failedAt, randomToken(),
          ],
        );
        if (!inserted.rows[0]) {
          const existing = await client.query(
            "SELECT * FROM recovery_cases WHERE account_id = $1 AND stripe_invoice_id = $2",
            [accountId, invoice.id],
          );
          return { case: existing.rows[0], created: false };
        }
        const row = inserted.rows[0];
        for (const step of schedule) {
          await client.query(
            `INSERT INTO recovery_steps (case_id, step_index, kind, template, due_at)
             VALUES ($1, $2, $3, $4, $5)`,
            [row.id, step.stepIndex, step.kind, step.template, step.dueAt],
          );
        }
        await client.query(
          "INSERT INTO case_events (case_id, type, detail) VALUES ($1, 'opened', $2)",
          [row.id, `Payment of ${invoice.amount_remaining} ${invoice.currency} failed`],
        );
        return { case: row, created: true };
      });
    },

    getCaseByInvoice: (accountId, invoiceId) =>
      one("SELECT * FROM recovery_cases WHERE account_id = $1 AND stripe_invoice_id = $2", [accountId, invoiceId]),
    getCaseByToken: token =>
      one(
        `SELECT c.*, a.stripe_account_id, a.business_name
           FROM recovery_cases c JOIN accounts a ON a.id = c.account_id
          WHERE c.link_token = $1`,
        [token],
      ),

    // Atomically claims steps that are due, so two workers never run the same step.
    claimDueSteps(limit = 25) {
      return many(
        `UPDATE recovery_steps s
            SET status = 'running', claimed_at = now(), attempts = s.attempts + 1
          WHERE s.id IN (
            SELECT s2.id
              FROM recovery_steps s2
              JOIN recovery_cases c ON c.id = s2.case_id
              JOIN accounts a ON a.id = c.account_id
             WHERE c.status = 'active' AND a.recovery_enabled AND a.connected
               AND s2.due_at <= now()
               AND (s2.status = 'pending'
                    OR (s2.status = 'running' AND s2.claimed_at < now() - interval '${STALE_CLAIM}'))
             ORDER BY s2.due_at
             LIMIT $1
             FOR UPDATE OF s2 SKIP LOCKED)
          RETURNING s.*`,
        [limit],
      );
    },

    getStepContext: caseId =>
      one(
        `SELECT c.*, a.stripe_account_id, a.business_name, a.sender_name, a.support_email
           FROM recovery_cases c JOIN accounts a ON a.id = c.account_id
          WHERE c.id = $1`,
        [caseId],
      ),

    finishStep(stepId, status, result) {
      return one(
        `UPDATE recovery_steps SET status = $2, result = $3, executed_at = now()
          WHERE id = $1 RETURNING *`,
        [stepId, status, result ? String(result).slice(0, 500) : null],
      );
    },

    // Returns true only for the call that actually closed the case.
    async markRecovered(caseId, { amount, by }) {
      return transaction(async client => {
        const res = await client.query(
          `UPDATE recovery_cases
              SET status = 'recovered', recovered_at = now(), recovered_amount = $2,
                  recovered_by = $3, updated_at = now()
            WHERE id = $1 AND status = 'active' RETURNING id`,
          [caseId, amount, by],
        );
        if (!res.rowCount) return false;
        await client.query(
          "UPDATE recovery_steps SET status = 'skipped', result = 'Recovered' WHERE case_id = $1 AND status = 'pending'",
          [caseId],
        );
        await client.query(
          "INSERT INTO case_events (case_id, type, detail) VALUES ($1, 'recovered', $2)",
          [caseId, `Paid (${by})`],
        );
        return true;
      });
    },

    async markLost(caseId, reason) {
      return transaction(async client => {
        const res = await client.query(
          "UPDATE recovery_cases SET status = 'lost', updated_at = now() WHERE id = $1 AND status = 'active' RETURNING id",
          [caseId],
        );
        if (!res.rowCount) return false;
        await client.query(
          "UPDATE recovery_steps SET status = 'skipped', result = $2 WHERE case_id = $1 AND status = 'pending'",
          [caseId, reason],
        );
        await client.query("INSERT INTO case_events (case_id, type, detail) VALUES ($1, 'lost', $2)", [caseId, reason]);
        return true;
      });
    },

    async closeIfExhausted(caseId) {
      const open = await one(
        "SELECT count(*)::int AS n FROM recovery_steps WHERE case_id = $1 AND status IN ('pending', 'running')",
        [caseId],
      );
      if (open.n === 0) return this.markLost(caseId, "Sequence finished without payment");
      return false;
    },

    addEvent: (caseId, type, detail) =>
      pool.query("INSERT INTO case_events (case_id, type, detail) VALUES ($1, $2, $3)", [caseId, type, detail || null]),

    async hasEvent(caseId, type) {
      return Boolean(await one("SELECT 1 FROM case_events WHERE case_id = $1 AND type = $2 LIMIT 1", [caseId, type]));
    },

    // Webhook idempotency: true the first time an event id is seen.
    async claimEvent(eventId) {
      const res = await pool.query(
        "INSERT INTO processed_events (stripe_event_id) VALUES ($1) ON CONFLICT DO NOTHING",
        [eventId],
      );
      return res.rowCount === 1;
    },
    releaseEvent: eventId => pool.query("DELETE FROM processed_events WHERE stripe_event_id = $1", [eventId]),

    async stats(accountId, since) {
      const rows = await many(
        `SELECT status, recovered_by, currency,
                count(*)::int AS n,
                COALESCE(sum(amount_due), 0)::bigint AS due,
                COALESCE(sum(recovered_amount), 0)::bigint AS recovered,
                count(*) FILTER (WHERE recovered_at >= $2)::int AS n_recent,
                COALESCE(sum(recovered_amount) FILTER (WHERE recovered_at >= $2), 0)::bigint AS recovered_recent
           FROM recovery_cases WHERE account_id = $1
          GROUP BY status, recovered_by, currency`,
        [accountId, since],
      );
      const out = {
        active: { count: 0, totals: {} },
        recoveredThisMonth: { count: 0, totals: {} },
        billableThisMonth: {},
        recoveredAllTime: 0,
        lostAllTime: 0,
      };
      const add = (map, cur, amt) => { map[cur] = (map[cur] || 0) + Number(amt); };
      for (const r of rows) {
        if (r.status === "active") {
          out.active.count += r.n;
          add(out.active.totals, r.currency, r.due);
        } else if (r.status === "recovered") {
          out.recoveredAllTime += r.n;
          out.recoveredThisMonth.count += r.n_recent;
          if (r.n_recent) add(out.recoveredThisMonth.totals, r.currency, r.recovered_recent);
          if (r.n_recent && r.recovered_by !== "other") add(out.billableThisMonth, r.currency, r.recovered_recent);
        } else if (r.status === "lost") {
          out.lostAllTime += r.n;
        }
      }
      return out;
    },

    listCases(accountId, limit = 50) {
      return many(
        `SELECT c.*,
                (SELECT row_to_json(s) FROM (
                   SELECT kind, template, due_at FROM recovery_steps
                    WHERE case_id = c.id AND status IN ('pending', 'running')
                    ORDER BY due_at LIMIT 1) s) AS next_step,
                (SELECT row_to_json(e) FROM (
                   SELECT type, detail, created_at FROM case_events
                    WHERE case_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1) e) AS last_event
           FROM recovery_cases c
          WHERE c.account_id = $1
          ORDER BY (c.status = 'active') DESC, c.updated_at DESC
          LIMIT $2`,
        [accountId, limit],
      );
    },
  };
}

module.exports = { createStore };
