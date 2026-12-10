/**
 * Settings types shared between electron and renderer processes.
 *
 * Canonical definitions — import from here, never redefine.
 */

import type { PccRemoteSettings } from "./pcc-remote";

// ── Simple scalar types ──

export type PreferredEditor = "auto" | "cursor" | "code" | "zed";
export type VoiceDictationMode = "native" | "whisper";
export const TERMINAL_SHELLS = [
  "auto",
  "pwsh",
  "powershell",
  "cmd",
  "git-bash",
  "wsl",
  "zsh",
  "bash",
  "fish",
  "custom",
] as const;
export type TerminalShell = (typeof TERMINAL_SHELLS)[number];
export type TerminalShellDetectionSource =
  | "system-default"
  | "path"
  | "known-location"
  | "app-alias"
  | "registry"
  | "package-manager";
export type TerminalShellDiagnosticCode = "not-found" | "launch-failed";
export interface TerminalShellOption {
  shell: Exclude<TerminalShell, "custom">;
  available: boolean;
  path?: string;
  source?: TerminalShellDetectionSource;
  version?: string;
  diagnosticCode?: TerminalShellDiagnosticCode;
  diagnostic?: string;
}
export type TerminalShellValidationErrorCode =
  | "empty"
  | "not_absolute"
  | "not_found"
  | "not_executable"
  | "windows_requires_exe";
export interface TerminalShellValidationResult {
  valid: boolean;
  path?: string;
  error?: string;
  errorCode?: TerminalShellValidationErrorCode;
}
export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export type ThemeOption = "light" | "dark" | "system";
/** UI language. "system" follows the OS locale (zh-* → Chinese, otherwise English). */
export type LanguageOption = "system" | "en" | "zh";
export type MacBackgroundEffect = "liquid-glass" | "vibrancy" | "off";
export type CodexBinarySource = "builtin" | "auto" | "managed" | "custom";
export type ClaudeBinarySource = "builtin" | "auto" | "managed" | "custom";
/** Where the auto-updater fetches releases from. "github" = official source, "mirror" = self-hosted domestic mirror. */
export type UpdateSource = "github" | "mirror";
/** Which upstream source a Claude, Codex, or official Pi ACP session should use. */
export type CliConfigSource = "default" | "local" | "gateway";
/** Explicit local account choice. "unset" means onboarding has not chosen yet. */
export type AccountMode = "unset" | "guest";

// ── Notification settings ──

export type NotificationTrigger = "always" | "unfocused" | "never";

export interface NotificationEventSettings {
  osNotification: NotificationTrigger;
  sound: NotificationTrigger;
}

export interface NotificationSettings {
  exitPlanMode: NotificationEventSettings;
  permissions: NotificationEventSettings;
  askUserQuestion: NotificationEventSettings;
  sessionComplete: NotificationEventSettings;
}

// ── Account balance alert settings ──

export interface AccountBalanceAlertSettings {
  /** Whether PccAgent should monitor the connected DPCC account balance. */
  enabled: boolean;
  /** Alert when the authoritative remaining account balance is at or below this USD amount. */
  thresholdUsd: number;
}

export const DEFAULT_ACCOUNT_BALANCE_ALERT_SETTINGS: AccountBalanceAlertSettings = {
  enabled: true,
  thresholdUsd: 5,
};

// ── Custom gateway settings ──

export interface GatewayModelMapping {
  /** User-facing name shown in gateway pickers. */
  displayName: string;
  /** Upstream model id sent to the gateway. */
  modelId: string;
}

/** Third-party gateway config for the Claude engine (ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN). */
export interface ClaudeGatewaySettings {
  /** Engine settings toggle for this saved gateway; routing is selected by the Claude config source. */
  enabled: boolean;
  /** Gateway endpoint → ANTHROPIC_BASE_URL */
  baseUrl: string;
  /** Bearer token / API key → ANTHROPIC_AUTH_TOKEN */
  authToken: string;
  /** Custom model id used as the session default when the Claude config source is "gateway" (empty = upstream default). */
  model: string;
  /** Editable display-name → upstream-model mappings for gateway model pickers. */
  modelMappings: GatewayModelMapping[];
}

/** Shared config shape for OpenAI-compatible model providers. */
export interface OpenAiCompatibleGatewaySettings {
  /** Engine settings toggle for this saved provider. */
  enabled: boolean;
  /** Human-readable provider display name */
  name: string;
  /** OpenAI-compatible provider endpoint. */
  baseUrl: string;
  /** API key injected into the selected engine process. */
  apiKey: string;
  /** Custom model id used as the session default. */
  model: string;
  /** Editable display-name → upstream-model mappings for gateway model pickers. */
  modelMappings: GatewayModelMapping[];
}

/** Third-party gateway config for the Codex engine (model_providers override). */
export type CodexGatewaySettings = OpenAiCompatibleGatewaySettings;

/** Third-party OpenAI-compatible gateway config used only by the official Pi ACP agent. */
export type PiGatewaySettings = OpenAiCompatibleGatewaySettings;

/**
 * DPCC official default upstream (origin-api.dpccgaming.xyz). Applied when Current
 * Config source is "default". Credentials come from the
 * DPCC API account entry (Settings → Account) and the welcome wizard. Unlike the
 * gateway settings there is no `enabled` flag — this is the default upstream,
 * gated only by whether a token is present.
 */
export interface DpccUpstreamSettings {
  /** Host root (empty → DEFAULT_NEWAPI_BASE_URL). Claude uses as-is; Codex appends /v1. */
  baseUrl: string;
  /** @deprecated Legacy migration input only. Renderer IPC always returns an empty string. */
  claudeToken: string;
  /** @deprecated Legacy migration input only. Renderer IPC always returns an empty string. */
  codexToken: string;
  /** Optional Claude default model id (empty = keep the picker) */
  claudeModel: string;
  /** Optional Codex default model id (empty = keep the picker) */
  codexModel: string;
  /** Optional fully-qualified Pi model (`provider/model`) for the DPCC upstream. */
  piModel?: string;
}

// ── Main AppSettings interface ──

/** Main-process app settings (persisted to JSON file in data dir). */
export interface AppSettings {
  /** Include pre-release versions when checking for updates */
  allowPrereleaseUpdates: boolean;
  /**
   * Which feed the auto-updater pulls from. "github" is the official CI-published
   * source; "mirror" points at the self-hosted domestic mirror (URL is a build-time
   * constant in updater.ts). Default "github".
   */
  updateSource: UpdateSource;
  /** Number of recent chats to show per project in the sidebar (default: 10) */
  defaultChatLimit: number;
  /** Preferred code editor for "Open in Editor" actions (default: "auto") */
  preferredEditor: PreferredEditor;
  /** Voice dictation mode: "native" uses OS dictation, "whisper" uses local AI model (default: "native") */
  voiceDictation: VoiceDictationMode;
  /** Shell used for newly created integrated terminals */
  terminalShell: TerminalShell;
  /** Absolute executable path used when terminalShell is "custom" */
  terminalCustomShellPath: string;
  /** Last non-maximized main-window bounds */
  windowBounds: WindowBounds | null;
  /** Whether the main window was maximized when its state was last saved */
  windowMaximized: boolean;
  /** Whether the main window should stay above other application windows */
  alwaysOnTop: boolean;
  /** Per-event notification and sound configuration */
  notifications: NotificationSettings;
  /** Low-balance monitoring for the connected DPCC account */
  accountBalanceAlert: AccountBalanceAlertSettings;
  /** Custom client name sent to Codex servers during handshake (default: "PccAgent") */
  codexClientName: string;
  /** Which Codex binary source to use */
  codexBinarySource: CodexBinarySource;
  /** Absolute path used when codexBinarySource is custom */
  codexCustomBinaryPath: string;
  /** Which Claude binary source to use */
  claudeBinarySource: ClaudeBinarySource;
  /** Absolute path used when claudeBinarySource is custom */
  claudeCustomBinaryPath: string;
  /** One-time marker that legacy binary source defaults were normalized to built-in */
  binarySourceDefaultsMigrated: boolean;
  /** Show developer-only "Dev Fill" button in chat title bar (local dev builds only) */
  showDevFillInChatTitleBar: boolean;
  /** Show the Jira board UI in the sidebar and main panel (developer preview) */
  showJiraBoard: boolean;
  /** Preferred native macOS background material when window transparency is enabled */
  macBackgroundEffect: MacBackgroundEffect;
  /** Saved third-party gateway config for the Claude engine */
  claudeGateway: ClaudeGatewaySettings;
  /** Saved third-party gateway config for the Codex engine */
  codexGateway: CodexGatewaySettings;
  /** Saved third-party gateway config for the official Pi ACP agent */
  piGateway: PiGatewaySettings;
  /** Legacy shared upstream source. Kept for migration/backward compatibility. */
  cliConfigSource: CliConfigSource;
  /** Selected upstream source for built-in Claude Code sessions. */
  claudeCliConfigSource: CliConfigSource;
  /** Selected upstream source for built-in Codex sessions. */
  codexCliConfigSource: CliConfigSource;
  /** Selected upstream source for the official Pi ACP agent. */
  piCliConfigSource: CliConfigSource;
  /** Non-sensitive DPCC account choice used to distinguish Guest from dismissal. */
  accountMode: AccountMode;
  /**
   * DPCC official default upstream metadata. Credentials are stored separately
   * by the Electron main process in strict OS-backed storage.
   */
  dpccUpstream: DpccUpstreamSettings;
  /** Saved multi-profile PCC Remote (SSH ACP bridge) settings. */
  pccRemote: PccRemoteSettings;
  /**
   * @deprecated Legacy migration input only. Renderer IPC always returns an
   * empty string and cannot write this field.
   */
  accountAccessToken: string;
  /**
   * @deprecated Legacy migration input only.
   */
  accountUserId: string;
}
