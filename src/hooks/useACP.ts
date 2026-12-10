import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  ImageAttachment,
  AcpPermissionBehavior,
  AppPermissionBehavior,
  BackgroundSessionSnapshot,
  PermissionRequest,
  SlashCommand,
  UIMessage,
  ACPSessionEvent,
  ACPPermissionEvent,
  ACPTurnCompleteEvent,
  ACPConfigOption,
  ACPAvailableCommandsUpdate,
  ACPAuthMethod,
  ACPTransportErrorEvent,
} from "@/types";
import { ACPStreamingBuffer, normalizeToolInput, normalizeToolResult, deriveToolName, mergeToolInput, mergeToolResult, pickAutoResponseOption } from "@/lib/engine/acp-adapter";
import { extractTaskSubagentSteps, getTaskStatus, isTaskToolName } from "@/lib/engine/acp-task-adapter";
import { suppressNextSessionCompletion } from "@/lib/notification-utils";
import { captureException } from "@/lib/analytics/analytics";
import { createSystemMessage, createUserMessage, nextId } from "@/lib/message-factory";
import { createAcpFailureMessage } from "@/lib/acp-failure";
import { publishSessionSendFailure } from "@/lib/session-send-failure";
import { toastText } from "@/lib/toast-i18n";
import { markInFlightToolCallsFailed } from "@/lib/chat/in-flight-tools";
import { useEngineBase } from "./useEngineBase";
import { normalizeAcpCommands } from "../lib/engine/command-prewarm";
import { getAcpPromptTransportErrorMessage, hasAcpPromptTransportEvent } from "@shared/lib/acp-turn";
import { updateCachedAcpConfigValue } from "@shared/lib/acp-config-cache";
import {
  contextUsageFromPiSnapshot,
  piContextSummaryMessage,
} from "@/lib/pi-context-bridge";
import { recordPiContextBridgeMessage } from "@/lib/pi-context-store";

interface UseACPOptions {
  sessionId: string | null;
  initialMessages?: import("@/types").UIMessage[];
  initialConfigOptions?: ACPConfigOption[];
  initialSlashCommands?: SlashCommand[];
  initialMeta?: BackgroundSessionSnapshot | null;
  /** Restore a pending permission when switching back to this session */
  initialPermission?: import("@/types").PermissionRequest | null;
  /** Restore the raw ACP permission event (needed for optionId lookup) */
  initialRawAcpPermission?: ACPPermissionEvent | null;
  /** Client-side ACP permission behavior — controls auto-response to permission requests */
  acpPermissionBehavior?: AcpPermissionBehavior;
  /** Accept PccAgent context markers only from the protected built-in Pi runtime. */
  usesPiContextBridge?: boolean;
}

const MAX_TERMINAL_TURN_IDS = 128;

function rememberTerminalTurn(turnIds: Set<string>, turnId: string): boolean {
  if (turnIds.has(turnId)) return false;
  turnIds.add(turnId);
  while (turnIds.size > MAX_TERMINAL_TURN_IDS) {
    const oldest = turnIds.values().next().value;
    if (!oldest) break;
    turnIds.delete(oldest);
  }
  return true;
}

/** Renderer-side ACP log — forwarded to main process log file as [ACP_UI:TAG] */
function acpLog(label: string, data: unknown): void {
  window.claude.acp.log(label, data);
}

export function useACP({ sessionId, initialMessages, initialConfigOptions, initialSlashCommands, initialMeta, initialPermission, initialRawAcpPermission, acpPermissionBehavior, usesPiContextBridge = false }: UseACPOptions) {
  const base = useEngineBase({ sessionId, initialMessages, initialMeta, initialPermission });
  const {
    messages, setMessages,
    isProcessing, setIsProcessing,
    isConnected, setIsConnected,
    sessionInfo, setSessionInfo,
    totalCost, setTotalCost,
    upstreamRequestCount, setUpstreamRequestCount,
    requestLog, setRequestLog,
    pendingPermission, setPendingPermission,
    contextUsage, setContextUsage,
    isCompacting, setIsCompacting,
    sessionIdRef,
    scheduleFlush: scheduleRaf,
    cancelPendingFlush,
  } = base;

  const [configOptions, setConfigOptions] = useState<ACPConfigOption[]>(initialConfigOptions ?? []);
  const [configOptionsLoading, setConfigOptionsLoading] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>(initialSlashCommands ?? []);
  const [authRequired, setAuthRequired] = useState(false);
  const [authMethods, setAuthMethods] = useState<ACPAuthMethod[]>([]);

  // Sync initialConfigOptions prop → state (useState ignores prop changes after mount)
  useEffect(() => {
    setConfigOptions(initialConfigOptions ?? []);
    setConfigOptionsLoading(false);
  }, [initialConfigOptions]);

  // Sync initialSlashCommands prop → state
  useEffect(() => {
    setSlashCommands(initialSlashCommands ?? []);
  }, [initialSlashCommands]);

  const buffer = useRef(new ACPStreamingBuffer());
  /** Track the active ACP task/subagent tool so inner tool_calls + text are routed into its card. */
  const activeTaskRef = useRef<{ msgId: string; toolCallId: string; hasInnerTools: boolean; textBuffer: string } | null>(null);
  const acpPermissionRef = useRef<ACPPermissionEvent | null>(null);
  const terminalTurnIdsRef = useRef(new Set<string>());
  const currentTurnRecoveryRef = useRef<{
    recoveryMessageId?: string;
    recoveryPrompt?: { content: string; displayContent?: string; images?: ImageAttachment[] };
  }>({});
  // Track latest permission behavior to avoid stale closures in event listeners
  const acpPermissionBehaviorRef = useRef<AcpPermissionBehavior>(acpPermissionBehavior ?? "ask");
  acpPermissionBehaviorRef.current = acpPermissionBehavior ?? "ask";
  const hydrate = useCallback((
    nextMessages: UIMessage[],
    meta: BackgroundSessionSnapshot | null,
    permission: PermissionRequest | null,
    rawPermission?: ACPPermissionEvent | null,
  ) => {
    acpPermissionRef.current = rawPermission ?? null;
    base.hydrate(nextMessages, meta, permission);
  }, [base.hydrate]);

  // Engine-specific reset — runs after base reset via the same sessionId dependency
  useEffect(() => {
    acpPermissionRef.current = initialRawAcpPermission ?? null;
    activeTaskRef.current = null;
    terminalTurnIdsRef.current.clear();
    setConfigOptions(initialConfigOptions ?? []);
    setConfigOptionsLoading(false);
    setSlashCommands(initialSlashCommands ?? []);
    setAuthRequired(false);
    setAuthMethods([]);
    buffer.current.reset();
    currentTurnRecoveryRef.current = {};
    cancelPendingFlush();
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  const flushStreamingToState = useCallback(() => {
    const buf = buffer.current;
    const messageId = buf.messageId;
    if (!messageId) return;
    const text = buf.getText();
    const thinking = buf.getThinking();
    const thinkingComplete = buf.thinkingComplete;
    setMessages(prev => prev.map(m => {
      if (m.id !== messageId) return m;
      return {
        ...m,
        content: text,
        thinking: thinking || m.thinking,
        ...(thinkingComplete ? { thinkingComplete: true } : {}),
      };
    }));
  }, [setMessages]);

  const scheduleFlush = useCallback(() => {
    scheduleRaf(flushStreamingToState);
  }, [scheduleRaf, flushStreamingToState]);

  const pushSystemError = useCallback((content: string) => {
    setMessages((prev) => [
      ...prev,
      createSystemMessage(content, true),
    ]);
  }, [setMessages]);

  const appendAcpFailure = useCallback((error: Partial<import("@/types").ACPErrorDetails> | undefined) => {
    setMessages((previous) => {
      const recovery = currentTurnRecoveryRef.current.recoveryMessageId
        ? currentTurnRecoveryRef.current
        : (() => {
            const user = [...previous].reverse().find((message) => message.role === "user");
            return user?.role === "user"
              ? {
                  recoveryMessageId: user.id,
                  recoveryPrompt: {
                    content: user.content,
                    displayContent: user.displayContent,
                    images: user.images,
                  },
                }
              : {};
          })();
      return [...previous, createAcpFailureMessage(error, recovery)];
    });
  }, [setMessages]);

  const ensureStreamingMessage = useCallback(() => {
    if (buffer.current.messageId) return;
    const id = nextId("stream");
    buffer.current.messageId = id;
    acpLog("MSG_START", { id });
    setMessages(prev => [...prev, {
      id,
      role: "assistant",
      content: "",
      isStreaming: true,
      timestamp: Date.now(),
    }]);
  }, []);

  const finalizeStreamingMessage = useCallback(() => {
    const buf = buffer.current;
    if (!buf.messageId) return;
    if (buf.getThinking()) buf.thinkingComplete = true;
    cancelPendingFlush();
    const snapshot = buf.snapshot();
    acpLog("MSG_FINALIZE", {
      id: snapshot.messageId,
      textLen: snapshot.text.length,
      thinkingLen: snapshot.thinking.length,
    });
    setMessages(prev => {
      // A turn that only emitted protocol diagnostics must not leave a
      // persistable blank assistant row behind. Tool calls and the explicit
      // failure message remain in the conversation.
      if (!snapshot.text.trim() && !snapshot.thinking.trim()) {
        return prev.filter((message) => message.id !== snapshot.messageId);
      }
      return prev.map(m => {
        if (m.id !== snapshot.messageId) return m;
        return {
          ...m,
          content: snapshot.text,
          thinking: snapshot.thinking || m.thinking,
          ...(snapshot.thinkingComplete ? { thinkingComplete: true } : {}),
          isStreaming: false,
        };
      });
    });
    buf.reset();
  }, [cancelPendingFlush, setMessages]);

  // Mark any tool_call messages still missing a result as completed.
  // Some ACP agents (e.g. Codex) skip sending tool_call_update for fast tools.
  // Task/Agent tools are excluded — they stay open until their tool_call_update arrives.
  const closePendingTools = useCallback(() => {
    setMessages(prev => {
      const pending = prev.filter(m => m.role === "tool_call" && !m.toolResult && !m.toolError && !isTaskToolName(m.toolName));
      if (pending.length === 0) return prev;
      acpLog("CLOSE_PENDING_TOOLS", { count: pending.length, ids: pending.map(m => m.id) });
      return prev.map(m => {
        if (m.role === "tool_call" && !m.toolResult && !m.toolError && !isTaskToolName(m.toolName)) {
          return { ...m, toolResult: { status: "completed" } };
        }
        return m;
      });
    });
  }, []);

  const failPendingTools = useCallback((reason: string) => {
    setMessages((prev) => markInFlightToolCallsFailed(prev, reason));
  }, [setMessages]);

  const handleSessionUpdate = useCallback((event: ACPSessionEvent) => {
    if (event._sessionId !== sessionIdRef.current) return;
    const { update } = event;
    const kind = update.sessionUpdate;

    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = update.content as { type: string; text?: string } | undefined;
      if (content?.type === "text" && content.text) {
        if (kind === "agent_message_chunk" && usesPiContextBridge) {
          const snapshot = recordPiContextBridgeMessage(event._sessionId, content.text);
          if (snapshot) {
            setContextUsage(contextUsageFromPiSnapshot(snapshot));
            setIsCompacting(snapshot.phase === "compacting");
            const summary = piContextSummaryMessage(snapshot);
            if (summary) {
              setMessages((previous) => previous.some((message) => message.id === summary.id)
                ? previous
                : [...previous, summary]);
            }
            return;
          }
        }
        // If an ACP task has inner tools running, accumulate text as task content
        // (this is the subagent's output text, not the outer agent's)
        if (activeTaskRef.current?.hasInnerTools && kind === "agent_message_chunk") {
          activeTaskRef.current.textBuffer += content.text;
          return;
        }
        ensureStreamingMessage();
        if (kind === "agent_message_chunk") {
          // Text arriving means thinking phase is over
          if (buffer.current.getThinking()) {
            buffer.current.thinkingComplete = true;
          }
          buffer.current.appendText(content.text);
        } else {
          buffer.current.appendThinking(content.text);
        }
        scheduleFlush();
      }
    } else if (kind === "tool_call") {
      finalizeStreamingMessage();
      const tc = update as Extract<typeof update, { sessionUpdate: "tool_call" }>;
      const toolName = deriveToolName(tc.title, tc.kind, tc.rawInput);
      const msgId = `tool-${tc.toolCallId}`;
      acpLog("TOOL_CALL", {
        toolCallId: tc.toolCallId?.slice(0, 12),
        title: tc.title,
        kind: tc.kind,
        toolName,
        msgId,
      });

      // If there's an active task, route this tool_call as a subagent step
      if (activeTaskRef.current && !isTaskToolName(toolName)) {
        activeTaskRef.current.hasInnerTools = true;
        const isAlreadyDone = tc.status === "completed" || tc.status === "failed";
        const stepResult = isAlreadyDone
          ? mergeToolResult(undefined, tc.rawOutput, tc.content, tc._meta, tc.status)
          : undefined;
        const step = {
          toolName,
          toolUseId: tc.toolCallId,
          toolInput: normalizeToolInput(tc.rawInput, tc.kind, tc.locations, tc.title, tc._meta),
          ...(stepResult ? { toolResult: stepResult } : {}),
          ...(tc.status === "failed" ? { toolError: true } : {}),
        };
        setMessages(prev => prev.map(m => {
          if (m.id !== activeTaskRef.current!.msgId) return m;
          return { ...m, subagentSteps: [...(m.subagentSteps ?? []), step] };
        }));
        return;
      }

      // The initial tool_call event may already carry status/rawOutput (protocol allows it).
      // If the tool arrived completed, set toolResult immediately so it doesn't show as running.
      const isAlreadyDone = tc.status === "completed" || tc.status === "failed";
      const initialResult = isAlreadyDone
        ? mergeToolResult(undefined, tc.rawOutput, tc.content, tc._meta, tc.status)
        : undefined;
      const isTask = isTaskToolName(toolName);
      // Start tracking if this is a Task tool
      if (isTask && !isAlreadyDone) {
        activeTaskRef.current = { msgId, toolCallId: tc.toolCallId, hasInnerTools: false, textBuffer: "" };
      }
      setMessages(prev => {
        if (prev.some(m => m.id === msgId)) return prev;
        const taskSteps = isTask ? extractTaskSubagentSteps(initialResult) : undefined;
        return [...prev, {
          id: msgId,
          role: "tool_call" as const,
          content: "",
          toolName,
          toolInput: normalizeToolInput(tc.rawInput, tc.kind, tc.locations, tc.title, tc._meta),
          ...(initialResult ? { toolResult: initialResult } : {}),
          ...(tc.status === "failed" ? { toolError: true } : {}),
          ...(isTask ? {
            subagentStatus: getTaskStatus(tc.status),
            subagentSteps: taskSteps ?? [],
          } : {}),
          timestamp: Date.now(),
        }];
      });
    } else if (kind === "tool_call_update") {
      const tcu = update as Extract<typeof update, { sessionUpdate: "tool_call_update" }>;
      const resultUpdate = normalizeToolResult(tcu.rawOutput, tcu.content, tcu._meta);
      acpLog("TOOL_RESULT", {
        toolCallId: tcu.toolCallId?.slice(0, 12),
        status: tcu.status,
        isError: tcu.status === "failed",
        hasResult: resultUpdate != null,
      });

      // Check if this is for the active task itself
      if (activeTaskRef.current && tcu.toolCallId === activeTaskRef.current.toolCallId) {
        const taskMsgId = activeTaskRef.current.msgId;
        const isDone = tcu.status === "completed" || tcu.status === "failed" || tcu.status === "cancelled";

        if (isDone) {
          // Task finished — set final result with accumulated text, clear activeTask
          const textContent = activeTaskRef.current.textBuffer;
          activeTaskRef.current = null;
          setMessages(prev => prev.map(m => {
            if (m.id !== taskMsgId) return m;
            const finalResult = mergeToolResult(
              m.toolResult,
              tcu.rawOutput,
              tcu.content,
              tcu._meta,
              tcu.status,
            ) ?? (textContent ? { content: textContent, status: tcu.status } : undefined);
            if (finalResult && textContent && typeof finalResult.content !== "string") {
              finalResult.content = textContent;
            }
            const nextTaskSteps = extractTaskSubagentSteps(finalResult) ?? m.subagentSteps;
            return {
              ...m,
              toolResult: finalResult ?? m.toolResult ?? { status: "completed" },
              toolError: tcu.status === "failed",
              subagentStatus: getTaskStatus(tcu.status),
              ...(nextTaskSteps ? { subagentSteps: nextTaskSteps } : {}),
            };
          }));
        } else {
          setMessages(prev => prev.map(m => {
            if (m.id !== taskMsgId) return m;
            const updatedInput = mergeToolInput(
              m.toolInput,
              tcu.rawInput,
              tcu.kind,
              tcu.locations,
              tcu.title,
              tcu._meta,
            );
            const updatedResult = mergeToolResult(
              m.toolResult,
              tcu.rawOutput,
              tcu.content,
              tcu._meta,
              tcu.status,
            );
            if ((!updatedInput || updatedInput === m.toolInput) && !updatedResult) return m;
            return {
              ...m,
              ...(updatedInput ? { toolInput: updatedInput } : {}),
              ...(updatedResult ? { toolResult: updatedResult } : {}),
            };
          }));
        }
        return;
      }

      // Check if this updates a subagent step inside the active task
      if (activeTaskRef.current) {
        setMessages(prev => prev.map(m => {
          if (m.id !== activeTaskRef.current!.msgId) return m;
          const updated = (m.subagentSteps ?? []).some(s => s.toolUseId === tcu.toolCallId);
          if (!updated) return m;
          return {
            ...m,
            subagentSteps: (m.subagentSteps ?? []).map(step =>
              step.toolUseId === tcu.toolCallId
                ? (() => {
                  const stepResult = mergeToolResult(
                    step.toolResult,
                    tcu.rawOutput,
                    tcu.content,
                    tcu._meta,
                    tcu.status,
                  );
                  return {
                    ...step,
                    toolInput: mergeToolInput(
                      step.toolInput,
                      tcu.rawInput,
                      tcu.kind,
                      tcu.locations,
                      tcu.title,
                      tcu._meta,
                    ) ?? step.toolInput,
                    toolResult: stepResult ?? step.toolResult ?? { status: "completed" },
                    toolError: tcu.status === "failed",
                  };
                })()
                : step
            ),
          };
        }));
        return;
      }

      // Normal tool_call_update for top-level tools
      const msgId = `tool-${tcu.toolCallId}`;
      setMessages(prev => prev.map(m => {
        if (m.id !== msgId) return m;
        const result = mergeToolResult(
          m.toolResult,
          tcu.rawOutput,
          tcu.content,
          tcu._meta,
          tcu.status,
        );
        const isTask = isTaskToolName(m.toolName);
        const nextTaskStatus = isTask ? getTaskStatus(tcu.status) : undefined;
        const nextTaskSteps = isTask ? extractTaskSubagentSteps(result) : undefined;
        return {
          ...m,
          toolInput: mergeToolInput(
            m.toolInput,
            tcu.rawInput,
            tcu.kind,
            tcu.locations,
            tcu.title,
            tcu._meta,
          ) ?? m.toolInput,
          toolResult: result ?? m.toolResult,
          toolError: tcu.status === "failed",
          ...(nextTaskStatus ? { subagentStatus: nextTaskStatus } : {}),
          ...(nextTaskSteps ? { subagentSteps: nextTaskSteps } : {}),
        };
      }));
    } else if (kind === "config_option_update") {
      const cou = update as { sessionUpdate: "config_option_update"; configOptions: ACPConfigOption[] };
      acpLog("CONFIG_UPDATE", { optionCount: cou.configOptions?.length });
      setConfigOptions(cou.configOptions);
      setConfigOptionsLoading(false);
    } else if (kind === "usage_update") {
      const uu = update as Extract<typeof update, { sessionUpdate: "usage_update" }>;
      if (uu.size != null || uu.used != null) {
        setContextUsage(prev => ({
          inputTokens: uu.used ?? prev?.inputTokens ?? 0,
          outputTokens: prev?.outputTokens ?? 0,
          cacheReadTokens: prev?.cacheReadTokens ?? 0,
          cacheCreationTokens: prev?.cacheCreationTokens ?? 0,
          contextWindow: uu.size ?? prev?.contextWindow ?? 0,
        }));
      }
      if (uu.cost) {
        acpLog("COST", { amount: uu.cost.amount, currency: uu.cost.currency });
        setTotalCost(prev => prev + uu.cost!.amount);
      }
    } else if (kind === "session_info_update") {
      const si = update as Extract<typeof update, { sessionUpdate: "session_info_update" }>;
      acpLog("SESSION_INFO", { title: si.title });
    } else if (kind === "current_mode_update") {
      const cm = update as Extract<typeof update, { sessionUpdate: "current_mode_update" }>;
      acpLog("MODE_UPDATE", { modeId: cm.currentModeId });
      setConfigOptions(prev => {
        const hasDedicatedMode = prev.some((o) => o.id === "mode" || o.category === "mode");
        return prev.map((option) => {
          const isModeOption = option.id === "mode" || option.category === "mode";
          const isLegacyThinkingAsMode = !hasDedicatedMode
            && (option.id === "thought_level" || option.category === "thought_level");
          return isModeOption || isLegacyThinkingAsMode
            ? { ...option, currentValue: cm.currentModeId }
            : option;
        });
      });
    } else if (kind === "available_commands_update") {
      const acu = update as ACPAvailableCommandsUpdate;
      acpLog("COMMANDS_UPDATE", { count: acu.availableCommands?.length });
      setSlashCommands(normalizeAcpCommands(acu.availableCommands ?? []));
    } else if (kind === "plan") {
      const p = update as Extract<typeof update, { sessionUpdate: "plan" }>;
      acpLog("PLAN", { entryCount: p.entries?.length });
    }
  }, [ensureStreamingMessage, finalizeStreamingMessage, scheduleFlush, usesPiContextBridge]);

  useEffect(() => {
    if (!sessionId) return;
    acpLog("SESSION_CONNECTED", { sessionId: sessionId.slice(0, 8) });
    setIsConnected(true);
    setConfigOptionsLoading((initialConfigOptions?.length ?? 0) === 0);

    // Fetch any config options buffered in main process during the DRAFT→active transition
    // (events may have arrived before this listener was subscribed)
    window.claude.acp.getConfigOptions(sessionId).then(result => {
      if (sessionIdRef.current !== sessionId) return;
      if (result?.configOptions?.length) {
        acpLog("CONFIG_FETCHED", { count: result.configOptions.length });
        setConfigOptions(result.configOptions);
      }
      setConfigOptionsLoading(false);
    }).catch(() => {
      if (sessionIdRef.current === sessionId) {
        setConfigOptionsLoading(false);
      }
      /* session may have been stopped */
    });

    // Fetch any available commands buffered in main process during the DRAFT→active transition
    window.claude.acp.getAvailableCommands(sessionId).then(result => {
      if (sessionIdRef.current === sessionId) {
        acpLog("COMMANDS_FETCHED", { count: result?.commands?.length ?? 0 });
        setSlashCommands(normalizeAcpCommands(result?.commands ?? []));
      }
    }).catch(() => { /* session may have been stopped */ });

    const unsubEvent = window.claude.acp.onEvent(handleSessionUpdate);

    const unsubPermission = window.claude.acp.onPermissionRequest((data: ACPPermissionEvent) => {
      if (data._sessionId !== sessionIdRef.current) return;

      const behavior = acpPermissionBehaviorRef.current;
      acpLog("PERMISSION_REQUEST", {
        requestId: data.requestId,
        tool: data.toolCall.title,
        toolCallId: data.toolCall.toolCallId?.slice(0, 12),
        optionCount: data.options?.length,
        behavior,
      });

      // Auto-respond if behavior is configured and a matching allow option exists
      const autoOptionId = pickAutoResponseOption(data.options, behavior);
      if (autoOptionId) {
        acpLog("PERMISSION_AUTO_RESPOND", {
          session: sessionIdRef.current?.slice(0, 8),
          requestId: data.requestId,
          optionId: autoOptionId,
          behavior,
          tool: data.toolCall.title,
        });
        void window.claude.acp.respondPermission(data._sessionId, data.requestId, autoOptionId)
          .then((result) => {
            if (!result?.error) return;
            toast.error(toastText("permission.autoRespondFailed"), {
              description: result.error,
            });
            acpPermissionRef.current = data;
            setPendingPermission({
              requestId: data.requestId,
              toolName: data.toolCall.title,
              toolInput: normalizeToolInput(data.toolCall.rawInput, data.toolCall.kind, undefined, data.toolCall.title),
              toolUseId: data.toolCall.toolCallId,
            });
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            toast.error(toastText("permission.autoRespondFailed"), {
              description: message,
            });
            acpPermissionRef.current = data;
            setPendingPermission({
              requestId: data.requestId,
              toolName: data.toolCall.title,
              toolInput: normalizeToolInput(data.toolCall.rawInput, data.toolCall.kind, undefined, data.toolCall.title),
              toolUseId: data.toolCall.toolCallId,
            });
          });
        return;
      }

      // Fall through to manual prompt
      acpPermissionRef.current = data;
      setPendingPermission({
        requestId: data.requestId,
        toolName: data.toolCall.title,
        toolInput: normalizeToolInput(data.toolCall.rawInput, data.toolCall.kind, undefined, data.toolCall.title),
        toolUseId: data.toolCall.toolCallId,
      });
    });

    const unsubTurnComplete = window.claude.acp.onTurnComplete((data: ACPTurnCompleteEvent) => {
      if (data._sessionId !== sessionIdRef.current) return;
      if (!rememberTerminalTurn(terminalTurnIdsRef.current, data.turnId)) return;
      acpLog("TURN_COMPLETE", {
        turnId: data.turnId,
        status: data.status,
        stopReason: data.stopReason,
        errorCode: data.error?.code,
      });
      finalizeStreamingMessage();
      if (data.status === "failed") {
        const message = data.error?.message || "ACP prompt failed.";
        failPendingTools(message);
        appendAcpFailure(data.error);
      } else if (data.status === "cancelled") {
        // Cancellation is terminal, but it is not success: an interrupted
        // tool must never be rendered as completed.
        failPendingTools("Agent turn cancelled.");
      } else {
        closePendingTools();
      }
      setIsProcessing(false);
    });

    const unsubTurnTransportError = window.claude.acp.onTurnTransportError((data: ACPTransportErrorEvent) => {
      if (data._sessionId !== sessionIdRef.current) return;
      if (!rememberTerminalTurn(terminalTurnIdsRef.current, data.turnId)) return;
      const message = data.error.message || "ACP prompt transport failed.";
      acpLog("TURN_TRANSPORT_ERROR", {
        turnId: data.turnId,
        code: data.error.code,
        stage: data.error.stage,
      });
      finalizeStreamingMessage();
      failPendingTools(message);
      appendAcpFailure(data.error);
      setIsProcessing(false);
    });

    const unsubExit = window.claude.acp.onExit((data: { _sessionId: string; code: number | null; turnId?: string; error?: string; errorCode?: string }) => {
      if (data._sessionId !== sessionIdRef.current) return;
      acpLog("SESSION_EXIT", { code: data.code, error: data.error });
      setIsConnected(false);
      setIsProcessing(false);
      acpPermissionRef.current = null;
      setPendingPermission(null);

      // Main emits a canonical terminal/transport event before `acp:exit`
      // whenever it can. If that event was already applied, the exit is only
      // lifecycle cleanup. Otherwise an exit tied to an active turn is itself
      // the final fallback and must not silently look successful, even with
      // exit code 0.
      if (data.turnId && !rememberTerminalTurn(terminalTurnIdsRef.current, data.turnId)) return;
      const isAbnormalExit = data.code !== 0 && data.code !== null;
      if (!data.turnId && !isAbnormalExit && !data.error) return;

      const errorDetail = data.error
        || (data.turnId
          ? "ACP agent exited before the active turn completed."
          : `Agent process exited with code ${data.code}`);
      const message = data.errorCode
        ? `ACP process error [${data.errorCode}]: ${errorDetail}`
        : errorDetail;
      finalizeStreamingMessage();
      activeTaskRef.current = null;
      failPendingTools(errorDetail);
      appendAcpFailure({ message, retryable: true });
    });

    // All listeners are now installed. This atomically releases any startup
    // events buffered by main and unblocks the first prompt for this session.
    void window.claude.acp.attachRenderer(sessionId)
      .then((result) => {
        if (result.error) {
          acpLog("RENDERER_ATTACH_ERROR", { session: sessionId.slice(0, 8), error: result.error });
        } else {
          acpLog("RENDERER_ATTACHED", { session: sessionId.slice(0, 8), replayed: result.replayed ?? 0 });
        }
      })
      .catch((err) => {
        acpLog("RENDERER_ATTACH_ERROR", {
          session: sessionId.slice(0, 8),
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      unsubEvent(); unsubPermission(); unsubTurnComplete(); unsubTurnTransportError(); unsubExit();
      cancelPendingFlush();
    };
  }, [appendAcpFailure, closePendingTools, failPendingTools, finalizeStreamingMessage, handleSessionUpdate, initialConfigOptions, pushSystemError, sessionId]);

  const send = useCallback(async (text: string, images?: ImageAttachment[], displayText?: string) => {
    if (!sessionId) return;
    const targetSessionId = sessionId;
    acpLog("SEND", { session: sessionId.slice(0, 8), textLen: text.length, images: images?.length ?? 0 });
    const userMessage = createUserMessage(text, images, displayText);
    currentTurnRecoveryRef.current = {
      recoveryMessageId: userMessage.id,
      recoveryPrompt: { content: text, displayContent: displayText, images },
    };
    setMessages(prev => [...prev, userMessage]);
    setIsProcessing(true);
    try {
      const result = await window.claude.acp.prompt(sessionId, text, images);
      const promptError = getAcpPromptTransportErrorMessage(result);
      if (promptError && !hasAcpPromptTransportEvent(result)) {
        acpLog("SEND_ERROR", { session: sessionId.slice(0, 8), error: promptError });
        if (sessionIdRef.current === targetSessionId) {
          appendAcpFailure({ message: promptError, retryable: true });
          setIsProcessing(false);
        } else {
          publishSessionSendFailure(
            targetSessionId,
            `ACP prompt error: ${promptError}`,
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      acpLog("SEND_ERROR", { session: sessionId.slice(0, 8), error: msg });
      captureException(err instanceof Error ? err : new Error(msg), { label: "ACP_SEND_ERR" });
      if (sessionIdRef.current === targetSessionId) {
        appendAcpFailure({ message: msg, retryable: true });
        setIsProcessing(false);
      } else {
        publishSessionSendFailure(targetSessionId, `ACP prompt error: ${msg}`);
      }
    }
  }, [appendAcpFailure, sessionId, sessionIdRef, pushSystemError, setMessages]);

  /** Send a message without adding it to chat (used for queued messages already in the UI) */
  const sendRaw = useCallback(async (text: string, images?: ImageAttachment[]) => {
    if (!sessionId) return;
    const targetSessionId = sessionId;
    acpLog("SEND_RAW", { session: targetSessionId.slice(0, 8), textLen: text.length });
    setIsProcessing(true);
    try {
      const result = await window.claude.acp.prompt(targetSessionId, text, images);
      const promptError = getAcpPromptTransportErrorMessage(result);
      if (promptError && !hasAcpPromptTransportEvent(result)) {
        acpLog("SEND_RAW_ERROR", { session: targetSessionId.slice(0, 8), error: promptError });
        if (sessionIdRef.current === targetSessionId) {
          pushSystemError(`ACP prompt error: ${promptError}`);
          setIsProcessing(false);
        } else {
          publishSessionSendFailure(
            targetSessionId,
            `ACP prompt error: ${promptError}`,
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      acpLog("SEND_RAW_ERROR", { session: targetSessionId.slice(0, 8), error: msg });
      captureException(err instanceof Error ? err : new Error(msg), { label: "ACP_SEND_RAW_ERR" });
      if (sessionIdRef.current === targetSessionId) {
        pushSystemError(`ACP prompt error: ${msg}`);
        setIsProcessing(false);
      } else {
        publishSessionSendFailure(targetSessionId, `ACP prompt error: ${msg}`);
      }
    }
  }, [sessionId, sessionIdRef, pushSystemError]);

  const stop = useCallback(async () => {
    if (!sessionId) return;
    acpLog("STOP", { session: sessionId.slice(0, 8) });
    suppressNextSessionCompletion(sessionId);
    await window.claude.acp.stop(sessionId);
    setIsProcessing(false);
    failPendingTools("Agent session stopped.");
  }, [sessionId, failPendingTools]);

  const interrupt = useCallback(async () => {
    if (!sessionId) return;
    acpLog("INTERRUPT", { session: sessionId.slice(0, 8) });
    suppressNextSessionCompletion(sessionId);
    finalizeStreamingMessage();
    failPendingTools("Agent turn interrupted.");
    setPendingPermission(null);
    setIsProcessing(false);
    try {
      const result = await window.claude.acp.cancel(sessionId);
      if (result?.error) {
        acpLog("INTERRUPT_ERROR", { session: sessionId.slice(0, 8), error: result.error });
        pushSystemError(`ACP cancel error: ${result.error}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      acpLog("INTERRUPT_ERROR", { session: sessionId.slice(0, 8), error: msg });
      captureException(err instanceof Error ? err : new Error(msg), { label: "ACP_INTERRUPT_ERR" });
      pushSystemError(`ACP cancel error: ${msg}`);
    }
  }, [sessionId, finalizeStreamingMessage, failPendingTools, pushSystemError]);

  const respondPermission = useCallback(async (
    behavior: AppPermissionBehavior,
    _updatedInput?: Record<string, unknown>,
    _newPermissionMode?: string,
  ) => {
    if (!sessionId || !pendingPermission || !acpPermissionRef.current) return;
    const acpData = acpPermissionRef.current;

    const optionId = behavior === "allow"
      ? acpData.options.find(o => o.kind.startsWith("allow"))?.optionId
      : acpData.options.find(o => o.kind.startsWith("reject"))?.optionId;

    acpLog("PERMISSION_RESPONSE", {
      session: sessionId.slice(0, 8),
      behavior,
      requestId: acpData.requestId,
      optionId,
    });

    if (!optionId) {
      toast.error(toastText("permission.respondFailed"), {
        description: toastText("permission.noMatchingOption"),
      });
      return;
    }

    const result = await window.claude.acp.respondPermission(sessionId, acpData.requestId, optionId);
    if (result?.error) {
      toast.error(toastText("permission.respondFailed"), {
        description: result.error,
      });
      return;
    }

    setPendingPermission(null);
    acpPermissionRef.current = null;
  }, [sessionId, pendingPermission]);

  const setConfig = useCallback(async (configId: string, value: string) => {
    // Draft and dormant sessions intentionally have no ACP transport. Keep the
    // cached selector interactive and apply this value when the runtime starts.
    if (!sessionId) {
      setConfigOptions((previous) => updateCachedAcpConfigValue(previous, configId, value));
      return;
    }
    acpLog("CONFIG_SET", { session: sessionId.slice(0, 8), configId, value });
    setConfigOptionsLoading(true);
    try {
      const result = await window.claude.acp.setConfig(sessionId, configId, value);
      if (result.error) {
        acpLog("CONFIG_SET_ERROR", { session: sessionId.slice(0, 8), configId, error: result.error });
        toast.error(toastText("session.reasoningUpdateFailed"), {
          description: result.error,
        });
        return;
      }
      if (result.configOptions) {
        setConfigOptions(result.configOptions);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      acpLog("CONFIG_SET_ERROR", { session: sessionId.slice(0, 8), configId, error: message });
      captureException(err instanceof Error ? err : new Error(message), { label: "ACP_CONFIG_SET_ERR" });
      toast.error(toastText("session.reasoningUpdateFailed"), {
        description: message,
      });
    } finally {
      setConfigOptionsLoading(false);
    }
  }, [sessionId]);

  const compact = useCallback(async () => {
    // `pi-acp` owns `/compact`; custom ACP agents must not receive a Pi-only
    // slash command merely because they report generic context usage.
    if (!usesPiContextBridge || !sessionId || isProcessing) return;
    await sendRaw("/compact");
  }, [isProcessing, sendRaw, sessionId, usesPiContextBridge]);
  const setPermissionMode = useCallback(async (_mode: string) => { /* no-op for ACP */ }, []);
  const authenticate = useCallback(async (methodId: string) => {
    if (!sessionId) return { error: "ACP session not found." };
    const result = await window.claude.acp.authenticate(sessionId, methodId);
    if (result.configOptions) {
      setConfigOptions(result.configOptions);
    }
    setConfigOptionsLoading(false);
    if (result.authMethods) {
      setAuthMethods(result.authMethods);
    }
    if (result.ok) {
      setAuthRequired(false);
      setIsConnected(true);
    } else if (result.authRequired) {
      setAuthRequired(true);
    }
    return result;
  }, [sessionId]);
  const clearAuthRequired = useCallback(() => {
    setAuthRequired(false);
    setAuthMethods([]);
  }, []);

  return {
    hydrate,
    messages, setMessages, messagesRef: base.messagesRef,
    isProcessing, setIsProcessing,
    isConnected, setIsConnected,
    sessionInfo, setSessionInfo,
    totalCost, setTotalCost,
    upstreamRequestCount, setUpstreamRequestCount,
    requestLog, setRequestLog,
    contextUsage,
    isCompacting,
    send, sendRaw, stop, interrupt, compact,
    pendingPermission, respondPermission,
    rawPermission: acpPermissionRef.current,
    setPermissionMode,
    configOptions, setConfigOptions, setConfig, configOptionsLoading,
    slashCommands,
    authRequired,
    authMethods,
    setAuthRequired,
    setAuthMethods,
    clearAuthRequired,
    authenticate,
  };
}
