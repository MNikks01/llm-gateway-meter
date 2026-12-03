import { Router, type RequestHandler } from "express";
import type { TenantRepository } from "./repository.js";
import { BudgetUpdate, IdParams, NewTenant, PageQuery } from "./schemas.js";

/**
 * Operator API: create tenants, set budgets, rotate and revoke keys. Keys are returned once and never stored, so
 * create is not replayable with Idempotency-Key; the unique name makes a retried create a 409 instead of a duplicate,
 * and a lost key is replaced with rotate.
 */
export function tenantRoutes(deps: { tenants: TenantRepository; authenticate: RequestHandler }): Router {
  const router = Router();
  router.use("/admin", deps.authenticate);

  router.post("/admin/tenants", async (req, res) => {
    const body = NewTenant.parse(req.body);
    const created = await deps.tenants.create(body.name, body.monthlyBudgetUsd);
    if (!created) return void res.status(409).json({ error: "A tenant with this name exists" });
    res.status(201).json({ ...created.tenant, apiKey: created.apiKey });
  });

  router.get("/admin/tenants", async (req, res) => {
    const { limit, offset } = PageQuery.parse(req.query);
    res.json({ tenants: await deps.tenants.list(limit, offset), limit, offset });
  });

  router.get("/admin/tenants/:id", async (req, res) => {
    const tenant = await deps.tenants.get(IdParams.parse(req.params).id);
    if (!tenant) return void res.status(404).json({ error: "Not found" });
    res.json(tenant);
  });

  router.patch("/admin/tenants/:id", async (req, res) => {
    const { id } = IdParams.parse(req.params);
    const { monthlyBudgetUsd } = BudgetUpdate.parse(req.body);
    if (!(await deps.tenants.setBudget(id, monthlyBudgetUsd))) return void res.status(404).json({ error: "Not found" });
    res.json(await deps.tenants.get(id));
  });

  router.post("/admin/tenants/:id/rotate-key", async (req, res) => {
    const apiKey = await deps.tenants.rotateKey(IdParams.parse(req.params).id);
    if (!apiKey) return void res.status(404).json({ error: "Not found" });
    res.json({ apiKey });
  });

  router.delete("/admin/tenants/:id", async (req, res) => {
    if (!(await deps.tenants.revoke(IdParams.parse(req.params).id))) return void res.status(404).json({ error: "Not found" });
    res.status(204).end();
  });
  return router;
}
