import { readFileSync } from "node:fs";
import { z } from "zod";
import { PriceTableSchema, type PriceTable } from "./modules/pricing/pricing.js";

const ConfigSchema = z.object({
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DATABASE_URL: z.url(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  TRUST_PROXY: z.stringbool().default(false),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** Server-side cap per SQL statement; a runaway query fails instead of holding a connection. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(5000),
  /** Hard deadline for graceful shutdown; long enough for an in-flight streamed completion to finish. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(60_000),

  /** OpenAI-compatible server the gateway forwards to (vLLM, TGI, SGLang, or a hosted API). */
  UPSTREAM_URL: z.url(),
  UPSTREAM_API_KEY: z.string().optional(),
  /** Whole-call deadline for an upstream request, streaming included. */
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120_000),
  /** Price table as JSON; overrides PRICING_FILE. Only listed models are served. */
  PRICING_JSON: z.string().optional(),
  PRICING_FILE: z.string().default("pricing.json"),
  /** Prompts can be long; this caps the request body the gateway buffers. */
  MAX_BODY: z.string().default("2mb"),

  /** Bearer token for the /admin API that manages tenants and budgets. */
  ADMIN_TOKEN: z.string().min(32),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
  /** Per tenant key on the completion endpoint. */
  TENANT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(300),

  /** OTLP/HTTP base URL, e.g. http://otel-collector:4318. Unset turns OpenTelemetry export off; /metrics always works. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  OTEL_SERVICE_NAME: z.string().default("llm-gateway-meter"),
  OTEL_METRIC_EXPORT_INTERVAL_MS: z.coerce.number().int().min(1000).default(15_000),

  /** Comma-separated browser origins allowed by CORS; unset means no cross-origin access. */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  /** Error tracking is off unless a Sentry DSN is set. */
  SENTRY_DSN: z.url().optional(),
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  /** Release identifier for error tracking and telemetry; CI sets it to the git SHA. */
  GIT_SHA: z.string().max(64).optional(),
});

export type Config = z.infer<typeof ConfigSchema> & { pricing: PriceTable };

// Compose passes unset optional variables as "", which must mean "not configured".
const present = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(present(env));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  const raw = parsed.data.PRICING_JSON ?? readFileSync(parsed.data.PRICING_FILE, "utf8");
  const pricing = PriceTableSchema.safeParse(JSON.parse(raw));
  if (!pricing.success) throw new Error(`Invalid price table: ${z.prettifyError(pricing.error)}`);
  return { ...parsed.data, pricing: pricing.data };
}
