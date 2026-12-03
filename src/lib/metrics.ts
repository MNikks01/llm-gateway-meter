import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/** Process, per-route latency, per-dependency health and per-tenant LLM metrics. One registry per process. */
export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const httpDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const dependencyUp = new Gauge({
    name: "dependency_up",
    help: "1 if the last call to the dependency succeeded",
    labelNames: ["dependency"],
    registers: [registry],
  });
  const dependencyLatency = new Histogram({
    name: "dependency_latency_seconds",
    help: "Latency of calls to a dependency",
    labelNames: ["dependency"],
    buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 30],
    registers: [registry],
  });

  /** Times a call to a dependency and records whether it succeeded. */
  async function track<T>(dependency: string, fn: () => Promise<T>): Promise<T> {
    const end = dependencyLatency.startTimer({ dependency });
    try {
      const result = await fn();
      dependencyUp.set({ dependency }, 1);
      return result;
    } catch (err) {
      dependencyUp.set({ dependency }, 0);
      throw err;
    } finally {
      end();
    }
  }

  const labels = ["tenant", "model"] as const;
  const requests = new Counter({
    name: "llm_requests_total",
    help: "Completion calls through the gateway by tenant, model and outcome",
    labelNames: [...labels, "status"],
    registers: [registry],
  });
  const tokens = new Counter({
    name: "llm_tokens_total",
    help: "Tokens reported by the upstream, by type (prompt or completion)",
    labelNames: [...labels, "type"],
    registers: [registry],
  });
  const cost = new Counter({
    name: "llm_cost_usd_total",
    help: "Spend in USD from the price table",
    labelNames: labels,
    registers: [registry],
  });
  const duration = new Histogram({
    name: "llm_request_duration_seconds",
    help: "Whole completion call, from request to last byte",
    labelNames: [...labels, "streamed"],
    buckets: [0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60, 120],
    registers: [registry],
  });
  const ttft = new Histogram({
    name: "llm_time_to_first_token_seconds",
    help: "Time to the first streamed chunk",
    labelNames: labels,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15],
    registers: [registry],
  });
  const budgetRejections = new Counter({
    name: "llm_budget_rejections_total",
    help: "Calls refused because the tenant's monthly budget was spent",
    labelNames: ["tenant"],
    registers: [registry],
  });
  const usageWriteFailures = new Counter({
    name: "llm_usage_write_failures_total",
    help: "Usage events that could not be stored; spend for these calls is missing from budgets",
    registers: [registry],
  });

  // Budget gauges are read from the database at scrape time, so they are right for tenants with no recent traffic.
  let readBudgets: () => Promise<{ name: string; monthlyBudgetUsd: number | null; spendThisMonthUsd: number }[]> = () =>
    Promise.resolve([]);
  const budgetGauge = (name: string, help: string, value: (t: Awaited<ReturnType<typeof readBudgets>>[number]) => number | null) =>
    new Gauge({
      name,
      help,
      labelNames: ["tenant"],
      registers: [registry],
      async collect() {
        this.reset();
        for (const t of await readBudgets().catch(() => [])) {
          const v = value(t);
          if (v !== null) this.set({ tenant: t.name }, v);
        }
      },
    });
  budgetGauge("llm_tenant_budget_usd", "Monthly budget per tenant", (t) => t.monthlyBudgetUsd);
  budgetGauge("llm_tenant_spend_usd", "Spend this UTC month per active tenant", (t) => t.spendThisMonthUsd);
  const onBudgets = (fn: typeof readBudgets) => void (readBudgets = fn);

  return { registry, httpDuration, track, requests, tokens, cost, duration, ttft, budgetRejections, usageWriteFailures, onBudgets };
}

export type Metrics = ReturnType<typeof createMetrics>;
