import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { UsageRepository } from "./repository.js";

const DAY = 86_400_000;
const Range = z
  .object({
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
  })
  .transform(({ from, to }) => {
    const end = to ? new Date(`${to}T00:00:00Z`).getTime() + DAY : Date.now();
    const start = from ? new Date(`${from}T00:00:00Z`).getTime() : end - 30 * DAY;
    return { from: new Date(start), to: new Date(end) };
  })
  .refine((r) => r.from < r.to && r.to.getTime() - r.from.getTime() <= 92 * DAY, { message: "range must be 1 to 92 days" });

/** A tenant's own view: this month's spend against its budget, and daily usage per model. */
export function usageRoutes(deps: { usage: UsageRepository; authenticate: RequestHandler }): Router {
  const router = Router();
  router.get("/v1/budget", deps.authenticate, async (_req, res) => {
    const { monthlyBudgetUsd, spendUsd } = await deps.usage.budgetState(res.locals.tenant!.id);
    res.json({
      monthlyBudgetUsd,
      spendThisMonthUsd: spendUsd,
      remainingUsd: monthlyBudgetUsd === null ? null : Math.max(0, monthlyBudgetUsd - spendUsd),
    });
  });
  router.get("/v1/usage", deps.authenticate, async (req, res) => {
    const range = Range.parse(req.query);
    res.json({
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      days: await deps.usage.daily(res.locals.tenant!.id, range.from, range.to),
    });
  });
  return router;
}
