"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

function createPool(connectionString) {
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(connectionString);
  return new Pool({
    connectionString,
    ssl: local ? false : { rejectUnauthorized: true },
    max: 5,
  });
}

async function migrate(pool) {
  const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  await pool.query(sql);
}

module.exports = { createPool, migrate };
