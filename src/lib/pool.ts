import pg from "pg";
import type { Logger } from "pino";
import type { Config } from "../config.js";

/** Bounded pool with connect, idle and per-statement timeouts. Idle-client errors are logged instead of crashing the process. */
export function createPool(
  config: Pick<Config, "DATABASE_URL" | "DB_POOL_MAX" | "DB_STATEMENT_TIMEOUT_MS">,
  log: Logger,
  applicationName: string,
): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: config.DB_STATEMENT_TIMEOUT_MS,
    query_timeout: config.DB_STATEMENT_TIMEOUT_MS + 1_000,
    application_name: applicationName,
  });
  pool.on("error", (err) => log.error({ err }, "idle database client error"));
  return pool;
}
