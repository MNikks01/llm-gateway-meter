-- A tenant is an API key: the label on every metric and the unit a budget applies to.
CREATE TABLE tenants (
  id                  bigserial PRIMARY KEY,
  name                text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  key_hash            char(64) NOT NULL UNIQUE,
  -- NULL means no budget; spend is still metered.
  monthly_budget_usd  numeric(12, 2) CHECK (monthly_budget_usd > 0),
  created_at          timestamptz NOT NULL DEFAULT now(),
  revoked_at          timestamptz
);

-- One row per proxied call. Prompts and completions are never stored, only their token counts.
CREATE TABLE usage_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          bigint NOT NULL REFERENCES tenants(id),
  model              text NOT NULL,
  status             text NOT NULL CHECK (status IN ('ok', 'upstream_error', 'client_error', 'client_aborted', 'timeout')),
  streamed           boolean NOT NULL,
  prompt_tokens      int NOT NULL DEFAULT 0,
  completion_tokens  int NOT NULL DEFAULT 0,
  cost_usd           numeric(14, 8) NOT NULL DEFAULT 0,
  latency_ms         int NOT NULL,
  ttft_ms            int,
  created_at         timestamptz NOT NULL DEFAULT now()
);
-- Per-tenant usage reports over a time range.
CREATE INDEX usage_events_tenant_time_idx ON usage_events (tenant_id, created_at);

-- Running spend per tenant per UTC month, updated in the same transaction as each event,
-- so the budget check before every call is one primary-key lookup instead of a SUM.
CREATE TABLE monthly_spend (
  tenant_id  bigint NOT NULL REFERENCES tenants(id),
  month      date NOT NULL,
  cost_usd   numeric(14, 8) NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, month)
);
