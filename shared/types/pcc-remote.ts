/** Shared PCC Remote (SSH ACP bridge) types — pure TypeScript, zero runtime imports. */

export const PCC_REMOTE_AGENT_PREFIX = "pcc-remote:" as const;
export const PCC_REMOTE_LEGACY_AGENT_ID = "pcc-remote" as const;
export const PCC_REMOTE_DEFAULT_TIMEOUT_MS = 30_000 as const;
export const PCC_REMOTE_MIN_TIMEOUT_MS = 10_000 as const;
export const PCC_REMOTE_MAX_TIMEOUT_MS = 120_000 as const;

export function isPccRemoteAgentId(agentId: string | undefined | null): boolean {
  if (!agentId) return false;
  return agentId === PCC_REMOTE_LEGACY_AGENT_ID || agentId.startsWith(PCC_REMOTE_AGENT_PREFIX);
}

export function toPccRemoteAgentId(profileId: string): string {
  const normalized = profileId.trim();
  return `${PCC_REMOTE_AGENT_PREFIX}${normalized}`;
}

export function extractPccRemoteProfileId(agentId: string | undefined | null): string | null {
  if (!agentId) return null;
  if (agentId.startsWith(PCC_REMOTE_AGENT_PREFIX)) {
    const id = agentId.slice(PCC_REMOTE_AGENT_PREFIX.length).trim();
    return id || null;
  }
  return null;
}

/**
 * Returns true when a remote host's configured ANTHROPIC_BASE_URL hostname
 * points at the official DPCC API gateway rather than Anthropic or a third-party proxy.
 */
export function isDpccOfficialGatewayHost(host: string | undefined | null): boolean {
  const normalized = host?.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === "origin-api.dpccgaming.xyz"
    || normalized === "api.dpccgaming.xyz"
    || normalized.endsWith(".dpccgaming.xyz")
  );
}

export type PccRemoteClaudeTierKind =
  | "ultra"
  | "max"
  | "pro"
  | "team"
  | "enterprise"
  | "free"
  | "other";

export interface PccRemoteClaudeSubscriptionBadge {
  kind: PccRemoteClaudeTierKind;
  label: string;
}

/**
 * Normalize official Claude subscription tier from remote `rateLimitTier` (preferred,
 * distinguishes Max 5x vs Ultra / Max 20x) and `subscriptionType` fallback.
 */
export function resolveClaudeSubscriptionBadge(
  subscriptionType: string | null | undefined,
  rateLimitTier: string | null | undefined,
): PccRemoteClaudeSubscriptionBadge | null {
  const tier = rateLimitTier?.trim().toLowerCase() ?? "";
  const sub = subscriptionType?.trim().toLowerCase() ?? "";

  if (tier.includes("ultra") || tier.includes("max_20x") || sub === "ultra") {
    return { kind: "ultra", label: "Ultra" };
  }
  if (tier.includes("max_5x") || tier.includes("max") || sub === "max") {
    return { kind: "max", label: "Max" };
  }
  if (sub === "enterprise" || tier.includes("enterprise")) {
    return { kind: "enterprise", label: "Enterprise" };
  }
  if (sub === "team" || tier.includes("team")) {
    return { kind: "team", label: "Team" };
  }
  if (sub === "pro" || tier.includes("pro")) {
    return { kind: "pro", label: "Pro" };
  }
  if (sub === "free" || tier === "default_claude_ai") {
    return { kind: "free", label: "Free" };
  }
  const raw = subscriptionType?.trim();
  if (!raw) return null;
  return {
    kind: "other",
    label: raw.charAt(0).toUpperCase() + raw.slice(1),
  };
}

export interface PccRemoteProfile {
  /** Stable profile slug (a-z, 0-9, -, _). Maps to agentId `pcc-remote:<id>`. */
  id: string;
  /** Display name shown in ACP Agents and session switcher (e.g. "PCC Remote"). */
  name: string;
  /** Whether this remote host profile is active in agents.json. */
  enabled: boolean;
  /** SSH destination (alias from ~/.ssh/config or user@host). Empty falls back to env/file. */
  host: string;
  /** Optional custom ssh invocation passed as CC_REMOTE_SSH (e.g. "ssh -p 2222"). */
  sshCommand: string;
  /** Startup timeout in ms for SSH initialize and session/new (10000..120000). */
  startupTimeoutMs: number;
}

export interface PccRemoteSettings {
  /** Optional custom path to the cc-remote binary. Empty uses bundled/auto resolution. */
  binaryPath: string;
  /** Saved remote host profiles. Each enabled profile syncs to agents.json as `pcc-remote:<id>`. */
  profiles: PccRemoteProfile[];
}

export type PccRemoteBinarySource =
  | "custom"
  | "bundled"
  | "workspace"
  | "user-bin"
  | "path"
  | "missing";

export interface PccRemoteResolvedBinary {
  available: boolean;
  source: PccRemoteBinarySource;
  resolvedPath: string | null;
  version: string | null;
}

export interface PccRemoteStatus {
  settings: PccRemoteSettings;
  binary: PccRemoteResolvedBinary;
  /** Default host from $CC_REMOTE_HOST or ~/.config/cc-remote/host when a profile leaves host empty. */
  fallbackHost: string | null;
  fallbackHostSource: "env" | "file" | "none";
  /** Agent IDs currently registered in agents.json for PCC Remote profiles. */
  registeredAgentIds: string[];
  /** Whether the local DPCC account has a Claude credential available for one-click remote provisioning (token never leaves main). */
  dpccProvisionAvailable: boolean;
  /** Non-secret DPCC upstream URL displayed in the provisioning wizard when available. */
  dpccProvisionBaseUrl: string | null;
}

export interface PccRemoteDoctorRequest {
  binaryPath?: string;
  host: string;
  sshCommand: string;
  startupTimeoutMs?: number;
}

export type PccRemoteDoctorErrorCode =
  | "binary_missing"
  | "host_missing"
  | "ssh_failed"
  | "remote_claude_missing"
  | "remote_claude_outdated"
  | "timeout"
  | "unknown";

export interface PccRemoteDoctorResult {
  ok: boolean;
  host: string | null;
  binaryPath: string | null;
  ccRemoteVersion: string | null;
  remoteClaudeVersion: string | null;
  output: string;
  errorCode?: PccRemoteDoctorErrorCode;
  durationMs: number;
}

export type PccRemoteProvisionUpstreamMode = "keep" | "dpcc" | "custom";

export type PccRemoteProvisionStep = "ssh" | "install" | "configure" | "verify";

export interface PccRemoteProvisionRequest {
  runId: string;
  binaryPath?: string;
  host: string;
  sshCommand: string;
  /** Optional ephemeral one-time SSH password used ONLY to install local pubkey (never persisted). */
  sshPassword?: string;
  upstreamMode: PccRemoteProvisionUpstreamMode;
  customBaseUrl?: string;
  customAuthToken?: string;
  customModel?: string;
  startupTimeoutMs?: number;
}

export interface PccRemoteProvisionProgressEvent {
  runId: string;
  step: PccRemoteProvisionStep;
  status: "running" | "done" | "error";
  message?: string;
  chunk?: string;
}

export type PccRemoteProvisionErrorCode =
  | PccRemoteDoctorErrorCode
  | "dpcc_unauthenticated"
  | "ssh_password_invalid"
  | "pubkey_setup_failed"
  | "install_failed"
  | "configure_failed"
  | "windows_wsl_required"
  | "windows_wsl_distro_missing"
  | "windows_wsl_cancelled"
  | "windows_wsl_switch_failed"
  | "windows_wsl_admin_required";

export interface PccRemoteProvisionResult {
  ok: boolean;
  host: string | null;
  remoteClaudeVersion: string | null;
  upstreamConfigured: PccRemoteProvisionUpstreamMode;
  output: string;
  /** Copyable elevated PowerShell command when a Windows remote host needs WSL enabled/configured. */
  wslSetupCommand?: string;
  errorCode?: PccRemoteProvisionErrorCode;
  durationMs: number;
}

export interface SshConfigHostSuggestion {
  alias: string;
  hostName?: string;
  user?: string;
  port?: string;
}

export const DEFAULT_PCC_REMOTE_SETTINGS: PccRemoteSettings = {
  binaryPath: "",
  profiles: [],
};
export interface PccRemotePerformanceSnapshot {
  sampledAt: number;
  platform: "Linux" | "Darwin";
  architecture: string;
  processor: string;
  logicalCores: number;
  cpuPercent: number;
  memory: { usedBytes: number; totalBytes: number };
  storage: { usedBytes: number; totalBytes: number };
  processes: { pid: number; name: string; cpuPercent: number; memoryBytes: number }[];
}

export type PccRemotePerformanceResult =
  | { ok: true; snapshot: PccRemotePerformanceSnapshot }
  | { ok: false; error: "profile_unavailable" | "ssh_failed" | "unsupported_platform" | "invalid_sample" };

export interface PccRemoteClaudeQuotaWindow {
  /** Utilization percentage (0..100). */
  utilization: number;
  /** ISO 8601 UTC reset timestamp, or null when omitted by upstream. */
  resetsAt: string | null;
}

export interface PccRemoteClaudeExtraUsage {
  isEnabled: boolean;
  utilization: number | null;
  usedCredits: number | null;
  monthlyLimit: number | null;
}

export interface PccRemoteClaudeQuota {
  fiveHour: PccRemoteClaudeQuotaWindow | null;
  sevenDay: PccRemoteClaudeQuotaWindow | null;
  sevenDaySonnet: PccRemoteClaudeQuotaWindow | null;
  sevenDayOpus: PccRemoteClaudeQuotaWindow | null;
  extraUsage: PccRemoteClaudeExtraUsage | null;
}

export type PccRemoteClaudeQuotaStatus =
  | "ok"
  | "custom_gateway"
  | "not_oauth"
  | "missing_credentials"
  | "token_expired"
  | "rate_limited"
  | "request_failed";

export interface PccRemoteClaudeDailyUsage {
  date: string;
  tokens: number;
  count: number;
}

export interface PccRemoteClaudeActivity {
  totalTokens: number;
  peakDayTokens: number;
  currentStreak: number;
  days: PccRemoteClaudeDailyUsage[];
}

export interface PccRemoteClaudeAccountSnapshot {
  sampledAt: number;
  loggedIn: boolean;
  authMethod: string | null;
  apiProvider: string | null;
  email: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  /** Fine-grained OAuth rate-limit tier from remote credentials/profile (e.g. default_claude_max_20x). */
  rateLimitTier: string | null;
  /** Non-secret hostname of a custom ANTHROPIC_BASE_URL when configured on the remote host. */
  customGatewayHost: string | null;
  quotaStatus: PccRemoteClaudeQuotaStatus;
  quota: PccRemoteClaudeQuota | null;
  /** Daily token activity aggregated strictly on the remote host from ~/.claude/projects/*.jsonl. */
  activity: PccRemoteClaudeActivity | null;
}

export interface PccRemoteClaudeAccountRequestOptions {
  forceRefresh?: boolean;
}

export type PccRemoteClaudeAccountResult =
  | { ok: true; snapshot: PccRemoteClaudeAccountSnapshot }
  | { ok: false; error: "profile_unavailable" | "ssh_failed" | "claude_missing" | "invalid_sample" };

// ── PCC Remote Visual Desktop (Windows RDP via IronRDP WASM + Linux VNC/Xvfb via noVNC) ──

export type PccRemoteDesktopOs = "linux" | "windows" | "darwin" | "unknown";

export type PccRemoteDesktopProtocol = "vnc" | "rdp";

export type PccRemoteDesktopLinuxMode = "auto" | "existing-vnc" | "xvfb";

export type PccRemoteDesktopLinuxPackageManager =
  | "apt"
  | "dnf"
  | "yum"
  | "pacman"
  | "apk"
  | "zypper";

export interface PccRemoteDesktopLinuxProbe {
  hasXvfb: boolean;
  hasXauth: boolean;
  hasX11vnc: boolean;
  hasTigerVnc: boolean;
  existingVncPorts: number[];
  existingDisplays: string[];
  vncDisplays: Record<number, string>;
  windowManagers: string[];
  canAutoInstall: boolean;
  packageManager: PccRemoteDesktopLinuxPackageManager | null;
}

export interface PccRemoteDesktopWindowsProbe {
  rdpEnabled: boolean;
  rdpPort: number;
  termServiceRunning: boolean;
  nlaEnabled: boolean;
  defaultUsername: string | null;
  /** Target host for SSH `-L` inside remote host (`127.0.0.1` or WSL2 Windows gateway IP). */
  rdpTargetHost?: string;
}

export interface PccRemoteDesktopProbeSnapshot {
  os: PccRemoteDesktopOs;
  /** True when SSH lands inside WSL on a Windows host (PCC Remote runs in WSL, desktop uses Windows RDP). */
  isWsl?: boolean;
  hostname: string | null;
  recommendedProtocol: PccRemoteDesktopProtocol | null;
  linux?: PccRemoteDesktopLinuxProbe;
  windows?: PccRemoteDesktopWindowsProbe;
}

export type PccRemoteDesktopProbeResult =
  | { ok: true; probe: PccRemoteDesktopProbeSnapshot }
  | { ok: false; error: "profile_unavailable" | "ssh_failed" | "unsupported_os" | "timeout"; message?: string };

export interface PccRemoteDesktopStartRequest {
  profileId: string;
  protocol?: "auto" | PccRemoteDesktopProtocol;
  linuxMode?: PccRemoteDesktopLinuxMode;
  vncPort?: number;
  rdpPort?: number;
  width?: number;
  height?: number;
}

export interface PccRemoteDesktopSession {
  sessionId: string;
  profileId: string;
  os: PccRemoteDesktopOs;
  protocol: PccRemoteDesktopProtocol;
  mode: "existing-vnc" | "xvfb" | "rdp";
  /** Loopback-only WebSocket URL (`ws://127.0.0.1:<port>?token=...`) managed by Electron main. */
  wsUrl: string;
  /** Short-lived random proxy auth token validated by the loopback bridge (never persisted). */
  proxyToken: string;
  /** Ephemeral one-time VNC password for managed Xvfb+x11vnc sessions (never persisted). */
  vncPassword?: string;
  /** Target destination string passed to IronRDP (`127.0.0.1:<port>`). */
  rdpDestination?: string;
  /** Non-secret default Windows username discovered during probe. */
  rdpDefaultUsername?: string | null;
  /** Verified X11 display for the selected listener or the managed Xvfb session. */
  remoteDisplay?: string | null;
  /** Remote path only. The authentication cookie never leaves the host. */
  xauthorityPath?: string;
  remotePort: number;
  width: number;
  height: number;
}

export type PccRemoteDesktopStartErrorCode =
  | "profile_unavailable"
  | "ssh_failed"
  | "unsupported_os"
  | "vnc_dependencies_missing"
  | "rdp_disabled"
  | "tunnel_failed"
  | "timeout";

export type PccRemoteDesktopStartResult =
  | { ok: true; session: PccRemoteDesktopSession }
  | {
      ok: false;
      error: PccRemoteDesktopStartErrorCode;
      message?: string;
      missingPackages?: string[];
    };

export interface PccRemoteDesktopProvisionRequest {
  runId: string;
  profileId: string;
}

export type PccRemoteDesktopProvisionStep = "detect" | "install" | "verify";

export interface PccRemoteDesktopProvisionProgressEvent {
  runId: string;
  step: PccRemoteDesktopProvisionStep;
  status: "running" | "done" | "error";
  message?: string;
  chunk?: string;
}

export type PccRemoteDesktopProvisionErrorCode =
  | "profile_unavailable"
  | "ssh_failed"
  | "unsupported_os"
  | "no_package_manager"
  | "sudo_required"
  | "install_failed"
  | "timeout";

export interface PccRemoteDesktopProvisionResult {
  ok: boolean;
  output: string;
  manualCommand?: string;
  errorCode?: PccRemoteDesktopProvisionErrorCode;
}

export interface PccRemoteDesktopStatusEvent {
  sessionId: string;
  profileId: string;
  state: "starting" | "ready" | "closed" | "error";
  message?: string;
}

export type PccRemoteDesktopAppPreset = "terminal" | "browser" | "custom";

export interface PccRemoteDesktopLaunchAppRequest {
  sessionId: string;
  preset: PccRemoteDesktopAppPreset;
  /** Custom shell command or browser URL depending on preset. */
  command?: string;
}

export type PccRemoteDesktopLaunchAppResult =
  | { ok: true; launched: string }
  | {
      ok: false;
      error: "session_not_found" | "unsupported_mode" | "app_not_found" | "ssh_failed" | "invalid_command";
      message?: string;
    };

export interface PccRemoteDesktopOpenNativeRdpRequest {
  profileId: string;
  sessionId?: string;
  username?: string;
}

export type PccRemoteDesktopOpenNativeRdpResult =
  | { ok: true; address: string; sessionId: string }
  | {
      ok: false;
      error: "profile_unavailable" | "rdp_disabled" | "tunnel_failed" | "native_client_missing" | "ssh_failed";
      address?: string;
      message?: string;
    };
