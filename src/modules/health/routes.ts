import { Router } from "express";
import type { Metrics } from "../../lib/metrics.js";

/** Liveness, readiness (database reachable and not draining) and Prometheus metrics. Mounted before rate limiting. */
export function healthRoutes(deps: { metrics: Metrics; ping: () => Promise<unknown>; isShuttingDown: () => boolean }): Router {
  const router = Router();
  router.get("/healthz", (_req, res) => void res.json({ status: "ok" }));
  router.get("/readyz", async (_req, res) => {
    if (deps.isShuttingDown()) return void res.status(503).json({ status: "shutting_down" });
    try {
      await deps.metrics.track("postgres", deps.ping);
      res.json({ status: "ready" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  });
  router.get("/metrics", async (_req, res) => void res.type(deps.metrics.registry.contentType).send(await deps.metrics.registry.metrics()));
  return router;
}
