import type { AddressInfo } from "node:net";
import { metrics as otelMetrics, trace } from "@opentelemetry/api";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import pg from "pg";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp, type AppDeps } from "../../src/app.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { inject } from "../inject.js";
import { startUpstream } from "../upstream.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `lgm_test_${process.pid}_${Date.now()}`;
const ADMIN = "admin-token-0123456789-0123456789-abcd";
const log = pino({ level: "silent" });

// Global OTel providers must exist before the app creates its instruments.
const spans = new InMemorySpanExporter();
trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] }));
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 3_600_000 });
const meterProvider = new MeterProvider({ readers: [reader] });
otelMetrics.setGlobalMeterProvider(meterProvider);

describe.skipIf(!adminUrl)("gateway: tenants, metering, budgets and telemetry (Postgres)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let upstream: Awaited<ReturnType<typeof startUpstream>>;
  let app: ReturnType<typeof buildApp>;
  let config: AppDeps["config"];
  const metrics = createMetrics();

  const asAdmin = (h: Record<string, string> = {}) => ({ authorization: `Bearer ${ADMIN}`, ...h });
  const createTenant = async (name: string, monthlyBudgetUsd: number | null = null) => {
    const res = await inject(app, { method: "POST", url: "/admin/tenants", headers: asAdmin(), payload: { name, monthlyBudgetUsd } });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: number; apiKey: string };
  };
  const chat = (key: string, body: object) =>
    inject(app, {
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key}` },
      payload: { messages: [{ role: "user", content: "hi" }], ...body },
    });
  const events = async (tenantId: number) =>
    (
      await pool.query<{
        status: string;
        prompt_tokens: number;
        completion_tokens: number;
        cost_usd: string;
        streamed: boolean;
        ttft_ms: number | null;
      }>(
        "SELECT status, prompt_tokens, completion_tokens, cost_usd, streamed, ttft_ms FROM usage_events WHERE tenant_id = $1 ORDER BY created_at",
        [tenantId],
      )
    ).rows;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    expect(await migrate(pool)).toEqual(["001_init.sql"]);
    upstream = await startUpstream();
    config = {
      LOG_LEVEL: "silent",
      TRUST_PROXY: false,
      CORS_ORIGINS: [],
      RATE_LIMIT_PER_MINUTE: 10_000,
      TENANT_RATE_LIMIT_PER_MINUTE: 10_000,
      MAX_BODY: "1mb",
      ADMIN_TOKEN: ADMIN,
      UPSTREAM_URL: upstream.url,
      UPSTREAM_API_KEY: "upstream-secret",
      UPSTREAM_TIMEOUT_MS: 5_000,
      pricing: {
        m1: { inputPerMTok: 1, outputPerMTok: 2 },
        pricey: { inputPerMTok: 100_000, outputPerMTok: 100_000 },
        fail: { inputPerMTok: 1, outputPerMTok: 1 },
        reject: { inputPerMTok: 1, outputPerMTok: 1 },
        slow: { inputPerMTok: 1, outputPerMTok: 1 },
        endless: { inputPerMTok: 1, outputPerMTok: 1 },
      },
    };
    app = buildApp({ config, pool, log, metrics });
  });

  afterAll(async () => {
    await upstream?.close();
    await meterProvider.shutdown();
    await pool?.end();
    // pool.end() can resolve before the last backend disconnects; dropping WITH (FORCE) then kills it and raises an unhandled client error.
    if (admin) {
      const db = admin;
      const connected = async () =>
        (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [dbName])).rows[0]?.n;
      await vi.waitFor(async () => expect(await connected()).toBe(0));
    }
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("reports health, readiness and metrics, and fails readiness while draining", async () => {
    expect((await inject(app, "/healthz")).statusCode).toBe(200);
    expect((await inject(app, "/readyz")).json()).toEqual({ status: "ready" });
    expect((await inject(app, "/metrics")).body).toContain("llm_requests_total");
    let stopping = false;
    const draining = buildApp({ config, pool, log, isShuttingDown: () => stopping });
    stopping = true;
    expect((await inject(draining, "/readyz")).statusCode).toBe(503);
  });

  it("admin API: token required, creates tenants once, validates and paginates", async () => {
    expect((await inject(app, { method: "POST", url: "/admin/tenants", payload: { name: "x" } })).statusCode).toBe(401);
    expect((await inject(app, { url: "/admin/tenants", headers: { authorization: "Bearer wrong" } })).statusCode).toBe(401);
    const post = (payload: object, h: Record<string, string> = {}) =>
      inject(app, { method: "POST", url: "/admin/tenants", headers: asAdmin(h), payload });
    expect((await post({ name: "Bad Name!" })).statusCode).toBe(400);
    expect((await post({ name: "ok", monthlyBudgetUsd: -5 })).statusCode).toBe(400);

    const first = await post({ name: "samvaad", monthlyBudgetUsd: 50 });
    expect(first.statusCode).toBe(201);
    expect((await post({ name: "samvaad" })).statusCode).toBe(409); // a retried create cannot make a second tenant
    expect(first.json()).toMatchObject({ name: "samvaad", monthlyBudgetUsd: 50, spendThisMonthUsd: 0, revokedAt: null });
    expect(first.json().apiKey).toMatch(/^lgm_/);

    // Rotating replaces the key at once; the raw key is stored nowhere.
    const rotated = await inject(app, { method: "POST", url: `/admin/tenants/${first.json().id}/rotate-key`, headers: asAdmin() });
    expect((await chat(first.json().apiKey, { model: "m1" })).statusCode).toBe(401);
    expect((await chat(rotated.json().apiKey, { model: "m1" })).statusCode).toBe(200);
    const dump = JSON.stringify((await pool.query("SELECT * FROM tenants")).rows);
    expect(dump).not.toContain(rotated.json().apiKey);
    expect((await inject(app, { method: "POST", url: "/admin/tenants/999999/rotate-key", headers: asAdmin() })).statusCode).toBe(404);

    await createTenant("second");
    const page = (await inject(app, { url: "/admin/tenants?limit=1&offset=1", headers: asAdmin() })).json();
    expect(page.tenants.map((t: { name: string }) => t.name)).toEqual(["second"]);
    expect((await inject(app, { url: "/admin/tenants?limit=500", headers: asAdmin() })).statusCode).toBe(400);
    expect((await inject(app, { url: "/admin/tenants/999999", headers: asAdmin() })).statusCode).toBe(404);
  });

  it("rejects missing, wrong and revoked tenant keys, and admin tokens on tenant routes", async () => {
    expect((await chat("nope", { model: "m1" })).statusCode).toBe(401);
    expect((await inject(app, { url: "/v1/models", headers: { authorization: `Bearer ${ADMIN}` } })).statusCode).toBe(401);
    const t = await createTenant("revoked");
    expect((await chat(t.apiKey, { model: "m1" })).statusCode).toBe(200);
    expect((await inject(app, { method: "DELETE", url: `/admin/tenants/${t.id}`, headers: asAdmin() })).statusCode).toBe(204);
    expect((await chat(t.apiKey, { model: "m1" })).statusCode).toBe(401);
  });

  it("proxies a completion, forwards the upstream key and request id, and meters tokens and cost", async () => {
    const t = await createTenant("meter");
    const res = await inject(app, {
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${t.apiKey}`, "x-request-id": "req-meter-1" },
      payload: { model: "m1", messages: [{ role: "user", content: "hi" }], temperature: 0.2 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().choices[0].message.content).toBe("hello");
    const call = upstream.calls.at(-1)!;
    expect(call).toMatchObject({ requestId: "req-meter-1", auth: "Bearer upstream-secret" });
    expect(call.body.temperature).toBe(0.2); // unknown fields pass through
    expect(JSON.stringify(call.body)).not.toContain(t.apiKey);
    expect(await events(t.id)).toEqual([
      { status: "ok", prompt_tokens: 10, completion_tokens: 5, cost_usd: "0.00002000", streamed: false, ttft_ms: null },
    ]);
    const m = await metrics.registry.metrics();
    expect(m).toContain('llm_tokens_total{tenant="meter",model="m1",type="prompt"} 10');
    expect(m).toContain('llm_cost_usd_total{tenant="meter",model="m1"} 0.00002');
  });

  it("streams chunks through, counts usage, and strips the usage chunk unless the client asked for it", async () => {
    const t = await createTenant("streamer");
    const plain = await chat(t.apiKey, { model: "m1", stream: true });
    expect(plain.statusCode).toBe(200);
    expect(plain.headers["content-type"]).toContain("text/event-stream");
    expect(plain.body).toContain('"t0"');
    expect(plain.body).toContain("data: [DONE]");
    expect(plain.body).not.toContain("prompt_tokens");
    expect(upstream.calls.at(-1)!.body.stream_options).toEqual({ include_usage: true });

    const withUsage = await chat(t.apiKey, { model: "m1", stream: true, stream_options: { include_usage: true } });
    expect(withUsage.body).toContain('"prompt_tokens":10');

    const rows = await events(t.id);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r).toMatchObject({ status: "ok", streamed: true, prompt_tokens: 10, completion_tokens: 5 });
    expect(rows[0]!.ttft_ms).not.toBeNull();
  });

  it("serves only priced models, and lists them", async () => {
    const t = await createTenant("models");
    const before = upstream.calls.length;
    const res = await chat(t.apiKey, { model: "gpt-unknown" });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.type).toBe("invalid_request_error");
    expect(upstream.calls.length).toBe(before);
    const list = (await inject(app, { url: "/v1/models", headers: { authorization: `Bearer ${t.apiKey}` } })).json();
    expect(list.data.map((m: { id: string }) => m.id)).toContain("m1");
    expect((await chat(t.apiKey, { model: "m1", messages: [] })).statusCode).toBe(400);
  });

  it("maps upstream failures: 5xx becomes 502 without details, 4xx passes through, both are metered", async () => {
    const t = await createTenant("failures");
    const five = await chat(t.apiKey, { model: "fail" });
    expect(five.statusCode).toBe(502);
    expect(five.body).not.toContain("boom");
    const four = await chat(t.apiKey, { model: "reject" });
    expect(four.statusCode).toBe(400);
    expect(four.json().error.message).toBe("context too long");
    expect((await events(t.id)).map((e) => e.status)).toEqual(["upstream_error", "client_error"]);
    expect(await metrics.registry.metrics()).toContain('llm_requests_total{tenant="failures",model="fail",status="upstream_error"} 1');
  });

  it("times out a slow upstream with 504, and answers 502 when the upstream is down while staying ready", async () => {
    const t = await createTenant("timeouts");
    const slowApp = buildApp({ config: { ...config, UPSTREAM_TIMEOUT_MS: 200 }, pool, log });
    const slow = await inject(slowApp, {
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${t.apiKey}` },
      payload: { model: "slow", messages: [{}] },
    });
    expect(slow.statusCode).toBe(504);

    const downMetrics = createMetrics();
    const downApp = buildApp({ config: { ...config, UPSTREAM_URL: "http://127.0.0.1:1" }, pool, log, metrics: downMetrics });
    const down = await inject(downApp, {
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${t.apiKey}` },
      payload: { model: "m1", messages: [{}] },
    });
    expect(down.statusCode).toBe(502);
    expect(await downMetrics.registry.metrics()).toContain('dependency_up{dependency="upstream"} 0');
    // The upstream is a dependency to watch, not a reason to pull the gateway out of the load balancer.
    expect((await inject(downApp, "/readyz")).statusCode).toBe(200);
    expect((await events(t.id)).map((e) => e.status)).toEqual(["timeout", "upstream_error"]);
  });

  it("records a client that hangs up mid-stream as client_aborted and stops the upstream call", async () => {
    const t = await createTenant("aborter");
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "endless", stream: true, messages: [{}] }),
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    await vi.waitFor(async () => expect((await events(t.id)).map((e) => e.status)).toEqual(["client_aborted"]), { timeout: 3000 });
    await new Promise((r) => server.close(r));
  });

  it("enforces the monthly budget: the call that crosses it completes, the next one is refused", async () => {
    const t = await createTenant("budgeted", 0.01);
    expect((await chat(t.apiKey, { model: "pricey" })).statusCode).toBe(200); // costs $1.50
    const refused = await chat(t.apiKey, { model: "m1" });
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error.type).toBe("budget_exceeded");
    const budget = (await inject(app, { url: "/v1/budget", headers: { authorization: `Bearer ${t.apiKey}` } })).json();
    expect(budget).toEqual({ monthlyBudgetUsd: 0.01, spendThisMonthUsd: 1.5, remainingUsd: 0 });
    const m = await metrics.registry.metrics();
    expect(m).toContain('llm_budget_rejections_total{tenant="budgeted"} 1');
    expect(m).toContain('llm_tenant_spend_usd{tenant="budgeted"} 1.5');
    expect(m).toContain('llm_tenant_budget_usd{tenant="budgeted"} 0.01');

    // Raising the budget lets calls through again.
    await inject(app, { method: "PATCH", url: `/admin/tenants/${t.id}`, headers: asAdmin(), payload: { monthlyBudgetUsd: 100 } });
    expect((await chat(t.apiKey, { model: "m1" })).statusCode).toBe(200);
  });

  it("keeps monthly spend equal to the sum of events under concurrent calls", async () => {
    const t = await createTenant("concurrent");
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => chat(t.apiKey, { model: "m1", stream: i % 2 === 0 })));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    const { rows } = await pool.query<{ events: string; spend: string; n: number }>(
      `SELECT (SELECT sum(cost_usd) FROM usage_events WHERE tenant_id = $1) AS events,
              (SELECT cost_usd FROM monthly_spend WHERE tenant_id = $1) AS spend,
              (SELECT count(*)::int FROM usage_events WHERE tenant_id = $1) AS n`,
      [t.id],
    );
    expect(rows[0]).toEqual({ events: "0.00050000", spend: "0.00050000", n: 25 });
  });

  it("shows each tenant only its own usage, by day and model", async () => {
    const a = await createTenant("usage-a");
    const b = await createTenant("usage-b");
    await chat(a.apiKey, { model: "m1" });
    await chat(a.apiKey, { model: "fail" });
    const today = new Date().toISOString().slice(0, 10);
    const report = (key: string) =>
      inject(app, { url: `/v1/usage?from=${today}&to=${today}`, headers: { authorization: `Bearer ${key}` } });
    expect((await report(a.apiKey)).json().days).toEqual([
      { day: today, model: "fail", requests: 1, errors: 1, promptTokens: 0, completionTokens: 0, costUsd: 0 },
      { day: today, model: "m1", requests: 1, errors: 0, promptTokens: 10, completionTokens: 5, costUsd: 0.00002 },
    ]);
    expect((await report(b.apiKey)).json().days).toEqual([]);
    expect(
      (await inject(app, { url: "/v1/usage?from=2020-01-01&to=2026-01-01", headers: { authorization: `Bearer ${a.apiKey}` } })).statusCode,
    ).toBe(400);
  });

  it("exports OpenTelemetry GenAI spans and token metrics", async () => {
    const t = await createTenant("otel");
    spans.reset();
    await chat(t.apiKey, { model: "m1" });
    const span = await vi.waitFor(() => {
      const found = spans.getFinishedSpans().find((s) => s.attributes["llm.gateway.tenant"] === "otel");
      if (!found) throw new Error("span not exported yet");
      return found;
    });
    expect(span.name).toBe("chat m1");
    expect(span.attributes).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": "m1",
      "gen_ai.usage.input_tokens": 10,
      "gen_ai.usage.output_tokens": 5,
    });

    await reader.forceFlush();
    const names = metricExporter
      .getMetrics()
      .flatMap((r) => r.scopeMetrics)
      .flatMap((s) => s.metrics)
      .map((m) => m.descriptor.name);
    expect(names).toEqual(expect.arrayContaining(["gen_ai.client.token.usage", "gen_ai.client.operation.duration", "llm.gateway.cost"]));
  });

  it("reports not ready when the database is unreachable, and allows CORS only for listed origins", async () => {
    const dead = new pg.Pool({ connectionString: "postgres://x:y@127.0.0.1:1/none", connectionTimeoutMillis: 500 });
    expect((await inject(buildApp({ config, pool: dead, log }), "/readyz")).statusCode).toBe(503);
    await dead.end();
    const corsApp = buildApp({ config: { ...config, CORS_ORIGINS: ["https://console.example"] }, pool, log });
    const allowed = await inject(corsApp, { url: "/healthz", headers: { origin: "https://console.example" } });
    const denied = await inject(corsApp, { url: "/healthz", headers: { origin: "https://evil.example" } });
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://console.example");
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
