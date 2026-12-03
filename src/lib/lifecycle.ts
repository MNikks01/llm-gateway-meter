import type { Server } from "node:http";
import type { Logger } from "pino";
import { captureError, flushErrors } from "./errors.js";

type Step = () => Promise<void>;

/**
 * Runs shutdown steps in order on SIGTERM/SIGINT or a crash, under a hard deadline.
 * Exit code is 0 for a signal, 1 for a crash, a failed step or a missed deadline.
 */
export function installShutdown(log: Logger, timeoutMs: number, steps: Step[]) {
  let shuttingDown = false;
  const shutdown = async (reason: string, code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ reason }, "shutting down");
    setTimeout(() => {
      log.error({ timeoutMs }, "shutdown deadline exceeded");
      process.exit(1);
    }, timeoutMs).unref();
    for (const step of [...steps, flushErrors]) {
      try {
        await step();
      } catch (err) {
        log.error({ err }, "shutdown step failed");
        code = 1;
      }
    }
    process.exit(code);
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void shutdown(signal, 0));
  process.on("unhandledRejection", (err) => {
    log.fatal({ err }, "unhandled rejection");
    captureError(err);
    void shutdown("unhandledRejection", 1);
  });
  process.on("uncaughtException", (err) => {
    log.fatal({ err }, "uncaught exception");
    captureError(err);
    void shutdown("uncaughtException", 1);
  });
  return { isShuttingDown: () => shuttingDown };
}

/** Timeouts that stop slow clients holding sockets; keep-alive outlives a typical 60 s load-balancer idle timeout. */
export function applyServerTimeouts(server: Server) {
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 61_000;
  server.headersTimeout = 62_000;
}

/** Stops accepting connections, waits for in-flight requests, and closes keep-alive sockets as they go idle. */
export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const sweep = setInterval(() => server.closeIdleConnections(), 100);
    server.close((err) => {
      clearInterval(sweep);
      if (err) reject(err);
      else resolve();
    });
    server.closeIdleConnections();
  });
}
