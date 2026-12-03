# llm-gateway-meter

An OpenAI-compatible gateway for self-hosted models (vLLM, TGI, SGLang) that meters every call per tenant. It counts tokens, prices them, enforces monthly budgets, and reports latency, time to first token, cost and errors as OpenTelemetry GenAI telemetry and as Prometheus metrics, with a ready Grafana dashboard and alerts.

Clients change only their base URL and API key. The gateway sits between them and the model server.

## Features

- **Drop-in proxy:** `POST /v1/chat/completions`, plain and streamed (SSE). Chunks are relayed as they arrive. Unknown request fields pass through untouched.
- **Per-tenant metering:** each tenant has its own key. Tokens come from the upstream's `usage`. On streams the gateway asks for `stream_options.include_usage` and strips that extra chunk again unless the client asked for it. Each call is stored as a usage event (never the prompt or completion text).
- **Cost:** a price table (`pricing.json` or `PRICING_JSON`) sets USD per million input and output tokens per model. Only priced models are served, which also keeps metric labels bounded.
- **Budgets:** a monthly USD budget per tenant, checked before each call. Once spend reaches it, calls get `429 budget_exceeded` until the budget is raised or the month turns (UTC).
- **OpenTelemetry:** set `OTEL_EXPORTER_OTLP_ENDPOINT` and the gateway exports a `chat <model>` span per call and the `gen_ai.client.token.usage`, `gen_ai.client.operation.duration`, `gen_ai.server.time_to_first_token` and `llm.gateway.cost` metrics over OTLP/HTTP, labelled by tenant and model.
- **Prometheus and Grafana:** `/metrics` has the same data as counters and histograms, plus per-tenant budget and spend gauges. `ops/grafana` provisions a dashboard (spend, budget used, tokens/s, cost/h, p50/p95/p99, TTFT, errors, rejections) and `ops/prometheus/alerts.yml` has 11 alerts.
- **Upstream failures:** a 5xx becomes a `502` without upstream details, a 4xx (context too long, bad parameters) passes through, a slow upstream gets `504` at `UPSTREAM_TIMEOUT_MS`, and a client that hangs up mid-stream cancels the upstream call. All of them are metered with their status.

| Method | Path                              | Auth        | Purpose                                                           |
| ------ | --------------------------------- | ----------- | ----------------------------------------------------------------- |
| POST   | `/v1/chat/completions`            | tenant key  | OpenAI-compatible chat completion, `stream: true` supported       |
| GET    | `/v1/models`                      | tenant key  | Models in the price table                                         |
| GET    | `/v1/usage?from=&to=`             | tenant key  | Own daily requests, errors, tokens and cost per model (≤ 92 days) |
| GET    | `/v1/budget`                      | tenant key  | Own budget, spend this month and what remains                     |
| POST   | `/admin/tenants`                  | admin token | Create a tenant; the key is shown once                            |
| GET    | `/admin/tenants?limit=&offset=`   | admin token | Tenants with budget and spend this month                          |
| GET    | `/admin/tenants/:id`              | admin token | One tenant                                                        |
| PATCH  | `/admin/tenants/:id`              | admin token | Set or clear the monthly budget                                   |
| POST   | `/admin/tenants/:id/rotate-key`   | admin token | Replace the key; the old one stops working at once                |
| DELETE | `/admin/tenants/:id`              | admin token | Revoke the tenant's key                                           |
| GET    | `/healthz`, `/readyz`, `/metrics` | none        | Liveness, readiness (Postgres, draining), Prometheus              |

## Run it

```bash
cp .env.example .env              # set POSTGRES_PASSWORD and ADMIN_TOKEN
docker compose --profile demo --profile monitoring up -d --build
```

This starts the gateway on :3000, a mock OpenAI-compatible model server (no GPU needed), an OpenTelemetry Collector, Prometheus on :9090 and Grafana on :3001 (dashboard "LLM gateway"). Set `PROMETHEUS_PORT` or `GRAFANA_PORT` if those ports are taken, and `UPSTREAM_URL` to use your own model server instead of the mock.

```bash
curl -X POST localhost:3000/admin/tenants -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"name":"samvaad","monthlyBudgetUsd":500}'
curl localhost:3000/v1/chat/completions -H "authorization: Bearer lgm_..." \
  -H 'content-type: application/json' -d '{"model":"sarvam-m","stream":true,"messages":[{"role":"user","content":"Namaste"}]}'
```

Any OpenAI SDK works: `new OpenAI({ baseURL: "http://localhost:3000/v1", apiKey: "lgm_..." })`.

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # integration tests skip without it; each run uses its own database
pnpm lint && pnpm typecheck
scripts/smoke.sh http://localhost:3000 "$ADMIN_TOKEN"
k6 run -e ADMIN_TOKEN=... -e BASE_URL=http://localhost:3000 load/k6.js     # raise RATE_LIMIT_PER_MINUTE and TENANT_RATE_LIMIT_PER_MINUTE for one load-test IP
```

## Tech

**Layout:** Express 5, TypeScript, Postgres, OpenTelemetry JS SDK, prom-client. No frontend: Grafana is the UI for operators, and tenants read their usage from the API.

```
src/modules/gateway/   routes, service (proxy, streaming relay, metering), sse (event splitter, usage reader), telemetry (Prometheus + OTel per call)
src/modules/tenants/   admin routes, repository (hashed keys, budgets)
src/modules/usage/     usage events, monthly spend, tenant usage and budget routes
src/modules/pricing/   price table schema and cost (pure)
src/modules/health/    /healthz, /readyz, /metrics
src/lib/               http (request ids, CORS, auth, errors), pool, migrate, lifecycle, metrics, telemetry (OTLP), errors (Sentry)
src/dev/               mock upstream for demos, CI and load tests
ops/                   Prometheus rules and alerts, Grafana dashboard and provisioning, OTel Collector config
```

**Type safety:** strict TypeScript with `noUncheckedIndexedAccess`, type-checked ESLint rules, typed SQL rows, and zod on env, the price table, request bodies, query strings and the upstream's usage fields.

**Operations:**

- **Budget accounting:** each call's usage event and the tenant's running monthly spend are written in one transaction, so spend always equals the sum of events (tested with 25 concurrent calls, and checked after the load test). The check before a call is a primary-key lookup.
- **Shutdown:** on SIGTERM readiness fails first, then the server waits for in-flight streams so their usage is stored, then OTel flushes and the pool closes, all within `SHUTDOWN_TIMEOUT_MS` (60 s). `docker compose stop` exits 0.
- **Readiness:** `/readyz` checks Postgres only. A failing upstream shows in `dependency_up{dependency="upstream"}` and the `UpstreamDown` alert, but does not pull every gateway out of the load balancer.
- **Database:** pool of `DB_POOL_MAX` (10) per replica with connect, idle and statement timeouts, so 8 replicas use 80 connections, under Postgres' default `max_connections` of 100. Usage reports use the `(tenant_id, created_at)` index. Numbered migrations run at start-up under an advisory lock. `scripts/backup.sh`, `restore.sh` and `backup-restore-test.sh` (row counts compared) cover backups, and CI runs the last one.
- **Monitoring:** Prometheus records p95/p99 per route, per tenant and model latency and TTFT, upstream error ratio, cost per hour and budget utilisation. Alerts: budget at 80% and spent, spend spike, upstream error rate and down, slow TTFT, usage writes failing, gateway down or not ready, 5xx rate, p99 latency. Errors go to Sentry when `SENTRY_DSN` is set.
- **Rollback:** CI tags images with the git SHA. Migrations are additive only (expand, then contract), so the previous image runs against the new schema.

**Security:** tenant keys are random, shown once and stored as SHA-256 hashes; the admin token is compared in constant time; tenants only see their own usage. Prompts and completions are never stored or logged, and `authorization` headers are redacted. Rate limits are per IP and per tenant, the body limit is `MAX_BODY` (2 MB), CORS is off unless `CORS_ORIGINS` is set, the upstream is called with redirects disabled, and upstream 5xx details are not returned. Containers run non-root on a read-only filesystem with all capabilities dropped. CI runs `pnpm audit`, a Trivy image scan and CodeQL, and Dependabot is on.

**Load (k6, gateway on the host, mock upstream with 150 ms think time):** 9,008 requests over 60 s at 150 req/s across 5 tenants, 0 errors. Non-streamed completions p95 165 ms and streamed p95 321 ms, against 150 ms and about 300 ms of upstream time, so the gateway adds roughly 15 to 20 ms at p95. `/v1/usage` p95 8 ms. Spend matched the sum of all 7,802 usage events exactly afterwards.

## Tradeoffs

- **Soft budget limit.** The check runs before the call and cost is known only after it, so concurrent calls can each pass the check and overshoot by up to one call's cost each. A hard cap needs a reservation (estimate from `max_tokens`, settle afterwards). That is the next step if overshoot matters.
- **No retries on completions.** They are not idempotent and every attempt costs tokens, so a failed call is reported to the client instead of retried. For the same reason there is no `Idempotency-Key` on completions, as with OpenAI's API. Tenant creation is deduplicated by its unique name, and since the key is never stored, a lost key is replaced with rotate-key rather than replayed.
- **Tokens come from the upstream.** The gateway does not tokenize. If an upstream sends no `usage`, the call is stored with zero tokens. vLLM, TGI and SGLang all report usage.
- **Only chat completions.** `/v1/completions`, embeddings and audio are not proxied yet. They would reuse the same metering path.
- **Price table in config.** Prices are a file or env var, read at start-up. The default `pricing.json` is illustrative; set your own per-model costs, for example GPU-hour cost divided by measured throughput.
- **Prometheus labels per tenant.** Tenant and model labels are bounded by the tenant table and the price table. Thousands of tenants would call for dropping the tenant label from histograms and keeping it on counters.
