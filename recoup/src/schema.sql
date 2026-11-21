-- Recoup schema. Safe to run repeatedly.

CREATE TABLE IF NOT EXISTS accounts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stripe_account_id  text NOT NULL UNIQUE,
  business_name      text,
  sender_name        text,
  support_email      text,
  recovery_enabled   boolean NOT NULL DEFAULT false,
  fee_bps            integer NOT NULL DEFAULT 1500,
  connected          boolean NOT NULL DEFAULT true,
  last_scan          jsonb,
  last_scan_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS recovery_cases (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  stripe_invoice_id   text NOT NULL,
  stripe_customer_id  text,
  customer_email      text,
  customer_name       text,
  amount_due          bigint NOT NULL,
  currency            text NOT NULL,
  status              text NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'recovered', 'lost')),
  failed_at           timestamptz NOT NULL,
  recovered_at        timestamptz,
  recovered_amount    bigint,
  recovered_by        text CHECK (recovered_by IN ('retry', 'customer', 'other')),
  link_token          text NOT NULL UNIQUE,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, stripe_invoice_id)
);
CREATE INDEX IF NOT EXISTS recovery_cases_account_status ON recovery_cases (account_id, status);

CREATE TABLE IF NOT EXISTS recovery_steps (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id      uuid NOT NULL REFERENCES recovery_cases(id) ON DELETE CASCADE,
  step_index   integer NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('email', 'retry')),
  template     text,
  due_at       timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
  attempts     integer NOT NULL DEFAULT 0,
  claimed_at   timestamptz,
  executed_at  timestamptz,
  result       text,
  UNIQUE (case_id, step_index)
);
CREATE INDEX IF NOT EXISTS recovery_steps_due ON recovery_steps (status, due_at);

CREATE TABLE IF NOT EXISTS case_events (
  id          bigserial PRIMARY KEY,
  case_id     uuid NOT NULL REFERENCES recovery_cases(id) ON DELETE CASCADE,
  type        text NOT NULL,
  detail      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS case_events_case ON case_events (case_id, created_at);

CREATE TABLE IF NOT EXISTS processed_events (
  stripe_event_id  text PRIMARY KEY,
  created_at       timestamptz NOT NULL DEFAULT now()
);
