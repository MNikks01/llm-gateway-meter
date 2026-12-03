import { describe, expect, it } from "vitest";
import { costUsd, PriceTableSchema } from "../../src/modules/pricing/pricing.js";

describe("pricing", () => {
  const table = PriceTableSchema.parse({ "sarvam-m": { inputPerMTok: 0.25, outputPerMTok: 0.75 } });

  it("prices prompt and completion tokens separately per million", () => {
    expect(costUsd(table, "sarvam-m", { promptTokens: 1_000_000, completionTokens: 2_000_000 })).toBeCloseTo(1.75, 10);
    expect(costUsd(table, "sarvam-m", { promptTokens: 400, completionTokens: 100 })).toBeCloseTo(0.000175, 12);
  });

  it("charges nothing for an unpriced model or zero tokens", () => {
    expect(costUsd(table, "other", { promptTokens: 10, completionTokens: 10 })).toBe(0);
    expect(costUsd(table, "sarvam-m", { promptTokens: 0, completionTokens: 0 })).toBe(0);
  });

  it("rejects empty tables, negative prices and model names unsafe for metric labels", () => {
    expect(PriceTableSchema.safeParse({}).success).toBe(false);
    expect(PriceTableSchema.safeParse({ m: { inputPerMTok: -1, outputPerMTok: 1 } }).success).toBe(false);
    expect(PriceTableSchema.safeParse({ 'bad"name': { inputPerMTok: 1, outputPerMTok: 1 } }).success).toBe(false);
  });
});
