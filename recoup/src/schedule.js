"use strict";

const HOUR = 60 * 60 * 1000;

// The recovery sequence, relative to the moment a payment fails.
// Emails go out right away; card retries land in the afternoon (UTC),
// when banks are least likely to decline for fraud or overnight limits.
const PLAN = [
  { kind: "email", template: "first", afterHours: 0 },
  { kind: "retry", afterHours: 24 },
  { kind: "email", template: "reminder", afterHours: 72 },
  { kind: "retry", afterHours: 96 },
  { kind: "email", template: "final", afterHours: 168 },
  { kind: "retry", afterHours: 192 },
  { kind: "retry", afterHours: 264 },
];

const RETRY_HOUR_UTC = 15;

function alignRetry(date) {
  const original = new Date(date);
  const d = new Date(original);
  d.setUTCHours(RETRY_HOUR_UTC, 0, 0, 0);
  if (d < original) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

function buildSchedule(failedAt, plan = PLAN) {
  const start = new Date(failedAt).getTime();
  return plan.map((step, index) => {
    const raw = new Date(start + step.afterHours * HOUR);
    return {
      stepIndex: index,
      kind: step.kind,
      template: step.template || null,
      dueAt: step.kind === "retry" ? alignRetry(raw) : raw,
    };
  });
}

module.exports = { PLAN, buildSchedule, alignRetry };
