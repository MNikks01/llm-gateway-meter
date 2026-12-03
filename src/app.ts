import express from "express";
import type pg from "pg";
import type { Logger } from "pino";
import type { Config } from "./config.js";
import { adminAuth, bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { gatewayRoutes } from "./modules/gateway/routes.js";
import { GatewayService } from "./modules/gateway/service.js";
import { createGatewayTelemetry } from "./modules/gateway/telemetry.js";
import { healthRoutes } from "./modules/health/routes.js";
import { TenantRepository } from "./modules/tenants/repository.js";
import { tenantRoutes } from "./modules/tenants/routes.js";
import { UsageRepository } from "./modules/usage/repository.js";
import { usageRoutes } from "./modules/usage/routes.js";

export interface AppDeps {
  config: Pick<
    Config,
    | "LOG_LEVEL"
    | "TRUST_PROXY"
    | "CORS_ORIGINS"
    | "RATE_LIMIT_PER_MINUTE"
    | "TENANT_RATE_LIMIT_PER_MINUTE"
    | "MAX_BODY"
    | "ADMIN_TOKEN"
    | "UPSTREAM_URL"
    | "UPSTREAM_API_KEY"
    | "UPSTREAM_TIMEOUT_MS"
    | "pricing"
  >;
  pool: pg.Pool;
  log: Logger;
  metrics?: Metrics;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services, SQL in repositories. */
export function buildApp({ config, pool, log, metrics = createMetrics(), isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const tenants = new TenantRepository(pool);
  const usage = new UsageRepository(pool);
  metrics.onBudgets(() => tenants.budgets());
  const authenticate = bearerAuth((k) => tenants.findActive(k));

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  app.use(express.json({ limit: config.MAX_BODY }));
  app.use(
    gatewayRoutes({
      gateway: new GatewayService({
        upstreamUrl: config.UPSTREAM_URL,
        upstreamApiKey: config.UPSTREAM_API_KEY,
        timeoutMs: config.UPSTREAM_TIMEOUT_MS,
        pricing: config.pricing,
        usage,
        telemetry: createGatewayTelemetry(metrics),
        metrics,
        log,
      }),
      authenticate,
      tenantLimit: perMinute(config.TENANT_RATE_LIMIT_PER_MINUTE, (req) => `tenant:${req.res?.locals.tenant?.id}`),
    }),
  );
  app.use(usageRoutes({ usage, authenticate }));
  app.use(tenantRoutes({ tenants, authenticate: adminAuth(config.ADMIN_TOKEN) }));
  return finish(app);
}
