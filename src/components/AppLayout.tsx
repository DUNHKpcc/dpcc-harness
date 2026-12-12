import React, { Suspense, lazy, useCallback, useMemo, useRef, useEffect, useState } from "react";
import { LayoutGroup, motion } from "motion/react";
import { useTranslation } from "react-i18next";
import { PanelLeft } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAppOrchestrator } from "@/hooks/useAppOrchestrator";
import { useSpaceTheme } from "@/hooks/useSpaceTheme";
import { useGlassTheme } from "@/hooks/useGlassTheme";
import { ThemeProvider } from "@/hooks/useTheme";
import { usePaneController, type PaneControllerContext } from "@/hooks/usePaneController";
import { useToolIslandContext } from "@/hooks/useToolIslandContext";
import { usePanelResize } from "@/hooks/usePanelResize";
import { useRemotePerformanceSpace, type RemotePerformancePreferences } from "@/hooks/useRemotePerformanceSpace";
import {
  ISLAND_CONTROL_RADIUS,
  ISLAND_GAP,
  ISLAND_PANEL_GAP,
  ISLAND_RADIUS,
  RESIZE_HANDLE_WIDTH_ISLAND,
  equalWidthFractions,
} from "@/lib/layout/constants";
import { BUILTIN_PI_AGENT } from "@/types";
import { extractPccRemoteProfileId } from "@shared/types/pcc-remote";
import type { FileReference, InstalledAgent } from "@/types";
import { AppSidebar, type SidebarWorkspaceView } from "./AppSidebar";
import { ChatHeader } from "./ChatHeader";
import { PccRemotePerformancePanel } from "./PccRemotePerformancePanel";
import { WindowPinButton } from "./WindowPinButton";
import { ChatSearchBar } from "./ChatSearchBar";
import { ChatView } from "./ChatView";
import { BottomComposer } from "./BottomComposer";
import { resolveContextSource } from "@/components/input-bar/context-usage";
import { ContextInspector } from "./input-bar/ContextInspector";
import { PANEL_TOOLS_MAP } from "./ToolPicker";
import type { ToolId } from "@/types/tools";
import { WelcomeScreen } from "./WelcomeScreen";
import { WelcomeWizard } from "./welcome/WelcomeWizard";
import { PanelDockPreview } from "./PanelDockPreview";
import { SettingsView } from "./SettingsView";
import { AgentSettings } from "./settings/AgentSettings";
import { ACPAuthDialog } from "./ACPAuthDialog";
import { JiraBoardPanel } from "./JiraBoardPanel";
import { isMac, isWindows } from "@/lib/utils";
import { SplitHandle } from "./split/SplitHandle";
import { SplitDropZone } from "./split/SplitDropZone";
import { SplitTopRowItem } from "./split/SplitTopRowItem";
import { SplitBottomToolIsland } from "./split/SplitBottomToolIsland";
import { MainTopToolArea } from "./workspace/MainTopToolArea";
import { MainBottomToolDock } from "./workspace/MainBottomToolDock";
import { ToolIslandContent } from "./workspace/ToolIslandContent";
import { RightPanel } from "./workspace/RightPanel";
import { DRAFT_ID } from "@/hooks/session/types";
import { usePaneResize } from "@/hooks/usePaneResize";
import { useToolColumnResize } from "@/hooks/useToolColumnResize";
import { useBottomHeightResize } from "@/hooks/useBottomHeightResize";
import { useSpaceSwitchCooldown } from "@/hooks/useSpaceSwitchCooldown";
import { useMainToolPaneResize } from "@/hooks/useMainToolPaneResize";
import { useMainToolAreaLayout } from "@/hooks/useMainToolAreaLayout";
import { useMainToolAreaResize } from "@/hooks/useMainToolAreaResize";
import { useJiraBoard } from "@/hooks/useJiraBoard";
import { useSplitDragDrop } from "@/hooks/useSplitDragDrop";
import { useToolDragDrop, findDraggedIsland, type ToolDragState } from "@/hooks/useToolDragDrop";
import { useAppLayoutUIState } from "@/hooks/app-layout/useAppLayoutUIState";
import {
  useMainToolWorkspace,
  togglePanelTool,
  moveBottomToolToTop,
} from "@/hooks/useMainToolWorkspace";
import type { PanelToolId } from "@/types";
import {
  MIN_TOOLS_PANEL_WIDTH,
  PCC_REMOTE_PERFORMANCE_RAIL_WIDTH_PX,
  SPLIT_HANDLE_WIDTH,
} from "@/lib/layout/constants";
import { getAppMinimumWidth, getMaxVisibleSplitPaneCount } from "@/lib/layout/split-layout";
import {
  buildConstrainedFractionsFromMinimums,
  canFitTopRowLayout,
  getChatPaneMinWidthPx,
  type TopRowLayoutItemKind,
} from "@/lib/layout/workspace-constraints";
import {
  isNearBottomDockZone,
} from "@/lib/workspace/drag";
import { AgentProvider, type AgentContextValue } from "./AgentContext";
import { resolveComposerClearProjectId } from "@/hooks/app-layout/session-utils";
import {
  CHAT_MODULE_PROJECT_ID,
  isChatModuleProjectId,
} from "@/lib/session/chat-module";

const PluginCenter = lazy(() =>
  import("./plugins/PluginCenter").then((module) => ({ default: module.PluginCenter })),
);

function PluginCenterFallback() {
  return (
    <div
      data-plugin-center-loading="true"
      aria-busy="true"
      className="flex h-full min-h-0 w-full flex-col bg-background"
    >
      <div className="h-12 shrink-0 border-b border-border/60" />
      <div className="mx-auto w-full max-w-5xl animate-pulse px-5 pt-10 sm:px-8">
        <div className="h-8 w-28 rounded bg-muted" />
        <div className="mt-3 h-5 w-72 max-w-full rounded bg-muted/70" />
        <div className="mt-8 h-10 w-full rounded-md bg-muted/70" />
      </div>
    </div>
  );
}

export function AppLayout() {
  const { t } = useTranslation("workspace");
  const openSessionFromNotificationRef = useRef<(sessionId: string) => void>(() => {});
  const o = useAppOrchestrator({
    onOpenSession: (sessionId) => {
      openSessionFromNotificationRef.current(sessionId);
    },
  });
  const { managers, agentState, state, ui, actions } = o;
  const {
    sidebar, projectManager, spaceManager, manager, settings, resolvedTheme, spaceTerminals, activeSpaceTerminals, splitView,
  } = managers;
  // Always-fresh manager handle for async flows that
  // span multiple renders and must read the latest session state, not a stale
  // closure snapshot.
  const managerRef = useRef(manager);
  managerRef.current = manager;
  const [pendingExternalSession, setPendingExternalSession] = useState<{
    projectId?: string;
    sessionId: string;
  } | null>(null);
  const [sidebarWorkspaceView, setSidebarWorkspaceView] = useState<SidebarWorkspaceView>(null);
  const [contextInspectorSessionId, setContextInspectorSessionId] = useState<string | null>(null);
  const isContextInspectorOpen = contextInspectorSessionId === manager.activeSessionId;

  useEffect(() => {
    setContextInspectorSessionId((current) => current === manager.activeSessionId ? current : null);
  }, [manager.activeSessionId]);

  const handleOpenContextInspector = useCallback(() => {
    if (manager.activeSessionId) setContextInspectorSessionId(manager.activeSessionId);
  }, [manager.activeSessionId]);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const {
    agents, selectedAgent, saveAgent, deleteAgent, refreshAgents, handleAgentChange, lockedEngine, lockedAgentId,
    readOnlyReason,
  } = agentState;
  const {
    activeProjectId, activeProjectPath, activeSpaceProject, activeSpaceTerminalCwd, showThinking,
    hasProjects, isSpaceSwitching, hasRightPanel,
    activeTodos, bgAgents, hasTodos, hasAgents, availableContextual,
    glassSupported, macLiquidGlassSupported, liveMacBackgroundEffect, devFillEnabled, jiraBoardEnabled,
    draftSpaceId,
  } = state;
  const {
    showSettings, setShowSettings, scrollToMessageId, setScrollToMessageId, chatSearchOpen, setChatSearchOpen,
  } = ui;
  const {
    handleToggleTool, handleCloseTasksPanel, handleNewChat, handleSend,
    handleAgentWorktreeChange, handleStop, handleSelectSession,
    handleSendQueuedNow, handleUnqueueMessage, handleCreateProject, handleImportCCSession,
    handleNavigateToMessage, handleStartCreateSpace, handleConfirmCreateSpace, handleCancelCreateSpace,
    handleUpdateSpace, handleDeleteSpace, handleMoveProjectToSpace, handleSeedDevExampleSpaceData,
  } = actions;

  // Draft is a real space — activeSpace already points to it, no synthetic needed
  const glassOverlayStyle = useSpaceTheme(
    spaceManager.activeSpace,
    resolvedTheme,
    glassSupported && settings.transparency,
    liveMacBackgroundEffect,
  );
  const spaceOpacity = spaceManager.activeSpace?.color.opacity ?? 1;
  const glassTheme = useGlassTheme({
    isGlassSupported: glassSupported,
    transparency: settings.transparency,
    resolvedTheme,
    liveMacBackgroundEffect,
    isIsland: settings.islandLayout,
    spaceOpacity,
  });
  const { isLightGlass, isNativeGlass, chatFadeStrength, titlebarSurfaceColor, topFadeBackground, bottomFadeBackground } = glassTheme;
  const layoutUI = useAppLayoutUIState({
    isNativeGlass,
    onHideSettings: () => setShowSettings(false),
  });
  const {
    windowFocused,
    welcomeCompleted,
    handleWelcomeComplete,
    handleReplayWelcome,
    grabbedElements,
    clearGrabbedElements,
    handleElementGrab,
    handleRemoveGrabbedElement,
  } = layoutUI;

  const jiraBoard = useJiraBoard({
    jiraBoardEnabled,
    activeSpaceId: spaceManager.activeSpaceId,
    activeProjectId,
    activeSessionId: manager.activeSessionId,
    projects: projectManager.projects,
    handleSend,
    handleNewChat,
  });
  const { jiraBoardProjectId, jiraBoardProject, setJiraBoardProjectForSpace, handleToggleProjectJiraBoard, handleCreateTaskFromJiraIssue } = jiraBoard;
  const [pendingSplitPaneSend, setPendingSplitPaneSend] = useState<{
    sessionId: string;
    text: string;
    images?: Parameters<typeof handleSend>[1];
    displayText?: string;
    fileReferences?: FileReference[];
  } | null>(null);
  const handleOpenSidebarWorkspace = useCallback((view: Exclude<SidebarWorkspaceView, null>) => {
    setShowSettings(false);
    setJiraBoardProjectForSpace(spaceManager.activeSpaceId, null);
    splitView.dismissSplitView();
    setSidebarWorkspaceView(view);
  }, [setJiraBoardProjectForSpace, setShowSettings, spaceManager.activeSpaceId, splitView]);

  const [pendingEngineDetail, setPendingEngineDetail] = useState<"pi" | "pcc-remote" | null>(null);
  const [pendingPccRemoteProfileId, setPendingPccRemoteProfileId] = useState<string | null>(null);

  const handleOpenSettings = useCallback(() => {
    setSidebarWorkspaceView(null);
    setPendingEngineDetail(null);
    setPendingPccRemoteProfileId(null);
    setShowSettings("account");
  }, [setShowSettings]);

  const handleOpenEngineSettings = useCallback((detail: "pi" | "pcc-remote", profileId?: string) => {
    setSidebarWorkspaceView(null);
    setPendingEngineDetail(detail);
    setPendingPccRemoteProfileId(detail === "pcc-remote" ? (profileId ?? null) : null);
    setShowSettings("engines");
  }, [setShowSettings]);

  // Wrap handleSend to clear grabbed elements after sending
  const wrappedHandleSend = useCallback(
    async (...args: Parameters<typeof handleSend>) => {
      await handleSend(...args);
      clearGrabbedElements();
    },
    [clearGrabbedElements, handleSend],
  );

  const handleOpenNewChat = useCallback(
    async (projectId: string) => {
      setSidebarWorkspaceView(null);
      if (isChatModuleProjectId(projectId)) {
        splitView.dismissSplitView();
        await handleNewChat(CHAT_MODULE_PROJECT_ID);
        return;
      }

      const project = projectManager.projects.find((item) => item.id === projectId);
      if (project) {
        setJiraBoardProjectForSpace(project.spaceId || "default", null);
      }
      splitView.dismissSplitView();
      await handleNewChat(projectId);
    },
    [handleNewChat, projectManager.projects, setJiraBoardProjectForSpace, splitView.dismissSplitView],
  );

  const handleComposerClear = useCallback(
    async () => {
      clearGrabbedElements();
      await handleOpenNewChat(resolveComposerClearProjectId(
        manager.activeSession?.projectId ?? activeSpaceProject?.id ?? activeProjectId,
      ));
    },
    [activeProjectId, activeSpaceProject?.id, clearGrabbedElements, handleOpenNewChat, manager.activeSession?.projectId],
  );

  const handleSidebarSelectSession = useCallback(
    (sessionId: string) => {
      setSidebarWorkspaceView(null);
      const sessions = managerRef.current.sessions;
      const session = sessions.find((item) => item.id === sessionId);
      const project = session
        ? projectManager.projects.find((item) => item.id === session.projectId)
        : null;
      if (project) {
        setJiraBoardProjectForSpace(project.spaceId || "default", null);
      }

      splitView.dismissSplitView();
      handleSelectSession(sessionId);
    },
    [handleSelectSession, projectManager.projects, setJiraBoardProjectForSpace, splitView],
  );

  openSessionFromNotificationRef.current = (sessionId) => {
    setPendingExternalSession({ sessionId });
  };

  useEffect(() => window.claude.onTrayOpenSession((target) => {
    setPendingExternalSession(target);
  }), []);

  useEffect(() => window.claude.menuBar.onNewChatRequested(() => {
    void handleComposerClear();
  }), [handleComposerClear]);

  useEffect(() => window.claude.menuBar.onOpenSettingsRequested(() => {
    handleOpenSettings();
  }), [handleOpenSettings]);

  useEffect(() => {
    window.claude.windowActivationReady();
    void window.claude.getAlwaysOnTop().then(setAlwaysOnTop).catch(() => {});
  }, []);

  const handleToggleAlwaysOnTop = useCallback(async () => {
    const next = !alwaysOnTop;
    setAlwaysOnTop(next);
    try {
      const result = await window.claude.setAlwaysOnTop(next);
      if (result.error) throw new Error(result.error);
    } catch {
      setAlwaysOnTop(!next);
      toast.error(t("header.pinWindowFailed", { ns: "chat" }));
    }
  }, [alwaysOnTop, t]);

  useEffect(() => {
    if (!pendingExternalSession) return;
    const sessionExists = manager.sessions.some((session) =>
      session.id === pendingExternalSession.sessionId &&
      (!pendingExternalSession.projectId || session.projectId === pendingExternalSession.projectId),
    );
    if (!sessionExists) return;

    setPendingExternalSession(null);
    setShowSettings(false);
    setSidebarWorkspaceView(null);
    handleSidebarSelectSession(pendingExternalSession.sessionId);
  }, [handleSidebarSelectSession, manager.sessions, pendingExternalSession, setShowSettings]);

  const handleSidebarNavigateToMessage = useCallback((sessionId: string, messageId: string) => {
    setSidebarWorkspaceView(null);
    handleNavigateToMessage(sessionId, messageId);
  }, [handleNavigateToMessage]);

  const handleSidebarToggleJiraBoard = useCallback((projectId: string) => {
    setSidebarWorkspaceView(null);
    handleToggleProjectJiraBoard(projectId);
  }, [handleToggleProjectJiraBoard]);


  useEffect(() => {
    if (!pendingSplitPaneSend) return;
    if (manager.activeSessionId !== pendingSplitPaneSend.sessionId) return;

    const nextSend = pendingSplitPaneSend;
    setPendingSplitPaneSend(null);

    void manager.send(nextSend.text, nextSend.images, nextSend.displayText, nextSend.fileReferences);
  }, [manager.activeSessionId, manager.send, pendingSplitPaneSend]);

  const isIsland = settings.islandLayout;
  const splitGap = isIsland ? RESIZE_HANDLE_WIDTH_ISLAND / 2 : 0.5;
  const islandRadius = isWindows ? 8 : ISLAND_RADIUS;
  const islandControlRadius = isWindows ? 7 : ISLAND_CONTROL_RADIUS;
  const islandLayoutVars = isIsland
    ? {
        "--island-gap": `${ISLAND_GAP}px`,
        "--island-panel-gap": `${ISLAND_PANEL_GAP}px`,
        "--island-radius": `${islandRadius}px`,
        "--island-control-radius": `${islandControlRadius}px`,
      } as React.CSSProperties
    : undefined;

  const resize = usePanelResize({
    settings,
    isIsland,
    hasRightPanel,
    activeSessionId: manager.activeSessionId,
    activeProjectId,
  });
  const {
    isResizing, contentRef, rightPanelRef, toolsColumnRef,
    handleResizeStart, handleRightSplitStart,
    handleW,
  } = resize;

  // ── Split view resize ──
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const topRowRef = useRef<HTMLDivElement>(null);
  const [availableSplitWidth, setAvailableSplitWidth] = useState(0);
  const availableSplitWidthObserverRef = useRef<ResizeObserver | null>(null);
  const handleContentContainerRef = useCallback((element: HTMLDivElement | null) => {
    contentRef.current = element;
    availableSplitWidthObserverRef.current?.disconnect();
    availableSplitWidthObserverRef.current = null;
    if (!element) return;
    const updateAvailableSplitWidth = () => {
      setAvailableSplitWidth(element.getBoundingClientRect().width);
    };
    updateAvailableSplitWidth();
    const resizeObserver = new ResizeObserver(updateAvailableSplitWidth);
    resizeObserver.observe(element);
    availableSplitWidthObserverRef.current = resizeObserver;
  }, [contentRef]);

  useEffect(() => {
    return () => {
      availableSplitWidthObserverRef.current?.disconnect();
    };
  }, []);

  const maxSplitPaneCount = useMemo(
    () => getMaxVisibleSplitPaneCount(availableSplitWidth),
    [availableSplitWidth],
  );

  const paneResize = usePaneResize({
    widthFractions: splitView.widthFractions,
    setWidthFractions: splitView.setWidthFractions,
    containerRef: splitContainerRef,
    minWidthsPx: splitView.topRowItems.map((item) => item.kind === "chat" ? getChatPaneMinWidthPx("split") : MIN_TOOLS_PANEL_WIDTH),
    handleWidthPx: SPLIT_HANDLE_WIDTH,
  });

  const mainWorkspaceProjectId = activeSpaceProject?.id ?? activeProjectId ?? null;
  const mainCombinedWorkspaceWidthRef = useRef(0);
  const mainToolWorkspace = useMainToolWorkspace(mainWorkspaceProjectId, manager.activeSessionId, {
    activeToolIds: settings.activeTools,
    toolOrder: settings.toolOrder,
    bottomTools: settings.bottomTools,
    bottomHeight: settings.bottomToolsHeight,
    bottomWidthFractions: settings.bottomToolsSplitRatios,
  }, mainCombinedWorkspaceWidthRef);
  const mainToolAreaRef = useRef<HTMLDivElement>(null);
  const mainTopToolColumnRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const mainBottomRowRef = useRef<HTMLDivElement>(null);
  const mainBottomPaneResize = usePaneResize({
    widthFractions: mainToolWorkspace.bottomWidthFractions,
    setWidthFractions: mainToolWorkspace.setBottomWidthFractions,
    containerRef: mainBottomRowRef,
    minWidthsPx: mainToolWorkspace.bottomToolIslands.map(() => MIN_TOOLS_PANEL_WIDTH),
    handleWidthPx: SPLIT_HANDLE_WIDTH,
  });

  const isSplitActive = splitView.enabled;
  const splitPaneSessionIds = splitView.visibleSessionIds;
  const splitTopRowItems = splitView.topRowItems;
  const splitBottomToolIslands = splitView.bottomToolIslands;
  const previousActiveSplitSessionIdRef = useRef<string | null>(manager.activeSessionId);

  const queueSplitPaneSendAfterSwitch = useCallback(
    async (sessionId: string, text: string, images?: Parameters<typeof handleSend>[1], displayText?: string, fileReferences?: FileReference[]) => {
      setPendingSplitPaneSend({ sessionId, text, images, displayText, fileReferences });
      await manager.switchSession(sessionId);
    },
    [manager.switchSession],
  );

  const createSplitPaneDraftSession = useCallback(
    async (replacedSessionId: string, projectId: string, agent: InstalledAgent | null) => {
      const selectedAgent = agent?.engine === "acp" ? agent : BUILTIN_PI_AGENT;
      const wantedEngine = "acp" as const;
      const wantedModel = settings.getModelForEngine(wantedEngine) || undefined;
      await manager.createSession(projectId, {
        model: wantedModel,
        permissionMode: "default",
        planMode: false,
        effort: undefined,
        engine: wantedEngine,
        agentId: selectedAgent.id,
        cachedConfigOptions: selectedAgent.cachedConfigOptions,
        cachedSlashCommands: selectedAgent.cachedSlashCommands,
      });
      splitView.replaceSessionId(replacedSessionId, DRAFT_ID);
      splitView.setFocusedSession(DRAFT_ID);
    },
    [manager.createSession, settings, splitView],
  );

  // ── Drag-and-drop from sidebar ──
  const visibleSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (isSplitActive) {
      for (const sessionId of splitView.visibleSessionIds) ids.add(sessionId);
      return ids;
    }

    if (manager.activeSessionId) ids.add(manager.activeSessionId);
    return ids;
  }, [isSplitActive, manager.activeSessionId, splitView.visibleSessionIds]);

  useEffect(() => {
    if (!isSplitActive) {
      if (splitView.focusedSessionId !== null) {
        splitView.setFocusedSession(null);
      }
      return;
    }

    if (splitView.focusedSessionId && visibleSessionIds.has(splitView.focusedSessionId)) {
      return;
    }

    splitView.setFocusedSession(splitPaneSessionIds[0] ?? null);
  }, [
    isSplitActive,
    splitPaneSessionIds,
    splitView.focusedSessionId,
    splitView.setFocusedSession,
    visibleSessionIds,
  ]);

  useEffect(() => {
    const previousActiveSessionId = previousActiveSplitSessionIdRef.current;
    const nextActiveSessionId = manager.activeSessionId;
    previousActiveSplitSessionIdRef.current = nextActiveSessionId;

    if (!previousActiveSessionId || !nextActiveSessionId || previousActiveSessionId === nextActiveSessionId) {
      return;
    }

    if (!splitView.visibleSessionIds.includes(previousActiveSessionId)) {
      return;
    }

    const validSessionIds = new Set(manager.sessions.map((session) => session.id));
    if (validSessionIds.has(previousActiveSessionId)) {
      return;
    }

    splitView.replaceSessionId(previousActiveSessionId, nextActiveSessionId);
  }, [manager.activeSessionId, manager.sessions, splitView.replaceSessionId, splitView.visibleSessionIds]);

  useEffect(() => {
    const validSessionIds = new Set(manager.sessions.map((session) => session.id));
    if (manager.activeSessionId) {
      validSessionIds.add(manager.activeSessionId);
    }
    splitView.pruneSplitSessions(validSessionIds);
  }, [manager.activeSessionId, manager.sessions, splitView.pruneSplitSessions]);

  const requestAddSplitSession = useCallback((sessionId: string, position?: number) => {
    const result = splitView.requestAddSplitSession({
      // Read the live active session id so split requests remain correct after
      // an asynchronous session switch.
      sessionId,
      activeSessionId: managerRef.current.activeSessionId,
      maxPaneCount: maxSplitPaneCount,
      position,
    });

    if (!result.ok && result.reason === "insufficient-width") {
      toast.error(t("split.addPaneNeedsWidth"));
    }

    return result.ok;
  }, [maxSplitPaneCount, splitView, t]);

  const handleCloseSplitPane = useCallback(async (sessionId: string | null) => {
    if (!sessionId) {
      splitView.dismissSplitView();
      return;
    }

    if (sessionId !== manager.activeSessionId) {
      splitView.removeSplitSession(sessionId);
      return;
    }

    const paneIndex = splitView.visibleSessionIds.indexOf(sessionId);
    const remainingSessionIds = splitView.visibleSessionIds.filter((visibleSessionId) => visibleSessionId !== sessionId);
    const replacementSessionId = remainingSessionIds[paneIndex] ?? remainingSessionIds[paneIndex - 1] ?? remainingSessionIds[0] ?? null;

    splitView.removeSplitSession(sessionId);
    if (!replacementSessionId) {
      return;
    }

    await manager.switchSession(replacementSessionId);
  }, [
    manager.activeSessionId,
    manager.switchSession,
    splitView.removeSplitSession,
    splitView.visibleSessionIds,
  ]);

  const splitDragDrop = useSplitDragDrop({
    paneCount: splitView.paneCount,
    canAcceptDrop: !!manager.activeSessionId && splitView.topRowItems.length < maxSplitPaneCount,
    containerRef: splitContainerRef,
    widthFractions: splitView.widthFractions,
    onDrop: (sessionId, position) => {
      requestAddSplitSession(sessionId, position);
    },
    visibleSessionIds,
  });
  const previewDropPosition = splitDragDrop.dragState.isDragging ? splitDragDrop.dragState.dropPosition : null;

  // ── Split view tool drag-and-drop ──

  const handleCommitSplitToolDrop = useCallback((drag: ToolDragState) => {
    if (drag.targetArea === "top-stack" && drag.targetColumnId) {
      if (drag.islandId) {
        splitView.moveToolIslandToTopColumn(drag.islandId, drag.targetColumnId, drag.targetIndex ?? undefined);
      } else if (drag.sourceSessionId) {
        splitView.openToolIslandInTopColumn(
          drag.sourceSessionId,
          drag.toolId,
          drag.targetColumnId,
          drag.targetIndex ?? undefined,
        );
      }
    } else {
      const targetDock = drag.targetArea;
      if (targetDock === "top" || targetDock === "bottom") {
        if (drag.islandId) {
          splitView.moveToolIsland(drag.islandId, targetDock, drag.targetIndex ?? undefined);
        } else if (drag.sourceSessionId) {
          splitView.openToolIsland(drag.sourceSessionId, drag.toolId, targetDock, drag.targetIndex ?? undefined);
        }
      }
    }
  }, [splitView]);

  const splitDrag = useToolDragDrop({ commitDrop: handleCommitSplitToolDrop });
  const splitToolDrag = splitDrag.drag;
  const setSplitToolDrag = splitDrag.setDrag;
  const resetSplitToolDrag = splitDrag.resetDrag;
  const commitSplitToolDrop = splitDrag.commitDrop;
  const splitToolLabel = splitDrag.dragLabel;

  const splitDraggedIsland = useMemo(
    () => findDraggedIsland(splitToolDrag, splitTopRowItems, splitBottomToolIslands, splitView.getToolIslandForPane),
    [splitToolDrag, splitTopRowItems, splitBottomToolIslands, splitView.getToolIslandForPane],
  );

  // ── Main workspace tool drag-and-drop ──

  const handleCommitMainToolDrop = useCallback((drag: ToolDragState) => {
    if (drag.targetArea === "top-stack" && drag.targetColumnId) {
      if (drag.islandId) {
        mainToolWorkspace.moveToolIslandToTopColumn(drag.islandId, drag.targetColumnId, drag.targetIndex ?? undefined);
      } else if (drag.toolId in PANEL_TOOLS_MAP) {
        mainToolWorkspace.openToolIslandInTopColumn(drag.toolId as PanelToolId, drag.targetColumnId, drag.targetIndex ?? undefined);
      }
    } else {
      const targetDock = drag.targetArea;
      if ((targetDock === "top" || targetDock === "bottom") && drag.toolId in PANEL_TOOLS_MAP) {
        if (drag.islandId) {
          mainToolWorkspace.moveToolIsland(drag.islandId, targetDock, drag.targetIndex ?? undefined);
        } else {
          mainToolWorkspace.openToolIsland(drag.toolId as PanelToolId, targetDock, drag.targetIndex ?? undefined);
        }
      }
    }
  }, [mainToolWorkspace]);

  const mainDrag = useToolDragDrop({ commitDrop: handleCommitMainToolDrop });
  const mainToolDrag = mainDrag.drag;
  const setMainToolDrag = mainDrag.setDrag;
  const resetMainToolDrag = mainDrag.resetDrag;
  const commitMainToolDrop = mainDrag.commitDrop;
  const mainToolLabel = mainDrag.dragLabel;

  const mainDraggedIsland = useMemo(() => {
    const found = findDraggedIsland(mainToolDrag, mainToolWorkspace.topRowItems, mainToolWorkspace.bottomToolIslands);
    if (found) return found;
    // Fallback for picker-initiated drags (no islandId, no sourceSessionId)
    if (mainToolDrag && !mainToolDrag.islandId && mainToolDrag.toolId in PANEL_TOOLS_MAP) {
      return mainToolWorkspace.getToolIsland(mainToolDrag.toolId as PanelToolId);
    }
    return null;
  }, [mainToolDrag, mainToolWorkspace]);
  const topRowRenderEntries = useMemo<Array<
    | { kind: "item"; item: (typeof splitTopRowItems)[number] }
    | { kind: "preview" }
  >>(() => {
    type TopRowRenderEntry =
      | { kind: "item"; item: (typeof splitTopRowItems)[number] }
      | { kind: "preview" };

    if (!splitToolDrag || splitToolDrag.targetArea === null) {
      return splitTopRowItems.map<TopRowRenderEntry>((item) => ({ kind: "item", item }));
    }

    const draggedIslandId = splitToolDrag?.islandId ?? splitDraggedIsland?.id ?? null;
    const baseItems: TopRowRenderEntry[] = draggedIslandId
      ? splitTopRowItems.reduce<TopRowRenderEntry[]>((entries, item) => {
        if (item.kind !== "tool-column") {
          entries.push({ kind: "item", item });
          return entries;
        }

        const filteredIslands = item.islands.filter((island) => island.id !== draggedIslandId);
        if (filteredIslands.length === item.islands.length) {
          entries.push({ kind: "item", item });
          return entries;
        }
        if (filteredIslands.length === 0) {
          return entries;
        }

        entries.push({
          kind: "item",
          item: {
            ...item,
            column: {
              ...item.column,
              islandIds: filteredIslands.map((island) => island.id),
              splitRatios: equalWidthFractions(filteredIslands.length),
            },
            islands: filteredIslands,
          },
        });
        return entries;
      }, [])
      : splitTopRowItems.map<TopRowRenderEntry>((item) => ({ kind: "item", item }));

    if (splitToolDrag.targetArea !== "top" || splitToolDrag.targetIndex === null) {
      return baseItems;
    }

    const next: TopRowRenderEntry[] = [...baseItems];
    const insertIndex = Math.max(0, Math.min(splitToolDrag.targetIndex, next.length));
    next.splice(insertIndex, 0, { kind: "preview" });
    const previewKinds = next.map((entry) => entry.kind === "preview" ? "tool-column" : entry.item.kind);
    return canFitTopRowLayout(previewKinds, availableSplitWidth, "split")
      ? next
      : baseItems;
  }, [availableSplitWidth, splitDraggedIsland, splitToolDrag, splitTopRowItems]);
  const bottomRowRenderEntries = useMemo<Array<
    | { kind: "item"; island: (typeof splitBottomToolIslands)[number] }
    | { kind: "preview" }
  >>(() => {
    if (!splitToolDrag || splitToolDrag.targetArea === null) {
      return splitBottomToolIslands.map((island) => ({ kind: "item", island }));
    }

    const draggedIslandId = splitToolDrag?.islandId ?? splitDraggedIsland?.id ?? null;
    const baseIslands = draggedIslandId
      ? splitBottomToolIslands.filter((island) => island.id !== draggedIslandId)
      : splitBottomToolIslands;

    if (splitToolDrag.targetArea !== "bottom" || splitToolDrag.targetIndex === null) {
      return baseIslands.map((island) => ({ kind: "item", island }));
    }

    const next: Array<
      | { kind: "item"; island: (typeof splitBottomToolIslands)[number] }
      | { kind: "preview" }
    > = baseIslands.map((island) => ({ kind: "item", island }));
    const insertIndex = Math.max(0, Math.min(splitToolDrag.targetIndex, next.length));
    next.splice(insertIndex, 0, { kind: "preview" });
    return next;
  }, [splitBottomToolIslands, splitDraggedIsland, splitToolDrag]);
  const toolPreviewAffectsTopRowLayout = !!splitToolDrag && splitToolDrag.targetArea !== null;
  const previewTopRowCount = toolPreviewAffectsTopRowLayout
    ? Math.max(topRowRenderEntries.length, 1)
    : (previewDropPosition === null ? splitView.paneCount : splitView.paneCount + 1);
  const previewTopRowKinds = useMemo<TopRowLayoutItemKind[]>(() => {
    if (toolPreviewAffectsTopRowLayout) {
      return topRowRenderEntries.map((entry) => entry.kind === "preview" ? "tool-column" : entry.item.kind);
    }
    if (previewDropPosition === null) {
      return splitTopRowItems.map((item) => item.kind);
    }
    return Array.from({ length: previewTopRowCount }, () => "chat");
  }, [previewDropPosition, previewTopRowCount, splitTopRowItems, toolPreviewAffectsTopRowLayout, topRowRenderEntries]);
  const previewTopRowFractions = useMemo(
    () => buildConstrainedFractionsFromMinimums(
      previewTopRowKinds,
      availableSplitWidth,
      "split",
      previewDropPosition === null && !toolPreviewAffectsTopRowLayout ? splitView.widthFractions : undefined,
      SPLIT_HANDLE_WIDTH,
    ) ?? equalWidthFractions(previewTopRowCount),
    [
      availableSplitWidth,
      previewDropPosition,
      previewTopRowCount,
      previewTopRowKinds,
      splitView.widthFractions,
      toolPreviewAffectsTopRowLayout,
    ],
  );
  const bottomRowPreviewAffectsLayout = !!splitToolDrag && (
    splitToolDrag.targetArea === "bottom"
    || splitDraggedIsland?.dock === "bottom"
  );
  const previewBottomRowFractions = useMemo(() => {
    if (bottomRowPreviewAffectsLayout) {
      return equalWidthFractions(Math.max(bottomRowRenderEntries.length, 1));
    }
    return splitView.bottomWidthFractions.length === splitBottomToolIslands.length
      ? splitView.bottomWidthFractions
      : equalWidthFractions(splitBottomToolIslands.length);
  }, [bottomRowPreviewAffectsLayout, bottomRowRenderEntries.length, splitBottomToolIslands.length, splitView.bottomWidthFractions]);
  const splitBottomRowRef = useRef<HTMLDivElement>(null);
  const splitBottomPaneResize = usePaneResize({
    widthFractions: splitView.bottomWidthFractions,
    setWidthFractions: splitView.setBottomWidthFractions,
    containerRef: splitBottomRowRef,
    minWidthsPx: splitBottomToolIslands.map(() => MIN_TOOLS_PANEL_WIDTH),
    handleWidthPx: SPLIT_HANDLE_WIDTH,
  });
  const splitBottomHeightResize = useBottomHeightResize(splitView.bottomHeight, splitView.setBottomHeight);
  const mainBottomHeightResize = useBottomHeightResize(mainToolWorkspace.bottomHeight, mainToolWorkspace.setBottomHeight);
  const isSplitBottomHeightResizing = splitBottomHeightResize.isResizing;
  const isMainBottomHeightResizing = mainBottomHeightResize.isResizing;
  const splitToolColumnRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const splitToolColumnResize = useToolColumnResize({
    columnRefs: splitToolColumnRefs,
    setSplitRatios: splitView.setTopToolColumnSplitRatios,
  });
  const mainToolColumnResize = useToolColumnResize({
    columnRefs: mainTopToolColumnRefs,
    setSplitRatios: mainToolWorkspace.setTopToolColumnSplitRatios,
  });

  // ── Chat scroll fade & titlebar tinting ──

  const chatIslandRef = useRef<HTMLDivElement>(null);
  const lastTopScrollProgressRef = useRef(0);

  // Per-pane scroll progress refs for split view (up to 4 panes)
  const paneRefs = useRef<(HTMLDivElement | null)[]>([]);
  const lastPaneScrollProgressRefs = useRef<number[]>([]);


  useEffect(() => {
    // Grabbed elements are session-specific context — discard on switch
    clearGrabbedElements();
  }, [clearGrabbedElements, manager.activeSessionId]);

  const handleTopScrollProgress = useCallback((progress: number) => {
    const clamped = Math.max(0, Math.min(1, progress));
    const value = clamped.toFixed(3);
    const island = chatIslandRef.current;
    if (
      Math.abs(lastTopScrollProgressRef.current - clamped) < 0.005 &&
      island?.style.getPropertyValue("--chat-top-progress") === value
    ) return;
    lastTopScrollProgressRef.current = clamped;
    island?.style.setProperty("--chat-top-progress", value);
  }, []);

  /** Create a scroll progress callback for a specific pane index. */
  const makePaneScrollCallback = useCallback((paneIndex: number) => {
    return (progress: number) => {
      const clamped = Math.max(0, Math.min(1, progress));
      const value = clamped.toFixed(3);
      const prev = lastPaneScrollProgressRefs.current[paneIndex] ?? 0;
      const pane = paneRefs.current[paneIndex];
      if (
        Math.abs(prev - clamped) < 0.005 &&
        pane?.style.getPropertyValue("--chat-top-progress") === value
      ) return;
      lastPaneScrollProgressRefs.current[paneIndex] = clamped;
      pane?.style.setProperty("--chat-top-progress", value);
    };
  }, []);

  const handleScrolledToMessage = useCallback(() => {
    setScrollToMessageId(undefined);
  }, []);

  const activeSessionProject = manager.activeSession
    ? projectManager.projects.find((project) => project.id === manager.activeSession?.projectId) ?? null
    : null;
  const activeSessionSpaceId = isChatModuleProjectId(manager.activeSession?.projectId)
    ? spaceManager.activeSpaceId
    : activeSessionProject?.spaceId || "default";
  const isCrossSpaceSessionVisible = !!manager.activeSession && activeSessionSpaceId !== spaceManager.activeSpaceId;
  const { spaceSwitchLayoutCooldown, hasSpaceChangedThisRender } = useSpaceSwitchCooldown({
    activeSpaceId: spaceManager.activeSpaceId,
    isSpaceSwitching,
    isCrossSpaceSessionVisible,
  });

  const getPreviewPaneMetrics = useCallback((previewIndex: number) => {
    const widthPercent = (previewTopRowFractions[previewIndex] ?? (1 / previewTopRowCount)) * 100;
    const totalHandleWidth = (previewTopRowCount - 1) * SPLIT_HANDLE_WIDTH;
    const handleSharePx = totalHandleWidth / previewTopRowCount;
    return { widthPercent, handleSharePx };
  }, [previewTopRowCount, previewTopRowFractions]);
  // ── Main workspace layout computation (extracted to hook) ──
  const mainLayout = useMainToolAreaLayout({
    mainToolWorkspace,
    mainToolDrag,
    mainDraggedIsland,
    availableSplitWidth,
    hasActiveSession: !!manager.activeSessionId,
    isIsland,
    hasRightPanel,
    handleW,
    rightPanelWidth: settings.rightPanelWidth,
  });
  const {
    mainTopToolColumnCount,
    mainWorkspaceChatMinWidth,
    mainCombinedWorkspaceWidth,
    mainToolAreaWidth,
    mainToolRelativeFractions,
    mainToolColumnMinWidths,
    mainToolColumnsMinWidth,
    maxMainTopToolColumns,
    canAddMainTopColumn,
    effectiveMainToolAreaFraction,
    canFitToolAsNewColumn,
  } = mainLayout;
  mainCombinedWorkspaceWidthRef.current = mainCombinedWorkspaceWidth;
  const mainToolPaneResize = useMainToolPaneResize(
    mainToolWorkspace,
    mainToolAreaRef,
    effectiveMainToolAreaFraction,
  );

  useEffect(() => {
    const minWidth = getAppMinimumWidth({
      sidebarOpen: sidebar.isOpen,
      isIslandLayout: settings.islandLayout,
      hasActiveSession: !!manager.activeSessionId,
      hasRightPanel,
      hasToolsColumn: mainTopToolColumnCount > 0,
      toolsColumnMinWidth: mainToolColumnsMinWidth,
      isSplitViewEnabled: splitView.enabled && splitView.paneCount > 1,
      splitPaneCount: splitView.paneCount,
      splitTopRowItemKinds: splitView.topRowItems.map((item) => item.kind),
      isWindows,
    });
    window.claude.setMinWidth(Math.max(minWidth, 600));
  }, [
    hasRightPanel,
    mainTopToolColumnCount,
    mainToolColumnsMinWidth,
    manager.activeSessionId,
    settings.islandLayout,
    sidebar.isOpen,
    splitView.enabled,
    splitView.paneCount,
    splitView.topRowItems,
  ]);

  // ── Main workspace resize (extracted to hook) ──
  const mainToolAreaResize = useMainToolAreaResize({
    mainToolWorkspace,
    mainTopToolColumnCount,
    mainCombinedWorkspaceWidth,
    mainToolRelativeFractions,
    mainWorkspaceChatMinWidth,
    mainToolAreaWidth,
    outerHandleWidth: handleW,
    leadingColumnMinWidth: mainToolColumnMinWidths[0] ?? MIN_TOOLS_PANEL_WIDTH,
  });
  const isMainToolAreaResizing = mainToolAreaResize.isResizing;

  const shouldAnimateTopRowLayout = !paneResize.isResizing
    && !isResizing
    && !mainToolPaneResize.isResizing
    && !isMainToolAreaResizing
    && !mainBottomPaneResize.isResizing
    && !isMainBottomHeightResizing
    && !isSpaceSwitching
    && !isCrossSpaceSessionVisible
    && !hasSpaceChangedThisRender
    && !spaceSwitchLayoutCooldown;
  const showSinglePaneSplitPreview = !isSplitActive && splitDragDrop.dragState.isDragging && !!manager.activeSessionId;
  const singlePanePreviewPosition = splitDragDrop.dragState.dropPosition === 0 ? 0 : 1;
  const singlePanePreviewPaneStyle = useMemo(() => {
    const { widthPercent, handleSharePx } = getPreviewPaneMetrics(singlePanePreviewPosition);
    return {
      width: `calc(${widthPercent}% - ${handleSharePx}px)`,
      minWidth: getChatPaneMinWidthPx("split"),
    } as React.CSSProperties;
  }, [getPreviewPaneMetrics, singlePanePreviewPosition]);

  // ── Pane controller context (shared between active pane and split panes) ──
  const paneControllerCtx = useMemo<PaneControllerContext>(() => ({
    agents,
    selectedAgent,
    settings: {
      getModelForEngine: settings.getModelForEngine,
    },
    handleAgentChange,
    handleStop,
    handleComposerClear,
    wrappedHandleSend,
    manager: {
      acpConfigOptions: manager.acpConfigOptions,
      acpConfigOptionsLoading: manager.acpConfigOptionsLoading,
      acpConfigOptionsDormant: manager.acpConfigOptionsDormant,
      setACPConfig: manager.setACPConfig,
      deleteMessage: manager.deleteMessage,
      unqueueMessage: manager.unqueueMessage,
      deletingSessionIds: manager.deletingSessionIds,
    },
    splitView: {
      setFocusedSession: splitView.setFocusedSession,
    },
    createSplitPaneDraftSession,
    queueSplitPaneSendAfterSwitch,
  }), [
    agents, selectedAgent, settings, manager, splitView.setFocusedSession,
    handleAgentChange, handleStop,
    handleComposerClear, wrappedHandleSend,
    createSplitPaneDraftSession, queueSplitPaneSendAfterSwitch,
  ]);

  // ── Agent context (eliminates agent prop drilling to 4+ children) ──
  const agentContextValue = useMemo<AgentContextValue>(() => ({
    agents,
    selectedAgent,
    saveAgent,
    deleteAgent,
    handleAgentChange,
    lockedEngine,
    lockedAgentId,
  }), [agents, selectedAgent, saveAgent, deleteAgent, handleAgentChange, lockedEngine, lockedAgentId]);

  // Split top-row and bottom-dock props are now passed to <SplitTopRowItem> and
  // <SplitBottomToolIsland> components — see their usage in the JSX below.
  // The shared tool island context (toolIslandCtx) is passed to both.

  const activePaneController = usePaneController(
    manager.activeSessionId ?? "",
    manager.activeSession,
    manager.primaryPane,
    true,
    paneControllerCtx,
  );
  // Only expose the controller when there's an active session
  const activePaneCtrl = manager.activeSessionId ? activePaneController : null;
  const contextAgentId = manager.isDraft
    ? (activePaneCtrl?.selectedPaneAgent ?? selectedAgent)?.id
    : manager.activeSession?.agentId;
  const contextSource = resolveContextSource(manager.hasPiContextInspector, contextAgentId);
  const remotePerformanceProfileId = manager.activeSessionId && !readOnlyReason
    && !isSplitActive && !showSettings && !sidebarWorkspaceView && !jiraBoardProject
    ? extractPccRemoteProfileId(contextAgentId)
    : null;
  const [hiddenRemoteProfiles, setHiddenRemoteProfiles] = useState<Set<string>>(() => new Set());
  const hasRemotePerformanceSpace = useRemotePerformanceSpace(chatIslandRef, remotePerformanceProfileId, isIsland);
  const remotePerformanceVisible = !!remotePerformanceProfileId
    && hasRemotePerformanceSpace && !hiddenRemoteProfiles.has(remotePerformanceProfileId);

  const toggleRemotePerformanceProfile = useCallback((profileId: string) => {
    setHiddenRemoteProfiles((current) => {
      const next = new Set(current);
      if (!next.delete(profileId)) next.add(profileId);
      return next;
    });
  }, []);
  const remotePerformancePreferences = useMemo<RemotePerformancePreferences>(() => ({
    hiddenProfiles: hiddenRemoteProfiles,
    toggleProfile: toggleRemotePerformanceProfile,
  }), [hiddenRemoteProfiles, toggleRemotePerformanceProfile]);
  const toggleRemotePerformance = useCallback(() => {
    if (remotePerformanceProfileId && hasRemotePerformanceSpace) {
      toggleRemotePerformanceProfile(remotePerformanceProfileId);
    }
  }, [hasRemotePerformanceSpace, remotePerformanceProfileId, toggleRemotePerformanceProfile]);

  const { activeTools } = settings;
  useEffect(() => {
    if (!manager.activeSessionId) return;
    const hasLegacyPanelTools = [...settings.activeTools].some((toolId) => toolId in PANEL_TOOLS_MAP);
    if (!hasLegacyPanelTools) return;
    settings.setActiveTools((prev) => {
      const next = new Set([...prev].filter((toolId) => !(toolId in PANEL_TOOLS_MAP)));
      return next.size === prev.size ? prev : next;
    });
  }, [manager.activeSessionId, settings]);
  const mainOpenPanelToolIds = useMemo(
    () => new Set<ToolId>([
      ...mainToolWorkspace.topRowItems.flatMap((item) => item.islands.map((island) => island.toolId)),
      ...mainToolWorkspace.bottomToolIslands.map((island) => island.toolId),
    ]),
    [mainToolWorkspace.bottomToolIslands, mainToolWorkspace.topRowItems],
  );
  const mainPickerActiveTools = useMemo(
    () => new Set<ToolId>([
      ...activeTools,
      ...mainOpenPanelToolIds,
    ]),
    [activeTools, mainOpenPanelToolIds],
  );
  const mainToolWorkspaceRef = useRef(mainToolWorkspace);
  mainToolWorkspaceRef.current = mainToolWorkspace;
  const canFitToolAsNewColumnRef = useRef(canFitToolAsNewColumn);
  canFitToolAsNewColumnRef.current = canFitToolAsNewColumn;
  const handleToolPickerToggle = useCallback((toolId: ToolId) => {
    if (toolId === "tasks" || toolId === "agents") {
      handleToggleTool(toolId);
      return;
    }
    togglePanelTool(mainToolWorkspaceRef.current, toolId as PanelToolId, canFitToolAsNewColumnRef.current);
  }, [handleToggleTool]);
  const remoteDesktopVisible = mainOpenPanelToolIds.has("remote-desktop");
  const toggleRemoteDesktop = useCallback(() => {
    if (!remotePerformanceProfileId) return;
    handleToolPickerToggle("remote-desktop");
  }, [handleToolPickerToggle, remotePerformanceProfileId]);
  useEffect(() => {
    if (remotePerformanceProfileId) return;
    const island = mainToolWorkspaceRef.current.getToolIsland("remote-desktop");
    if (island) {
      mainToolWorkspaceRef.current.closeToolIsland(island.id);
    }
  }, [remotePerformanceProfileId]);
  useEffect(() => {
    if (isSplitActive) return;
    if (mainTopToolColumnCount <= maxMainTopToolColumns) return;
    const targetColumnId = mainToolWorkspace.topRowItems[Math.max(0, maxMainTopToolColumns - 1)]?.column.id ?? null;
    if (!targetColumnId) return;
    const overflowColumns = mainToolWorkspace.topRowItems.slice(maxMainTopToolColumns);
    for (const column of overflowColumns) {
      for (const island of column.islands) {
        mainToolWorkspace.moveToolIslandToTopColumn(island.id, targetColumnId);
      }
    }
  }, [isSplitActive, mainToolWorkspace, mainTopToolColumnCount, maxMainTopToolColumns]);

  // ── Shared tool island context (terminal/MCP/git props common to all islands) ──
  const toolIslandCtx = useToolIslandContext({
    spaceId: spaceManager.activeSpaceId,
    terminalTabs: activeSpaceTerminals.tabs,
    activeTerminalTabId: activeSpaceTerminals.activeTabId,
    terminalsReady: spaceTerminals.isReady,
    onSetActiveTab: (tabId) => spaceTerminals.setActiveTab(spaceManager.activeSpaceId, tabId),
    onCreateTerminal: () => spaceTerminals.createTerminal(spaceManager.activeSpaceId, activeSpaceTerminalCwd ?? undefined),
    onEnsureTerminal: () => spaceTerminals.ensureTerminal(spaceManager.activeSpaceId, activeSpaceTerminalCwd ?? undefined),
    onCloseTerminal: (tabId) => spaceTerminals.closeTerminal(spaceManager.activeSpaceId, tabId),
    resolvedTheme,
    onElementGrab: handleElementGrab,
    collapsedRepos: settings.collapsedRepos,
    onToggleRepoCollapsed: settings.toggleRepoCollapsed,
    mcpServerStatuses: manager.mcpServerStatuses,
    mcpStatusPreliminary: manager.mcpStatusPreliminary,
    onRefreshMcpStatus: manager.refreshMcpStatus,
    onReconnectMcpServer: manager.reconnectMcpServer,
    onRestartWithMcpServers: manager.restartWithMcpServers,
  });
  const hasActiveRuntimeSession = !!manager.activeSessionId
    && !manager.isDraft
    && readOnlyReason === null;

  const renderMainWorkspaceToolContent = useCallback((
    toolId: PanelToolId,
    controls: React.ReactNode,
  ) => (
    <ToolIslandContent
      toolId={toolId}
      persistKey={`main:${spaceManager.activeSpaceId}`}
      headerControls={controls}
      projectPath={activeProjectPath}
      projectRoot={activeSpaceProject?.path}
      sessionId={manager.activeSessionId}
      messages={manager.messages}
      activeEngine={manager.activeSession?.engine}
      remoteProfileId={remotePerformanceProfileId}
      isActiveSessionPane={true}
      hasLiveSession={hasActiveRuntimeSession}
      {...toolIslandCtx}
    />
  ), [activeProjectId, activeProjectPath, activeSpaceProject?.path, hasActiveRuntimeSession, manager.activeSession?.engine, manager.activeSessionId, manager.messages, remotePerformanceProfileId, spaceManager.activeSpaceId, toolIslandCtx]);
  const handleMoveMainBottomToolToTop = useCallback(
    (islandId: string) => moveBottomToolToTop(mainToolWorkspace, islandId, canFitToolAsNewColumn),
    [mainToolWorkspace, canFitToolAsNewColumn],
  );
  const acpAuthAgentName = manager.acpAuthAgentId
    ? agents.find((agent) => agent.id === manager.acpAuthAgentId)?.name ?? manager.acpAuthAgentId
    : "ACP Agent";
  const showAcpAuthDialog =
    !!manager.acpAuthSessionId &&
    manager.acpAuthRequired;
  const sidebarWorkspaceTitle = sidebarWorkspaceView === "plugins"
    ? t("plugins.open", { ns: "sidebar" })
    : t("acpAgents.open", { ns: "sidebar" });

  return (
    <ThemeProvider value={resolvedTheme}>
    <AgentProvider value={agentContextValue}>
    <div
      className={`relative flex h-screen overflow-hidden bg-sidebar text-foreground${settings.islandLayout ? "" : " no-islands"}${settings.islandShine ? "" : " no-island-shine"}`}
      style={islandLayoutVars}
    >
      {/* Glass tint overlay — sits behind content, tints the native transparency */}
      {glassOverlayStyle && (
        <div
          className="pointer-events-none fixed inset-0 z-0 transition-[background] duration-300"
          style={glassOverlayStyle}
        />
      )}
      {/* Unfocused veil — subtle dim/brighten on macOS liquid glass when window loses focus */}
      {isNativeGlass && (
        <div
          className={`pointer-events-none fixed inset-0 z-0 transition-opacity duration-300 ${windowFocused ? "opacity-0" : "opacity-100"}`}
          style={{ background: isLightGlass ? "rgba(255,255,255,0.38)" : "rgba(0,0,0,0.34)" }}
        />
      )}
      {showSettings ? (
        <div className="relative z-10 flex min-w-0 flex-1">
          <SettingsView
            onClose={() => {
              setPendingEngineDetail(null);
              setPendingPccRemoteProfileId(null);
              setShowSettings(false);
            }}
            glassSupported={glassSupported}
            macLiquidGlassSupported={macLiquidGlassSupported}
            onReplayWelcome={handleReplayWelcome}
            initialSection={showSettings}
            onAgentsChanged={refreshAgents}
            initialEngineDetail={pendingEngineDetail}
            onInitialEngineDetailConsumed={() => setPendingEngineDetail(null)}
            initialPccRemoteProfileId={pendingPccRemoteProfileId}
            onInitialPccRemoteProfileConsumed={() => setPendingPccRemoteProfileId(null)}
          />
        </div>
      ) : (
        <>
      <AppSidebar
        state={{
          isOpen: sidebar.isOpen,
          width: sidebar.width,
          isResizing: sidebar.isResizing,
          islandLayout: settings.islandLayout,
          projects: projectManager.projects,
          sessions: manager.sessions,
          activeSessionId: sidebarWorkspaceView ? null : manager.activeSessionId,
          activeWorkspaceView: sidebarWorkspaceView,
          jiraBoardProjectId: sidebarWorkspaceView ? null : jiraBoardProjectId,
          jiraBoardEnabled,
          foldersByProject: o.foldersByProject,
          organizeByChatBranch: settings.organizeByChatBranch,
          draftSpaceId,
        }}
        projectActions={{
          onNewChat: handleOpenNewChat,
          onToggleProjectJiraBoard: handleSidebarToggleJiraBoard,
          onCreateProject: handleCreateProject,
          onDeleteProject: projectManager.deleteProject,
          onRenameProject: projectManager.renameProject,
          onUpdateProjectIcon: projectManager.updateProjectIcon,
          onImportCCSession: handleImportCCSession,
          onToggleSidebar: sidebar.toggle,
          onNavigateToMessage: handleSidebarNavigateToMessage,
          onMoveProjectToSpace: handleMoveProjectToSpace,
          onReorderProject: projectManager.reorderProject,
          onCreateFolder: o.handleCreateFolder,
          onSetOrganizeByChatBranch: settings.setOrganizeByChatBranch,
          onOpenPlugins: () => handleOpenSidebarWorkspace("plugins"),
          onOpenAcpAgents: () => handleOpenSidebarWorkspace("acp-agents"),
        }}
        spaceState={{
          spaces: spaceManager.spaces,
          activeSpaceId: spaceManager.activeSpaceId,
        }}
        spaceActions={{
          onSelectSpace: spaceManager.setActiveSpaceId,
          onStartCreateSpace: handleStartCreateSpace,
          onUpdateSpace: handleUpdateSpace,
          onDeleteSpace: handleDeleteSpace,
          onOpenSettings: handleOpenSettings,
          onConfirmCreateSpace: handleConfirmCreateSpace,
          onCancelCreateSpace: handleCancelCreateSpace,
        }}
        sessionActions={{
          onSelectSession: handleSidebarSelectSession,
          onDeleteSession: manager.deleteSession,
          onRenameSession: manager.renameSession,
          onPinSession: o.handlePinSession,
          onMoveSessionToFolder: o.handleMoveSessionToFolder,
          onRenameFolder: o.handleRenameFolder,
          onDeleteFolder: o.handleDeleteFolder,
          onPinFolder: o.handlePinFolder,
          onOpenInSplitView: (sessionId) => {
            void requestAddSplitSession(sessionId);
          },
          canOpenSessionInSplitView: (sessionId) => splitView.canShowSessionSplitAction(sessionId, manager.activeSessionId),
        }}
      />

      {sidebar.isOpen && (
        <div
          className="resize-col flat-divider-soft group relative z-10 flex w-1.5 shrink-0 cursor-col-resize items-center justify-center"
          onMouseDown={sidebar.handleResizeStart}
        >
          <div
            className={`h-10 w-0.5 rounded-full transition-colors duration-150 ${
              sidebar.isResizing
                ? "bg-foreground/40"
                : "bg-transparent group-hover:bg-foreground/25"
            }`}
          />
        </div>
      )}

      <div ref={handleContentContainerRef} className={`flex min-w-0 flex-1 flex-col ${settings.islandLayout ? "m-[var(--island-gap)]" : sidebar.isOpen ? "flat-divider-s" : ""} ${isResizing || sidebar.isResizing ? "select-none" : ""}`}>
        {sidebarWorkspaceView ? (
          <div
            data-sidebar-workspace={sidebarWorkspaceView}
            className="island flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--island-radius)] bg-background"
          >
            <div
              data-sidebar-workspace-header="true"
              className={`drag-region flex h-[3.25rem] shrink-0 items-center gap-3 px-4 ${
                !sidebar.isOpen && isMac ? "ps-[84px]" : ""
              }`}
              style={{ background: titlebarSurfaceColor }}
            >
              {!sidebar.isOpen && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-sidebar-restore="true"
                      aria-label={t("visibility.show", { ns: "sidebar" })}
                      className="no-drag h-7 w-7 text-muted-foreground/60 hover:text-foreground"
                      onClick={sidebar.toggle}
                    >
                      <PanelLeft className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t("visibility.show", { ns: "sidebar" })}</TooltipContent>
                </Tooltip>
              )}
              <h1 className="text-sm font-semibold text-foreground">{sidebarWorkspaceTitle}</h1>
            </div>
            <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
              {sidebarWorkspaceView === "plugins" ? (
                <Suspense fallback={<PluginCenterFallback />}>
                  <PluginCenter
                    hasLiveSession={hasActiveRuntimeSession}
                    isSessionProcessing={manager.isProcessing}
                    onRestartWithServers={manager.restartWithMcpServers}
                  />
                </Suspense>
              ) : (
                <AgentSettings
                  agents={agents}
                  onSave={saveAgent}
                  onDelete={deleteAgent}
                  onRefresh={refreshAgents}
                  onOpenEngineSettings={handleOpenEngineSettings}
                  showHeading={false}
                />
              )}
            </div>
          </div>
        ) : (
        <>
        <div className="flex min-h-0 flex-1 flex-col">
        {/* ── Top row: Split View OR (Chat | Right Panel | Tools Column | ToolPicker) ── */}
        <div
          ref={(element) => {
            topRowRef.current = element;
            if (!isSplitActive) {
              splitContainerRef.current = element;
            }
          }}
          className="relative flex min-h-0 min-w-0 flex-1"
          onDragEnter={!isSplitActive ? splitDragDrop.handleDragEnter : undefined}
          onDragOver={!isSplitActive
            ? (mainToolDrag
              ? ((event: React.DragEvent<HTMLDivElement>) => {
                const rect = event.currentTarget.getBoundingClientRect();
                if (!isNearBottomDockZone(rect, event.clientY)) return;
                event.preventDefault();
                setMainToolDrag((current) => current ? {
                  ...current,
                  targetArea: "bottom",
                  targetIndex: mainToolWorkspace.bottomToolIslands.length,
                  targetColumnId: null,
                } : current);
              })
              : splitDragDrop.handleDragOver)
            : undefined}
          onDragLeave={!isSplitActive ? splitDragDrop.handleDragLeave : undefined}
          onDrop={!isSplitActive ? splitDragDrop.handleDrop : undefined}
        >

          {/* ══════ SPLIT VIEW RENDERING ══════ */}
          {isSplitActive ? (
            <LayoutGroup id="split-view-layout">
              <div
                className="flex min-h-0 min-w-0 flex-1 flex-col"
                onDragOver={(event) => {
                  if (!splitToolDrag || splitBottomToolIslands.length > 0) return;
                  const rect = event.currentTarget.getBoundingClientRect();
                  const bottomZoneHeight = Math.min(180, rect.height * 0.28);
                  if (event.clientY < rect.bottom - bottomZoneHeight) return;
                  event.preventDefault();
                  setSplitToolDrag((current) => current ? {
                    ...current,
                    targetArea: "bottom",
                    targetIndex: 0,
                  } : current);
                }}
              >
                <div
                  ref={splitContainerRef}
                  className="flex min-h-0 min-w-0 flex-1"
                  onDragEnter={!splitToolDrag ? splitDragDrop.handleDragEnter : undefined}
                  onDragOver={!splitToolDrag ? splitDragDrop.handleDragOver : undefined}
                  onDragLeave={!splitToolDrag ? splitDragDrop.handleDragLeave : undefined}
                  onDrop={!splitToolDrag ? splitDragDrop.handleDrop : undefined}
                >
                  {topRowRenderEntries.map((entry, displayIndex) => {
                    const isToolPreviewMode = !!splitToolDrag && splitToolDrag.targetArea !== null;
                    const ghostBeforeThisPane = !isToolPreviewMode && previewDropPosition !== null && previewDropPosition <= displayIndex;
                    const panePreviewIndex = isToolPreviewMode ? displayIndex : (ghostBeforeThisPane ? displayIndex + 1 : displayIndex);
                    const dropZonePreviewIndex = previewDropPosition ?? splitTopRowItems.length;
                    const dropZoneMetrics = getPreviewPaneMetrics(dropZonePreviewIndex);
                    const dropZoneStyle = {
                      width: `calc(${dropZoneMetrics.widthPercent}% - ${dropZoneMetrics.handleSharePx}px + ${SPLIT_HANDLE_WIDTH}px)`,
                      minWidth: getChatPaneMinWidthPx("split"),
                    } as React.CSSProperties;
                    const previewPaneMetrics = getPreviewPaneMetrics(displayIndex);
                    const previewPaneStyle = {
                      width: `calc(${previewPaneMetrics.widthPercent}% - ${previewPaneMetrics.handleSharePx}px)`,
                      minWidth: MIN_TOOLS_PANEL_WIDTH,
                    } as React.CSSProperties;
                    const insertBeforeIndex = topRowRenderEntries
                      .slice(0, displayIndex)
                      .filter((candidate) => candidate.kind === "item")
                      .length;

                    return (
                      <React.Fragment key={entry.kind === "item" ? entry.item.itemId : `split-tool-preview-${displayIndex}`}>
                        {displayIndex === 0 && !splitToolDrag && splitDragDrop.dragState.isDragging && splitDragDrop.dragState.dropPosition === 0 && (
                          <SplitDropZone
                            active={true}
                            session={manager.sessions.find((session) => session.id === splitDragDrop.dragState.draggedSessionId)}
                            style={dropZoneStyle}
                          />
                        )}

                        {displayIndex > 0 && (
                          <>
                            {!splitToolDrag && splitDragDrop.dragState.isDragging && splitDragDrop.dragState.dropPosition === displayIndex && (
                              <SplitDropZone
                                active={true}
                                session={manager.sessions.find((session) => session.id === splitDragDrop.dragState.draggedSessionId)}
                                style={dropZoneStyle}
                              />
                            )}
                            <SplitHandle
                              isIsland={isIsland}
                              isResizing={paneResize.isResizing || isSplitBottomHeightResizing}
                              onResizeStart={(event) => paneResize.handleSplitResizeStart(displayIndex - 1, event)}
                              onDoubleClick={paneResize.handleSplitDoubleClick}
                            />
                          </>
                        )}

                        {entry.kind === "preview" ? (
                          <SplitDropZone
                            active={true}
                            label={splitToolLabel ?? undefined}
                            style={previewPaneStyle}
                            onDragOver={(event) => {
                              event.preventDefault();
                              setSplitToolDrag((current) => current ? {
                                ...current,
                                targetArea: "top",
                                targetIndex: displayIndex,
                              } : current);
                            }}
                            onDrop={(event) => {
                              event.preventDefault();
                              commitSplitToolDrop();
                            }}
                          />
                        ) : (
                          <SplitTopRowItem
                            item={entry.item}
                            displayIndex={displayIndex}
                            previewIndex={panePreviewIndex}
                            insertBeforeIndex={insertBeforeIndex}
                            activeSessionId={manager.activeSessionId}
                            activeSession={manager.activeSession}
                            primaryPane={manager.primaryPane}
                            loadSplitPaneBootstrap={manager.loadSplitPaneBootstrap}
                            projects={projectManager.projects}
                            activeProjectPath={activeProjectPath}
                            splitView={splitView}
                            paneControllerCtx={paneControllerCtx}
                            remotePerformancePreferences={remotePerformancePreferences}
                            isIsland={isIsland}
                            shouldAnimateTopRowLayout={shouldAnimateTopRowLayout}
                            alwaysOnTop={alwaysOnTop}
                            onToggleAlwaysOnTop={handleToggleAlwaysOnTop}
                            chatFadeStrength={chatFadeStrength}
                            topFadeBackground={topFadeBackground}
                            titlebarSurfaceColor={titlebarSurfaceColor}
                            bottomFadeBackground={bottomFadeBackground}
                            splitToolDrag={splitToolDrag}
                            setSplitToolDrag={setSplitToolDrag}
                            commitSplitToolDrop={commitSplitToolDrop}
                            resetSplitToolDrag={resetSplitToolDrag}
                            splitToolLabel={splitToolLabel}
                            splitToolColumnRefs={splitToolColumnRefs}
                            paneRefs={paneRefs}
                            splitToolColumnResize={splitToolColumnResize}
                            toolIslandCtx={toolIslandCtx}
                            spaceActiveSpaceId={spaceManager.activeSpaceId}
                            sidebarOpen={sidebar.isOpen}
                            sidebarToggle={sidebar.toggle}
                            showThinking={showThinking}
                            acpPermissionBehavior={settings.acpPermissionBehavior}
                            setAcpPermissionBehavior={settings.setAcpPermissionBehavior}
                            agents={agents}
                            devFillEnabled={devFillEnabled}
                            handleSeedDevExampleSpaceData={handleSeedDevExampleSpaceData}
                            seedDevExampleConversation={manager.seedDevExampleConversation}
                            grabbedElements={grabbedElements}
                            handleRemoveGrabbedElement={handleRemoveGrabbedElement}
                            lockedEngine={lockedEngine}
                            lockedAgentId={lockedAgentId}
                            readOnlyReason={readOnlyReason}
                            handleAgentWorktreeChange={handleAgentWorktreeChange}
                            makePaneScrollCallback={makePaneScrollCallback}
                            setScrollToMessageId={setScrollToMessageId}
                            handleElementGrab={handleElementGrab}
                            handleCloseSplitPane={handleCloseSplitPane}
                            queuedCount={manager.queuedCount}
                            availableContextual={availableContextual}
                            activeTodos={activeTodos}
                            bgAgents={bgAgents}
                            getPreviewPaneMetrics={getPreviewPaneMetrics}
                            onManageACPs={() => handleOpenSidebarWorkspace("acp-agents")}
                          />
                        )}

                        {displayIndex === topRowRenderEntries.length - 1 && !splitToolDrag
                          && splitDragDrop.dragState.isDragging
                          && splitDragDrop.dragState.dropPosition === splitTopRowItems.length
                          && (
                            <SplitDropZone
                              active={true}
                              session={manager.sessions.find((session) => session.id === splitDragDrop.dragState.draggedSessionId)}
                              style={dropZoneStyle}
                            />
                          )}
                      </React.Fragment>
                    );
                  })}
                </div>

                {(splitBottomToolIslands.length > 0 || splitToolDrag?.targetArea === "bottom") && (
                  <>
                    <div
                      className="resize-row flat-divider-soft group flex h-2 shrink-0 cursor-row-resize items-center justify-center"
                      style={isIsland ? { height: "var(--island-panel-gap)" } : undefined}
                      onMouseDown={splitBottomToolIslands.length > 0 ? splitBottomHeightResize.handleResizeStart : undefined}
                    >
                      <div
                        className={`h-0.5 w-10 rounded-full transition-colors duration-150 ${
                          isResizing || isSplitBottomHeightResizing
                            ? "bg-foreground/40"
                            : "bg-transparent group-hover:bg-foreground/25"
                        }`}
                      />
                    </div>
                    <div
                      ref={splitBottomRowRef}
                      className="flex shrink-0 overflow-hidden"
                      style={{ height: splitBottomToolIslands.length > 0 ? splitView.bottomHeight : 120 }}
                    >
                      {bottomRowRenderEntries.length === 0 && splitToolDrag?.targetArea === "bottom" && (
                        <div
                          className="flex min-h-0 flex-1 px-6 pb-1"
                          onDragOver={(event) => {
                            event.preventDefault();
                            setSplitToolDrag((current) => current ? {
                              ...current,
                              targetArea: "bottom",
                              targetIndex: 0,
                            } : current);
                          }}
                          onDrop={(event) => {
                            event.preventDefault();
                            commitSplitToolDrop();
                          }}
                        >
                          <PanelDockPreview orientation="horizontal" label={splitToolLabel ?? undefined} className="mx-auto h-16 w-full max-w-[420px]" />
                        </div>
                      )}
                      {bottomRowRenderEntries.map((entry, displayIndex) => {
                        const fraction = previewBottomRowFractions[displayIndex] ?? (1 / Math.max(bottomRowRenderEntries.length, 1));
                        const insertBeforeIndex = bottomRowRenderEntries
                          .slice(0, displayIndex)
                          .filter((candidate) => candidate.kind === "item")
                          .length;

                        return (
                          <React.Fragment key={entry.kind === "item" ? entry.island.id : `split-bottom-preview-${displayIndex}`}>
                            {entry.kind === "preview" ? (
                              <div
                                className="mx-1 flex min-h-0"
                                style={{ flex: `${fraction} 1 0%`, minWidth: 0 }}
                                onDragOver={(event) => {
                                  event.preventDefault();
                                  setSplitToolDrag((current) => current ? {
                                    ...current,
                                    targetArea: "bottom",
                                    targetIndex: insertBeforeIndex,
                                  } : current);
                                }}
                                onDrop={(event) => {
                                  event.preventDefault();
                                  commitSplitToolDrop();
                                }}
                              >
                                <PanelDockPreview orientation="horizontal" label={splitToolLabel ?? undefined} className="min-h-0 flex-1" />
                              </div>
                            ) : (
                              <SplitBottomToolIsland
                                island={entry.island}
                                fraction={fraction}
                                insertBeforeIndex={insertBeforeIndex}
                                activeSessionId={manager.activeSessionId}
                                activeSession={manager.activeSession}
                                primaryPane={manager.primaryPane}
                                loadSplitPaneBootstrap={manager.loadSplitPaneBootstrap}
                                projects={projectManager.projects}
                                activeProjectPath={activeProjectPath}
                                splitView={splitView}
                                shouldAnimateTopRowLayout={shouldAnimateTopRowLayout}
                                splitToolDrag={splitToolDrag}
                                setSplitToolDrag={setSplitToolDrag}
                                commitSplitToolDrop={commitSplitToolDrop}
                                resetSplitToolDrag={resetSplitToolDrag}
                                toolIslandCtx={toolIslandCtx}
                                acpPermissionBehavior={settings.acpPermissionBehavior}
                                handleAgentWorktreeChange={handleAgentWorktreeChange}
                              />
                            )}
                            {displayIndex < bottomRowRenderEntries.length - 1 && (
                              <SplitHandle
                                isIsland={isIsland}
                                isResizing={splitBottomPaneResize.isResizing}
                                onResizeStart={(event) => splitBottomPaneResize.handleSplitResizeStart(displayIndex, event)}
                                onDoubleClick={splitBottomPaneResize.handleSplitDoubleClick}
                              />
                            )}
                          </React.Fragment>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            </LayoutGroup>
          ) : (
          /* ══════ NORMAL (SINGLE PANE) RENDERING ══════ */
          <>
          {showSinglePaneSplitPreview && singlePanePreviewPosition === 0 && (
            <>
              <SplitDropZone
                active={true}
                session={manager.sessions.find((session) => session.id === splitDragDrop.dragState.draggedSessionId)}
                style={singlePanePreviewPaneStyle}
              />
              <motion.div
                layout
                transition={{ type: "spring", stiffness: 380, damping: 34, mass: 0.65 }}
                className="flex w-2 shrink-0 items-center justify-center"
                style={isIsland ? { width: "var(--island-panel-gap)" } : undefined}
              >
                <div className="h-10 w-0.5 rounded-full bg-foreground/18" />
              </motion.div>
            </>
          )}

          <motion.div
            layout={shouldAnimateTopRowLayout}
            transition={shouldAnimateTopRowLayout
              ? { type: "spring", stiffness: 380, damping: 34, mass: 0.65 }
              : { duration: 0 }}
            ref={(el) => {
              (chatIslandRef as React.MutableRefObject<HTMLDivElement | null>).current = el;
            }}
            className={`chat-island island relative flex min-w-0 flex-col overflow-hidden rounded-[var(--island-radius)] bg-background ${
              showSinglePaneSplitPreview ? "shrink-0" : "flex-1"
            }`}
            style={(showSinglePaneSplitPreview
              ? {
                  ...singlePanePreviewPaneStyle,
                  "--chat-fade-strength": String(chatFadeStrength),
                }
              : {
                  minWidth: mainWorkspaceChatMinWidth,
                  "--chat-fade-strength": String(chatFadeStrength),
                }) as React.CSSProperties}
          >
            {jiraBoardProject ? (
              <JiraBoardPanel
                projectId={jiraBoardProject.id}
                projectName={jiraBoardProject.name}
                variant="main"
                onClose={() => setJiraBoardProjectForSpace(spaceManager.activeSpaceId, null)}
                sidebarOpen={sidebar.isOpen}
                onToggleSidebar={sidebar.toggle}
                onCreateTask={handleCreateTaskFromJiraIssue}
              />
            ) : manager.activeSessionId ? (
              <>
              {!isContextInspectorOpen && (
                <div
                  className={`pointer-events-none absolute inset-x-0 top-0 z-[5] ${
                    isIsland ? "h-20" : "h-24"
                  }`}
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
                  sidebarOpen={sidebar.isOpen}
                  showSidebarToggle={true}
                  isProcessing={manager.isProcessing}
                  model={activePaneCtrl?.paneHeaderModel}
                  sessionId={manager.sessionInfo?.sessionId}
                  totalCost={manager.totalCost}
                  upstreamRequestCount={manager.upstreamRequestCount}
                  requestLog={manager.requestLog}
                  title={manager.activeSession?.title}
                  remotePerformanceVisible={remotePerformanceVisible}
                  remotePerformanceDisabled={!hasRemotePerformanceSpace}
                  onToggleRemotePerformance={remotePerformanceProfileId ? toggleRemotePerformance : undefined}
                  remoteDesktopVisible={remoteDesktopVisible}
                  onToggleRemoteDesktop={remotePerformanceProfileId ? toggleRemoteDesktop : undefined}
                  titleGenerating={manager.activeSession?.titleGenerating}
                  planMode={activePaneCtrl?.panePlanMode ?? false}
                  permissionMode={activePaneCtrl?.panePermissionMode}
                  acpPermissionBehavior={manager.activeSession?.engine === "acp" ? settings.acpPermissionBehavior : undefined}
                  onToggleSidebar={sidebar.toggle}
                  showDevFill={devFillEnabled}
                  onSeedDevExampleConversation={manager.seedDevExampleConversation}
                  onSeedDevExampleSpaceData={handleSeedDevExampleSpaceData}
                  activeTools={mainPickerActiveTools}
                  onToggleTool={handleToolPickerToggle}
                  availableContextual={availableContextual}
                  toolOrder={settings.toolOrder}
                  projectPath={activeProjectPath}
                  alwaysOnTop={alwaysOnTop}
                  onToggleAlwaysOnTop={handleToggleAlwaysOnTop}
                />
              </div>
              {remotePerformanceProfileId && manager.activeSessionId && remotePerformanceVisible && (
                <PccRemotePerformancePanel
                  key={remotePerformanceProfileId}
                  profileId={remotePerformanceProfileId}
                  chatId={manager.activeSessionId}
                  islandLayout={isIsland}
                  onHide={toggleRemotePerformance}
                  onOpenDesktop={toggleRemoteDesktop}
                />
              )}
              <div
                data-slot="main-chat-content"
                className="relative flex min-h-0 min-w-0 flex-1 flex-col"
                style={remotePerformanceVisible ? { marginInlineEnd: PCC_REMOTE_PERFORMANCE_RAIL_WIDTH_PX } : undefined}
              >
              {chatSearchOpen && !isContextInspectorOpen && (
                <ChatSearchBar
                  messages={manager.messages}
                  onNavigate={setScrollToMessageId}
                  onClose={() => setChatSearchOpen(false)}
                />
              )}
              {isContextInspectorOpen ? (
                <ContextInspector
                  contextSource={contextSource}
                  sessionId={manager.activeSessionId}
                  contextUsage={manager.contextUsage}
                  isProcessing={manager.isProcessing}
                  isCompacting={manager.isCompacting}
                  isRuntimeDormant={manager.isRuntimeDormant}
                  onCompact={manager.canCompact ? manager.compact : undefined}
                  onStop={handleStop}
                  onClose={() => setContextInspectorSessionId(null)}
                />
              ) : (
                <>
                  <ChatView
                    spaceId={spaceManager.activeSpaceId}
                    messages={manager.messages}
                    isProcessing={manager.isProcessing}
                    showThinking={showThinking}
                    extraBottomPadding={!!manager.pendingPermission}
                    scrollToMessageId={scrollToMessageId}
                    onScrolledToMessage={handleScrolledToMessage}
                    sessionId={manager.activeSessionId}
                    onTopScrollProgress={handleTopScrollProgress}
                    onSendQueuedNow={handleSendQueuedNow}
                    onUnqueueQueuedMessage={handleUnqueueMessage}
                    onRetryRecovery={manager.retryFailedMessage}
                    onDeleteMessage={manager.deleteActiveMessage}
                    messageDeletionBlocked={manager.primaryPane.isCompacting || !!manager.primaryPane.pendingPermission || !!manager.activeSession?.invalidEngine || manager.deletingSessionIds.has(manager.activeSessionId ?? "")}
                    sendNextId={manager.sendNextId}
                  />
                  <div
                    className={`pointer-events-none absolute inset-x-0 bottom-0 z-[5] transition-opacity duration-200 ${isIsland ? "h-24" : "h-28"}`}
                    style={{
                      opacity: chatFadeStrength,
                      background: bottomFadeBackground,
                    }}
                  />
                  <div data-chat-composer className="pointer-events-none absolute inset-x-0 bottom-0 z-10">
                    <BottomComposer
                      pendingPermission={manager.pendingPermission}
                      onRespondPermission={manager.respondPermission}
                      onSend={wrappedHandleSend}
                      onClear={handleComposerClear}
                      onStop={handleStop}
                      isProcessing={manager.isProcessing}
                      queuedCount={manager.queuedCount}
                      projectPath={activeProjectPath}
                      contextSessionId={manager.activeSessionId}
                      contextUsage={manager.contextUsage}
                      isCompacting={manager.isCompacting}
                      contextSource={contextSource}
                      onOpenContextInspector={handleOpenContextInspector}
                      agents={agents}
                      selectedAgent={activePaneCtrl?.selectedPaneAgent ?? selectedAgent}
                      onAgentChange={activePaneCtrl?.handlePaneAgentChange ?? handleAgentChange}
                      slashCommands={activePaneCtrl?.paneSlashCommands ?? manager.slashCommands}
                      acpConfigOptions={activePaneCtrl?.paneAcpConfigOptions ?? manager.acpConfigOptions}
                      acpConfigOptionsLoading={activePaneCtrl?.paneAcpConfigOptionsLoading ?? manager.acpConfigOptionsLoading}
                      acpConfigOptionsDormant={activePaneCtrl?.paneAcpConfigOptionsDormant ?? manager.acpConfigOptionsDormant}
                      onACPConfigChange={activePaneCtrl?.handlePaneAcpConfigChange ?? manager.setACPConfig}
                      acpPermissionBehavior={settings.acpPermissionBehavior}
                      onAcpPermissionBehaviorChange={settings.setAcpPermissionBehavior}
                      grabbedElements={grabbedElements}
                      onRemoveGrabbedElement={handleRemoveGrabbedElement}
                      lockedEngine={lockedEngine}
                      lockedAgentId={lockedAgentId}
                      readOnlyReason={readOnlyReason}
                      selectedWorktreePath={activeSpaceTerminalCwd}
                      onSelectWorktree={handleAgentWorktreeChange}
                      isEmptySession={manager.messages.length === 0}
                      onManageACPs={() => handleOpenSidebarWorkspace("acp-agents")}
                    />
                  </div>
                </>
              )}
              </div>
              </>
            ) : (
              <>
              <div
                className={`chat-titlebar-bg drag-region flex items-center ${
                  isIsland ? "h-12 px-3" : "h-[3.25rem] px-4"
                } ${
                  !sidebar.isOpen && isMac ? (isIsland ? "ps-[78px]" : "ps-[84px]") : ""
                }`}
                style={{ background: titlebarSurfaceColor }}
              >
                {!sidebar.isOpen && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className={`no-drag h-7 w-7 text-muted-foreground/60 hover:text-foreground ${
                      isIsland ? "relative -top-[5px]" : ""
                    }`}
                    onClick={sidebar.toggle}
                  >
                    <PanelLeft className="h-4 w-4" />
                  </Button>
                )}
                <div className="ms-auto">
                  <WindowPinButton
                    alwaysOnTop={alwaysOnTop}
                    onToggle={handleToggleAlwaysOnTop}
                  />
                </div>
              </div>
              <WelcomeScreen
                hasProjects={hasProjects}
                onCreateProject={handleCreateProject}
              />
              </>
            )}
          </motion.div>

          {showSinglePaneSplitPreview && singlePanePreviewPosition === 1 && (
            <>
              <motion.div
                layout
                transition={{ type: "spring", stiffness: 380, damping: 34, mass: 0.65 }}
                className="flex w-2 shrink-0 items-center justify-center"
                style={isIsland ? { width: "var(--island-panel-gap)" } : undefined}
              >
                <div className="h-10 w-0.5 rounded-full bg-foreground/18" />
              </motion.div>
              <SplitDropZone
                active={true}
                session={manager.sessions.find((session) => session.id === splitDragDrop.dragState.draggedSessionId)}
                style={singlePanePreviewPaneStyle}
              />
            </>
          )}

          {hasRightPanel && (
            <motion.div
              layout={shouldAnimateTopRowLayout}
              transition={shouldAnimateTopRowLayout
                ? { type: "spring", stiffness: 380, damping: 34, mass: 0.65 }
                : { duration: 0 }}
              className={`flex shrink-0 overflow-hidden ${showSinglePaneSplitPreview ? "pointer-events-none opacity-0" : ""}`}
              style={showSinglePaneSplitPreview ? { width: 0, minWidth: 0 } : undefined}
            >
              <RightPanel
                layout={{
                  isIsland,
                  isResizing,
                  rightPanelRef,
                  rightPanelWidth: settings.rightPanelWidth,
                  rightSplitRatio: settings.rightSplitRatio,
                  splitGap,
                  handleResizeStart,
                  handleRightSplitStart,
                }}
                content={{
                  hasTodos,
                  hasAgents,
                  activeTools,
                  activeTodos,
                  bgAgents,
                  onCloseTodos: handleCloseTasksPanel,
                  expandEditToolCallsByDefault: settings.expandEditToolCallsByDefault,
                }}
              />
            </motion.div>
          )}

          {manager.activeSessionId && (
            <MainTopToolArea
              layout={{
                isIsland,
                shouldAnimateTopRowLayout,
                showSinglePaneSplitPreview,
                toolAreaWidth: mainToolAreaWidth,
                toolRelativeFractions: mainToolRelativeFractions,
                isOuterResizeActive: isMainToolAreaResizing,
                canAddMainTopColumn,
                onOuterResizeStart: mainToolAreaResize.handleResizeStart,
                topAreaRef: mainToolAreaRef,
                toolsColumnRef,
                topToolColumnRefs: mainTopToolColumnRefs,
                topPaneResize: mainToolPaneResize,
                activeToolColumnResizeId: mainToolColumnResize.activeResizeId,
                onToolColumnResizeStart: mainToolColumnResize.handleResizeStart,
              }}
              workspace={mainToolWorkspace}
              drag={{
                mainToolDrag,
                setMainToolDrag,
                mainDraggedIsland,
                mainToolLabel,
                onCommitDrop: commitMainToolDrop,
                onResetDrag: resetMainToolDrag,
              }}
              renderToolContent={renderMainWorkspaceToolContent}
            />
          )}

          {/* Tool picker strip removed — now in ChatHeader dropdown */}
          </>
          )}
        </div>{/* end top row */}

        {!isSplitActive && manager.activeSessionId && (
          <MainBottomToolDock
            layout={{
              isIsland,
              isResizeActive: isResizing,
              isBottomHeightResizing: isMainBottomHeightResizing,
              bottomRowRef: mainBottomRowRef,
              bottomPaneResize: mainBottomPaneResize,
              onBottomResizeStart: mainBottomHeightResize.handleResizeStart,
              onMoveBottomToolToTop: handleMoveMainBottomToolToTop,
            }}
            workspace={mainToolWorkspace}
            drag={{
              mainToolDrag,
              setMainToolDrag,
              mainDraggedIsland,
              mainToolLabel,
              onCommitDrop: commitMainToolDrop,
              onResetDrag: resetMainToolDrag,
            }}
            renderToolContent={renderMainWorkspaceToolContent}
          />
        )}
        </div>{/* end main workspace */}
        </>
        )}
      </div>
        </>
      )}
      {showAcpAuthDialog && (
        <ACPAuthDialog
          sessionId={manager.acpAuthSessionId!}
          agentId={manager.acpAuthAgentId}
          agentName={acpAuthAgentName}
          authMethods={manager.acpAuthMethods}
          onComplete={(result) => manager.completeAcpAuth(result)}
          onCancel={manager.cancelAcpAuth}
        />
      )}
      {/* Welcome wizard — full-screen overlay on first run */}
      {!welcomeCompleted && (
        <WelcomeWizard
          glassSupported={glassSupported}
          permissionBehavior={settings.acpPermissionBehavior}
          onPermissionBehaviorChange={settings.setAcpPermissionBehavior}
          onCreateProject={handleCreateProject}
          hasProjects={hasProjects}
          onComplete={handleWelcomeComplete}
        />
      )}
    </div>
    </AgentProvider>
    </ThemeProvider>
  );
}
