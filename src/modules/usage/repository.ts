import type pg from "pg";

export type CallStatus = "ok" | "upstream_error" | "client_error" | "client_aborted" | "timeout";

export interface UsageEvent {
  tenantId: number;
  model: string;
  status: CallStatus;
  streamed: boolean;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  latencyMs: number;
  ttftMs: number | null;
}

export interface BudgetState {
  monthlyBudgetUsd: number | null;
  spendUsd: number;
}

export interface DailyUsage {
  day: string;
  model: string;
  requests: number;
  errors: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

const MONTH = "date_trunc('month', now() AT TIME ZONE 'UTC')::date";

export class UsageRepository {
  constructor(private readonly pool: pg.Pool) {}

  /** The event and the month's running spend change together, so spend always equals the sum of events. */
  async record(e: UsageEvent): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO usage_events (tenant_id, model, status, streamed, prompt_tokens, completion_tokens, cost_usd, latency_ms, ttft_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [e.tenantId, e.model, e.status, e.streamed, e.promptTokens, e.completionTokens, e.costUsd, e.latencyMs, e.ttftMs],
      );
      if (e.costUsd > 0) {
        await client.query(
          `INSERT INTO monthly_spend (tenant_id, month, cost_usd) VALUES ($1, ${MONTH}, $2)
           ON CONFLICT (tenant_id, month) DO UPDATE SET cost_usd = monthly_spend.cost_usd + EXCLUDED.cost_usd`,
          [e.tenantId, e.costUsd],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async budgetState(tenantId: number): Promise<BudgetState> {
    const { rows } = await this.pool.query<{ monthly_budget_usd: string | null; spend: string }>(
      `SELECT t.monthly_budget_usd, COALESCE(s.cost_usd, 0) AS spend
       FROM tenants t LEFT JOIN monthly_spend s ON s.tenant_id = t.id AND s.month = ${MONTH}
       WHERE t.id = $1`,
      [tenantId],
    );
    const r = rows[0];
    return { monthlyBudgetUsd: r?.monthly_budget_usd == null ? null : Number(r.monthly_budget_usd), spendUsd: Number(r?.spend ?? 0) };
  }

  /** Daily totals per model for one tenant over [from, to). */
  async daily(tenantId: number, from: Date, to: Date): Promise<DailyUsage[]> {
    const { rows } = await this.pool.query<{
      day: string;
      model: string;
      requests: string;
      errors: string;
      prompt_tokens: string;
      completion_tokens: string;
      cost_usd: string;
    }>(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, model, count(*) AS requests,
              count(*) FILTER (WHERE status <> 'ok') AS errors,
              sum(prompt_tokens) AS prompt_tokens, sum(completion_tokens) AS completion_tokens, sum(cost_usd) AS cost_usd
       FROM usage_events WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
       GROUP BY 1, 2 ORDER BY 1, 2`,
      [tenantId, from, to],
    );
    return rows.map((r) => ({
      day: r.day,
      model: r.model,
      requests: Number(r.requests),
      errors: Number(r.errors),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      costUsd: Number(r.cost_usd),
    }));
  }
}
