import pino from "pino";
import { loadConfig } from "./config.js";
import { createPool } from "./lib/pool.js";
import { TenantRepository } from "./modules/tenants/repository.js";

// Operator CLI for bootstrapping; the same operations are on the /admin API.
const [name, budget] = process.argv.slice(2);
if (!name) {
  console.error("usage: tenants <name> [monthly-budget-usd]");
  process.exit(1);
}
const config = loadConfig();
const pool = createPool(config, pino({ level: config.LOG_LEVEL }), "llm-gateway-meter-cli");
try {
  const created = await new TenantRepository(pool).create(name, budget ? Number(budget) : null);
  if (!created) throw new Error(`tenant ${name} exists`);
  // Printed once; only the SHA-256 hash is stored.
  console.log(created.apiKey);
} finally {
  await pool.end();
}
