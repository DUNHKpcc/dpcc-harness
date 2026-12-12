import { buildSanitizedSshEnv } from "./pcc-remote-ssh-env";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type {
  PccRemoteDoctorRequest,
  PccRemoteDoctorResult,
  PccRemoteProvisionErrorCode,
  PccRemoteProvisionProgressEvent,
  PccRemoteProvisionRequest,
  PccRemoteProvisionResult,
} from "@shared/types/pcc-remote";
import { PccRemoteProvisionRequestSchema } from "@shared/contracts/pcc-remote-schema";
import {
  resolveDpccClaudeProvisionInfo,
  resolveFallbackHost,
  runPccRemoteDoctor,
  type DpccClaudeProvisionInfo,
} from "./pcc-remote-config";
import { log } from "./logger";

const execFileAsync = promisify(execFile);

const MIN_REMOTE_CLAUDE_VERSION = "2.1.248";

const SSH_PROBE_TIMEOUT_MS = 25_000;
const SSH_BOOTSTRAP_TIMEOUT_MS = 35_000;
const SSH_INSTALL_TIMEOUT_MS = 240_000;
const SSH_CONFIGURE_TIMEOUT_MS = 25_000;
const MAX_OUTPUT_CHARS = 12_000;

export type { DpccClaudeProvisionInfo };

export interface SshExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

interface SshExecParams {
  sshCommand: string;
  host: string;
  remoteScript: string;
  stdin?: string;
  timeoutMs: number;
  onChunk?: (chunk: string) => void;
  verifyShell?: () => Promise<boolean>;
}

type SshExecFn = (params: SshExecParams) => Promise<SshExecResult>;

type SshPasswordExecFn = (params: {
  sshCommand: string;
  host: string;
  password: string;
  remoteScript: string;
  stdin?: string;
  timeoutMs: number;
  onChunk?: (chunk: string) => void;
}) => Promise<SshExecResult>;

export function parseClaudeSemver(raw: string): string | null {
  const match = raw.match(/\b(\d+\.\d+\.\d+)\b/);
  return match?.[1] ?? null;
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isClaudeVersionSupported(version: string | null): boolean {
  if (!version) return false;
  return compareSemver(version, MIN_REMOTE_CLAUDE_VERSION) >= 0;
}

/**
 * Redact ANSI sequences, credential headers/tokens, and any explicit secret values
 * before streaming output to the renderer or returning diagnostics.
 */
export function redactProvisionOutput(raw: string, secrets: string[] = []): string {
  let cleaned = raw
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/((?:authorization|proxy-authorization)\s*[:=]\s*)(?:bearer|basic)\s+[^\s,;"]+/gi, "$1[REDACTED]")
    .replace(/((?:api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|password|secret)\s*[:=]\s*)[^\s,;&"']+/gi, "$1[REDACTED]");

  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 6) {
      cleaned = cleaned.split(trimmed).join("[REDACTED]");
    }
  }

  return cleaned.length > MAX_OUTPUT_CHARS
    ? `${cleaned.slice(0, MAX_OUTPUT_CHARS - 1)}…`
    : cleaned;
}

/**
 * Build non-interactive `ssh` argv matching `cc-remote`'s `CC_REMOTE_SSH` semantics
 * (whitespace-separated command, never `shell: true`).
 */
export function buildSshSpawnSpec(
  sshCommand: string,
  host: string,
  remoteScript: string,
): { command: string; args: string[] } {
  const custom = sshCommand.trim().split(/\s+/).filter(Boolean);
  const command = custom[0] || "ssh";
  const baseFlags = custom.slice(1);
  const isOpenSsh = /^ssh(\.exe)?$/i.test(command.split(/[\\/]/).pop() ?? "");

  const nonInteractiveFlags = isOpenSsh
    ? [
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ControlMaster=no",
        "-T",
      ]
    : ["-T"];

  return {
    command,
    args: [...baseFlags, ...nonInteractiveFlags, host, remoteScript],
  };
}

/**
 * Build one-time password SSH argv for `SSH_ASKPASS_REQUIRE=force`.
 * Strips any `-i` / `BatchMode` / `PubkeyAuthentication` flags from custom `sshCommand`
 * so OpenSSH authenticates cleanly with the ephemeral password in a single prompt.
 */
export function buildSshPasswordSpawnSpec(
  sshCommand: string,
  host: string,
  remoteScript: string,
): { command: string; args: string[] } {
  const custom = sshCommand.trim().split(/\s+/).filter(Boolean);
  const command = custom[0] || "ssh";
  const rawFlags = custom.slice(1);
  const filteredFlags: string[] = [];

  for (let i = 0; i < rawFlags.length; i++) {
    const flag = rawFlags[i];
    if (flag === "-i" && i + 1 < rawFlags.length) {
      i += 1;
      continue;
    }
    if (flag === "-o" && i + 1 < rawFlags.length) {
      const opt = rawFlags[i + 1].toLowerCase();
      if (
        opt.startsWith("batchmode=") ||
        opt.startsWith("pubkeyauthentication=") ||
        opt.startsWith("preferredauthentications=") ||
        opt.startsWith("numberofpasswordprompts=")
      ) {
        i += 1;
        continue;
      }
    }
    filteredFlags.push(flag);
  }

  return {
    command,
    args: [
      ...filteredFlags,
      "-o",
      "BatchMode=no",
      "-o",
      "PubkeyAuthentication=no",
      "-o",
      "PreferredAuthentications=password,keyboard-interactive",
      "-o",
      "NumberOfPasswordPrompts=1",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "ConnectTimeout=15",
      "-o",
      "ControlMaster=no",
      "-T",
      host,
      remoteScript,
    ],
  };
}

function expandHomeDir(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function extractIdentityFileFromSshCommand(sshCommand: string): string | null {
  const tokens = sshCommand.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === "-i") return tokens[i + 1];
  }
  return null;
}

/**
 * Locate an existing local SSH public key (preferring `-i <key>.pub`, then `~/.ssh/id_ed25519.pub`,
 * `id_rsa.pub`, `id_ecdsa.pub`) or generate a fresh passwordless ed25519 keypair automatically.
 */
async function ensureLocalSshPublicKey(
  sshCommand: string,
  options?: { homeDir?: string },
): Promise<{ publicKey: string; keyPath: string; generated: boolean }> {
  const homeDir = options?.homeDir ?? os.homedir();
  const sshDir = path.join(homeDir, ".ssh");
  const candidates: string[] = [];

  const identityArg = extractIdentityFileFromSshCommand(sshCommand);
  if (identityArg) {
    const resolvedIdentity = expandHomeDir(identityArg, homeDir);
    candidates.push(resolvedIdentity.endsWith(".pub") ? resolvedIdentity : `${resolvedIdentity}.pub`);
  }
  candidates.push(
    path.join(sshDir, "id_ed25519.pub"),
    path.join(sshDir, "id_rsa.pub"),
    path.join(sshDir, "id_ecdsa.pub"),
  );

  for (const pubPath of candidates) {
    try {
      const content = fs.readFileSync(pubPath, "utf8").trim().split(/\r?\n/)[0]?.trim() ?? "";
      if (/^(?:ssh-|ecdsa-|sk-)/i.test(content)) {
        return { publicKey: content, keyPath: pubPath, generated: false };
      }
    } catch {
      /* candidate public key absent — try next */
    }
  }

  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  const targetPrivateKey = path.join(sshDir, "id_ed25519");
  const targetPublicKey = `${targetPrivateKey}.pub`;

  if (!fs.existsSync(targetPrivateKey)) {
    await execFileAsync(
      "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-f", targetPrivateKey, "-C", "pcc-remote"],
      { timeout: 15_000, windowsHide: true },
    );
  } else {
    // Derive public key if private key exists without a companion .pub file
    const { stdout } = await execFileAsync(
      "ssh-keygen",
      ["-y", "-f", targetPrivateKey],
      { timeout: 10_000, windowsHide: true },
    );
    const derived = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (/^(?:ssh-|ecdsa-|sk-)/i.test(derived)) {
      fs.writeFileSync(targetPublicKey, `${derived}\n`, { mode: 0o644 });
      return { publicKey: derived, keyPath: targetPublicKey, generated: true };
    }
  }

  const generatedKey = fs.readFileSync(targetPublicKey, "utf8").trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!/^(?:ssh-|ecdsa-|sk-)/i.test(generatedKey)) {
    throw new Error("Failed to read generated SSH public key.");
  }
  return { publicKey: generatedKey, keyPath: targetPublicKey, generated: true };
}

/**
 * Remote script executed once over password SSH:
 * 1. Reads the local public key strictly from stdin and appends it to ~/.ssh/authorized_keys (0700/0600).
 * 2. If running as root and sshd disabled PubkeyAuthentication, safely enables it (verified via `sshd -t`)
 *    and reloads sshd so passwordless pubkey login works immediately.
 */
const REMOTE_PUBKEY_BOOTSTRAP_SCRIPT = [
  "set -e",
  'PUBKEY="$(cat | tr -d "\\r" | head -n 1)"',
  'if [ -z "$PUBKEY" ]; then echo "Error: empty SSH public key" >&2; exit 1; fi',
  'mkdir -p "$HOME/.ssh"',
  'chmod 700 "$HOME/.ssh"',
  'AUTH_FILE="$HOME/.ssh/authorized_keys"',
  'touch "$AUTH_FILE"',
  'chmod 600 "$AUTH_FILE"',
  'if grep -Fqx "$PUBKEY" "$AUTH_FILE" 2>/dev/null; then',
  '  echo "SSH public key already present in ~/.ssh/authorized_keys"',
  "else",
  '  if [ -s "$AUTH_FILE" ]; then printf "\\n" >> "$AUTH_FILE"; fi',
  '  printf "%s\\n" "$PUBKEY" >> "$AUTH_FILE"',
  '  chmod 600 "$AUTH_FILE"',
  '  echo "Added local SSH public key to ~/.ssh/authorized_keys"',
  "fi",
  // Check whether sshd currently blocks publickey authentication (common on password-only VPS images)
  'SSHD_BIN="$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)"',
  'PUBKEY_CFG=""',
  'AUTH_METHODS=""',
  'if [ -x "$SSHD_BIN" ]; then',
  '  PUBKEY_CFG="$("$SSHD_BIN" -T 2>/dev/null | awk \'tolower($1)=="pubkeyauthentication"{print tolower($2); exit}\' || true)"',
  '  AUTH_METHODS="$("$SSHD_BIN" -T 2>/dev/null | awk \'tolower($1)=="authenticationmethods"{print tolower($2); exit}\' || true)"',
  "fi",
  'if [ -z "$PUBKEY_CFG" ] && [ -f /etc/ssh/sshd_config ]; then',
  '  if grep -Eq "^[[:space:]]*PubkeyAuthentication[[:space:]]+no\\b" /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null; then',
  '    PUBKEY_CFG="no"',
  "  fi",
  "fi",
  'if [ "$PUBKEY_CFG" = "no" ] || [ "$AUTH_METHODS" = "password" ]; then',
  '  if [ "$(id -u)" = "0" ]; then',
  '    echo "Remote sshd restricts public key login (PubkeyAuthentication=${PUBKEY_CFG:-default}, AuthenticationMethods=${AUTH_METHODS:-any}); enabling publickey..."',
  '    DROPIN=""',
  '    if [ -d /etc/ssh/sshd_config.d ] && grep -Eq "^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\\.d/" /etc/ssh/sshd_config 2>/dev/null; then',
  '      DROPIN="/etc/ssh/sshd_config.d/00-pcc-remote-pubkey.conf"',
  '      printf "PubkeyAuthentication yes\\n" > "$DROPIN"',
  '      if [ "$AUTH_METHODS" = "password" ]; then printf "AuthenticationMethods any\\n" >> "$DROPIN"; fi',
  '      chmod 644 "$DROPIN"',
  "    fi",
  '    if [ -f /etc/ssh/sshd_config ] && grep -Eq "^[[:space:]]*(PubkeyAuthentication[[:space:]]+no|AuthenticationMethods[[:space:]]+password)\\b" /etc/ssh/sshd_config 2>/dev/null; then',
  '      cp /etc/ssh/sshd_config /etc/ssh/sshd_config.pcc-remote.bak',
  '      sed -i.tmp -E "s/^[[:space:]]*PubkeyAuthentication[[:space:]]+no([[:space:]]|$)/PubkeyAuthentication yes\\1/g; s/^[[:space:]]*AuthenticationMethods[[:space:]]+password([[:space:]]|$)/AuthenticationMethods any\\1/g" /etc/ssh/sshd_config',
  '      rm -f /etc/ssh/sshd_config.tmp',
  '    elif [ -z "$DROPIN" ] && [ -f /etc/ssh/sshd_config ]; then',
  '      printf "\\nPubkeyAuthentication yes\\n" >> /etc/ssh/sshd_config',
  '      if [ "$AUTH_METHODS" = "password" ]; then printf "AuthenticationMethods any\\n" >> /etc/ssh/sshd_config; fi',
  "    fi",
  '    if [ -x "$SSHD_BIN" ] && ! "$SSHD_BIN" -t 2>/dev/null; then',
  '      if [ -n "$DROPIN" ]; then rm -f "$DROPIN"; fi',
  '      if [ -f /etc/ssh/sshd_config.pcc-remote.bak ]; then mv /etc/ssh/sshd_config.pcc-remote.bak /etc/ssh/sshd_config; fi',
  '      echo "Error: sshd -t validation failed; reverted sshd_config changes." >&2',
  "      exit 1",
  "    fi",
  '    rm -f /etc/ssh/sshd_config.pcc-remote.bak',
  '    if command -v systemctl >/dev/null 2>&1; then',
  '      systemctl reload sshd 2>/dev/null || systemctl reload ssh 2>/dev/null || true',
  '    elif command -v service >/dev/null 2>&1; then',
  '      service sshd reload 2>/dev/null || service ssh reload 2>/dev/null || true',
  "    fi",
  '    echo "Enabled PubkeyAuthentication and reloaded sshd"',
  "  else",
  '    echo "Warning: remote sshd has PubkeyAuthentication=no and current user is not root; ask an admin to enable PubkeyAuthentication yes." >&2',
  "  fi",
  "fi",
].join("\n");

const REMOTE_SSH_PROBE_SCRIPT = [
  'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
  'printf "PCC_OS=%s\\n" "$(uname -s 2>/dev/null || echo unknown)"',
  'printf "PCC_ARCH=%s\\n" "$(uname -m 2>/dev/null || echo unknown)"',
  'CLAUDE_BIN="$(command -v claude 2>/dev/null || true)"',
  'printf "PCC_CLAUDE_BIN=%s\\n" "$CLAUDE_BIN"',
  'if [ -n "$CLAUDE_BIN" ]; then',
  '  printf "PCC_CLAUDE_VER=%s\\n" "$("$CLAUDE_BIN" --version 2>/dev/null | head -n 1 || true)"',
  "fi",
].join("\n");

export const WINDOWS_WSL_ENABLE_COMMAND =
  "dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart\n# Reboot Windows, then run:\nwsl --set-default-version 1\nwsl --install -d Ubuntu";

export const WINDOWS_WSL_DISTRO_INSTALL_COMMAND =
  "wsl --set-default-version 1; wsl --install -d Ubuntu";

// Encode PowerShell source so both cmd.exe and PowerShell login shells
// pass the same script through without expanding its variables first.
export const WINDOWS_WSL_PROVISION_PROBE_COMMAND = encodedPowerShell(String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = [int]$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$wslExe = Test-Path (Join-Path $env:WINDIR 'System32\wsl.exe')
$bashExe = Test-Path (Join-Path $env:WINDIR 'System32\bash.exe')
$feature = Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Windows-Subsystem-Linux
$enabled = $feature.State -eq 'Enabled'
$distros = @()
$ready = 0
if ($wslExe -and ($enabled -or !$isAdmin)) {
  $raw = (& wsl.exe -l -q 2>$null | Out-String) -replace [char]0,''
  if ($LASTEXITCODE -eq 0) {
    $distros = @($raw -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^[A-Za-z0-9._-]{1,64}$' })
  }
  if ($distros.Count -gt 0) {
    $enabled = $true
    $check = (& wsl.exe -e sh -c 'echo PCC_WSL_OK' 2>$null | Out-String)
    if ($LASTEXITCODE -eq 0 -and $check -match 'PCC_WSL_OK') { $ready = 1 }
  }
}
Write-Output ('PCC_WIN_OS=' + $env:OS)
Write-Output ('PCC_WIN_HOST=' + $env:COMPUTERNAME)
Write-Output ('PCC_WIN_ADMIN=' + $isAdmin)
Write-Output ('PCC_BASH_EXE=' + [int]$bashExe)
Write-Output ('PCC_WSL_FEATURE=' + [int]$enabled)
Write-Output ('PCC_WSL_DISTROS=' + ($distros -join ','))
Write-Output ('PCC_WSL_READY=' + $ready)
`);

// Keep the original Windows SSH session open until a *new* login confirms
// Linux. EOF, negative acknowledgement and verification timeout roll back.
export const WINDOWS_WSL_SWITCH_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$bash = Join-Path $env:WINDIR 'System32\bash.exe'
if (!(Test-Path $bash)) { throw 'WSL bash.exe missing' }
$lock = [Threading.Mutex]::new($false, 'Global\PccRemoteOpenSshSwitch')
if (!$lock.WaitOne(0)) { throw 'Another SSH shell change is in progress' }
try {
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\OpenSSH', $true)
  if (!$key) { throw 'OpenSSH registry key missing' }
  $saved = @{}
  foreach ($name in @('DefaultShell','DefaultShellCommandOption')) {
    if ($key.GetValueNames() -contains $name) {
      $saved[$name] = @{ Kind = $key.GetValueKind($name); Value = $key.GetValue($name, $null, 'DoNotExpandEnvironmentNames') }
    }
  }
  $backup = Join-Path $env:LOCALAPPDATA ('PccRemote-OpenSSH-' + [guid]::NewGuid() + '.clixml')
  $saved | Export-Clixml -Path $backup -NoClobber
  $commit = $false
  try {
    $key.SetValue('DefaultShell', $bash, 'String')
    $key.DeleteValue('DefaultShellCommandOption', $false)
    [Console]::Out.WriteLine('PCC_WSL_PENDING')
    [Console]::Out.Flush()
    $ack = [byte[]]::new(1)
    $inputStream = [Console]::OpenStandardInput()
    $read = $inputStream.ReadAsync($ack, 0, 1)
    $commit = $read.Wait(40000) -and $read.Result -eq 1 -and $ack[0] -eq 89
  } finally {
    if (!$commit) {
      foreach ($name in @('DefaultShell','DefaultShellCommandOption')) {
        if ($saved.ContainsKey($name)) {
          $key.SetValue($name, $saved[$name].Value, $saved[$name].Kind)
        } else {
          $key.DeleteValue($name, $false)
        }
      }
      [Console]::Out.WriteLine('PCC_WSL_RESTORED')
    }
  }
  if ($commit) { [Console]::Out.WriteLine('PCC_WSL_COMMITTED') }
} finally {
  if ($key) { $key.Dispose() }
  $lock.ReleaseMutex()
  $lock.Dispose()
}
`;

function encodedPowerShell(script: string): string {
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
}

export interface WindowsWslProvisionProbe {
  hostname: string | null;
  isAdmin: boolean;
  hasBashExe: boolean;
  wslFeatureEnabled: boolean;
  distros: string[];
  wslReady: boolean;
}

export function parseWindowsWslProvisionProbe(stdout: string): WindowsWslProvisionProbe | null {
  const vars = parseKeyValueLines(stdout);
  if (vars.PCC_WIN_OS !== "Windows_NT") return null;
  const distros = (vars.PCC_WSL_DISTROS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => /^[A-Za-z0-9._-]{1,64}$/.test(item));
  return {
    hostname: vars.PCC_WIN_HOST?.trim() || null,
    isAdmin: vars.PCC_WIN_ADMIN === "1",
    hasBashExe: vars.PCC_BASH_EXE === "1",
    wslFeatureEnabled: vars.PCC_WSL_FEATURE === "1",
    distros,
    wslReady: vars.PCC_WSL_READY === "1",
  };
}

export function isLikelyWindowsShellFailure(probe: SshExecResult): boolean {
  if (probe.spawnError || probe.timedOut) return false;
  // OpenSSH uses exit code 255 for transport/authentication failures.
  if (probe.code === 255) return false;
  const combined = `${probe.stderr}\n${probe.stdout}`;
  if (/permission denied|connection refused|could not resolve|no route to host|connection timed out/i.test(combined)) {
    return false;
  }
  if (probe.code !== 0) return true;
  const vars = parseKeyValueLines(probe.stdout);
  return !vars.PCC_OS || vars.PCC_OS === "unknown";
}

function buildRemoteInstallScript(hasExistingClaude: boolean): string {
  const lines: string[] = [
    "set -e",
    'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
  ];

  if (hasExistingClaude) {
    lines.push(
      'echo "Updating existing remote Claude Code CLI..."',
      'if command -v claude >/dev/null 2>&1; then claude update || true; fi',
    );
  }

  lines.push(
    'install_latest() {',
    '  if command -v curl >/dev/null 2>&1; then',
    '    echo "Installing Claude Code via official installer (claude.ai/install.sh)..."',
    '    curl -fsSL https://claude.ai/install.sh | bash',
    '  elif command -v npm >/dev/null 2>&1; then',
    '    echo "curl not found; installing @anthropic-ai/claude-code via npm..."',
    '    npm install -g @anthropic-ai/claude-code@latest',
    "  else",
    '    echo "Error: neither curl nor npm is installed on the remote host." >&2',
    "    exit 1",
    "  fi",
    "}",
  );

  if (hasExistingClaude) {
    // Re-check if `claude update` succeeded; if binary is still absent, run installer.
    lines.push('if ! command -v claude >/dev/null 2>&1; then install_latest; fi');
  } else {
    lines.push("install_latest");
  }

  lines.push(
    'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
    'CLAUDE_BIN="$(command -v claude 2>/dev/null || true)"',
    'if [ -z "$CLAUDE_BIN" ]; then',
    '  echo "Error: claude binary still not found on PATH or ~/.local/bin after installation." >&2',
    "  exit 1",
    "fi",
    'printf "PCC_CLAUDE_BIN_AFTER=%s\\n" "$CLAUDE_BIN"',
    'printf "PCC_CLAUDE_VER_AFTER=%s\\n" "$("$CLAUDE_BIN" --version 2>/dev/null | head -n 1 || true)"',
  );

  return lines.join("\n");
}

/**
 * Remote settings merger that reads `{ baseUrl, authToken, model }` strictly from stdin
 * (never from command-line arguments) and writes `~/.claude/settings.json` with 0600 mode,
 * preserving all existing keys in the remote settings file.
 */
const REMOTE_CONFIGURE_SCRIPT = [
  "set -e",
  'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
  'mkdir -p "$HOME/.claude"',
  'chmod 700 "$HOME/.claude" 2>/dev/null || true',
  'if command -v node >/dev/null 2>&1; then',
  `  node -e '
    const fs = require("fs");
    const path = require("path");
    const payload = JSON.parse(fs.readFileSync(0, "utf8"));
    const target = path.join(process.env.HOME, ".claude", "settings.json");
    let current = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed;
    } catch (_err) {
      /* start fresh when remote settings.json is absent or unreadable */
    }
    const env = (current.env && typeof current.env === "object" && !Array.isArray(current.env))
      ? { ...current.env }
      : {};
    env.ANTHROPIC_BASE_URL = payload.baseUrl;
    env.ANTHROPIC_AUTH_TOKEN = payload.authToken;
    if (payload.model) env.ANTHROPIC_MODEL = payload.model;
    current.env = env;
    const tmp = target + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\\n", { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
    console.log("Updated ~/.claude/settings.json (via node, mode 0600)");
  '`,
  'elif command -v python3 >/dev/null 2>&1; then',
  `  python3 -c '
import json, os, sys
payload = json.load(sys.stdin)
target = os.path.join(os.environ["HOME"], ".claude", "settings.json")
current = {}
try:
    with open(target, "r", encoding="utf-8") as f:
        parsed = json.load(f)
        if isinstance(parsed, dict):
            current = parsed
except Exception:
    pass
env = current.get("env") if isinstance(current.get("env"), dict) else {}
env["ANTHROPIC_BASE_URL"] = payload["baseUrl"]
env["ANTHROPIC_AUTH_TOKEN"] = payload["authToken"]
if payload.get("model"):
    env["ANTHROPIC_MODEL"] = payload["model"]
current["env"] = env
tmp = f"{target}.tmp.{os.getpid()}"
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(current, f, indent=2)
    f.write("\\n")
os.chmod(tmp, 0o600)
os.replace(tmp, target)
print("Updated ~/.claude/settings.json (via python3, mode 0600)")
'`,
  "else",
  '  echo "Error: remote host needs node or python3 to safely update ~/.claude/settings.json." >&2',
  "  exit 1",
  "fi",
].join("\n");

async function defaultExecSsh(params: SshExecParams): Promise<SshExecResult> {
  const { command, args } = buildSshSpawnSpec(params.sshCommand, params.host, params.remoteScript);

  return new Promise<SshExecResult>((resolve) => {
    const child = spawn(command, args, {
      env: buildSanitizedSshEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, params.timeoutMs);

    const finish = (result: SshExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let verifying = false;
    child.stdout?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      stdout += text;
      if (params.verifyShell && !verifying && /^PCC_WSL_PENDING\r?$/m.test(stdout)) {
        verifying = true;
        void params.verifyShell().then(
          (ok) => child.stdin.end(ok ? "Y" : "N"),
          () => child.stdin.end("N"),
        );
      }
      params.onChunk?.(text);
    });

    child.stderr?.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      stderr += text;
      params.onChunk?.(text);
    });

    child.on("error", (err) => {
      finish({ code: null, stdout, stderr, timedOut, spawnError: err.message });
    });

    child.on("close", (code) => {
      finish({ code, stdout, stderr, timedOut });
    });

    child.stdin.on("error", () => {
      // An SSH disconnect before acknowledgement is handled by close.
    });
    if (!params.verifyShell) child.stdin.end(params.stdin);
  });
}

async function defaultExecSshWithPassword(params: {
  sshCommand: string;
  host: string;
  password: string;
  remoteScript: string;
  stdin?: string;
  timeoutMs: number;
  onChunk?: (chunk: string) => void;
}): Promise<SshExecResult> {
  const { command, args } = buildSshPasswordSpawnSpec(
    params.sshCommand,
    params.host,
    params.remoteScript,
  );

  // Create a minimal 0700 SSH_ASKPASS helper that reads the secret ONLY from child env
  // (the password is never written to any file on disk).
  const askpassDir = fs.mkdtempSync(path.join(os.tmpdir(), "pcc-remote-askpass-"));
  const isWin = process.platform === "win32";
  const askpassPath = path.join(askpassDir, isWin ? "askpass.cmd" : "askpass.sh");
  try {
    if (isWin) {
      fs.writeFileSync(
        askpassPath,
        '@echo off\r\n<nul set /p="%PCC_REMOTE_ASKPASS_SECRET%"\r\n',
        "utf8",
      );
    } else {
      fs.writeFileSync(
        askpassPath,
        '#!/bin/sh\nprintf "%s\\n" "$PCC_REMOTE_ASKPASS_SECRET"\n',
        { mode: 0o700 },
      );
      fs.chmodSync(askpassPath, 0o700);
    }

    return await new Promise<SshExecResult>((resolve) => {
      const child = spawn(command, args, {
        env: {
          ...buildSanitizedSshEnv(),
          SSH_ASKPASS: askpassPath,
          SSH_ASKPASS_REQUIRE: "force",
          DISPLAY: "pcc-remote:0",
          PCC_REMOTE_ASKPASS_SECRET: params.password,
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, params.timeoutMs);

      const finish = (result: SshExecResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      child.stdout?.on("data", (buf: Buffer) => {
        const text = buf.toString("utf8");
        stdout += text;
        params.onChunk?.(text);
      });

      child.stderr?.on("data", (buf: Buffer) => {
        const text = buf.toString("utf8");
        stderr += text;
        params.onChunk?.(text);
      });

      child.on("error", (err) => {
        finish({ code: null, stdout, stderr, timedOut, spawnError: err.message });
      });

      child.on("close", (code) => {
        finish({ code, stdout, stderr, timedOut });
      });

      if (params.stdin !== undefined) {
        child.stdin?.write(params.stdin);
      }
      child.stdin?.end();
    });
  } finally {
    try {
      fs.rmSync(askpassDir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup of empty askpass helper dir */
    }
  }
}

function parseKeyValueLines(stdout: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key) result[key] = value;
  }
  return result;
}

export async function runPccRemoteProvision(
  rawRequest: unknown,
  options?: {
    onProgress?: (event: PccRemoteProvisionProgressEvent) => void;
    execSsh?: SshExecFn;
    confirmShellChange?: (host: string) => Promise<boolean>;
    execSshWithPassword?: SshPasswordExecFn;
    ensurePubKey?: (sshCommand: string) => Promise<{ publicKey: string; keyPath: string; generated: boolean }>;
    runDoctor?: (req: PccRemoteDoctorRequest) => Promise<PccRemoteDoctorResult>;
    resolveDpcc?: () => DpccClaudeProvisionInfo;
    resolveHostFallback?: () => { host: string | null; source: "env" | "file" | "none" };
  },
): Promise<PccRemoteProvisionResult> {
  const startedAt = Date.now();
  const parsed = PccRemoteProvisionRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    return {
      ok: false,
      host: null,
      remoteClaudeVersion: null,
      upstreamConfigured: "keep",
      output: parsed.error.issues[0]?.message ?? "Invalid provisioning parameters",
      errorCode: "unknown",
      durationMs: Date.now() - startedAt,
    };
  }

  const req: PccRemoteProvisionRequest = parsed.data;
  const execSsh = options?.execSsh ?? defaultExecSsh;
  const execSshWithPassword = options?.execSshWithPassword ?? defaultExecSshWithPassword;
  const ensurePubKey = options?.ensurePubKey ?? ensureLocalSshPublicKey;
  const runDoctor = options?.runDoctor ?? runPccRemoteDoctor;
  const resolveDpcc = options?.resolveDpcc ?? resolveDpccClaudeProvisionInfo;
  const fallback = (options?.resolveHostFallback ?? resolveFallbackHost)();
  const effectiveHost = req.host.trim() || fallback.host;

  const secretsToRedact: string[] = [];
  if (req.customAuthToken?.trim()) secretsToRedact.push(req.customAuthToken.trim());
  if (req.sshPassword) secretsToRedact.push(req.sshPassword);

  const outputLog: string[] = [];
  const emit = (
    step: PccRemoteProvisionProgressEvent["step"],
    status: PccRemoteProvisionProgressEvent["status"],
    message?: string,
    rawChunk?: string,
  ) => {
    const chunk = rawChunk ? redactProvisionOutput(rawChunk, secretsToRedact) : undefined;
    if (chunk) outputLog.push(chunk);
    options?.onProgress?.({
      runId: req.runId,
      step,
      status,
      ...(message ? { message } : {}),
      ...(chunk ? { chunk } : {}),
    });
  };

  if (!effectiveHost) {
    emit("ssh", "error", "No SSH host configured.");
    return {
      ok: false,
      host: null,
      remoteClaudeVersion: null,
      upstreamConfigured: req.upstreamMode,
      output: "No SSH host configured. Enter an SSH host alias or user@host.",
      errorCode: "host_missing",
      durationMs: Date.now() - startedAt,
    };
  }

  // Validate upstream credentials upfront before touching the remote host
  let upstreamPayload: { baseUrl: string; authToken: string; model?: string } | null = null;
  if (req.upstreamMode === "dpcc") {
    const dpcc = resolveDpcc();
    if (!dpcc.available || !dpcc.baseUrl || !dpcc.token) {
      emit("configure", "error", "Local DPCC account is not signed in or has no Claude key.");
      return {
        ok: false,
        host: effectiveHost,
        remoteClaudeVersion: null,
        upstreamConfigured: req.upstreamMode,
        output: "Local DPCC account is not signed in. Sign in under Settings -> DPCC API first, or select Custom Gateway / Keep Remote.",
        errorCode: "dpcc_unauthenticated",
        durationMs: Date.now() - startedAt,
      };
    }
    secretsToRedact.push(dpcc.token);
    upstreamPayload = {
      baseUrl: dpcc.baseUrl,
      authToken: dpcc.token,
      ...(dpcc.model ? { model: dpcc.model } : {}),
    };
  } else if (req.upstreamMode === "custom") {
    upstreamPayload = {
      baseUrl: req.customBaseUrl!.trim().replace(/\/+$/, ""),
      authToken: req.customAuthToken!.trim(),
      ...(req.customModel?.trim() ? { model: req.customModel.trim() } : {}),
    };
  }

  const fail = (
    step: PccRemoteProvisionProgressEvent["step"],
    errorCode: PccRemoteProvisionErrorCode,
    message: string,
    remoteClaudeVersion: string | null = null,
    wslSetupCommand?: string,
  ): PccRemoteProvisionResult => {
    const cleanMsg = redactProvisionOutput(message, secretsToRedact);
    emit(step, "error", cleanMsg);
    return {
      ok: false,
      host: effectiveHost,
      remoteClaudeVersion,
      upstreamConfigured: req.upstreamMode,
      output: redactProvisionOutput(
        [...outputLog, cleanMsg].filter(Boolean).join("\n"),
        secretsToRedact,
      ),
      ...(wslSetupCommand ? { wslSetupCommand } : {}),
      errorCode,
      durationMs: Date.now() - startedAt,
    };
  };

  // ── Step 1: Optional one-time password -> pubkey bootstrap, then passwordless SSH probe ──
  if (req.sshPassword) {
    emit("ssh", "running", `Setting up passwordless SSH key on ${effectiveHost}...`);
    let pubKeyInfo: { publicKey: string; keyPath: string; generated: boolean };
    try {
      pubKeyInfo = await ensurePubKey(req.sshCommand);
    } catch (err) {
      return fail(
        "ssh",
        "pubkey_setup_failed",
        `Failed to prepare local SSH public key: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    emit(
      "ssh",
      "running",
      undefined,
      `${pubKeyInfo.generated ? "Generated" : "Using"} local public key: ${pubKeyInfo.keyPath}\n`,
    );

    const bootstrapRes = await execSshWithPassword({
      sshCommand: req.sshCommand,
      host: effectiveHost,
      password: req.sshPassword,
      remoteScript: REMOTE_PUBKEY_BOOTSTRAP_SCRIPT,
      stdin: `${pubKeyInfo.publicKey}\n`,
      timeoutMs: SSH_BOOTSTRAP_TIMEOUT_MS,
      onChunk: (chunk) => emit("ssh", "running", undefined, chunk),
    });

    if (bootstrapRes.timedOut) {
      return fail("ssh", "timeout", `Password SSH bootstrap to ${effectiveHost} timed out.`);
    }
    if (bootstrapRes.spawnError || bootstrapRes.code !== 0) {
      const detail = [bootstrapRes.spawnError, bootstrapRes.stderr, bootstrapRes.stdout]
        .filter(Boolean)
        .join("\n")
        .trim();
      const isBadPassword = /permission denied|authentication failed|incorrect password/i.test(detail);
      return fail(
        "ssh",
        isBadPassword ? "ssh_password_invalid" : "pubkey_setup_failed",
        detail || `Failed to bootstrap SSH key on ${effectiveHost}.`,
      );
    }
  }

  emit("ssh", "running", `Connecting to ${effectiveHost}...`);
  let probe = await execSsh({
    sshCommand: req.sshCommand,
    host: effectiveHost,
    remoteScript: REMOTE_SSH_PROBE_SCRIPT,
    timeoutMs: SSH_PROBE_TIMEOUT_MS,
  });

  if (probe.timedOut) {
    return fail("ssh", "timeout", `SSH connection to ${effectiveHost} timed out.`);
  }

  // If SSH connected but POSIX probe failed (e.g. Windows OpenSSH cmd.exe/PowerShell),
  // inspect Windows + WSL and require confirmation before changing the machine shell.
  if (isLikelyWindowsShellFailure(probe)) {
    const winProbeRes = await execSsh({
      sshCommand: req.sshCommand,
      host: effectiveHost,
      remoteScript: WINDOWS_WSL_PROVISION_PROBE_COMMAND,
      timeoutMs: SSH_PROBE_TIMEOUT_MS,
    });
    const winInfo = winProbeRes.code === 0 && !winProbeRes.timedOut && !winProbeRes.spawnError
      ? parseWindowsWslProvisionProbe(winProbeRes.stdout)
      : null;

    if (winInfo) {
      const hostLabel = winInfo.hostname ?? effectiveHost;
      emit(
        "ssh",
        "running",
        `Detected Windows host (${hostLabel}); checking WSL...`,
        `Detected Windows host (${hostLabel}) · WSL feature=${winInfo.wslFeatureEnabled ? "enabled" : "disabled"} · distros=${winInfo.distros.join(", ") || "none"}\n`,
      );

      if (!winInfo.wslFeatureEnabled) {
        return fail(
          "ssh",
          "windows_wsl_required",
          `Remote host ${hostLabel} is native Windows without WSL enabled. Enable WSL, reboot the server, install Ubuntu, then re-run setup (Remote Desktop continues using native Windows RDP).`,
          null,
          WINDOWS_WSL_ENABLE_COMMAND,
        );
      }

      if (winInfo.distros.length === 0 || !winInfo.wslReady) {
        return fail(
          "ssh",
          "windows_wsl_distro_missing",
          `WSL is enabled on ${hostLabel}, but no ready Linux distribution was found. Install a WSL distribution (e.g. Ubuntu), then re-run setup.`,
          null,
          WINDOWS_WSL_DISTRO_INSTALL_COMMAND,
        );
      }

      if (!winInfo.hasBashExe) {
        return fail(
          "ssh",
          "windows_wsl_required",
          `WSL distribution found on ${hostLabel}, but C:\\Windows\\System32\\bash.exe is missing. Update/repair WSL and retry.`,
          null,
          WINDOWS_WSL_DISTRO_INSTALL_COMMAND,
        );
      }

      if (!winInfo.isAdmin) {
        return fail("ssh", "windows_wsl_admin_required", "Use an administrator SSH account to configure the Windows OpenSSH shell.");
      }

      if (!await options?.confirmShellChange?.(effectiveHost)) {
        return fail("ssh", "windows_wsl_cancelled", "OpenSSH default shell change cancelled.");
      }

      emit("ssh", "running", "Verifying a new SSH login inside WSL...");
      let verified = false;
      const switchRes = await execSsh({
        sshCommand: req.sshCommand,
        host: effectiveHost,
        remoteScript: encodedPowerShell(WINDOWS_WSL_SWITCH_SCRIPT),
        timeoutMs: 65_000,
        verifyShell: async () => {
          probe = await execSsh({
            sshCommand: req.sshCommand,
            host: effectiveHost,
            remoteScript: REMOTE_SSH_PROBE_SCRIPT,
            timeoutMs: SSH_PROBE_TIMEOUT_MS,
          });
          verified = probe.code === 0 && !probe.timedOut && !probe.spawnError
            && parseKeyValueLines(probe.stdout).PCC_OS === "Linux";
          return verified;
        },
      });

      if (!verified || switchRes.code !== 0 || switchRes.timedOut || switchRes.spawnError
        || !/^PCC_WSL_COMMITTED\r?$/m.test(switchRes.stdout)) {
        const restored = /^PCC_WSL_RESTORED\r?$/m.test(switchRes.stdout);
        return fail("ssh", "windows_wsl_switch_failed", restored
          ? "SSH verification failed. Original Windows OpenSSH shell restored."
          : "OpenSSH change unconfirmed. Check the server console and the PccRemote-OpenSSH-*.clixml backup in %LOCALAPPDATA%.");
      }
    }
  }

  if (probe.spawnError || probe.code !== 0) {
    const detail = [probe.spawnError, probe.stderr, probe.stdout].filter(Boolean).join("\n").trim();
    return fail(
      "ssh",
      req.sshPassword ? "pubkey_setup_failed" : "ssh_failed",
      detail || `SSH connection to ${effectiveHost} failed.`,
    );
  }

  const probeVars = parseKeyValueLines(probe.stdout);
  const remoteOs = probeVars.PCC_OS || "unknown";
  const remoteArch = probeVars.PCC_ARCH || "unknown";
  const existingBin = probeVars.PCC_CLAUDE_BIN || "";
  const existingVerRaw = probeVars.PCC_CLAUDE_VER || "";
  const existingSemver = parseClaudeSemver(existingVerRaw);

  emit(
    "ssh",
    "done",
    `Connected (${remoteOs}/${remoteArch})`,
    `Connected to ${effectiveHost} (${remoteOs}/${remoteArch})${existingVerRaw ? ` · found claude ${existingVerRaw}` : " · claude not installed"}\n`,
  );

  // ── Step 2: Install or upgrade remote Claude Code CLI ──
  let detectedVersion: string | null = existingVerRaw || null;
  if (isClaudeVersionSupported(existingSemver)) {
    emit(
      "install",
      "done",
      `Claude Code ${existingSemver} already meets >= ${MIN_REMOTE_CLAUDE_VERSION}`,
      `Skipping install: remote claude ${existingSemver} already >= ${MIN_REMOTE_CLAUDE_VERSION}\n`,
    );
  } else {
    emit(
      "install",
      "running",
      existingBin
        ? `Updating remote Claude Code (${existingSemver ?? "unknown"} -> >= ${MIN_REMOTE_CLAUDE_VERSION})...`
        : "Installing Claude Code on remote host...",
    );

    const installRes = await execSsh({
      sshCommand: req.sshCommand,
      host: effectiveHost,
      remoteScript: buildRemoteInstallScript(Boolean(existingBin)),
      timeoutMs: SSH_INSTALL_TIMEOUT_MS,
      onChunk: (chunk) => emit("install", "running", undefined, chunk),
    });

    if (installRes.timedOut) {
      return fail("install", "timeout", "Remote Claude Code installation timed out.", detectedVersion);
    }
    if (installRes.spawnError || installRes.code !== 0) {
      const detail = [installRes.spawnError, installRes.stderr, installRes.stdout]
        .filter(Boolean)
        .join("\n")
        .trim();
      return fail(
        "install",
        "install_failed",
        detail || "Failed to install Claude Code on remote host.",
        detectedVersion,
      );
    }

    const afterVars = parseKeyValueLines(installRes.stdout);
    const afterVerRaw = afterVars.PCC_CLAUDE_VER_AFTER || "";
    const afterSemver = parseClaudeSemver(afterVerRaw);
    detectedVersion = afterVerRaw || detectedVersion;

    if (!isClaudeVersionSupported(afterSemver)) {
      return fail(
        "install",
        afterSemver ? "remote_claude_outdated" : "remote_claude_missing",
        afterSemver
          ? `Remote claude version ${afterSemver} is still older than ${MIN_REMOTE_CLAUDE_VERSION}.`
          : "Claude Code was installed, but `claude --version` could not be verified.",
        detectedVersion,
      );
    }

    emit("install", "done", `Claude Code ${afterSemver} ready`);
  }

  // ── Step 3: Optionally write upstream config into remote ~/.claude/settings.json ──
  if (upstreamPayload) {
    emit("configure", "running", `Writing upstream config (${upstreamPayload.baseUrl})...`);
    const configRes = await execSsh({
      sshCommand: req.sshCommand,
      host: effectiveHost,
      remoteScript: REMOTE_CONFIGURE_SCRIPT,
      stdin: JSON.stringify(upstreamPayload),
      timeoutMs: SSH_CONFIGURE_TIMEOUT_MS,
      onChunk: (chunk) => emit("configure", "running", undefined, chunk),
    });

    if (configRes.timedOut) {
      return fail("configure", "timeout", "Timed out writing remote ~/.claude/settings.json.", detectedVersion);
    }
    if (configRes.spawnError || configRes.code !== 0) {
      const detail = [configRes.spawnError, configRes.stderr, configRes.stdout]
        .filter(Boolean)
        .join("\n")
        .trim();
      return fail(
        "configure",
        "configure_failed",
        detail || "Failed to configure remote ~/.claude/settings.json.",
        detectedVersion,
      );
    }
    emit("configure", "done", `Configured ${upstreamPayload.baseUrl}`);
  } else {
    emit("configure", "done", "Kept existing remote Claude configuration");
  }

  // ── Step 4: Verify end-to-end with bundled cc-remote doctor ──
  emit("verify", "running", "Running cc-remote doctor...");
  const doctorResult = await runDoctor({
    binaryPath: req.binaryPath,
    host: req.host,
    sshCommand: req.sshCommand,
    startupTimeoutMs: req.startupTimeoutMs,
  });

  const finalVersion = doctorResult.remoteClaudeVersion ?? detectedVersion;
  if (!doctorResult.ok) {
    return fail(
      "verify",
      doctorResult.errorCode ?? "unknown",
      doctorResult.output || "cc-remote doctor verification failed.",
      finalVersion,
    );
  }

  emit("verify", "done", `Verified (${finalVersion ?? "ok"})`, `${doctorResult.output}\n`);

  log("PCC_REMOTE", {
    action: "provision",
    host: effectiveHost,
    upstreamMode: req.upstreamMode,
    remoteClaudeVersion: finalVersion,
    durationMs: Date.now() - startedAt,
  });

  return {
    ok: true,
    host: effectiveHost,
    remoteClaudeVersion: finalVersion,
    upstreamConfigured: req.upstreamMode,
    output: redactProvisionOutput(outputLog.join(""), secretsToRedact),
    durationMs: Date.now() - startedAt,
  };
}
