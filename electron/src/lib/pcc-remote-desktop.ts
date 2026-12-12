import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { z } from "zod";
import {
  PccRemoteDesktopLaunchAppRequestSchema,
  PccRemoteDesktopOpenNativeRdpRequestSchema,
  PccRemoteDesktopProvisionRequestSchema,
  PccRemoteDesktopSessionIdSchema,
  PccRemoteDesktopStartRequestSchema,
  PccRemoteHostSchema,
  PccRemoteProfileIdSchema,
} from "@shared/contracts/pcc-remote-schema";
import type {
  PccRemoteDesktopLaunchAppResult,
  PccRemoteDesktopLinuxPackageManager,
  PccRemoteDesktopLinuxProbe,
  PccRemoteDesktopOpenNativeRdpResult,
  PccRemoteDesktopProbeResult,
  PccRemoteDesktopProvisionErrorCode,
  PccRemoteDesktopProvisionProgressEvent,
  PccRemoteDesktopProvisionResult,
  PccRemoteDesktopSession,
  PccRemoteDesktopStartResult,
  PccRemoteDesktopStatusEvent,
  PccRemoteDesktopWindowsProbe,
} from "@shared/types/pcc-remote";
import { readPccRemoteSettings, resolveFallbackHost } from "./pcc-remote-config";
import { buildSshSpawnSpec, redactProvisionOutput } from "./pcc-remote-provision";
import { buildSanitizedSshEnv } from "./pcc-remote-ssh-env";
import {
  createRdpCleanPathBridge,
  createVncTcpBridge,
  type LoopbackBridgeHandle,
} from "./pcc-remote-rdcleanpath";
import { log } from "./logger";

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const DEFAULT_RDP_PORT = 3389;
const PROBE_TIMEOUT_MS = 18_000;
const START_XVFB_TIMEOUT_MS = 25_000;
const TUNNEL_READY_TIMEOUT_MS = 15_000;
const PROVISION_TIMEOUT_MS = 240_000;

interface ResolvedProfileTarget {
  profileId: string;
  host: string;
  sshCommand: string;
}

interface RemoteXvfbHandle {
  display: string;
  pids: number[];
  tmpDir: string;
}

interface ActiveDesktopSession {
  session: PccRemoteDesktopSession;
  target: ResolvedProfileTarget;
  localTunnelPort: number;
  tunnelProc: ChildProcess;
  bridge: LoopbackBridgeHandle;
  remoteXvfb?: RemoteXvfbHandle;
  rdpTempFile?: string;
  stopping: boolean;
}

const activeSessions = new Map<string, ActiveDesktopSession>();

function resolveProfileTarget(rawProfileId: unknown): ResolvedProfileTarget | null {
  const parsedId = PccRemoteProfileIdSchema.safeParse(rawProfileId);
  if (!parsedId.success) return null;
  const profile = readPccRemoteSettings().profiles.find(
    (candidate) => candidate.id === parsedId.data && candidate.enabled,
  );
  if (!profile) return null;
  const host = PccRemoteHostSchema.safeParse(profile.host || resolveFallbackHost().host);
  if (!host.success || !host.data || host.data.includes("\0")) return null;
  const sshCommand = profile.sshCommand || process.env.CC_REMOTE_SSH || "";
  return {
    profileId: parsedId.data,
    host: host.data,
    sshCommand,
  };
}

/**
 * Allow only loopback (`127.0.0.0/8`) or RFC1918 private IPv4 addresses (e.g. WSL2
 * Windows host gateway `172.x.x.1`) as the remote SSH `-L` forward destination.
 */
export function isPrivateOrLoopbackIpv4(ip: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!match) return false;
  const octets = match.slice(1).map((part) => Number.parseInt(part, 10));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Build non-interactive `ssh -N -L` tunnel argv with strict loopback local bind
 * and `ExitOnForwardFailure=yes`. Never uses `shell: true`.
 */
export function buildSshTunnelSpawnSpec(
  sshCommand: string,
  host: string,
  localPort: number,
  remotePort: number,
  remoteTargetHost = "127.0.0.1",
): { command: string; args: string[] } {
  const safeRemoteHost = isPrivateOrLoopbackIpv4(remoteTargetHost)
    ? remoteTargetHost.trim()
    : "127.0.0.1";
  const custom = sshCommand.trim().split(/\s+/).filter(Boolean);
  const command = custom[0] || "ssh";
  const baseFlags = custom.slice(1);
  const isOpenSsh = /^ssh(\.exe)?$/i.test(command.split(/[\\/]/).pop() ?? "");

  const tunnelFlags = isOpenSsh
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
        "-o",
        "ExitOnForwardFailure=yes",
        "-N",
        "-T",
        "-L",
        `127.0.0.1:${localPort}:${safeRemoteHost}:${remotePort}`,
      ]
    : ["-N", "-T", "-L", `127.0.0.1:${localPort}:${safeRemoteHost}:${remotePort}`];

  return {
    command,
    args: [...baseFlags, ...tunnelFlags, host],
  };
}

function runSshCommand(
  target: ResolvedProfileTarget,
  remoteCommand: string,
  options?: { stdin?: string; timeoutMs?: number; maxBuffer?: number },
): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean }> {
  const { command, args } = buildSshSpawnSpec(target.sshCommand, target.host, remoteCommand);
  const timeoutMs = options?.timeoutMs ?? PROBE_TIMEOUT_MS;
  const maxBuffer = options?.maxBuffer ?? 65_536;

  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer,
        windowsHide: true,
        env: buildSanitizedSshEnv(),
      },
      (error, stdout, stderr) => {
        const errRecord = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
        const timedOut = Boolean(errRecord?.killed || errRecord?.signal === "SIGKILL");
        resolve({
          ok: !error,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          timedOut,
        });
      },
    );
    child.stdin?.on("error", () => {
      // SSH can exit before reading stdin; the execFile callback owns the result.
    });
    if (options?.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() => {
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to allocate ephemeral loopback port"));
          return;
        }
        resolve(addr.port);
      });
    });
  });
}

function waitForLoopbackTcp(
  port: number,
  tunnelProc: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      tunnelProc.off("exit", onExit);
      tunnelProc.off("error", onExit);
      resolve(ok);
    };

    const onExit = () => finish(false);
    tunnelProc.once("exit", onExit);
    tunnelProc.once("error", onExit);

    const probe = () => {
      if (finished) return;
      if (Date.now() >= deadline) {
        finish(false);
        return;
      }
      const sock = net.createConnection({ host: "127.0.0.1", port });
      sock.once("connect", () => {
        sock.destroy();
        finish(true);
      });
      sock.once("error", () => {
        sock.destroy();
        if (!finished) {
          timer = setTimeout(probe, 200);
        }
      });
    };

    timer = setTimeout(probe, 150);
  });
}

// ── Remote probe scripts & parsers ──

export const LINUX_DESKTOP_PROBE_SCRIPT = String.raw`
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.local/bin:$PATH"
host_name=$(hostname 2>/dev/null || uname -n 2>/dev/null || printf '')
has_xauth=0; command -v xauth >/dev/null 2>&1 && has_xauth=1
has_xvfb=0; command -v Xvfb >/dev/null 2>&1 && has_xvfb=1
has_x11vnc=0; command -v x11vnc >/dev/null 2>&1 && has_x11vnc=1
has_tigervnc=0; (command -v Xvnc >/dev/null 2>&1 || command -v vncserver >/dev/null 2>&1) && has_tigervnc=1

vnc_ports=""
if command -v ss >/dev/null 2>&1; then
  vnc_ports=$(ss -ltnH 2>/dev/null | awk '{print $4}' | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p' | awk '$1>=5900 && $1<=5999' | sort -nu | paste -sd, -)
elif command -v netstat >/dev/null 2>&1; then
  vnc_ports=$(netstat -ltn 2>/dev/null | awk 'NR>2 {print $4}' | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p' | awk '$1>=5900 && $1<=5999' | sort -nu | paste -sd, -)
fi

displays=""
if [ -d /tmp/.X11-unix ]; then
  displays=$(ls -1 /tmp/.X11-unix 2>/dev/null | sed -n 's/^X\([0-9][0-9]*\)$/:\1/p' | sort -u | paste -sd, -)
fi

# A listening port need not equal 5900 + DISPLAY. Only report confirmed
# mappings from the listening process. Never send command lines to the client.
vnc_displays=""
if [ -n "$vnc_ports" ] && command -v ss >/dev/null 2>&1; then
  vnc_displays=$(ss -ltnpH 2>/dev/null | awk '$4 ~ /:59[0-9][0-9]$/ {print $4, $6}' |
    while read -r addr proc; do
      port=$(printf '%s' "$addr" | sed 's/.*://')
      pid=$(printf '%s' "$proc" | sed -n 's/.*pid=\([0-9][0-9]*\),.*/\1/p')
      [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ] || continue
      display=$(tr '\000' '\n' <"/proc/$pid/cmdline" 2>/dev/null | awk '
        NR==1 {vnc=($0 ~ /(^|\/)(Xvnc|Xtigervnc)$/); mirror=($0 ~ /(^|\/)x11vnc$/)}
        (vnc && NR==2 || mirror && prev=="-display") && /^:[0-9]+$/ {print; exit}
        {prev=$0}')
      if [ -n "$display" ]; then printf '%s=%s\n' "$port" "$display"; fi
    done | sort -u | paste -sd, -)
fi

wms=""
for wm in openbox fluxbox xfce4-session icewm i3 twm metacity mate-session; do
  if command -v "$wm" >/dev/null 2>&1; then
    if [ -n "$wms" ]; then wms="$wms,$wm"; else wms="$wm"; fi
  fi
done

pkg_mgr=""
if command -v apt-get >/dev/null 2>&1; then pkg_mgr="apt"
elif command -v dnf >/dev/null 2>&1; then pkg_mgr="dnf"
elif command -v yum >/dev/null 2>&1; then pkg_mgr="yum"
elif command -v pacman >/dev/null 2>&1; then pkg_mgr="pacman"
elif command -v apk >/dev/null 2>&1; then pkg_mgr="apk"
elif command -v zypper >/dev/null 2>&1; then pkg_mgr="zypper"
fi

can_install=0
if [ -n "$pkg_mgr" ]; then
  if [ "$(id -u)" = "0" ]; then
    can_install=1
  elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    can_install=1
  fi
fi

is_wsl=0
wsl_host_ip=""
if grep -qiE 'microsoft|wsl' /proc/sys/kernel/osrelease 2>/dev/null || uname -r 2>/dev/null | grep -qiE 'microsoft|wsl'; then
  is_wsl=1
  if command -v ip >/dev/null 2>&1; then
    wsl_host_ip=$(ip route show default 2>/dev/null | awk 'NR==1 {print $3}')
  fi
  if [ -z "$wsl_host_ip" ] && [ -r /etc/resolv.conf ]; then
    wsl_host_ip=$(awk '/^nameserver[[:space:]]+/ {print $2; exit}' /etc/resolv.conf)
  fi
fi

printf 'PCC_DESKTOP_LINUX_V1\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
  "$host_name" "$has_xvfb" "$has_x11vnc" "$has_tigervnc" "$vnc_ports" "$displays" "$wms" "$can_install" "$pkg_mgr" "$is_wsl" "$wsl_host_ip" "$has_xauth" "$vnc_displays"
`;

export const WSL_WINDOWS_RDP_PROBE_SCRIPT = String.raw`
export LC_ALL=C
PS_BIN=""
if command -v powershell.exe >/dev/null 2>&1; then
  PS_BIN=$(command -v powershell.exe)
elif [ -x /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe ]; then
  PS_BIN="/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
fi
if [ -z "$PS_BIN" ]; then
  exit 1
fi
"$PS_BIN" -NoProfile -NonInteractive -Command "\$ErrorActionPreference='SilentlyContinue';\$deny=(Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server' -Name fDenyTSConnections).fDenyTSConnections;\$port=(Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' -Name PortNumber).PortNumber;if(-not \$port){\$port=3389};\$nla=(Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' -Name UserAuthentication).UserAuthentication;\$svc=(Get-Service -Name TermService).Status;\$en=if(\$deny -eq 0){1}else{0};\$run=if(\$svc -eq 'Running'){1}else{0};\$nl=if(\$nla -eq 0){0}else{1};Write-Output ('PCC_DESKTOP_WIN_V1' + [char]9 + \$env:COMPUTERNAME + [char]9 + \$en + [char]9 + \$port + [char]9 + \$run + [char]9 + \$nl + [char]9 + \$env:USERNAME)"
`;

export const WINDOWS_RDP_PROBE_COMMAND = [
  "powershell",
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "\"$ErrorActionPreference='SilentlyContinue';"
    + "$deny=(Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server' -Name fDenyTSConnections).fDenyTSConnections;"
    + "$port=(Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp' -Name PortNumber).PortNumber;"
    + "if(-not $port){$port=3389};"
    + "$nla=(Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp' -Name UserAuthentication).UserAuthentication;"
    + "$svc=(Get-Service -Name TermService).Status;"
    + "$en=if($deny -eq 0){1}else{0};"
    + "$run=if($svc -eq 'Running'){1}else{0};"
    + "$nl=if($nla -eq 0){0}else{1};"
    + "Write-Output ('PCC_DESKTOP_WIN_V1' + [char]9 + $env:COMPUTERNAME + [char]9 + $en + [char]9 + $port + [char]9 + $run + [char]9 + $nl + [char]9 + $env:USERNAME)\"",
].join(" ");

const PackageManagerSchema = z.enum(["apt", "dnf", "yum", "pacman", "apk", "zypper"]);

export function parseLinuxDesktopProbe(
  output: string,
): {
  hostname: string | null;
  linux: PccRemoteDesktopLinuxProbe;
  isWsl: boolean;
  wslHostIp: string | null;
} | null {
  const lines = output.split(/\r?\n/);
  const marker = lines.findLast((line) => line.startsWith("PCC_DESKTOP_LINUX_V1\t"));
  if (!marker) return null;
  const parts = marker.split("\t").slice(1);
  if (parts.length < 9) return null;

  const [
    rawHost,
    rawXvfb,
    rawX11vnc,
    rawTigerVnc,
    rawPorts,
    rawDisplays,
    rawWms,
    rawCanInstall,
    rawPkgMgr,
    rawIsWsl,
    rawWslHostIp,
    rawXauth,
    rawVncDisplays,
  ] = parts;

  const existingVncPorts = (rawPorts ?? "")
    .split(",")
    .map((token) => Number.parseInt(token.trim(), 10))
    .filter((port) => Number.isInteger(port) && port >= 5900 && port <= 5999);

  const existingDisplays = (rawDisplays ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter((disp) => /^:\d+$/.test(disp));

  const vncDisplays: Record<number, string> = {};
  const ambiguous = new Set<number>();
  for (const mapping of (rawVncDisplays ?? "").split(",")) {
    const match = /^(59[0-9]{2})=(:[0-9]+)$/.exec(mapping);
    if (!match) continue;
    const port = Number(match[1]);
    const display = match[2];
    if (!existingVncPorts.includes(port) || ambiguous.has(port)) continue;
    if (!existingDisplays.includes(display) || (vncDisplays[port] && vncDisplays[port] !== display)) {
      delete vncDisplays[port];
      ambiguous.add(port);
    } else {
      vncDisplays[port] = display;
    }
  }

  const windowManagers = (rawWms ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);

  const pkgParsed = PackageManagerSchema.safeParse((rawPkgMgr ?? "").trim());
  const trimmedWslIp = (rawWslHostIp ?? "").trim();

  return {
    hostname: rawHost?.trim() || null,
    isWsl: rawIsWsl === "1",
    wslHostIp: trimmedWslIp && isPrivateOrLoopbackIpv4(trimmedWslIp) ? trimmedWslIp : null,
    linux: {
      vncDisplays,
      hasXauth: rawXauth === "1",
      hasXvfb: rawXvfb === "1",
      hasX11vnc: rawX11vnc === "1",
      hasTigerVnc: rawTigerVnc === "1",
      existingVncPorts,
      existingDisplays,
      windowManagers,
      canAutoInstall: rawCanInstall === "1",
      packageManager: pkgParsed.success ? pkgParsed.data : null,
    },
  };
}

export function parseWindowsDesktopProbe(
  output: string,
): { hostname: string | null; windows: PccRemoteDesktopWindowsProbe } | null {
  const lines = output.split(/\r?\n/);
  const marker = lines.findLast((line) => line.startsWith("PCC_DESKTOP_WIN_V1\t"));
  if (!marker) return null;
  const parts = marker.split("\t").slice(1);
  if (parts.length < 6) return null;

  const [rawHost, rawEnabled, rawPort, rawRunning, rawNla, rawUsername] = parts;
  const parsedPort = Number.parseInt((rawPort ?? "").trim(), 10);
  const rdpPort = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
    ? parsedPort
    : DEFAULT_RDP_PORT;

  return {
    hostname: rawHost?.trim() || null,
    windows: {
      rdpEnabled: rawEnabled === "1",
      rdpPort,
      termServiceRunning: rawRunning === "1",
      nlaEnabled: rawNla === "1",
      defaultUsername: rawUsername?.trim() || null,
    },
  };
}

export async function probePccRemoteDesktop(
  rawProfileId: unknown,
): Promise<PccRemoteDesktopProbeResult> {
  const target = resolveProfileTarget(rawProfileId);
  if (!target) {
    return { ok: false, error: "profile_unavailable" };
  }

  // Step 1: Detect POSIX OS via `uname -s`. Windows OpenSSH with cmd/PowerShell
  // exits non-zero here; Git Bash/MSYS returns MINGW*/MSYS*/CYGWIN*.
  const unameRes = await runSshCommand(target, "uname -s", { timeoutMs: 12_000 });
  if (unameRes.timedOut) {
    return { ok: false, error: "timeout" };
  }

  const unameOut = unameRes.stdout.trim();
  if (unameRes.ok && unameOut === "Linux") {
    const linuxRes = await runSshCommand(target, "sh -s", {
      stdin: LINUX_DESKTOP_PROBE_SCRIPT,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (linuxRes.timedOut) return { ok: false, error: "timeout" };
    if (!linuxRes.ok) {
      return { ok: false, error: "ssh_failed", message: redactProvisionOutput(linuxRes.stderr) };
    }
    const parsed = parseLinuxDesktopProbe(linuxRes.stdout);
    if (!parsed) {
      return { ok: false, error: "ssh_failed", message: "Invalid Linux desktop probe output" };
    }

    // If SSH landed inside WSL on a Windows host, probe Windows native RDP via WSL interop
    // and resolve whether RDP is reachable on 127.0.0.1 (WSL1/mirrored) or the WSL2 gateway IP.
    if (parsed.isWsl) {
      const wslWinRes = await runSshCommand(target, "sh -s", {
        stdin: WSL_WINDOWS_RDP_PROBE_SCRIPT,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      const parsedWin = wslWinRes.ok ? parseWindowsDesktopProbe(wslWinRes.stdout) : null;
      const rdpPort = parsedWin?.windows.rdpPort ?? DEFAULT_RDP_PORT;

      let rdpTargetHost = "127.0.0.1";
      if (parsed.wslHostIp) {
        const reachScript = `
if (exec 3<>/dev/tcp/127.0.0.1/${rdpPort}) >/dev/null 2>&1; then
  printf '127.0.0.1\\n'
elif (exec 3<>/dev/tcp/${parsed.wslHostIp}/${rdpPort}) >/dev/null 2>&1; then
  printf '${parsed.wslHostIp}\\n'
else
  printf '127.0.0.1\\n'
fi
`;
        const reachRes = await runSshCommand(target, "bash -s", {
          stdin: reachScript,
          timeoutMs: 6_000,
        });
        const candidate = reachRes.stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
        if (isPrivateOrLoopbackIpv4(candidate)) {
          rdpTargetHost = candidate;
        }
      }

      if (parsedWin) {
        return {
          ok: true,
          probe: {
            os: "windows",
            isWsl: true,
            hostname: parsedWin.hostname ?? parsed.hostname,
            recommendedProtocol: "rdp",
            windows: {
              ...parsedWin.windows,
              rdpTargetHost,
            },
            linux: parsed.linux,
          },
        };
      }
    }

    return {
      ok: true,
      probe: {
        os: "linux",
        hostname: parsed.hostname,
        recommendedProtocol: "vnc",
        linux: parsed.linux,
      },
    };
  }

  if (unameRes.ok && unameOut === "Darwin") {
    return {
      ok: true,
      probe: {
        os: "darwin",
        hostname: null,
        recommendedProtocol: null,
      },
    };
  }

  // Either uname returned MINGW/MSYS/CYGWIN or failed because remote shell is Windows cmd/PowerShell.
  const winRes = await runSshCommand(target, WINDOWS_RDP_PROBE_COMMAND, {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (winRes.timedOut) {
    return { ok: false, error: "timeout" };
  }
  if (winRes.ok) {
    const parsed = parseWindowsDesktopProbe(winRes.stdout);
    if (parsed) {
      return {
        ok: true,
        probe: {
          os: "windows",
          hostname: parsed.hostname,
          recommendedProtocol: "rdp",
          windows: parsed.windows,
        },
      };
    }
  }

  if (!unameRes.ok && !winRes.ok) {
    return {
      ok: false,
      error: "ssh_failed",
      message: redactProvisionOutput(winRes.stderr || unameRes.stderr),
    };
  }

  return {
    ok: false,
    error: "unsupported_os",
    message: unameOut || "Unrecognized remote operating system",
  };
}

// ── Linux Xvfb + x11vnc on-demand launcher ──

const VNC_PASSWORD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function generateEphemeralVncPassword(length = 8): string {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += VNC_PASSWORD_ALPHABET[bytes[i]! % VNC_PASSWORD_ALPHABET.length]!;
  }
  return out;
}

export function buildLinuxStartXvfbScript(
  sessionTag: string,
  width: number,
  height: number,
  vncPassword: string,
): string {
  // Script is piped over SSH stdin (`sh -s`), so the ephemeral password never
  // appears in local or remote process argv (`ps`). `x11vnc -passwdfile` reads
  // the 0600 temp file directly without requiring a TTY (`-storepasswd`).
  return `
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.local/bin:$PATH"

if ! command -v Xvfb >/dev/null 2>&1 || ! command -v x11vnc >/dev/null 2>&1 || ! command -v xauth >/dev/null 2>&1; then
  printf 'PCC_DESKTOP_MISSING_DEPS\\n'
  exit 0
fi

SESSION_TAG='${sessionTag}'
TMP_DIR="/tmp/pcc-remote-desktop-$SESSION_TAG"
umask 077
mkdir "$TMP_DIR" || exit 1
trap 'rm -rf "$TMP_DIR"' EXIT
PASS_FILE="$TMP_DIR/vnc.pass"

cat >"$PASS_FILE" <<'PCC_VNC_PASS_EOF' || exit 1
${vncPassword}
PCC_VNC_PASS_EOF
chmod 600 "$PASS_FILE" || exit 1

DISP_NUM=""
for n in $(seq 99 -1 80); do
  if [ ! -e "/tmp/.X11-unix/X$n" ] && [ ! -e "/tmp/.X$n-lock" ]; then
    DISP_NUM="$n"
    break
  fi
done
if [ -z "$DISP_NUM" ]; then
  printf 'PCC_DESKTOP_ERROR\\tno_free_display\\n'
  exit 1
fi

PORT_NUM=""
for p in $(seq 5920 5999); do
  busy=0
  if command -v ss >/dev/null 2>&1; then
    ss -ltnH 2>/dev/null | grep -qE "[:.]$p[[:space:]]" && busy=1
  fi
  if [ "$busy" = "0" ]; then
    PORT_NUM="$p"
    break
  fi
done
if [ -z "$PORT_NUM" ]; then
  printf 'PCC_DESKTOP_ERROR\\tno_free_port\\n'
  exit 1
fi

export XAUTHORITY="$TMP_DIR/Xauthority"
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]')
if ! printf '%s' "$cookie" | grep -Eq '^[0-9a-f]{32}$'; then exit 1; fi
xauth -q -f "$XAUTHORITY" <<PCC_XAUTH_EOF || exit 1
add :$DISP_NUM MIT-MAGIC-COOKIE-1 $cookie
PCC_XAUTH_EOF
unset cookie
[ -s "$XAUTHORITY" ] || exit 1
nohup Xvfb ":$DISP_NUM" -screen 0 ${width}x${height}x24 -auth "$XAUTHORITY" -nolisten tcp >"$TMP_DIR/xvfb.log" 2>&1 </dev/null &
XVFB_PID=$!

ready=0
for _ in $(seq 1 40); do
  kill -0 "$XVFB_PID" >/dev/null 2>&1 || break
  if [ -S "/tmp/.X11-unix/X$DISP_NUM" ]; then
    ready=1
    break
  fi
  sleep 0.15
done
if [ "$ready" != "1" ]; then
  kill "$XVFB_PID" >/dev/null 2>&1 || true
  printf 'PCC_DESKTOP_ERROR\\txvfb_start_failed\\n'
  exit 1
fi

export DISPLAY=":$DISP_NUM"
if command -v xsetroot >/dev/null 2>&1; then
  xsetroot -solid "#263244" -cursor_name left_ptr >/dev/null 2>&1 || true
fi

WM_PID=0
if command -v openbox >/dev/null 2>&1; then
  nohup openbox >"$TMP_DIR/wm.log" 2>&1 </dev/null &
  WM_PID=$!
elif command -v fluxbox >/dev/null 2>&1; then
  nohup fluxbox >"$TMP_DIR/wm.log" 2>&1 </dev/null &
  WM_PID=$!
elif command -v xfce4-session >/dev/null 2>&1; then
  nohup xfce4-session >"$TMP_DIR/wm.log" 2>&1 </dev/null &
  WM_PID=$!
elif command -v icewm >/dev/null 2>&1; then
  nohup icewm >"$TMP_DIR/wm.log" 2>&1 </dev/null &
  WM_PID=$!
elif command -v twm >/dev/null 2>&1; then
  nohup twm >"$TMP_DIR/wm.log" 2>&1 </dev/null &
  WM_PID=$!
fi

sleep 0.25

PANEL_PID=0
if command -v tint2 >/dev/null 2>&1; then
  nohup tint2 >"$TMP_DIR/panel.log" 2>&1 </dev/null &
  PANEL_PID=$!
elif command -v lxpanel >/dev/null 2>&1; then
  nohup lxpanel >"$TMP_DIR/panel.log" 2>&1 </dev/null &
  PANEL_PID=$!
fi

TERM_PID=0
if command -v xterm >/dev/null 2>&1; then
  nohup xterm -fa Monospace -fs 11 -bg "#0f172a" -fg "#e2e8f0" -geometry 100x28+48+48 -title "PCC Remote Terminal (:$DISP_NUM)" >"$TMP_DIR/term.log" 2>&1 </dev/null &
  TERM_PID=$!
elif command -v xfce4-terminal >/dev/null 2>&1; then
  nohup xfce4-terminal --geometry=100x28+48+48 >"$TMP_DIR/term.log" 2>&1 </dev/null &
  TERM_PID=$!
elif command -v lxterminal >/dev/null 2>&1; then
  nohup lxterminal --geometry=100x28 >"$TMP_DIR/term.log" 2>&1 </dev/null &
  TERM_PID=$!
elif command -v x-terminal-emulator >/dev/null 2>&1; then
  nohup x-terminal-emulator >"$TMP_DIR/term.log" 2>&1 </dev/null &
  TERM_PID=$!
fi

nohup x11vnc -display ":$DISP_NUM" -localhost -rfbport "$PORT_NUM" -passwdfile "$PASS_FILE" -forever -shared -noxdamage -noxfixes -repeat >"$TMP_DIR/x11vnc.log" 2>&1 </dev/null &
VNC_PID=$!

vnc_ready=0
for _ in $(seq 1 40); do
  if ! kill -0 "$VNC_PID" >/dev/null 2>&1; then
    break
  fi
  if command -v ss >/dev/null 2>&1; then
    if ss -ltnH 2>/dev/null | grep -qE "[:.]$PORT_NUM[[:space:]]"; then
      vnc_ready=1
      break
    fi
  else
    sleep 0.4
    if kill -0 "$VNC_PID" >/dev/null 2>&1; then vnc_ready=1; fi
    break
  fi
  sleep 0.15
done

if [ "$vnc_ready" != "1" ]; then
  for pid in "$VNC_PID" "$TERM_PID" "$PANEL_PID" "$WM_PID" "$XVFB_PID"; do
    if [ "$pid" -gt 0 ]; then kill "$pid" >/dev/null 2>&1 || true; fi
  done
  printf 'PCC_DESKTOP_ERROR\\tx11vnc_start_failed\\n'
  exit 1
fi

trap - EXIT
printf 'PCC_DESKTOP_XVFB_V1\\t:%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' \\
  "$DISP_NUM" "$PORT_NUM" "$XVFB_PID" "$WM_PID" "$VNC_PID" "$TMP_DIR" "$PANEL_PID" "$TERM_PID"
`;
}

export function parseLinuxXvfbStartOutput(output: string):
  | { kind: "ready"; display: string; port: number; pids: number[]; tmpDir: string }
  | { kind: "missing_deps" }
  | { kind: "error"; reason: string } {
  const lines = output.split(/\r?\n/);
  if (lines.some((line) => line.trim() === "PCC_DESKTOP_MISSING_DEPS")) {
    return { kind: "missing_deps" };
  }
  const errLine = lines.findLast((line) => line.startsWith("PCC_DESKTOP_ERROR\t"));
  if (errLine) {
    return { kind: "error", reason: errLine.slice("PCC_DESKTOP_ERROR\t".length).trim() || "unknown" };
  }
  const readyLine = lines.findLast((line) => line.startsWith("PCC_DESKTOP_XVFB_V1\t"));
  if (!readyLine) {
    return { kind: "error", reason: "invalid_output" };
  }
  const parts = readyLine.split("\t").slice(1);
  if (parts.length < 6) {
    return { kind: "error", reason: "invalid_output" };
  }
  const [display, rawPort, rawXvfbPid, rawWmPid, rawVncPid, tmpDir, rawPanelPid, rawTermPid] = parts;
  const port = Number.parseInt(rawPort ?? "", 10);
  if (!display || !/^:\d+$/.test(display) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    return { kind: "error", reason: "invalid_output" };
  }
  if (!tmpDir || !/^\/tmp\/pcc-remote-desktop-[A-Za-z0-9_-]+$/.test(tmpDir)) {
    return { kind: "error", reason: "invalid_tmp_dir" };
  }
  const pids = [rawVncPid, rawTermPid, rawPanelPid, rawWmPid, rawXvfbPid]
    .map((value) => Number.parseInt(value ?? "", 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
  return { kind: "ready", display, port, pids, tmpDir };
}

async function teardownRemoteXvfb(
  target: ResolvedProfileTarget,
  xvfb: RemoteXvfbHandle,
): Promise<void> {
  if (!/^\/tmp\/pcc-remote-desktop-[A-Za-z0-9_-]+$/.test(xvfb.tmpDir)) return;
  const pidList = xvfb.pids.filter((p) => Number.isInteger(p) && p > 0).join(" ");
  const script = `
${pidList ? `kill ${pidList} >/dev/null 2>&1 || true` : ""}
sleep 0.2
${pidList ? `kill -9 ${pidList} >/dev/null 2>&1 || true` : ""}
rm -rf '${xvfb.tmpDir}' >/dev/null 2>&1 || true
`;
  await runSshCommand(target, "sh -s", { stdin: script, timeoutMs: 8_000 });
}

// ── Session lifecycle ──

export async function startPccRemoteDesktop(
  rawRequest: unknown,
  callbacks?: { onStatus?: (event: PccRemoteDesktopStatusEvent) => void },
): Promise<PccRemoteDesktopStartResult> {
  const parsedReq = PccRemoteDesktopStartRequestSchema.safeParse(rawRequest);
  if (!parsedReq.success) {
    return { ok: false, error: "profile_unavailable", message: parsedReq.error.issues[0]?.message };
  }

  const req = parsedReq.data;
  const target = resolveProfileTarget(req.profileId);
  if (!target) {
    return { ok: false, error: "profile_unavailable" };
  }

  const width = req.width ?? DEFAULT_WIDTH;
  const height = req.height ?? DEFAULT_HEIGHT;

  // Stop any existing desktop session for the same profile to avoid leaking tunnels.
  for (const [existingId, existing] of activeSessions) {
    if (existing.target.profileId === target.profileId) {
      await stopPccRemoteDesktop(existingId);
    }
  }

  const probeResult = await probePccRemoteDesktop(target.profileId);
  if (!probeResult.ok) {
    return {
      ok: false,
      error: probeResult.error === "timeout" ? "timeout" : probeResult.error === "unsupported_os" ? "unsupported_os" : "ssh_failed",
      message: probeResult.message,
    };
  }

  const { probe } = probeResult;
  const sessionId = crypto.randomBytes(12).toString("base64url");
  const proxyToken = crypto.randomBytes(24).toString("base64url");

  let protocol: "vnc" | "rdp";
  if (req.protocol && req.protocol !== "auto") {
    protocol = req.protocol;
  } else if (probe.os === "windows") {
    protocol = "rdp";
  } else if (probe.os === "linux") {
    protocol = "vnc";
  } else {
    return {
      ok: false,
      error: "unsupported_os",
      message: `Remote OS "${probe.os}" is not supported for embedded desktop`,
    };
  }

  let remotePort: number;
  let remoteTargetHost = "127.0.0.1";
  let mode: "existing-vnc" | "xvfb" | "rdp";
  let vncPassword: string | undefined;
  let remoteDisplay: string | null = null;
  let remoteXvfb: RemoteXvfbHandle | undefined;
  let rdpDefaultUsername: string | null = null;

  if (protocol === "rdp") {
    const winInfo = probe.windows;
    if (winInfo && (!winInfo.rdpEnabled || !winInfo.termServiceRunning)) {
      return {
        ok: false,
        error: "rdp_disabled",
        message: !winInfo.rdpEnabled
          ? "Windows Remote Desktop (RDP) is disabled on the remote host."
          : "Windows Remote Desktop Services (TermService) is not running.",
      };
    }
    remotePort = req.rdpPort ?? winInfo?.rdpPort ?? DEFAULT_RDP_PORT;
    if (winInfo?.rdpTargetHost && isPrivateOrLoopbackIpv4(winInfo.rdpTargetHost)) {
      remoteTargetHost = winInfo.rdpTargetHost;
    }
    mode = "rdp";
    rdpDefaultUsername = winInfo?.defaultUsername ?? null;
  } else {
    // Linux VNC / Xvfb flow
    const linuxInfo = probe.linux;
    const requestedLinuxMode = req.linuxMode ?? "auto";
    const existingPorts = linuxInfo?.existingVncPorts ?? [];
    const chosenExistingPort = req.vncPort ?? existingPorts[0];

    if (
      (requestedLinuxMode === "existing-vnc" && chosenExistingPort)
      || (requestedLinuxMode === "auto" && chosenExistingPort !== undefined)
    ) {
      remotePort = chosenExistingPort;
      mode = "existing-vnc";
      remoteDisplay = linuxInfo?.vncDisplays[remotePort] ?? null;
    } else {
      // Launch on-demand Xvfb + x11vnc bound strictly to localhost
      const missing: string[] = [];
      if (linuxInfo && !linuxInfo.hasXauth) missing.push("xauth");
      if (linuxInfo && !linuxInfo.hasXvfb) missing.push("xvfb");
      if (linuxInfo && !linuxInfo.hasX11vnc) missing.push("x11vnc");
      if (missing.length > 0) {
        return {
          ok: false,
          error: "vnc_dependencies_missing",
          missingPackages: missing,
          message: `Missing remote Linux packages: ${missing.join(", ")}`,
        };
      }

      // Standard VNC (RFB) passwords are max 8 alphanumeric characters.
      vncPassword = generateEphemeralVncPassword(8);
      const startScript = buildLinuxStartXvfbScript(sessionId, width, height, vncPassword);
      const startRes = await runSshCommand(target, "sh -s", {
        stdin: startScript,
        timeoutMs: START_XVFB_TIMEOUT_MS,
      });

      if (startRes.timedOut) {
        return { ok: false, error: "timeout" };
      }

      const parsedStart = parseLinuxXvfbStartOutput(startRes.stdout);
      if (parsedStart.kind === "missing_deps") {
        return {
          ok: false,
          error: "vnc_dependencies_missing",
          missingPackages: ["xvfb", "x11vnc", "xauth"],
          message: "Xvfb, x11vnc, or xauth is not installed on the remote Linux host.",
        };
      }
      if (parsedStart.kind === "error") {
        return {
          ok: false,
          error: "ssh_failed",
          message: `Failed to start remote Xvfb/x11vnc (${parsedStart.reason})`,
        };
      }

      remotePort = parsedStart.port;
      remoteDisplay = parsedStart.display;
      mode = "xvfb";
      remoteXvfb = {
        display: parsedStart.display,
        pids: parsedStart.pids,
        tmpDir: parsedStart.tmpDir,
      };
    }
  }

  // Open SSH local port forward: 127.0.0.1:<localTunnelPort> -> 127.0.0.1:<remotePort>
  let localTunnelPort: number;
  try {
    localTunnelPort = await reserveLoopbackPort();
  } catch (err) {
    if (remoteXvfb) await teardownRemoteXvfb(target, remoteXvfb);
    return {
      ok: false,
      error: "tunnel_failed",
      message: err instanceof Error ? err.message : "Could not allocate local port",
    };
  }

  const tunnelSpec = buildSshTunnelSpawnSpec(
    target.sshCommand,
    target.host,
    localTunnelPort,
    remotePort,
    remoteTargetHost,
  );
  const tunnelProc = spawn(tunnelSpec.command, tunnelSpec.args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
    env: buildSanitizedSshEnv(),
  });

  let tunnelStderr = "";
  tunnelProc.stderr?.on("data", (chunk: Buffer) => {
    if (tunnelStderr.length < 4096) {
      tunnelStderr += chunk.toString("utf8");
    }
  });

  const tunnelReady = await waitForLoopbackTcp(
    localTunnelPort,
    tunnelProc,
    TUNNEL_READY_TIMEOUT_MS,
  );

  if (!tunnelReady) {
    try {
      tunnelProc.kill("SIGKILL");
    } catch {
      // Tunnel process may already have exited.
    }
    if (remoteXvfb) await teardownRemoteXvfb(target, remoteXvfb);
    return {
      ok: false,
      error: "tunnel_failed",
      message: redactProvisionOutput(tunnelStderr) || "SSH port-forwarding tunnel failed to connect",
    };
  }

  let bridge: LoopbackBridgeHandle;
  try {
    if (protocol === "rdp") {
      bridge = await createRdpCleanPathBridge({
        targetHost: "127.0.0.1",
        targetPort: localTunnelPort,
        expectedToken: proxyToken,
        reportedServerAddr: `127.0.0.1:${remotePort}`,
      });
    } else {
      bridge = await createVncTcpBridge({
        targetHost: "127.0.0.1",
        targetPort: localTunnelPort,
        expectedToken: proxyToken,
      });
    }
  } catch (err) {
    try {
      tunnelProc.kill("SIGKILL");
    } catch {
      // Tunnel process may already have exited.
    }
    if (remoteXvfb) await teardownRemoteXvfb(target, remoteXvfb);
    return {
      ok: false,
      error: "tunnel_failed",
      message: err instanceof Error ? err.message : "Failed to start local WebSocket bridge",
    };
  }

  const session: PccRemoteDesktopSession = {
    sessionId,
    profileId: target.profileId,
    os: protocol === "vnc" && probe.isWsl ? "linux" : probe.os,
    protocol,
    mode,
    wsUrl: bridge.wsUrl,
    proxyToken,
    ...(vncPassword ? { vncPassword } : {}),
    ...(protocol === "rdp" ? { rdpDestination: `127.0.0.1:${localTunnelPort}`, rdpDefaultUsername } : {}),
    ...(remoteDisplay ? { remoteDisplay } : {}),
    ...(remoteXvfb ? { xauthorityPath: `${remoteXvfb.tmpDir}/Xauthority` } : {}),
    remotePort,
    width,
    height,
  };

  const entry: ActiveDesktopSession = {
    session,
    target,
    localTunnelPort,
    tunnelProc,
    bridge,
    remoteXvfb,
    stopping: false,
  };
  activeSessions.set(sessionId, entry);

  tunnelProc.once("exit", () => {
    if (entry.stopping) return;
    log("pcc-remote-desktop: SSH tunnel exited unexpectedly", { sessionId, profileId: target.profileId });
    void stopPccRemoteDesktop(sessionId);
    callbacks?.onStatus?.({
      sessionId,
      profileId: target.profileId,
      state: "closed",
      message: "SSH tunnel closed",
    });
  });

  callbacks?.onStatus?.({
    sessionId,
    profileId: target.profileId,
    state: "ready",
  });

  return { ok: true, session };
}

export async function stopPccRemoteDesktop(rawSessionId: unknown): Promise<{ ok: boolean }> {
  const parsed = PccRemoteDesktopSessionIdSchema.safeParse(rawSessionId);
  if (!parsed.success) return { ok: false };

  const entry = activeSessions.get(parsed.data);
  if (!entry) return { ok: true };

  entry.stopping = true;
  activeSessions.delete(parsed.data);

  try {
    await entry.bridge.close();
  } catch {
    // Bridge server may already be closed.
  }

  try {
    if (!entry.tunnelProc.killed) {
      entry.tunnelProc.kill("SIGTERM");
      setTimeout(() => {
        try {
          if (entry.tunnelProc.exitCode === null && entry.tunnelProc.signalCode === null) {
            entry.tunnelProc.kill("SIGKILL");
          }
        } catch {
          // Process already dead.
        }
      }, 1_500).unref();
    }
  } catch {
    // Tunnel process already dead.
  }

  if (entry.remoteXvfb) {
    try {
      await teardownRemoteXvfb(entry.target, entry.remoteXvfb);
    } catch {
      // Best-effort remote cleanup on disconnect.
    }
  }

  if (entry.rdpTempFile) {
    try {
      fs.rmSync(entry.rdpTempFile, { force: true });
    } catch {
      // Temp .rdp file may already be cleaned up.
    }
  }

  return { ok: true };
}

export async function stopAllPccRemoteDesktops(): Promise<void> {
  const ids = Array.from(activeSessions.keys());
  await Promise.all(ids.map((id) => stopPccRemoteDesktop(id)));
}

// ── Linux one-click Xvfb + x11vnc + openbox provisioner ──

export function buildLinuxDesktopInstallCommand(
  packageManager: PccRemoteDesktopLinuxPackageManager,
  useSudo: boolean,
): string {
  const prefix = useSudo ? "sudo " : "";
  switch (packageManager) {
    case "apt":
      return `${prefix}apt-get update -qq && ${prefix}DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xvfb x11vnc xauth openbox xterm x11-xserver-utils tint2`;
    case "dnf":
      return `${prefix}dnf install -y xorg-x11-server-Xvfb x11vnc xorg-x11-xauth openbox xterm xsetroot`;
    case "yum":
      return `${prefix}yum install -y xorg-x11-server-Xvfb x11vnc xorg-x11-xauth openbox xterm xsetroot`;
    case "pacman":
      return `${prefix}pacman -Sy --noconfirm xorg-server-xvfb x11vnc xorg-xauth openbox xterm xorg-xsetroot`;
    case "apk":
      return `${prefix}apk add --no-cache xvfb x11vnc xauth openbox xterm xsetroot`;
    case "zypper":
      return `${prefix}zypper --non-interactive install xorg-x11-server-extra x11vnc xauth openbox xterm xsetroot`;
  }
}

export async function provisionPccRemoteDesktop(
  rawRequest: unknown,
  callbacks?: { onProgress?: (event: PccRemoteDesktopProvisionProgressEvent) => void },
): Promise<PccRemoteDesktopProvisionResult> {
  const parsedReq = PccRemoteDesktopProvisionRequestSchema.safeParse(rawRequest);
  if (!parsedReq.success) {
    return { ok: false, output: "", errorCode: "profile_unavailable" };
  }

  const { runId, profileId } = parsedReq.data;
  const target = resolveProfileTarget(profileId);
  if (!target) {
    return { ok: false, output: "", errorCode: "profile_unavailable" };
  }

  const emit = (event: Omit<PccRemoteDesktopProvisionProgressEvent, "runId">) => {
    callbacks?.onProgress?.({ runId, ...event });
  };

  emit({ step: "detect", status: "running", message: "Inspecting remote Linux host..." });
  const probe = await probePccRemoteDesktop(profileId);
  if (!probe.ok) {
    const errorCode: PccRemoteDesktopProvisionErrorCode = probe.error === "timeout"
      ? "timeout"
      : probe.error === "unsupported_os"
        ? "unsupported_os"
        : "ssh_failed";
    emit({ step: "detect", status: "error", message: probe.message ?? errorCode });
    return { ok: false, output: probe.message ?? "", errorCode };
  }

  if ((probe.probe.os !== "linux" && !probe.probe.isWsl) || !probe.probe.linux) {
    emit({ step: "detect", status: "error", message: "Auto-install is only supported on Linux hosts." });
    return { ok: false, output: "", errorCode: "unsupported_os" };
  }

  const { packageManager, canAutoInstall } = probe.probe.linux;
  if (!packageManager) {
    emit({ step: "detect", status: "error", message: "No supported Linux package manager found." });
    return { ok: false, output: "", errorCode: "no_package_manager" };
  }

  const manualCommand = buildLinuxDesktopInstallCommand(packageManager, true);
  if (!canAutoInstall) {
    emit({
      step: "detect",
      status: "error",
      message: "Passwordless sudo is unavailable. Run the install command manually over SSH.",
    });
    return {
      ok: false,
      output: "",
      manualCommand,
      errorCode: "sudo_required",
    };
  }

  emit({ step: "detect", status: "done", message: `Detected ${packageManager}` });
  emit({ step: "install", status: "running", message: "Installing Xvfb, x11vnc, and openbox..." });

  const installScript = `
export LC_ALL=C
SUDO=""
if [ "$(id -u)" != "0" ]; then SUDO="sudo -n"; fi
case "${packageManager}" in
  apt)
    $SUDO apt-get update -qq && $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y xvfb x11vnc xauth openbox xterm x11-xserver-utils && ($SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y tint2 || true)
    ;;
  dnf)
    $SUDO dnf install -y xorg-x11-server-Xvfb x11vnc xorg-x11-xauth openbox xterm xsetroot
    ;;
  yum)
    $SUDO yum install -y xorg-x11-server-Xvfb x11vnc xorg-x11-xauth openbox xterm xsetroot
    ;;
  pacman)
    $SUDO pacman -Sy --noconfirm xorg-server-xvfb x11vnc xorg-xauth openbox xterm xorg-xsetroot
    ;;
  apk)
    $SUDO apk add --no-cache xvfb x11vnc xauth openbox xterm xsetroot
    ;;
  zypper)
    $SUDO zypper --non-interactive install xorg-x11-server-extra x11vnc xauth openbox xterm xsetroot
    ;;
esac
`;

  const { command, args } = buildSshSpawnSpec(target.sshCommand, target.host, "sh -s");
  const installOutcome = await new Promise<{ code: number | null; output: string; timedOut: boolean }>((resolve) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: buildSanitizedSshEnv(),
    });
    let combined = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }, PROVISION_TIMEOUT_MS);

    const onChunk = (buf: Buffer) => {
      const cleaned = redactProvisionOutput(buf.toString("utf8"));
      if (cleaned) {
        combined += cleaned;
        emit({ step: "install", status: "running", chunk: cleaned });
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.stdin?.on("error", () => {
      // Child may exit before consuming stdin.
    });
    child.stdin?.end(installScript);

    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, output: combined || err.message, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output: redactProvisionOutput(combined), timedOut });
    });
  });

  if (installOutcome.timedOut) {
    emit({ step: "install", status: "error", message: "Installation timed out" });
    return { ok: false, output: installOutcome.output, manualCommand, errorCode: "timeout" };
  }
  if (installOutcome.code !== 0) {
    emit({ step: "install", status: "error", message: `Installer exited with code ${installOutcome.code ?? -1}` });
    return { ok: false, output: installOutcome.output, manualCommand, errorCode: "install_failed" };
  }

  emit({ step: "install", status: "done" });
  emit({ step: "verify", status: "running", message: "Verifying Xvfb and x11vnc..." });

  const verify = await probePccRemoteDesktop(profileId);
  if (!verify.ok || !verify.probe.linux?.hasXvfb || !verify.probe.linux.hasX11vnc || !verify.probe.linux.hasXauth) {
    emit({ step: "verify", status: "error", message: "Xvfb, x11vnc, or xauth still missing after install" });
    return { ok: false, output: installOutcome.output, manualCommand, errorCode: "install_failed" };
  }

  emit({ step: "verify", status: "done", message: "Remote desktop environment ready" });
  return { ok: true, output: installOutcome.output };
}

// ── Launch GUI app inside an active Linux X11 desktop session ──

export async function launchPccRemoteDesktopApp(
  rawRequest: unknown,
): Promise<PccRemoteDesktopLaunchAppResult> {
  const parsed = PccRemoteDesktopLaunchAppRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    return { ok: false, error: "invalid_command", message: parsed.error.issues[0]?.message };
  }

  const { sessionId, preset, command } = parsed.data;
  const entry = activeSessions.get(sessionId);
  if (!entry) {
    return { ok: false, error: "session_not_found" };
  }
  const display = entry.session.remoteDisplay;
  if (entry.session.os !== "linux" || !display || !/^:\d+$/.test(display)) {
    return { ok: false, error: "unsupported_mode" };
  }

  const xauthority = entry.session.xauthorityPath
    ? `export XAUTHORITY='${entry.session.xauthorityPath}'`
    : "";
  let script: string;
  if (preset === "terminal") {
    script = `
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.local/bin:$PATH"
export DISPLAY='${display}'
${xauthority}

launch_term() {
  if command -v xterm >/dev/null 2>&1; then
    nohup xterm -fa Monospace -fs 11 -bg "#0f172a" -fg "#e2e8f0" -geometry 100x28+60+60 -title "PCC Remote Terminal (${display})" >/dev/null 2>&1 </dev/null &
    printf 'PCC_APP_OK\\txterm\\n'
    return 0
  elif command -v xfce4-terminal >/dev/null 2>&1; then
    nohup xfce4-terminal --geometry=100x28+60+60 >/dev/null 2>&1 </dev/null &
    printf 'PCC_APP_OK\\txfce4-terminal\\n'
    return 0
  elif command -v lxterminal >/dev/null 2>&1; then
    nohup lxterminal --geometry=100x28 >/dev/null 2>&1 </dev/null &
    printf 'PCC_APP_OK\\tlxterminal\\n'
    return 0
  elif command -v gnome-terminal >/dev/null 2>&1; then
    nohup gnome-terminal >/dev/null 2>&1 </dev/null &
    printf 'PCC_APP_OK\\tgnome-terminal\\n'
    return 0
  elif command -v x-terminal-emulator >/dev/null 2>&1; then
    nohup x-terminal-emulator >/dev/null 2>&1 </dev/null &
    printf 'PCC_APP_OK\\tx-terminal-emulator\\n'
    return 0
  fi
  return 1
}

if launch_term; then
  exit 0
fi

# Best-effort auto-install xterm when running as root or passwordless sudo
SUDO=""
if [ "$(id -u)" = "0" ]; then
  SUDO=""
elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
  SUDO="sudo -n"
else
  printf 'PCC_APP_MISSING\\txterm\\n'
  exit 0
fi

if command -v apt-get >/dev/null 2>&1; then
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xterm >/dev/null 2>&1 || true
elif command -v dnf >/dev/null 2>&1; then
  $SUDO dnf install -y -q xterm >/dev/null 2>&1 || true
elif command -v yum >/dev/null 2>&1; then
  $SUDO yum install -y -q xterm >/dev/null 2>&1 || true
elif command -v pacman >/dev/null 2>&1; then
  $SUDO pacman -Sy --noconfirm xterm >/dev/null 2>&1 || true
elif command -v apk >/dev/null 2>&1; then
  $SUDO apk add --no-cache xterm >/dev/null 2>&1 || true
fi

if launch_term; then
  exit 0
fi
printf 'PCC_APP_MISSING\\txterm\\n'
`;
  } else if (preset === "browser") {
    const safeUrl = command && /^https?:\/\/\S+$/i.test(command) ? command : "";
    const escapedUrl = safeUrl.replace(/'/g, "'\\''");
    script = `
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.local/bin:$PATH"
export DISPLAY='${display}'
${xauthority}
EXTRA_FLAGS=""
if [ "$(id -u)" = "0" ]; then EXTRA_FLAGS="--no-sandbox"; fi
URL_ARG='${escapedUrl}'

for bin in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge; do
  if command -v "$bin" >/dev/null 2>&1; then
    if [ -n "$URL_ARG" ]; then
      nohup "$bin" $EXTRA_FLAGS --new-window "$URL_ARG" >/dev/null 2>&1 </dev/null &
    else
      nohup "$bin" $EXTRA_FLAGS --new-window >/dev/null 2>&1 </dev/null &
    fi
    printf 'PCC_APP_OK\\t%s\\n' "$bin"
    exit 0
  fi
done
if command -v firefox >/dev/null 2>&1; then
  if [ -n "$URL_ARG" ]; then
    nohup firefox "$URL_ARG" >/dev/null 2>&1 </dev/null &
  else
    nohup firefox >/dev/null 2>&1 </dev/null &
  fi
  printf 'PCC_APP_OK\\tfirefox\\n'
  exit 0
fi
printf 'PCC_APP_MISSING\\tbrowser\\n'
`;
  } else {
    const trimmed = command?.trim() ?? "";
    if (!trimmed) {
      return { ok: false, error: "invalid_command", message: "Command is required" };
    }
    const escapedCmd = trimmed.replace(/'/g, "'\\''");
    script = `
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.local/bin:$PATH"
export DISPLAY='${display}'
${xauthority}
nohup sh -c '${escapedCmd}' >/dev/null 2>&1 </dev/null &
printf 'PCC_APP_OK\\tcustom\\n'
`;
  }

  const res = await runSshCommand(entry.target, "sh -s", {
    stdin: script,
    timeoutMs: 35_000,
  });
  if (!res.ok) {
    return { ok: false, error: "ssh_failed", message: redactProvisionOutput(res.stderr) };
  }

  const lines = res.stdout.split(/\r?\n/);
  const okLine = lines.findLast((line) => line.startsWith("PCC_APP_OK\t"));
  if (okLine) {
    return { ok: true, launched: okLine.slice("PCC_APP_OK\t".length).trim() || preset };
  }
  const missingLine = lines.findLast((line) => line.startsWith("PCC_APP_MISSING\t"));
  if (missingLine) {
    const missingName = missingLine.slice("PCC_APP_MISSING\t".length).trim();
    return {
      ok: false,
      error: "app_not_found",
      message: missingName === "browser"
        ? "No browser (Chrome / Chromium / Firefox) is installed on the remote Linux host."
        : "No X11 terminal emulator (e.g. xterm) is installed on the remote Linux host.",
    };
  }
  return { ok: false, error: "ssh_failed", message: "Unexpected launcher response" };
}

// ── Launch OS native RDP client over the managed SSH tunnel ──

export function buildRdpConnectionFileContent(
  address: string,
  username?: string | null,
): string {
  const safeAddress = address.replace(/[\r\n]/g, "").trim();
  const safeUser = username?.replace(/[\r\n]/g, "").trim() ?? "";
  const lines = [
    `full address:s:${safeAddress}`,
    "prompt for credentials:i:1",
    "authentication level:i:0",
    "use multimon:i:0",
    "compression:i:1",
    "bitmapcachepersistenable:i:1",
    "redirectclipboard:i:1",
    "autoreconnection enabled:i:1",
    "negotiate security layer:i:1",
    "desktopwidth:i:1440",
    "desktopheight:i:900",
  ];
  if (safeUser) {
    lines.splice(1, 0, `username:s:${safeUser}`);
  }
  return `${lines.join("\r\n")}\r\n`;
}

export async function openPccRemoteNativeRdp(
  rawRequest: unknown,
  options?: {
    openPath?: (filePath: string) => Promise<string>;
    onStatus?: (event: PccRemoteDesktopStatusEvent) => void;
  },
): Promise<PccRemoteDesktopOpenNativeRdpResult> {
  const parsed = PccRemoteDesktopOpenNativeRdpRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    return { ok: false, error: "profile_unavailable", message: parsed.error.issues[0]?.message };
  }

  const { profileId, sessionId, username } = parsed.data;
  let entry = sessionId ? activeSessions.get(sessionId) : undefined;
  if (entry && (entry.target.profileId !== profileId || entry.session.protocol !== "rdp")) {
    entry = undefined;
  }

  const ownsSession = !entry;
  if (!entry) {
    const started = await startPccRemoteDesktop(
      { profileId, protocol: "rdp" },
      { onStatus: options?.onStatus },
    );
    if (!started.ok) {
      return {
        ok: false,
        error: started.error === "rdp_disabled"
          ? "rdp_disabled"
          : started.error === "profile_unavailable"
            ? "profile_unavailable"
            : started.error === "tunnel_failed"
              ? "tunnel_failed"
              : "ssh_failed",
        message: started.message,
      };
    }
    entry = activeSessions.get(started.session.sessionId);
    if (!entry) {
      return { ok: false, error: "tunnel_failed", message: "SSH tunnel session unavailable" };
    }
  }

  const address = `127.0.0.1:${entry.localTunnelPort}`;
  const effectiveUser = username?.trim() || entry.session.rdpDefaultUsername || undefined;
  const rdpContent = buildRdpConnectionFileContent(address, effectiveUser);
  const rdpFilePath = path.join(os.tmpdir(), `pcc-remote-${entry.session.sessionId}.rdp`);

  let launched = false;
  let fileWritten = false;
  try {
    fs.writeFileSync(rdpFilePath, rdpContent, { encoding: "utf8", mode: 0o600 });
    fileWritten = true;
    entry.rdpTempFile = rdpFilePath;
    if (process.platform === "win32") {
      await new Promise<void>((resolve, reject) => {
        const child = spawn("mstsc.exe", [rdpFilePath], {
          detached: true,
          stdio: "ignore",
          windowsHide: false,
        });
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    } else {
      if (!options?.openPath) throw new Error("No native RDP launcher configured.");
      const openError = await options.openPath(rdpFilePath);
      if (openError) throw new Error(openError);
    }
    launched = true;
    return { ok: true, address, sessionId: entry.session.sessionId };
  } catch (err) {
    return {
      ok: false,
      error: fileWritten ? "native_client_missing" : "tunnel_failed",
      message: err instanceof Error ? err.message : "Failed to launch native RDP",
    };
  } finally {
    if (!launched && ownsSession) await stopPccRemoteDesktop(entry.session.sessionId);
  }
}
