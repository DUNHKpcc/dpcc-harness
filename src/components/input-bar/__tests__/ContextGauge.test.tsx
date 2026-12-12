import { describe, expect, it } from "vitest";
import { getContextTotals, resolveContextSource } from "../context-usage";
import { calculateCacheHitRate } from "../ContextGauge";

describe("ContextGauge", () => {
  it("calculates cache hit rate as cache read tokens over total input tokens", () => {
    expect(calculateCacheHitRate({
      inputTokens: 500,
      cacheReadTokens: 1_000,
      cacheCreationTokens: 500,
      outputTokens: 100,
      contextWindow: 10_000,
    })).toBe(50);
  });

  it("selects PCC Remote independently of the performance panel and rejects unverified Pi identities", () => {
    expect(resolveContextSource(false, "pcc-remote")).toBe("pcc-remote");
    expect(resolveContextSource(true, "pcc-remote:host")).toBe("pcc-remote");
    expect(resolveContextSource(false, "pi-acp")).toBe("acp");
    expect(resolveContextSource(true, "pi-acp")).toBe("pi");
  });

  it("does not add cache counters to ACP's aggregate usage", () => {
    const usage = { inputTokens: 500, cacheReadTokens: 200, cacheCreationTokens: 50, outputTokens: 100, contextWindow: 1000 };
    expect(getContextTotals("pi", usage)?.usedTokens).toBe(750);
    expect(getContextTotals("pcc-remote", usage)?.usedTokens).toBe(500);
    expect(getContextTotals("acp", usage)?.usedTokens).toBe(500);
    expect(getContextTotals("pcc-remote", { ...usage, inputTokens: 0 })?.usedTokens).toBe(0);
    expect(getContextTotals("pcc-remote", { ...usage, inputTokens: -1 })).toBeNull();
    expect(getContextTotals("pcc-remote", { ...usage, contextWindow: 0 })).toBeNull();
    expect(getContextTotals("pcc-remote", null)).toBeNull();
  });
});
