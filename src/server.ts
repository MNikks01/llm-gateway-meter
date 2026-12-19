import { setTimeout as sleep } from "node:timers/promises";
import pino from "pino";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { applyServerTimeouts, closeServer, installShutdown } from "./lib/lifecycle.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { initTelemetry } from "./lib/telemetry.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
const stopTelemetry = initTelemetry({
  endpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
  serviceName: config.OTEL_SERVICE_NAME,
  environment: config.APP_ENV,
  release: config.GIT_SHA,
  metricIntervalMs: config.OTEL_METRIC_EXPORT_INTERVAL_MS,
});
const pool = createPool(config, log, "llm-gateway-meter");
await migrate(pool);

let isShuttingDown = () => false;
const app = buildApp({ config, pool, log, isShuttingDown: () => isShuttingDown() });
const server = app.listen(config.PORT, config.HOST, (err) => {
  // Express 5 hands a failed listen to this callback instead of throwing.
  if (err) throw err;
  log.info(
    { port: config.PORT, env: config.APP_ENV, models: Object.keys(config.pricing), otlp: Boolean(config.OTEL_EXPORTER_OTLP_ENDPOINT) },
    "listening",
  );
});
applyServerTimeouts(server);

({ isShuttingDown } = installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Readiness now fails; give the load balancer a moment to stop routing here before closing.
  () => sleep(Math.min(2_000, config.SHUTDOWN_TIMEOUT_MS / 4)),
  // Waits for in-flight streams; their usage is stored before the pool closes.
  () => closeServer(server),
  () => stopTelemetry(),
  () => pool.end(),
]));
