import { z } from "zod";

const Budget = z.number().positive().max(10_000_000).multipleOf(0.01).nullable();

export const NewTenant = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, "lowercase letters, digits, _ or -, up to 63 characters"),
  monthlyBudgetUsd: Budget.default(null),
});
export const BudgetUpdate = z.object({ monthlyBudgetUsd: Budget });
export const IdParams = z.object({ id: z.coerce.number().int().positive() });
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
