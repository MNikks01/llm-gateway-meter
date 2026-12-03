import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";

export const hashKey = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const generateKey = () => `lgm_${randomBytes(32).toString("base64url")}`;

export interface Tenant {
  id: number;
  name: string;
  monthlyBudgetUsd: number | null;
  spendThisMonthUsd: number;
  createdAt: string;
  revokedAt: string | null;
}

interface TenantRow {
  id: string;
  name: string;
  monthly_budget_usd: string | null;
  spend: string;
  created_at: Date;
  revoked_at: Date | null;
}

const toTenant = (r: TenantRow): Tenant => ({
  id: Number(r.id),
  name: r.name,
  monthlyBudgetUsd: r.monthly_budget_usd === null ? null : Number(r.monthly_budget_usd),
  spendThisMonthUsd: Number(r.spend),
  createdAt: r.created_at.toISOString(),
  revokedAt: r.revoked_at?.toISOString() ?? null,
});

const SELECT = `
  SELECT t.id, t.name, t.monthly_budget_usd, t.created_at, t.revoked_at, COALESCE(s.cost_usd, 0) AS spend
  FROM tenants t
  LEFT JOIN monthly_spend s ON s.tenant_id = t.id AND s.month = date_trunc('month', now() AT TIME ZONE 'UTC')::date`;

/** Tenants are API keys with a name and an optional monthly budget. Keys are stored only as SHA-256 hashes. */
export class TenantRepository {
  constructor(private readonly pool: pg.Pool) {}

  /** Returns the raw key once; null when the name is taken. */
  async create(name: string, monthlyBudgetUsd: number | null): Promise<{ tenant: Tenant; apiKey: string } | null> {
    const apiKey = generateKey();
    const { rows } = await this.pool.query<{ id: string }>(
      "INSERT INTO tenants (name, key_hash, monthly_budget_usd) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING RETURNING id",
      [name, hashKey(apiKey), monthlyBudgetUsd],
    );
    if (!rows[0]) return null;
    return { tenant: (await this.get(Number(rows[0].id)))!, apiKey };
  }

  async get(id: number): Promise<Tenant | undefined> {
    const { rows } = await this.pool.query<TenantRow>(`${SELECT} WHERE t.id = $1`, [id]);
    return rows[0] && toTenant(rows[0]);
  }

  async list(limit: number, offset: number): Promise<Tenant[]> {
    const { rows } = await this.pool.query<TenantRow>(`${SELECT} ORDER BY t.id LIMIT $1 OFFSET $2`, [limit, offset]);
    return rows.map(toTenant);
  }

  /** Active tenants with their budget and spend, for the budget gauges. Bounded by the number of tenants. */
  async budgets(): Promise<Tenant[]> {
    const { rows } = await this.pool.query<TenantRow>(`${SELECT} WHERE t.revoked_at IS NULL`);
    return rows.map(toTenant);
  }

  async setBudget(id: number, monthlyBudgetUsd: number | null): Promise<boolean> {
    const r = await this.pool.query("UPDATE tenants SET monthly_budget_usd = $2 WHERE id = $1", [id, monthlyBudgetUsd]);
    return r.rowCount === 1;
  }

  /** Replaces the key; the old one stops working at once. Undefined for unknown or revoked tenants. */
  async rotateKey(id: number): Promise<string | undefined> {
    const apiKey = generateKey();
    const r = await this.pool.query("UPDATE tenants SET key_hash = $2 WHERE id = $1 AND revoked_at IS NULL", [id, hashKey(apiKey)]);
    return r.rowCount === 1 ? apiKey : undefined;
  }

  async revoke(id: number): Promise<boolean> {
    const r = await this.pool.query("UPDATE tenants SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1", [id]);
    return r.rowCount === 1;
  }

  async findActive(rawKey: string): Promise<{ id: number; name: string } | undefined> {
    const { rows } = await this.pool.query<{ id: string; name: string }>(
      "SELECT id, name FROM tenants WHERE key_hash = $1 AND revoked_at IS NULL",
      [hashKey(rawKey)],
    );
    return rows[0] && { id: Number(rows[0].id), name: rows[0].name };
  }
}
