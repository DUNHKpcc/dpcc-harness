import { z } from "zod";
import {
  ACP_STOP_REASONS,
  type ACPConfigOption,
  type ACPErrorDetails,
  type ACPPermissionEvent,
  type ACPPiTurnOutcome,
  type ACPSessionEvent,
  type ACPSessionUpdate,
  type ACPTransportErrorEvent,
  type ACPTurnCompleteEvent,
} from "../types/acp";

export const ACPStopReasonSchema = z.enum(ACP_STOP_REASONS);

export const ACPCompletedStopReasonSchema = z.enum([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
]);

export const ACPTurnStatusSchema = z.enum(["completed", "cancelled", "failed"]);

export const ACPErrorSourceSchema = z.enum(["harnss", "acp", "pi", "upstream"]);

export const ACPErrorStageSchema = z.enum([
  "spawn",
  "initialize",
  "authenticate",
  "prompt",
  "settle",
  "persist",
]);

export const ACPErrorDetailsSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  source: ACPErrorSourceSchema,
  stage: ACPErrorStageSchema,
  retryable: z.boolean(),
  cause: z.string().optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  retryAfterMs: z.number().nonnegative().optional(),
  providerId: z.string().optional(),
  category: z.enum(["upstream_transient", "auth", "configuration", "runtime"]).optional(),
  recoveryAction: z.enum(["retry", "reauthenticate", "settings", "new_session"]).optional(),
  failureStatus: z.literal("failed_before_completion").optional(),
}) satisfies z.ZodType<ACPErrorDetails>;

export const ACPConfigSelectOptionSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
});

export const ACPConfigSelectGroupSchema = z.object({
  group: z.string(),
  name: z.string(),
  options: z.array(ACPConfigSelectOptionSchema),
});

export const ACPConfigOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  category: z.string().nullable().optional(),
  type: z.literal("select"),
  currentValue: z.string(),
  options: z.union([
    z.array(ACPConfigSelectOptionSchema),
    z.array(ACPConfigSelectGroupSchema),
  ]),
}) satisfies z.ZodType<ACPConfigOption>;

const ACPTextChunkContentSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
});

const ACPLocationSchema = z.object({
  path: z.string(),
  line: z.number().int().optional(),
});

const ACPAvailableCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  input: z.object({ hint: z.string().optional() }).optional(),
});

export const ACPSessionUpdateSchema = z.discriminatedUnion("sessionUpdate", [
  z.object({
    sessionUpdate: z.literal("agent_message_chunk"),
    content: ACPTextChunkContentSchema,
  }),
  z.object({
    sessionUpdate: z.literal("agent_thought_chunk"),
    content: ACPTextChunkContentSchema,
  }),
  z.object({
    sessionUpdate: z.literal("user_message_chunk"),
    content: ACPTextChunkContentSchema,
  }),
  z.object({
    sessionUpdate: z.literal("tool_call"),
    toolCallId: z.string().min(1),
    title: z.string(),
    kind: z.string().optional(),
    status: z.string(),
    locations: z.array(ACPLocationSchema).optional(),
    content: z.array(z.unknown()).optional(),
    rawInput: z.unknown().optional(),
    rawOutput: z.unknown().optional(),
    _meta: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("tool_call_update"),
    toolCallId: z.string().min(1),
    status: z.string().optional(),
    content: z.array(z.unknown()).optional(),
    rawOutput: z.unknown().optional(),
    locations: z.array(ACPLocationSchema).optional(),
    rawInput: z.unknown().optional(),
    kind: z.string().optional(),
    title: z.string().optional(),
    _meta: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("plan"),
    entries: z.array(
      z.object({
        content: z.string(),
        status: z.string(),
        priority: z.string().optional(),
      }),
    ),
  }),
  z.object({
    sessionUpdate: z.literal("usage_update"),
    size: z.number().nonnegative().optional(),
    used: z.number().nonnegative().optional(),
    cost: z.object({ amount: z.number(), currency: z.string() }).optional(),
  }),
  z.object({
    sessionUpdate: z.literal("session_info_update"),
    title: z.string().optional(),
  }),
  z.object({
    sessionUpdate: z.literal("current_mode_update"),
    currentModeId: z.string(),
  }),
  z.object({
    sessionUpdate: z.literal("config_option_update"),
    configOptions: z.array(ACPConfigOptionSchema),
  }),
  z.object({
    sessionUpdate: z.literal("available_commands_update"),
    availableCommands: z.array(ACPAvailableCommandSchema),
  }),
]) satisfies z.ZodType<ACPSessionUpdate>;

export const ACPSessionEventSchema = z.object({
  _sessionId: z.string().min(1),
  sessionId: z.string().min(1),
  update: ACPSessionUpdateSchema,
}) satisfies z.ZodType<ACPSessionEvent>;

export const ACPPermissionEventSchema = z.object({
  _sessionId: z.string().min(1),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  toolCall: z.object({
    toolCallId: z.string().min(1),
    title: z.string(),
    kind: z.string().optional(),
    status: z.string().optional(),
    rawInput: z.unknown().optional(),
  }),
  options: z.array(
    z.object({
      optionId: z.string().min(1),
      name: z.string(),
      kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
    }),
  ),
}) satisfies z.ZodType<ACPPermissionEvent>;

const ACPUageSchema = z
  .object({
    inputTokens: z.number().nonnegative().optional(),
    outputTokens: z.number().nonnegative().optional(),
  })
  .nullable()
  .optional();

export const ACPPiTurnOutcomeSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("completed"),
    turnId: z.string().min(1),
    stopReason: ACPCompletedStopReasonSchema,
    usage: ACPUageSchema,
  }),
  z.object({
    status: z.literal("cancelled"),
    turnId: z.string().min(1),
    stopReason: z.literal("cancelled"),
  }),
  z.object({
    status: z.literal("failed"),
    turnId: z.string().min(1),
    error: ACPErrorDetailsSchema,
  }),
]) satisfies z.ZodType<ACPPiTurnOutcome>;

export const ACPTurnCompleteEventSchema = z.object({
  _sessionId: z.string().min(1),
  turnId: z.string().min(1),
  status: ACPTurnStatusSchema,
  stopReason: ACPStopReasonSchema.optional(),
  error: ACPErrorDetailsSchema.optional(),
  usage: ACPUageSchema,
  outcome: ACPPiTurnOutcomeSchema.optional(),
  outcomeDelivered: z.literal(true),
}) satisfies z.ZodType<ACPTurnCompleteEvent>;

export const ACPTransportErrorEventSchema = z.object({
  _sessionId: z.string().min(1),
  turnId: z.string().min(1),
  status: z.literal("transport_error"),
  error: ACPErrorDetailsSchema,
  outcomeDelivered: z.literal(false),
}) satisfies z.ZodType<ACPTransportErrorEvent>;

export const ModelContextWindowCapacitySchema = z
  .number()
  .int()
  .min(4_096)
  .max(10_000_000);

export function parseAcpSessionEvent(input: unknown): ACPSessionEvent {
  return ACPSessionEventSchema.parse(input);
}

export function parseAcpTurnCompleteEvent(input: unknown): ACPTurnCompleteEvent {
  return ACPTurnCompleteEventSchema.parse(input);
}

export function parseAcpTransportErrorEvent(input: unknown): ACPTransportErrorEvent {
  return ACPTransportErrorEventSchema.parse(input);
}
