#!/usr/bin/env node
/* Lists questions players have reported, most-reported first, with the question and its answer.
     DATABASE_URL=... node scripts/reports.js
   Fix a question in server/questions/ (or server/questions.js for the general ones), then redeploy. */
const { Pool } = require("pg");
const { byId } = require("../server/questions");

(async () => {
  if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL first.");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: /render\.com|neon\.tech/.test(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : undefined });
  const r = await pool.query(`SELECT question, reason, COUNT(*) AS n, MAX(created_at) AS last
    FROM question_reports GROUP BY question, reason ORDER BY n DESC, last DESC LIMIT 100`);
  if (!r.rows.length) console.log("No reports yet.");
  for (const row of r.rows) {
    const q = byId.get(row.question);
    console.log(`${String(row.n).padStart(3)} x ${row.reason.padEnd(9)} ${row.question}  ${q ? `[${q.league}] ${q.q} -> ${q.a[q.correct]}` : "(question no longer in the bank)"}`);
  }
  await pool.end();
})().catch(err => { console.error(err.message); process.exit(1); });
