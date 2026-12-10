import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { app } from "electron";
import { PCC_REMOTE_ICON, type InstalledAgent } from "@shared/types/registry";
import {
  DEFAULT_PCC_REMOTE_SETTINGS,
  PCC_REMOTE_DEFAULT_TIMEOUT_MS,
  extractPccRemoteProfileId,
  isPccRemoteAgentId,
  toPccRemoteAgentId,
  type PccRemoteBinarySource,
  type PccRemoteDoctorErrorCode,
  type PccRemoteDoctorRequest,
  type PccRemoteDoctorResult,
  type PccRemoteProfile,
  type PccRemoteResolvedBinary,
  type PccRemoteSettings,
  type PccRemoteStatus,
  type SshConfigHostSuggestion,
} from "@shared/types/pcc-remote";
import {
  PccRemoteDoctorRequestSchema,
  PccRemoteSettingsSchema,
} from "@shared/contracts/pcc-remote-schema";
import { getAppSetting, getAppSettings, setAppSettings } from "./app-settings";
import { credentialTokenForEngine, loadAccountCredential } from "./account-credential-store";
import { DEFAULT_NEWAPI_BASE_URL } from "@shared/types/account";
import { deleteAgent, getAgent, listAgents, saveAgent } from "./agent-registry";
import { log } from "./logger";

const execFileAsync = promisify(execFile);

const BINARY_FILENAME = process.platform === "win32" ? "cc-remote.exe" : "cc-remote";
const VERSION_PROBE_TIMEOUT_MS = 5_000;
const DOCTOR_DEFAULT_TIMEOUT_MS = 30_000;
const MAX_DOCTOR_OUTPUT_LENGTH = 4_000;

interface ProbeCacheEntry {
  mtimeMs: number;
  version: string | null;
}

const versionCache = new Map<string, ProbeCacheEntry>();

function expandHome(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function pccRemoteTargetDirName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return `${platform}-${arch}`;
}

export function bundledPccRemoteBinaryPath(options?: {
  resourcesPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}): string {
  const resourcesPath = options?.resourcesPath ?? process.resourcesPath ?? "";
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const exe = platform === "win32" ? "cc-remote.exe" : "cc-remote";
  return path.join(resourcesPath, "pcc-remote", pccRemoteTargetDirName(platform, arch), exe);
}

function repoRootForDev(): string {
  // In dev, electron/dist/main.js -> repo root is two levels up from __dirname.
  return path.resolve(__dirname, "../..");
}

async function resolveBinaryFromPath(): Promise<string | null> {
  try {
    const whichCmd = process.platform === "win32" ? "where" : "which";
    const { stdout } = await execFileAsync(whichCmd, ["cc-remote"], {
      timeout: VERSION_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const first = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return first && isExecutableFile(first) ? first : null;
  } catch {
    return null;
  }
}

async function probeBinaryVersion(binaryPath: string): Promise<string | null> {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(binaryPath).mtimeMs;
  } catch {
    return null;
  }
  const cached = versionCache.get(binaryPath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.version;

  try {
    const { stdout } = await execFileAsync(binaryPath, ["--version"], {
      timeout: VERSION_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const firstLine = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
    versionCache.set(binaryPath, { mtimeMs, version: firstLine });
    return firstLine;
  } catch {
    versionCache.set(binaryPath, { mtimeMs, version: null });
    return null;
  }
}

export async function resolvePccRemoteBinary(
  configuredPath?: string,
  options?: {
    isPackaged?: boolean;
    resourcesPath?: string;
    repoRoot?: string;
    homeDir?: string;
    skipVersionProbe?: boolean;
  },
): Promise<PccRemoteResolvedBinary> {
  const isPackaged = options?.isPackaged ?? app?.isPackaged ?? false;
  const repoRoot = options?.repoRoot ?? repoRootForDev();
  const homeDir = options?.homeDir ?? os.homedir();
  const targetDir = pccRemoteTargetDirName();

  const candidates: Array<{ source: PccRemoteBinarySource; candidatePath: string }> = [];

  const explicit = configuredPath?.trim();
  if (explicit) {
    candidates.push({ source: "custom", candidatePath: expandHome(explicit) });
  } else {
    if (isPackaged) {
      candidates.push({
        source: "bundled",
        candidatePath: bundledPccRemoteBinaryPath({ resourcesPath: options?.resourcesPath }),
      });
    } else {
      candidates.push({
        source: "bundled",
        candidatePath: path.join(repoRoot, "build", "pcc-remote", targetDir, BINARY_FILENAME),
      });
      candidates.push({
        source: "workspace",
        candidatePath: path.join(repoRoot, "vendor", "cc-remote", "dist", BINARY_FILENAME),
      });
    }
    candidates.push({
      source: "user-bin",
      candidatePath: path.join(homeDir, ".bun", "bin", BINARY_FILENAME),
    });
    candidates.push({
      source: "user-bin",
      candidatePath: path.join(homeDir, ".local", "bin", BINARY_FILENAME),
    });
  }

  for (const { source, candidatePath } of candidates) {
    if (isExecutableFile(candidatePath)) {
      const version = options?.skipVersionProbe ? null : await probeBinaryVersion(candidatePath);
      return { available: true, source, resolvedPath: candidatePath, version };
    }
  }

  if (!explicit) {
    const fromPath = await resolveBinaryFromPath();
    if (fromPath) {
      const version = options?.skipVersionProbe ? null : await probeBinaryVersion(fromPath);
      return { available: true, source: "path", resolvedPath: fromPath, version };
    }
  }

  return {
    available: false,
    source: "missing",
    resolvedPath: null,
    version: null,
  };
}

export function resolveFallbackHost(options?: {
  envHost?: string;
  hostFilePath?: string;
}): { host: string | null; source: "env" | "file" | "none" } {
  const envHost = (options?.envHost ?? process.env.CC_REMOTE_HOST ?? "").trim();
  if (envHost) return { host: envHost, source: "env" };

  const hostFile = options?.hostFilePath ?? path.join(os.homedir(), ".config", "cc-remote", "host");
  try {
    const fromFile = fs.readFileSync(hostFile, "utf8").trim();
    if (fromFile) return { host: fromFile, source: "file" };
  } catch {
    /* optional ~/.config/cc-remote/host file absent */
  }
  return { host: null, source: "none" };
}

/** Pure parser for ~/.ssh/config extracting concrete non-wildcard Host aliases. */
export function parseSshConfigHosts(rawConfig: string): SshConfigHostSuggestion[] {
  const suggestions = new Map<string, SshConfigHostSuggestion>();
  let currentAliases: string[] = [];

  for (const rawLine of rawConfig.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, "").trim();
    if (!stripped) continue;

    const match = stripped.match(/^([A-Za-z]+)(?:\s+|\s*=\s*)(.+)$/);
    if (!match) continue;
    const directive = match[1].toLowerCase();
    const value = match[2].trim();

    if (directive === "host") {
      currentAliases = value
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0 && !/[*?!]/.test(token) && !token.startsWith("-"));
      for (const alias of currentAliases) {
        if (!suggestions.has(alias)) {
          suggestions.set(alias, { alias });
        }
      }
      continue;
    }

    if (directive === "match") {
      currentAliases = [];
      continue;
    }

    if (currentAliases.length === 0) continue;

    for (const alias of currentAliases) {
      const target = suggestions.get(alias);
      if (!target) continue;
      if (directive === "hostname" && !target.hostName) target.hostName = value;
      else if (directive === "user" && !target.user) target.user = value;
      else if (directive === "port" && !target.port) target.port = value;
    }
  }

  return Array.from(suggestions.values());
}

function expandSshIncludePattern(pattern: string, baseDir: string): string[] {
  const expanded = expandHome(pattern.replace(/^["']|["']$/g, ""));
  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
  if (!/[*?]/.test(resolved)) {
    return fs.existsSync(resolved) ? [resolved] : [];
  }
  const dir = path.dirname(resolved);
  const filePattern = path.basename(resolved);
  if (/[*?]/.test(dir)) return [];
  try {
    const escaped = filePattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    const matcher = new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
    return fs
      .readdirSync(dir)
      .filter((name) => matcher.test(name))
      .sort()
      .map((name) => path.join(dir, name))
      .filter((fullPath) => {
        try {
          return fs.statSync(fullPath).isFile();
        } catch {
          /* ignore unreadable include entry */
          return false;
        }
      });
  } catch {
    /* optional include directory may not exist */
    return [];
  }
}

function collectSshConfigHosts(
  filePath: string,
  baseDir: string,
  suggestions: Map<string, SshConfigHostSuggestion>,
  visited: Set<string>,
  depth: number,
): void {
  if (depth > 3) return;
  const canonical = path.resolve(filePath);
  if (visited.has(canonical)) return;
  visited.add(canonical);

  let rawConfig: string;
  try {
    rawConfig = fs.readFileSync(canonical, "utf8");
  } catch {
    /* optional ~/.ssh/config or included file may not exist */
    return;
  }

  let currentAliases: string[] = [];
  for (const rawLine of rawConfig.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, "").trim();
    if (!stripped) continue;

    const match = stripped.match(/^([A-Za-z]+)(?:\s+|\s*=\s*)(.+)$/);
    if (!match) continue;
    const directive = match[1].toLowerCase();
    const value = match[2].trim();

    if (directive === "include") {
      const patterns = value.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
      for (const pattern of patterns) {
        for (const included of expandSshIncludePattern(pattern, baseDir)) {
          collectSshConfigHosts(included, baseDir, suggestions, visited, depth + 1);
        }
      }
      continue;
    }

    if (directive === "host") {
      currentAliases = value
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0 && !/[*?!]/.test(token) && !token.startsWith("-"));
      for (const alias of currentAliases) {
        if (!suggestions.has(alias)) {
          suggestions.set(alias, { alias });
        }
      }
      continue;
    }

    if (directive === "match") {
      currentAliases = [];
      continue;
    }

    if (currentAliases.length === 0) continue;

    for (const alias of currentAliases) {
      const target = suggestions.get(alias);
      if (!target) continue;
      if (directive === "hostname" && !target.hostName) target.hostName = value;
      else if (directive === "user" && !target.user) target.user = value;
      else if (directive === "port" && !target.port) target.port = value;
    }
  }
}

export function listSshConfigHosts(sshConfigPath?: string): SshConfigHostSuggestion[] {
  const file = sshConfigPath ?? path.join(os.homedir(), ".ssh", "config");
  const baseDir = path.dirname(file);
  const suggestions = new Map<string, SshConfigHostSuggestion>();
  collectSshConfigHosts(file, baseDir, suggestions, new Set(), 0);
  return Array.from(suggestions.values());
}

export function readPccRemoteSettings(): PccRemoteSettings {
  const raw = getAppSettings().pccRemote;
  const parsed = PccRemoteSettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : { ...DEFAULT_PCC_REMOTE_SETTINGS, profiles: [] };
}

export function buildPccRemoteAgentDefinition(
  profile: PccRemoteProfile,
  resolvedBinaryPath: string,
  existing?: InstalledAgent,
): InstalledAgent {
  const agentId = toPccRemoteAgentId(profile.id);
  return {
    id: agentId,
    name: profile.name.trim() || "PCC Remote",
    engine: "acp",
    binary: resolvedBinaryPath,
    ...(profile.host.trim() ? { args: ["--host", profile.host.trim()] } : {}),
    ...(profile.sshCommand.trim() ? { env: { CC_REMOTE_SSH: profile.sshCommand.trim() } } : {}),
    icon: PCC_REMOTE_ICON,
    description: profile.host.trim()
      ? `PCC Remote (${profile.host.trim()})`
      : "PCC Remote (SSH)",
    ...(existing?.cachedConfigOptions?.length
      ? { cachedConfigOptions: existing.cachedConfigOptions }
      : {}),
    ...(existing?.cachedSlashCommands?.length
      ? { cachedSlashCommands: existing.cachedSlashCommands }
      : {}),
  };
}

export async function syncPccRemoteAgents(
  settingsInput?: PccRemoteSettings,
  options?: { binaryOverride?: PccRemoteResolvedBinary },
): Promise<{ binary: PccRemoteResolvedBinary; registeredAgentIds: string[] }> {
  const settings = settingsInput ?? readPccRemoteSettings();
  const binary = options?.binaryOverride ?? await resolvePccRemoteBinary(settings.binaryPath);
  const desiredIds = new Set<string>();

  for (const profile of settings.profiles) {
    if (!profile.enabled) continue;
    if (!binary.available || !binary.resolvedPath) continue;
    const agentId = toPccRemoteAgentId(profile.id);
    desiredIds.add(agentId);
    const existing = getAgent(agentId);
    saveAgent(buildPccRemoteAgentDefinition(profile, binary.resolvedPath, existing));
  }

  for (const agent of listAgents()) {
    if (agent.builtIn) continue;
    if (agent.id.startsWith("pcc-remote:") && !desiredIds.has(agent.id)) {
      deleteAgent(agent.id);
    }
  }

  return {
    binary,
    registeredAgentIds: Array.from(desiredIds).sort(),
  };
}

export interface DpccClaudeProvisionInfo {
  available: boolean;
  baseUrl: string | null;
  token: string;
  model: string;
}

/** Resolve local DPCC Claude credentials in main process only (token never sent to renderer). */
export function resolveDpccClaudeProvisionInfo(): DpccClaudeProvisionInfo {
  try {
    if (getAppSetting("accountMode") === "guest") {
      return { available: false, baseUrl: null, token: "", model: "" };
    }
    const credential = loadAccountCredential();
    const token = credentialTokenForEngine(credential, "claude").trim();
    const dpcc = getAppSetting("dpccUpstream");
    const configured = credential?.source === "desktop"
      ? DEFAULT_NEWAPI_BASE_URL
      : dpcc.baseUrl;
    const baseUrl = (configured || DEFAULT_NEWAPI_BASE_URL)
      .trim()
      .replace(/\/+$/, "")
      .replace(/\/v1$/, "");
    return {
      available: Boolean(token && baseUrl),
      baseUrl: baseUrl || null,
      token,
      model: dpcc.claudeModel?.trim() ?? "",
    };
  } catch {
    /* account store or settings unavailable in isolated test contexts */
    return { available: false, baseUrl: null, token: "", model: "" };
  }
}

export async function getPccRemoteStatus(): Promise<PccRemoteStatus> {
  const settings = readPccRemoteSettings();
  const binary = await resolvePccRemoteBinary(settings.binaryPath);
  const fallback = resolveFallbackHost();
  const dpcc = resolveDpccClaudeProvisionInfo();
  const registeredAgentIds = listAgents()
    .filter((agent) => !agent.builtIn && isPccRemoteAgentId(agent.id))
    .map((agent) => agent.id)
    .sort();

  return {
    settings,
    binary,
    fallbackHost: fallback.host,
    fallbackHostSource: fallback.source,
    registeredAgentIds,
    dpccProvisionAvailable: dpcc.available,
    dpccProvisionBaseUrl: dpcc.available ? dpcc.baseUrl : null,
  };
}

export async function savePccRemoteSettings(
  rawSettings: unknown,
): Promise<{ ok: true; status: PccRemoteStatus } | { ok: false; error: string }> {
  const parsed = PccRemoteSettingsSchema.safeParse(rawSettings);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: issue?.message ?? "Invalid PCC Remote configuration" };
  }

  setAppSettings({ pccRemote: parsed.data });
  const { binary, registeredAgentIds } = await syncPccRemoteAgents(parsed.data);
  const fallback = resolveFallbackHost();
  const dpcc = resolveDpccClaudeProvisionInfo();

  log("PCC_REMOTE", {
    action: "save",
    profiles: parsed.data.profiles.length,
    enabled: parsed.data.profiles.filter((p) => p.enabled).length,
    binarySource: binary.source,
  });

  return {
    ok: true,
    status: {
      settings: parsed.data,
      binary,
      fallbackHost: fallback.host,
      fallbackHostSource: fallback.source,
      registeredAgentIds,
      dpccProvisionAvailable: dpcc.available,
      dpccProvisionBaseUrl: dpcc.available ? dpcc.baseUrl : null,
    },
  };
}

export function resolvePccRemoteStartupTimeoutMs(agentId: string | undefined): number | undefined {
  if (!isPccRemoteAgentId(agentId)) return undefined;
  const settings = readPccRemoteSettings();
  const profileId = extractPccRemoteProfileId(agentId);
  const matched = profileId
    ? settings.profiles.find((p) => p.id === profileId)
    : settings.profiles[0];
  return matched?.startupTimeoutMs ?? PCC_REMOTE_DEFAULT_TIMEOUT_MS;
}

/**
 * Determine whether a PCC Remote SSH target connects as `root` (either explicitly via `root@host`
 * or via `User root` in `~/.ssh/config`).
 */
export function isPccRemoteRootHost(
  host: string | null | undefined,
  sshHosts?: SshConfigHostSuggestion[],
): boolean {
  const trimmed = host?.trim();
  if (!trimmed) return false;
  if (/^root@/i.test(trimmed)) return true;
  if (trimmed.includes("@")) return false;
  const resolvedHosts = sshHosts ?? listSshConfigHosts();
  const matched = resolvedHosts.find((entry) => entry.alias === trimmed);
  return matched?.user?.trim().toLowerCase() === "root";
}

/**
 * Build ACP session `_meta` options for PCC Remote launches.
 *
 * `claude-agent-acp` runs locally on the non-root client machine, so its own `ALLOW_BYPASS`
 * check sees a non-root UID and forwards `--dangerously-skip-permissions` to the remote host.
 * When the remote SSH target logs in as `root`, remote Claude Code rejects that flag for security
 * reasons (`--dangerously-skip-permissions cannot be used with root/sudo privileges`).
 * Passing `allowDangerouslySkipPermissions: false` via `_meta.claudeCode.options` cleanly opts
 * the session out of bypass mode while preserving full ACP permission approval (`canUseTool`).
 */
export function buildPccRemoteSessionMeta(
  agent: Pick<InstalledAgent, "id" | "args">,
  options?: { sshHosts?: SshConfigHostSuggestion[]; fallbackHost?: string | null },
): Record<string, unknown> | undefined {
  if (!isPccRemoteAgentId(agent.id)) return undefined;
  const args = agent.args ?? [];
  const hostFlagIdx = args.indexOf("--host");
  const argHost = hostFlagIdx !== -1 ? args[hostFlagIdx + 1]?.trim() : undefined;
  const effectiveHost = argHost || (options?.fallbackHost !== undefined ? options.fallbackHost : resolveFallbackHost().host);
  if (!isPccRemoteRootHost(effectiveHost, options?.sshHosts)) return undefined;
  return {
    claudeCode: {
      options: {
        allowDangerouslySkipPermissions: false,
      },
    },
  };
}

function redactDoctorOutput(raw: string): string {
  const cleaned = raw
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/((?:authorization|proxy-authorization)\s*[:=]\s*)(?:bearer|basic)\s+[^\s,;"]+/gi, "$1[REDACTED]")
    .replace(/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|secret)\s*[:=]\s*)[^\s,;&]+/gi, "$1[REDACTED]")
    .trim();
  return cleaned.length > MAX_DOCTOR_OUTPUT_LENGTH
    ? `${cleaned.slice(0, MAX_DOCTOR_OUTPUT_LENGTH - 1)}…`
    : cleaned;
}

export function parsePccRemoteDoctorOutput(
  output: string,
  failed: boolean,
  timedOut: boolean,
): {
  ccRemoteVersion: string | null;
  remoteClaudeVersion: string | null;
  errorCode?: PccRemoteDoctorErrorCode;
} {
  const ccRemoteMatch = output.match(/^cc-remote\s+([^\r\n]+)/m);
  const remoteClaudeMatch = output.match(/^remote claude:\s*([^\r\n]+)/m);
  const ccRemoteVersion = ccRemoteMatch?.[1]?.trim() ?? null;
  const remoteClaudeVersion = remoteClaudeMatch?.[1]?.trim() ?? null;

  if (!failed) {
    return { ccRemoteVersion, remoteClaudeVersion };
  }
  if (timedOut) {
    return { ccRemoteVersion, remoteClaudeVersion, errorCode: "timeout" };
  }
  if (/no host\./i.test(output)) {
    return { ccRemoteVersion, remoteClaudeVersion, errorCode: "host_missing" };
  }
  if (/older than\s+\d+\.\d+/i.test(output)) {
    return { ccRemoteVersion, remoteClaudeVersion, errorCode: "remote_claude_outdated" };
  }
  // Check explicit SSH transport/auth failures BEFORE `could not run claude on`,
  // because cc-remote prints `could not run claude on <host>` on any non-zero ssh exit.
  if (
    /(?:permission denied|could not resolve hostname|connection refused|connection timed out|operation timed out|host key verification failed|no route to host|network is unreachable|kex_exchange_identification|ssh:)/i.test(
      output,
    )
  ) {
    return { ccRemoteVersion, remoteClaudeVersion, errorCode: "ssh_failed" };
  }
  if (/could not run claude on|claude:.*not found/i.test(output)) {
    return { ccRemoteVersion, remoteClaudeVersion, errorCode: "remote_claude_missing" };
  }
  return { ccRemoteVersion, remoteClaudeVersion, errorCode: "unknown" };
}

/**
 * Build a non-interactive, non-multiplexing `CC_REMOTE_SSH` value for `cc-remote doctor`.
 *
 * Without this, `cc-remote` defaults to `ControlMaster=auto` + `ControlPersist=10m` with
 * `stderr: "inherit"`, causing the forked background OpenSSH master to hold the stderr pipe
 * open for 10 minutes (hanging Node child-process capture until timeout), and omits
 * `BatchMode=yes` (hanging on password or host-key prompts instead of failing fast).
 */
export function buildDoctorSshCommand(sshCommand: string): string {
  const tokens = sshCommand.trim().split(/\s+/).filter(Boolean);
  const bin = tokens[0] || "ssh";
  const isOpenSsh = /^ssh(\.exe)?$/i.test(bin.split(/[\\/]/).pop() ?? "");
  if (!isOpenSsh) {
    return tokens.join(" ");
  }
  return [
    ...tokens,
    ...(tokens.length === 0 ? ["ssh"] : []),
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ControlMaster=no",
  ].join(" ");
}

export async function runPccRemoteDoctor(
  rawRequest: unknown,
): Promise<PccRemoteDoctorResult> {
  const startedAt = Date.now();
  const parsed = PccRemoteDoctorRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    return {
      ok: false,
      host: null,
      binaryPath: null,
      ccRemoteVersion: null,
      remoteClaudeVersion: null,
      output: parsed.error.issues[0]?.message ?? "Invalid doctor parameters",
      errorCode: "unknown",
      durationMs: Date.now() - startedAt,
    };
  }

  const req: PccRemoteDoctorRequest = parsed.data;
  const configuredBinaryPath = req.binaryPath !== undefined
    ? req.binaryPath
    : readPccRemoteSettings().binaryPath;
  const binary = await resolvePccRemoteBinary(configuredBinaryPath);
  const fallback = resolveFallbackHost();
  const effectiveHost = req.host.trim() || fallback.host;

  if (!binary.available || !binary.resolvedPath) {
    return {
      ok: false,
      host: effectiveHost,
      binaryPath: null,
      ccRemoteVersion: null,
      remoteClaudeVersion: null,
      output: "PCC Remote binary not found. Stage the bundled binary or configure an executable path.",
      errorCode: "binary_missing",
      durationMs: Date.now() - startedAt,
    };
  }

  if (!effectiveHost) {
    return {
      ok: false,
      host: null,
      binaryPath: binary.resolvedPath,
      ccRemoteVersion: binary.version,
      remoteClaudeVersion: null,
      output: "No SSH host configured. Enter an SSH host alias (from ~/.ssh/config) or user@host.",
      errorCode: "host_missing",
      durationMs: Date.now() - startedAt,
    };
  }

  const args = req.host.trim() ? ["--host", req.host.trim(), "doctor"] : ["doctor"];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CC_REMOTE_SSH: buildDoctorSshCommand(req.sshCommand),
  };
  const timeoutMs = req.startupTimeoutMs ?? DOCTOR_DEFAULT_TIMEOUT_MS;

  return new Promise<PccRemoteDoctorResult>((resolve) => {
    const child = spawn(binary.resolvedPath!, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;

    const finalize = (failed: boolean, spawnErrMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();

      const combined = redactDoctorOutput(
        [stdout, stderr, spawnErrMsg].map((s) => (s ?? "").trim()).filter(Boolean).join("\n"),
      );
      const info = parsePccRemoteDoctorOutput(combined, failed, timedOut);
      const output = combined || (failed ? "PCC Remote doctor failed." : "ok");
      resolve({
        ok: !failed,
        host: effectiveHost,
        binaryPath: binary.resolvedPath,
        ccRemoteVersion: info.ccRemoteVersion ?? binary.version,
        remoteClaudeVersion: info.remoteClaudeVersion,
        output,
        ...(info.errorCode ? { errorCode: info.errorCode } : {}),
        durationMs: Date.now() - startedAt,
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      finalize(true);
    }, timeoutMs);

    child.stdout?.on("data", (buf: Buffer) => {
      stdout += buf.toString("utf8");
    });
    child.stderr?.on("data", (buf: Buffer) => {
      stderr += buf.toString("utf8");
    });

    child.on("error", (err) => {
      finalize(true, err.message);
    });

    child.on("close", (code) => {
      finalize(code !== 0);
    });

    // If a grandchild keeps stdout/stderr open after cc-remote exits, finalize after a brief drain.
    child.on("exit", (code) => {
      if (settled) return;
      exitDrainTimer = setTimeout(() => {
        finalize(code !== 0);
      }, 150);
    });
  });
}
