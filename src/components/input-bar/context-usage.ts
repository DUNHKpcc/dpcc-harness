import { isPccRemoteAgentId } from "@shared/types/pcc-remote";
import type { ContextUsage } from "@/types";

export type ContextSource = "pi" | "pcc-remote" | "acp";

export function resolveContextSource(
  hasPiContextInspector: boolean,
  agentId: string | null | undefined,
): ContextSource {
  if (isPccRemoteAgentId(agentId)) return "pcc-remote";
  return hasPiContextInspector ? "pi" : "acp";
}

export const contextDescription = {
  pi: "context.inspectorDescription",
  "pcc-remote": "context.remoteUsage",
  acp: "context.acpUsage",
} as const;

export function getContextTotals(source: ContextSource, usage: ContextUsage | null | undefined) {
  if (!usage || !Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) return null;
  // Both ACP handlers store usage_update.used in inputTokens. It already
  // includes the cache, unlike the token breakdown in older Pi sessions.
  const usedTokens = source === "pi"
    ? usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens
    : usage.inputTokens;
  if (!Number.isFinite(usedTokens) || usedTokens < 0) return null;
  return { usedTokens, contextWindow: usage.contextWindow };
}

export function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}
