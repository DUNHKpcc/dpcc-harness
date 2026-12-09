import { describe, expect, it } from "vitest";
import {
  ACPPiTurnOutcomeSchema,
  ACPSessionEventSchema,
  ACPTransportErrorEventSchema,
  ACPTurnCompleteEventSchema,
  ModelContextWindowCapacitySchema,
  parseAcpSessionEvent,
  parseAcpTurnCompleteEvent,
} from "../acp-schemas";
import { getDpccModelContextWindow } from "../../lib/model-context-windows";

describe("shared ACP Zod contracts", () => {
  it("validates canonical ACP session updates across discriminated union variants", () => {
    const chunk = parseAcpSessionEvent({
      _sessionId: "internal-1",
      sessionId: "acp-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello from Pi" },
      },
    });
    expect(chunk.update.sessionUpdate).toBe("agent_message_chunk");

    const usage = parseAcpSessionEvent({
      _sessionId: "internal-1",
      sessionId: "acp-1",
      update: {
        sessionUpdate: "usage_update",
        size: 1_000_000,
        used: 12_345,
      },
    });
    expect(usage.update.sessionUpdate).toBe("usage_update");

    const invalid = ACPSessionEventSchema.safeParse({
      _sessionId: "internal-1",
      sessionId: "acp-1",
      update: { sessionUpdate: "retired_claude_event" },
    });
    expect(invalid.success).toBe(false);
  });

  it("enforces canonical Pi turn outcome invariants", () => {
    const completed = ACPPiTurnOutcomeSchema.parse({
      status: "completed",
      turnId: "turn-1",
      stopReason: "end_turn",
      usage: { inputTokens: 100, outputTokens: 50 },
    });
    expect(completed.status).toBe("completed");

    // A completed outcome must never carry stopReason: "cancelled"
    expect(
      ACPPiTurnOutcomeSchema.safeParse({
        status: "completed",
        turnId: "turn-2",
        stopReason: "cancelled",
      }).success,
    ).toBe(false);

    const turnComplete = parseAcpTurnCompleteEvent({
      _sessionId: "s1",
      turnId: "turn-3",
      status: "failed",
      error: {
        code: "UPSTREAM_RATE_LIMIT",
        message: "Rate limited",
        source: "upstream",
        stage: "prompt",
        retryable: true,
        httpStatus: 429,
      },
      outcomeDelivered: true,
    });
    expect(turnComplete.outcomeDelivered).toBe(true);

    const transportError = ACPTransportErrorEventSchema.parse({
      _sessionId: "s1",
      turnId: "turn-4",
      status: "transport_error",
      error: {
        code: "ACP_TRANSPORT_CLOSED",
        message: "Child exited",
        source: "acp",
        stage: "prompt",
        retryable: false,
      },
      outcomeDelivered: false,
    });
    expect(transportError.outcomeDelivered).toBe(false);

    // Must not confuse transport_error with turn_complete
    expect(
      ACPTurnCompleteEventSchema.safeParse({
        _sessionId: "s1",
        turnId: "turn-5",
        status: "completed",
        outcomeDelivered: false,
      }).success,
    ).toBe(false);
  });

  it("validates DPCC model-specific context window capacities against schema bounds", () => {
    const knownModels = [
      "gpt-5.5",
      "gpt-5.3-codex-spark",
      "gpt-oss-120b-medium",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
      "gemini-2.5-flash",
      "deepseek-v4-flash",
      "grok-4.5",
    ];
    for (const model of knownModels) {
      const capacity = getDpccModelContextWindow(model);
      expect(capacity, `expected documented capacity for ${model}`).toBeDefined();
      expect(ModelContextWindowCapacitySchema.safeParse(capacity).success).toBe(true);
    }
    expect(getDpccModelContextWindow("unknown-experimental-model")).toBeUndefined();
  });
});
