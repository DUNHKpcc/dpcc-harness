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
  | "configure_failed";

export interface PccRemoteProvisionResult {
  ok: boolean;
  host: string | null;
  remoteClaudeVersion: string | null;
  upstreamConfigured: PccRemoteProvisionUpstreamMode;
  output: string;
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
