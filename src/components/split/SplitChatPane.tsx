/**
 * A single chat pane in split view.
 *
 * Renders a ChatHeader + ChatView + BottomComposer + optional contextual
 * side panel (Tasks/Agents) + SplitPaneToolStrip. This is the component
 * counterpart of the `renderChatPane` closure that previously lived inside
 * `renderSplitTopRowItem` in AppLayout.
 *
 * Both single-chat and split-chat panes share the same ChatView /
 * BottomComposer; only the outer wrapper and tool strip differ.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import type {
  BackgroundAgent,
  ChatSession,
  EngineId,
  InstalledAgent,
  TodoItem,
} from "@/types";
import type { SessionPaneState } from "@/hooks/session/useSessionPane";
import { usePaneController, type PaneControllerContext } from "@/hooks/usePaneController";
import { useRemotePerformanceSpace, type RemotePerformancePreferences } from "@/hooks/useRemotePerformanceSpace";
import { useSettingsStore } from "@/stores/settings-store";
import type { ToolId } from "@/types/tools";
import { ChatHeader } from "@/components/ChatHeader";
import { PccRemotePerformancePanel } from "@/components/PccRemotePerformancePanel";
import { ChatView } from "@/components/ChatView";
import { BottomComposer } from "@/components/BottomComposer";
import { resolveContextSource } from "@/components/input-bar/context-usage";
import { ContextInspector } from "@/components/input-bar/ContextInspector";
import { TodoPanel } from "@/components/TodoPanel";
import { BackgroundAgentsPanel } from "@/components/BackgroundAgentsPanel";
import { SplitPaneToolStrip } from "@/components/split/SplitPaneToolStrip";
import type { GrabbedElement } from "@/types";
import type { SplitViewState } from "@/hooks/useSplitView";
import { getChatPaneMinWidthPx } from "@/lib/layout/workspace-constraints";
import { PCC_REMOTE_PERFORMANCE_RAIL_WIDTH_PX } from "@/lib/layout/constants";
import { extractPccRemoteProfileId } from "@shared/types/pcc-remote";

export interface SplitChatPaneProps {
  // Identity
  sessionId: string;
  displayIndex: number;
  session: ChatSession | null;
  paneState: SessionPaneState;
  paneControllerCtx: PaneControllerContext;
  remotePerformancePreferences: RemotePerformancePreferences;
  isActiveSessionPane: boolean;

  // Layout
  widthPercent: number;
  handleSharePx: number;
  minChatWidth?: number;
  isIsland: boolean;
  shouldAnimate: boolean;
  alwaysOnTop?: boolean;
  onToggleAlwaysOnTop?: () => void;
  chatFadeStrength: number;
  topFadeBackground: string;
  titlebarSurfaceColor: string;
  bottomFadeBackground: string;
  isFocused: boolean;

  // Sidebar (only index 0 shows)
  sidebarOpen: boolean;
  onToggleSidebar: () => void;

  // Chat settings
  showThinking: boolean;
  acpPermissionBehavior: "ask" | "auto_accept" | "allow_all";
  onAcpPermissionBehaviorChange: (behavior: "ask" | "auto_accept" | "allow_all") => void;

  // Agents
  agents: InstalledAgent[];

  // Dev tools
  showDevFill: boolean;
  onSeedDevExampleConversation?: () => void;
  onSeedDevExampleSpaceData?: () => void;

  // Grabbed elements (active pane only)
  grabbedElements: GrabbedElement[];
  onRemoveGrabbedElement: (id: string) => void;

  // Locked engine
  lockedEngine: EngineId | null;
  lockedAgentId: string | null;
  readOnlyReason: "legacy" | "invalid" | null;

  // Worktree
  projectPath: string | undefined;
  selectedWorktreePath: string | null | undefined;
  onSelectWorktree?: (path: string | null) => void;

  // Callbacks
  spaceId: string;
  onTopScrollProgress: (progress: number) => void;
  onClosePane: () => void;
  onFocus: () => void;

  // Manager queue info (active pane only)
  queuedCount: number;

  // Tool strip
  splitView: SplitViewState;
  availableContextual: Set<ToolId> | undefined;

  // Contextual panels
  activeContextualTool: ToolId | null;
  activeTodos: TodoItem[];
  bgAgents: {
    agents: BackgroundAgent[];
    dismissAgent: (id: string) => void;
  };

  // Tool drag
  onToolDragStart: (event: React.DragEvent<HTMLButtonElement>, toolId: ToolId) => void;
  onToolDragEnd: () => void;

  // Navigation
  onManageACPs?: () => void;

  // Chat pane drag
  onChatPaneDragOver?: (event: React.DragEvent<HTMLDivElement>) => void;
  onChatPaneDrop?: (event: React.DragEvent<HTMLDivElement>) => void;

  // Ref callback
  paneRef?: (element: HTMLDivElement | null) => void;
}

function SplitChatPaneInner({
  sessionId,
  displayIndex,
  session,
  paneState,
  paneControllerCtx,
  remotePerformancePreferences,
  isActiveSessionPane,
  widthPercent,
  handleSharePx,
  minChatWidth,
  isIsland,
  shouldAnimate,
  alwaysOnTop,
  onToggleAlwaysOnTop,
  chatFadeStrength,
  topFadeBackground,
  titlebarSurfaceColor,
  bottomFadeBackground,
  isFocused,
  sidebarOpen,
  onToggleSidebar,
  showThinking,
  acpPermissionBehavior,
  onAcpPermissionBehaviorChange,
  agents,
  showDevFill,
  onSeedDevExampleConversation,
  onSeedDevExampleSpaceData,
  grabbedElements,
  onRemoveGrabbedElement,
  lockedEngine,
  lockedAgentId,
  readOnlyReason,
  projectPath,
  selectedWorktreePath,
  onSelectWorktree,
  spaceId,
  onTopScrollProgress,
  onClosePane,
  onFocus,
  queuedCount,
  splitView,
  availableContextual,
  activeContextualTool,
  activeTodos,
  bgAgents,
  onManageACPs,
  onToolDragStart,
  onToolDragEnd,
  onChatPaneDragOver,
  onChatPaneDrop,
  paneRef,
}: SplitChatPaneProps) {
  // ── Display preferences from Zustand store ──
  const expandEditToolCallsByDefault = useSettingsStore((s) => s.expandEditToolCallsByDefault);
  const [contextInspectorSessionId, setContextInspectorSessionId] = useState<string | null>(null);
  const isContextInspectorOpen = contextInspectorSessionId === sessionId;

  useEffect(() => {
    setContextInspectorSessionId((current) => current === sessionId ? current : null);
  }, [sessionId]);

  // Build the pane controller inside the component (uses usePaneController hook)
  const paneController = usePaneController(
    sessionId,
    session,
    paneState,
    isActiveSessionPane,
    paneControllerCtx,
  );
  const chatAreaRef = useRef<HTMLDivElement>(null);
  const { hiddenProfiles, toggleProfile } = remotePerformancePreferences;
  const contextAgentId = lockedAgentId ?? (session ? session.agentId : paneController.selectedPaneAgent?.id);
  const contextSource = resolveContextSource(paneState.hasPiContextInspector, contextAgentId);
  const remoteProfileId = readOnlyReason ? null : extractPccRemoteProfileId(contextAgentId);
  const hasRemotePerformanceSpace = useRemotePerformanceSpace(chatAreaRef, remoteProfileId, isIsland);
  const remotePerformanceVisible = !!remoteProfileId
    && hasRemotePerformanceSpace && !hiddenProfiles.has(remoteProfileId);
  const toggleRemotePerformance = useCallback(() => {
    if (remoteProfileId && hasRemotePerformanceSpace) toggleProfile(remoteProfileId);
  }, [hasRemotePerformanceSpace, remoteProfileId, toggleProfile]);

  const retryRecovery = useCallback(async (messageId: string) => {
    const recovery = paneState.messages.find((message) => message.id === messageId);
    if (!recovery || recovery.role !== "system" || recovery.recoveryAction !== "retry") return;
    if (recovery.recoveryPrompt) {
      await paneController.handlePaneSend(
        recovery.recoveryPrompt.content,
        recovery.recoveryPrompt.images,
        recovery.recoveryPrompt.displayContent,
      );
      return;
    }
    const original = paneState.messages.find((message) => message.id === recovery.recoveryMessageId);
    if (original?.role === "user") {
      await paneController.handlePaneSend(original.content, original.images, original.displayContent);
    }
  }, [paneController, paneState.messages]);

  const deleteMessage = useCallback((messageId: string) => (
    paneControllerCtx.manager.deleteMessage?.(
      sessionId, messageId, isActiveSessionPane ? undefined : paneState,
    ) ?? Promise.resolve()
  ), [sessionId, isActiveSessionPane, paneState, paneControllerCtx.manager.deleteMessage]);

  const openPanelTools = useMemo(() => {
    return new Set<ToolId>((
      ["terminal", "browser", "git", "files", "project-files", "mcp", "remote-desktop"] as const
    ).filter((toolId) => !!splitView.getToolIslandForPane(sessionId, toolId)));
  }, [sessionId, splitView]);
  const toggleRemoteDesktop = useCallback(() => {
    if (!remoteProfileId) return;
    const existing = splitView.getToolIslandForPane(sessionId, "remote-desktop");
    if (existing) splitView.closeToolIsland(existing.id);
    else splitView.openToolIsland(sessionId, "remote-desktop", "top");
  }, [remoteProfileId, sessionId, splitView]);

  return (
    <motion.div
      layout={shouldAnimate}
      transition={shouldAnimate
        ? { type: "spring", stiffness: 380, damping: 34, mass: 0.65 }
        : { duration: 0 }}
      ref={paneRef}
      className={`chat-island island flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[var(--island-radius)] bg-background ${
        isFocused ? "ring-2 ring-primary/15" : ""
      }`}
      style={{
        width: `calc(${widthPercent}% - ${handleSharePx}px)`,
        minWidth: minChatWidth ?? getChatPaneMinWidthPx("split"),
        flexShrink: 0,
        "--chat-fade-strength": String(chatFadeStrength),
      } as React.CSSProperties}
      onClick={onFocus}
      onDragOver={onChatPaneDragOver}
      onDrop={onChatPaneDrop}
    >
      <div className="flex min-h-0 flex-1">
        <div ref={chatAreaRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {!isContextInspectorOpen && (
            <div
              className={`pointer-events-none absolute inset-x-0 top-0 z-[5] ${isIsland ? "h-20" : "h-24"}`}
              style={{
                opacity: "calc(var(--chat-fade-strength, 1) * var(--chat-top-progress, 0))",
                background: topFadeBackground,
              }}
            />
          )}
          <div
            className="chat-titlebar-bg pointer-events-none absolute inset-x-0 top-0 z-10"
            style={{ background: titlebarSurfaceColor }}
          >
            <ChatHeader
              islandLayout={isIsland}
              sidebarOpen={displayIndex === 0 ? sidebarOpen : false}
              showSidebarToggle={displayIndex === 0}
              isProcessing={paneState.isProcessing}
              model={paneController.paneHeaderModel}
              sessionId={paneState.sessionInfo?.sessionId}
              totalCost={paneState.totalCost}
              upstreamRequestCount={paneState.upstreamRequestCount}
              requestLog={paneState.requestLog}
              title={session?.title}
              remotePerformanceVisible={remotePerformanceVisible}
              remotePerformanceDisabled={!hasRemotePerformanceSpace}
              onToggleRemotePerformance={remoteProfileId ? toggleRemotePerformance : undefined}
              remoteDesktopVisible={openPanelTools.has("remote-desktop")}
              onToggleRemoteDesktop={remoteProfileId ? toggleRemoteDesktop : undefined}
              titleGenerating={session?.titleGenerating}
              planMode={paneController.panePlanMode}
              permissionMode={paneController.panePermissionMode}
              acpPermissionBehavior={paneController.paneEngine === "acp" ? acpPermissionBehavior : undefined}
              onToggleSidebar={displayIndex === 0 ? onToggleSidebar : () => {}}
              showDevFill={isActiveSessionPane ? showDevFill : false}
              onSeedDevExampleConversation={isActiveSessionPane ? onSeedDevExampleConversation : undefined}
              onSeedDevExampleSpaceData={isActiveSessionPane ? onSeedDevExampleSpaceData : undefined}
              onClosePane={onClosePane}
              alwaysOnTop={alwaysOnTop}
              onToggleAlwaysOnTop={isActiveSessionPane ? onToggleAlwaysOnTop : undefined}
            />
          </div>
          {remoteProfileId && sessionId && remotePerformanceVisible && (
            <PccRemotePerformancePanel
              key={remoteProfileId}
              profileId={remoteProfileId}
              chatId={sessionId}
              islandLayout={isIsland}
              onHide={toggleRemotePerformance}
              onOpenDesktop={toggleRemoteDesktop}
            />
          )}
          <div
            className="relative flex min-h-0 min-w-0 flex-1 flex-col"
            style={remotePerformanceVisible ? { marginInlineEnd: PCC_REMOTE_PERFORMANCE_RAIL_WIDTH_PX } : undefined}
          >
          {isContextInspectorOpen ? (
            <ContextInspector
              contextSource={contextSource}
              sessionId={sessionId}
              contextUsage={paneState.contextUsage}
              isProcessing={paneState.isProcessing}
              isCompacting={paneState.isCompacting}
              isRuntimeDormant={paneState.isRuntimeDormant}
              onCompact={paneState.canCompact ? paneState.engine.compact : undefined}
              onStop={paneController.handlePaneStop}
              onClose={() => setContextInspectorSessionId(null)}
            />
          ) : (
            <>
              <ChatView
                spaceId={spaceId}
                messages={paneState.messages}
                isProcessing={paneState.isProcessing}
                showThinking={showThinking}
                extraBottomPadding={!!paneState.pendingPermission}
                sessionId={sessionId}
                onTopScrollProgress={onTopScrollProgress}
                onRetryRecovery={retryRecovery}
                onDeleteMessage={paneControllerCtx.manager.deleteMessage ? deleteMessage : undefined}
                onUnqueueQueuedMessage={isActiveSessionPane ? paneControllerCtx.manager.unqueueMessage : undefined}
                messageDeletionBlocked={paneState.isCompacting || !!paneState.pendingPermission || readOnlyReason === "invalid" || !!paneControllerCtx.manager.deletingSessionIds?.has(sessionId)}
              />
              <div
                className={`pointer-events-none absolute inset-x-0 bottom-0 z-[5] transition-opacity duration-200 ${isIsland ? "h-24" : "h-28"}`}
                style={{ opacity: chatFadeStrength, background: bottomFadeBackground }}
              />
              <div data-chat-composer className="pointer-events-none absolute inset-x-0 bottom-0 z-10">
                <BottomComposer
                  pendingPermission={paneState.pendingPermission}
                  onRespondPermission={paneState.engine.respondPermission}
                  onSend={paneController.handlePaneSend}
                  onClear={paneController.handlePaneClear}
                  onStop={paneController.handlePaneStop}
                  isProcessing={paneState.isProcessing}
                  queuedCount={isActiveSessionPane ? queuedCount : 0}
                  projectPath={projectPath}
                  contextSessionId={sessionId}
                  contextUsage={paneState.contextUsage}
                  isCompacting={paneState.isCompacting}
                  contextSource={contextSource}
                  onOpenContextInspector={() => setContextInspectorSessionId(sessionId)}
                  agents={agents}
                  selectedAgent={paneController.selectedPaneAgent}
                  onAgentChange={paneController.handlePaneAgentChange}
                  slashCommands={paneController.paneSlashCommands}
                  acpConfigOptions={paneController.paneAcpConfigOptions}
                  acpConfigOptionsLoading={paneController.paneAcpConfigOptionsLoading}
                  acpConfigOptionsDormant={paneController.paneAcpConfigOptionsDormant}
                  onACPConfigChange={paneController.handlePaneAcpConfigChange}
                  acpPermissionBehavior={acpPermissionBehavior}
                  onAcpPermissionBehaviorChange={onAcpPermissionBehaviorChange}
                  grabbedElements={isActiveSessionPane ? grabbedElements : []}
                  onRemoveGrabbedElement={onRemoveGrabbedElement}
                  lockedEngine={isActiveSessionPane ? lockedEngine : (paneController.paneEngine ?? null)}
                  lockedAgentId={isActiveSessionPane ? lockedAgentId : (session?.agentId ?? null)}
                  readOnlyReason={readOnlyReason}
                  selectedWorktreePath={selectedWorktreePath}
                  onSelectWorktree={isActiveSessionPane ? onSelectWorktree : undefined}
                  isEmptySession={paneState.messages.length === 0}
                  onManageACPs={onManageACPs}
                />
              </div>
            </>
          )}
          </div>
        </div>
        {activeContextualTool === "tasks" && (
          <div className="flex w-[280px] shrink-0 flex-col overflow-hidden border-s border-border/40 bg-background">
            <TodoPanel todos={activeTodos} />
          </div>
        )}
        {activeContextualTool === "agents" && (
          <div className="flex w-[280px] shrink-0 flex-col overflow-hidden border-s border-border/40 bg-background">
            <BackgroundAgentsPanel
              agents={bgAgents.agents}
              expandEditToolCallsByDefault={expandEditToolCallsByDefault}
              onDismiss={bgAgents.dismissAgent}
            />
          </div>
        )}
        <SplitPaneToolStrip
          sourceSessionId={sessionId}
          availableContextual={availableContextual}
          openPanelTools={openPanelTools}
          activeContextualTool={activeContextualTool}
          onTogglePanelTool={(toolId) => {
            const existing = splitView.getToolIslandForPane(sessionId, toolId);
            if (existing) splitView.closeToolIsland(existing.id);
            else splitView.openToolIsland(sessionId, toolId, "top");
          }}
          onToggleContextualTool={(toolId) => splitView.togglePaneContextualTool(sessionId, toolId)}
          onDragStart={onToolDragStart}
          onDragEnd={onToolDragEnd}
        />
      </div>
    </motion.div>
  );
}

export const SplitChatPane = React.memo(SplitChatPaneInner);
