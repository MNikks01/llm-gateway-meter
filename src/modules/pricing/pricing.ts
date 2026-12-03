import { z } from "zod";

const Price = z.object({
  /** USD per million prompt tokens. */
  inputPerMTok: z.number().nonnegative(),
  /** USD per million completion tokens. */
  outputPerMTok: z.number().nonnegative(),
});

// Model names become metric labels, so the set is bounded by this table and their shape is restricted.
export const PriceTableSchema = z
  .record(z.string().regex(/^[\w.:/-]{1,128}$/), Price)
  .refine((t) => Object.keys(t).length > 0, { message: "price at least one model" });

export type PriceTable = z.infer<typeof PriceTableSchema>;

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

/** Cost in USD of one call; an unpriced model costs nothing (the gateway rejects those before calling upstream). */
export function costUsd(table: PriceTable, model: string, usage: TokenUsage): number {
  const price = table[model];
  if (!price) return 0;
  return (usage.promptTokens * price.inputPerMTok + usage.completionTokens * price.outputPerMTok) / 1_000_000;
}
