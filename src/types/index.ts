// ── Protocol types (Claude CLI stream-json wire format) ──

export type {
  SystemInitEvent,
  SystemStatusEvent,
  SystemCompactBoundaryEvent,
  StreamEvent,
  MessageStartEvent,
  ContentBlockStartEvent,
  ContentBlockDeltaEvent,
  ContentBlockStopEvent,
  MessageDeltaEvent,
  MessageStopEvent,
  AssistantMessageEvent,
  AssistantMessageUsage,
  ApiRetryEvent,
  ContentBlock,
  ToolResultEvent,
  ToolUseResult,
  ResultEvent,
  ResultSuccessEvent,
  ResultErrorEvent,
  ResultErrorSubtype,
  ModelUsageEntry,
  TaskStartedEvent,
  TaskProgressEvent,
  TaskNotificationEvent,
  TaskUpdatedEvent,
  BackgroundTasksChangedEvent,
  ToolProgressEvent,
  ClaudeEvent,
  AuthStatusEvent,
} from "./protocol";

// ── Session types ──

export type {
  ClaudeEffort,
  TodoItem,
  SubagentToolStep,
  UserUIMessage,
  AssistantUIMessage,
  ToolCallUIMessage,
  ToolResultUIMessage,
  SystemUIMessage,
  SummaryUIMessage,
  UIMessage,
  SessionInfo,
  UpstreamModelUsageBreakdown,
  UpstreamRequestEngine,
  UpstreamRequestRecord,
  UpstreamRequestEvent,
  UpstreamRequestStatus,
  Project,
  ChatFolder,
  SessionBase,
  ChatSession,
  PersistedSession,
  CCSessionInfo,
} from "./session";

// ── Space types ──

export type {
  SpaceColor,
  Space,
} from "./spaces";

// ── Search types ──

export type {
  SearchMessageResult,
  SearchSessionResult,
} from "./search";

// ── Attachment types ──

export type {
  FileReference,
  ImageAttachment,
  FileAttachment,
  GrabbedElement,
} from "./attachments";

export type {
  FilePreviewKind,
  FilePreviewResult,
} from "@shared/types/file-preview";

// ── Permission types ──

export type {
  PermissionMode,
  PermissionUpdateDestination,
  PermissionRuleValue,
  PermissionUpdate,
  PermissionRequest,
  AcpPermissionBehavior,
} from "./permissions";

// ── Background agent types ──

export type {
  BackgroundAgentUsage,
  BackgroundAgent,
  BackgroundAgentActivity,
} from "./agents";

// ── MCP & model types ──

export type {
  ContextUsage,
  ModelInfo,
  McpTransport,
  McpServerConfig,
  McpServerStatusState,
  McpServerStatus,
} from "./mcp";

// ── Pi context telemetry ──

export type {
  PiContextSnapshotPhase,
  PiContextCompactionReason,
  PiContextBreakdown,
  PiContextCompaction,
  PiContextSystemPromptDetails,
  PiContextToolDetails,
  PiContextTimelineKind,
  PiContextTimelineEntry,
  PiContextDetails,
  PiContextSnapshot,
} from "./pi-context";

// ── Plugin catalog types (shared) ──

export type {
  CatalogFreshness,
  CatalogResult,
  SkillCatalogItem,
  SkillInstallScope,
  SkillTarget,
  SkillInstallRequest,
  InstalledSkillRecord,
  PiPackageResourceKind,
  PiPackageResource,
  PiPackageStatus,
  PiPackageOrigin,
  PiPackageInstallRequest,
  InstalledPiPackageRecord,
  PiPackageCatalogType,
  PiPackageCatalogItem,
  PiPackageCatalogQuery,
  McpCatalogInstallKind,
  McpCatalogTransport,
  McpCatalogInput,
  McpCatalogInstallOption,
  McpCatalogItem,
  McpCatalogInstallRequest,
  McpCatalogInstallResult,
  InstalledMcpRecord,
} from "@shared/types/plugins";

// ── Settings types (shared) ──

export type {
  PreferredEditor,
  VoiceDictationMode,
  TerminalShell,
  TerminalShellDetectionSource,
  TerminalShellDiagnosticCode,
  TerminalShellOption,
  TerminalShellValidationErrorCode,
  TerminalShellValidationResult,
  ThemeOption,
  LanguageOption,
  MacBackgroundEffect,
  CodexBinarySource,
  ClaudeBinarySource,
  UpdateSource,
  NotificationTrigger,
  NotificationEventSettings,
  NotificationSettings,
  AccountBalanceAlertSettings,
  AppSettings,
  ClaudeGatewaySettings,
  OpenAiCompatibleGatewaySettings,
  CodexGatewaySettings,
  PiGatewaySettings,
  GatewayModelMapping,
} from "@shared/types/settings";

// ── WeChat bridge types (shared) ──

export type {
  WeChatTool,
  WeChatPermissionMode,
  WeChatBridgeConfig,
  WeChatConnectionStatus,
  WeChatBridgeState,
  WeChatLoginStatus,
  WeChatBridgeEvent,
} from "@shared/types/wechat";

// ── Git types (shared) ──

export type {
  GitFileStatus,
  GitFileGroup,
  GitFileChange,
  GitBranch,
  GitRepoInfo,
  GitStatus,
  GitLogEntry,
} from "@shared/types/git";

// ── Registry types ──

export type {
  InstalledAgent,
  RegistryAgent,
  RegistryData,
  RegistryDistribution,
  RegistryNpxDistribution,
  RegistryBinaryTarget,
  BinaryCheckResult,
} from "./registry";
export {
  BUILTIN_PI_AGENT,
  BUILTIN_PI_AGENT_ID,
  PI_OFFICIAL_ICON,
  PCC_REMOTE_ICON,
} from "./registry";

// ── PCC Remote types (shared) ──

export type {
  PccRemoteProfile,
  PccRemoteSettings,
  PccRemoteBinarySource,
  PccRemoteResolvedBinary,
  PccRemoteStatus,
  PccRemoteDoctorRequest,
  PccRemoteDoctorErrorCode,
  PccRemoteDoctorResult,
  PccRemoteProvisionUpstreamMode,
  PccRemoteProvisionStep,
  PccRemoteProvisionRequest,
  PccRemoteProvisionProgressEvent,
  PccRemoteProvisionErrorCode,
  PccRemoteProvisionResult,
  SshConfigHostSuggestion,
} from "@shared/types/pcc-remote";
export {
  PCC_REMOTE_AGENT_PREFIX,
  PCC_REMOTE_LEGACY_AGENT_ID,
  PCC_REMOTE_DEFAULT_TIMEOUT_MS,
  PCC_REMOTE_MIN_TIMEOUT_MS,
  PCC_REMOTE_MAX_TIMEOUT_MS,
  DEFAULT_PCC_REMOTE_SETTINGS,
  isPccRemoteAgentId,
  toPccRemoteAgentId,
  extractPccRemoteProfileId,
} from "@shared/types/pcc-remote";

// ── ACP types ──

export type {
  ACPSessionEvent,
  ACPSessionUpdate,
  ACPAgentMessageChunk,
  ACPAgentThoughtChunk,
  ACPUserMessageChunk,
  ACPToolCall,
  ACPToolCallUpdate,
  ACPPlan,
  ACPUsageUpdate,
  ACPSessionInfoUpdate,
  ACPCurrentModeUpdate,
  ACPConfigOptionUpdate,
  ACPPermissionEvent,
  ACPStopReason,
  ACPTurnStatus,
  ACPCompletedStopReason,
  ACPErrorSource,
  ACPErrorStage,
  ACPErrorDetails,
  ACPPiTurnOutcome,
  ACPTurnCompleteEvent,
  ACPTransportErrorEvent,
  ACPPromptCompletedResult,
  ACPPromptFailedResult,
  ACPPromptTransportErrorResult,
  ACPPromptResult,
  ACP_STOP_REASONS,
  ACPConfigOption,
  ACPConfigSelectOption,
  ACPConfigSelectGroup,
  ACPAvailableCommand,
  ACPAvailableCommandsUpdate,
  ACPAuthEnvVar,
  ACPAuthMethodAgent,
  ACPAuthMethodEnvVar,
  ACPAuthMethodTerminal,
  ACPAuthMethod,
  ACPStatusInfo,
  ACPStartSuccessResult,
  ACPStartAuthRequiredResult,
  ACPStartCancellationReason,
  ACPStartErrorResult,
  ACPStartResult,
  ACPAuthenticateResult,
  ACPReviveResult,
} from "./acp";

// ── Engine types ──

export type {
  EngineId,
  RuntimeEngineId,
  LegacyEngineId,
  PersistedEngineId,
  EngineHookState,
  AppPermissionBehavior,
  RespondPermissionFn,
  BackgroundSessionSnapshot,
  SlashCommand,
} from "./engine";

// ── Tool types ──

export type { ToolId, PanelToolId, ToolDef } from "./tools";

// ── Tool islands types ──

export type {
  ToolIslandDock,
  ToolIsland,
  ToolColumn,
  TopRowItem,
  ToolIslandMemory,
  ToolDragState,
  PaneResizeController,
  TopColumnLocation,
} from "./tool-islands";

// ── Pane controller types ──

export type {
  PaneController,
  ToolIslandContextProps,
} from "./pane-controller";
