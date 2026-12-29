import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  LINUX_DESKTOP_PROBE_SCRIPT,
  buildLinuxDesktopInstallCommand,
  buildLinuxStartXvfbScript,
  buildRdpConnectionFileContent,
  buildSshTunnelSpawnSpec,
  generateEphemeralVncPassword,
  isPrivateOrLoopbackIpv4,
  parseLinuxDesktopProbe,
  parseLinuxXvfbStartOutput,
  parseWindowsDesktopProbe,
} from "../pcc-remote-desktop";
import {
  createRdpCleanPathBridge,
  createVncTcpBridge,
  encodeDerInteger,
  encodeRDCleanPathError,
  encodeRDCleanPathResponse,
  parseRDCleanPathRequest,
  RDCLEANPATH_ERROR_GENERAL,
  RDCLEANPATH_VERSION_1,
} from "../pcc-remote-rdcleanpath";

function encodeDerTlv(tag: number, content: Buffer): Buffer {
  if (content.length < 0x80) {
    return Buffer.concat([Buffer.from([tag, content.length]), content]);
  }
  const lenBytes: number[] = [];
  let n = content.length;
  while (n > 0) {
    lenBytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.concat([Buffer.from([tag, 0x80 | lenBytes.length, ...lenBytes]), content]);
}

function buildRDCleanPathRequestDer(fields: {
  version?: number;
  destination: string;
  proxyAuth: string;
  preconnectionBlob?: string;
  x224ConnectionPdu: Buffer;
}): Buffer {
  const parts: Buffer[] = [
    encodeDerTlv(0xa0, encodeDerInteger(fields.version ?? RDCLEANPATH_VERSION_1)),
    encodeDerTlv(0xa2, encodeDerTlv(0x0c, Buffer.from(fields.destination, "utf8"))),
    encodeDerTlv(0xa3, encodeDerTlv(0x0c, Buffer.from(fields.proxyAuth, "utf8"))),
  ];
  if (fields.preconnectionBlob !== undefined) {
    parts.push(encodeDerTlv(0xa5, encodeDerTlv(0x0c, Buffer.from(fields.preconnectionBlob, "utf8"))));
  }
  parts.push(encodeDerTlv(0xa6, encodeDerTlv(0x04, fields.x224ConnectionPdu)));
  return encodeDerTlv(0x30, Buffer.concat(parts));
}

describe("PCC Remote Visual Desktop compliance & SSH tunnel", () => {
  it("never makes local HTTP/HTTPS outbound requests or uses shell:true", () => {
    for (const file of ["../pcc-remote-desktop.ts", "../pcc-remote-rdcleanpath.ts"]) {
      const source = fs.readFileSync(path.resolve(__dirname, file), "utf8");
      const runtimeImports = source
        .split("\n")
        .filter((line) => /^\s*import\s+(?!type\b)/.test(line))
        .join("\n");
      const codeWithoutComments = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(runtimeImports).not.toMatch(/node:http|node:https|undici|axios/);
      expect(codeWithoutComments).not.toMatch(/\bfetch\s*\(/);
      expect(codeWithoutComments).not.toMatch(/shell\s*:\s*true/);
    }

    const desktopSource = fs.readFileSync(
      path.resolve(__dirname, "../pcc-remote-desktop.ts"),
      "utf8",
    );
    expect(desktopSource).toContain("buildSanitizedSshEnv()");
  });

  it("builds strict non-interactive loopback SSH tunnel arguments", () => {
    const spec = buildSshTunnelSpawnSpec("ssh -p 2222 -i ~/.ssh/id_ed25519", "alice@devbox", 45123, 3389);
    expect(spec.command).toBe("ssh");
    expect(spec.args).toContain("-p");
    expect(spec.args).toContain("2222");
    expect(spec.args).toContain("BatchMode=yes");
    expect(spec.args).toContain("ControlMaster=no");
    expect(spec.args).toContain("ExitOnForwardFailure=yes");
    expect(spec.args).toContain("-N");
    expect(spec.args).toContain("-T");
    expect(spec.args).toContain("-L");
    expect(spec.args).toContain("127.0.0.1:45123:127.0.0.1:3389");
    expect(spec.args[spec.args.length - 1]).toBe("alice@devbox");

    // WSL2 gateway IP is allowed; public IPs fall back to 127.0.0.1.
    expect(isPrivateOrLoopbackIpv4("127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackIpv4("172.24.160.1")).toBe(true);
    expect(isPrivateOrLoopbackIpv4("8.8.8.8")).toBe(false);
    const wslSpec = buildSshTunnelSpawnSpec("", "win-wsl", 45124, 3389, "172.24.160.1");
    expect(wslSpec.args).toContain("127.0.0.1:45124:172.24.160.1:3389");
    const blockedPublicSpec = buildSshTunnelSpawnSpec("", "win-wsl", 45125, 3389, "8.8.8.8");
    expect(blockedPublicSpec.args).toContain("127.0.0.1:45125:127.0.0.1:3389");
  });
});

describe("PCC Remote Visual Desktop probe & Xvfb parsers", () => {
  it("parses Linux desktop probe output and detects WSL host IP while ignoring SSH banners", () => {
    const raw = [
      "Welcome to Ubuntu 24.04 LTS",
      "PCC_DESKTOP_LINUX_V1\tgpu-box\t1\t1\t0\t5900,5901\t:0,:1\topenbox,fluxbox\t1\tapt\t0\t",
    ].join("\n");
    expect(parseLinuxDesktopProbe(raw)).toEqual({
      hostname: "gpu-box",
      isWsl: false,
      wslHostIp: null,
      linux: {
        hasXvfb: true,
        hasXauth: false,
        vncDisplays: {},
        hasX11vnc: true,
        hasTigerVnc: false,
        existingVncPorts: [5900, 5901],
        existingDisplays: [":0", ":1"],
        windowManagers: ["openbox", "fluxbox"],
        canAutoInstall: true,
        packageManager: "apt",
      },
    });

    const wslRaw = "PCC_DESKTOP_LINUX_V1\twin-dev\t0\t0\t0\t\t\t\t1\tapt\t1\t172.24.160.1\n";
    const parsedWsl = parseLinuxDesktopProbe(wslRaw);
    expect(parsedWsl?.isWsl).toBe(true);
    expect(parsedWsl?.wslHostIp).toBe("172.24.160.1");
  });

  it("only accepts unambiguous mappings to discovered VNC ports and X11 sockets", () => {
    execFileSync("sh", ["-n"], { input: LINUX_DESKTOP_PROBE_SCRIPT });
    const raw = "PCC_DESKTOP_LINUX_V1\tbox\t1\t1\t0\t5902,5903,5904\t:0,:2\t\t1\tapt\t0\t\t1\t5902=:2,5903=:0,5903=:2,5904=:7,5905=:0";
    const probe = parseLinuxDesktopProbe(raw);
    expect(probe?.linux.hasXauth).toBe(true);
    expect(probe?.linux.vncDisplays).toEqual({ 5902: ":2" });
  });

  it("parses Windows RDP probe output with custom port and NLA status", () => {
    const raw = "Banner line\r\nPCC_DESKTOP_WIN_V1\tWIN-DEV01\t1\t3399\t1\t1\tAdministrator\r\n";
    expect(parseWindowsDesktopProbe(raw)).toEqual({
      hostname: "WIN-DEV01",
      windows: {
        rdpEnabled: true,
        rdpPort: 3399,
        termServiceRunning: true,
        nlaEnabled: true,
        defaultUsername: "Administrator",
      },
    });
  });

  it("parses Xvfb startup markers and rejects unsafe temp paths", () => {
    expect(
      parseLinuxXvfbStartOutput("PCC_DESKTOP_XVFB_V1\t:99\t5920\t1234\t1235\t1236\t/tmp/pcc-remote-desktop-abc_123"),
    ).toEqual({
      kind: "ready",
      display: ":99",
      port: 5920,
      pids: [1236, 1235, 1234],
      tmpDir: "/tmp/pcc-remote-desktop-abc_123",
    });

    expect(parseLinuxXvfbStartOutput("PCC_DESKTOP_MISSING_DEPS")).toEqual({
      kind: "missing_deps",
    });

    expect(
      parseLinuxXvfbStartOutput("PCC_DESKTOP_XVFB_V1\t:99\t5920\t1234\t0\t1236\t/etc/passwd"),
    ).toEqual({
      kind: "error",
      reason: "invalid_tmp_dir",
    });
  });

  it("generates Linux install commands for all supported package managers", () => {
    expect(buildLinuxDesktopInstallCommand("apt", true)).toContain("sudo apt-get");
    expect(buildLinuxDesktopInstallCommand("dnf", false)).toContain("xorg-x11-server-Xvfb");
    expect(buildLinuxDesktopInstallCommand("pacman", true)).toContain("xorg-server-xvfb");
    expect(buildLinuxDesktopInstallCommand("apk", false)).toContain("apk add");
  });

  it("generates valid POSIX Xvfb startup script using 0600 -passwdfile without interactive TTY", () => {
    const pw = generateEphemeralVncPassword(8);
    expect(pw).toMatch(/^[A-Za-z0-9]{8}$/);

    const script = buildLinuxStartXvfbScript("sess_test123", 1280, 800, pw);
    expect(script).toContain("-passwdfile \"$PASS_FILE\"");
    expect(script).not.toContain("-storepasswd");
    expect(script).not.toContain("IFS= read -r VNC_PASS");
    expect(script).toContain("chmod 600 \"$PASS_FILE\"");

    expect(script).toContain('-auth "$XAUTHORITY" -nolisten tcp');
    expect(script).not.toMatch(/\s-ac\s/);
    expect(script).toContain("MIT-MAGIC-COOKIE-1");
    expect(script).toContain('if [ "$pid" -gt 0 ]; then kill "$pid"');
    expect(script).not.toContain('kill "$VNC_PID" "$TERM_PID"');
    for (const pkg of ["apt", "dnf", "yum", "zypper", "apk", "pacman"] as const) {
      expect(buildLinuxDesktopInstallCommand(pkg, false)).toContain("xauth");
    }

    // Verify shell syntax directly with POSIX `sh -n`.
    execFileSync("sh", ["-n"], { input: script, stdio: ["pipe", "pipe", "pipe"] });
  });

  it("generates a fresh, private X11 cookie on the host and cleans up when xauth fails", () => {
    const script = buildLinuxStartXvfbScript("test", 1024, 640, "testonly");
    // CI may already be running Xvfb on :99. Only redirect the display probes,
    // leaving the generated allocation, xauth and cleanup logic intact.
    const setup = script.slice(script.indexOf("umask 077"), script.indexOf("nohup Xvfb"))
      .replaceAll("/tmp/.X", "$PROBE_ROOT/.X");
    const run = (fail: boolean, busy = false) => execFileSync("sh", ["-s"], {
      encoding: "utf8",
      input: `
        PROBE_ROOT=$(mktemp -d) || exit 5
        trap 'rm -rf "$PROBE_ROOT"' EXIT
        TMP_DIR="$PROBE_ROOT/session"
        ${busy ? 'touch "$PROBE_ROOT/.X99-lock" || exit 6' : ""}
        xauth() {
          [ "$#" -eq 3 ] && [ "$3" = "$XAUTHORITY" ] || exit 2
          cat > "$XAUTHORITY"
          return ${fail ? 1 : 0}
        }
        (
          ${setup}
          cat "$XAUTHORITY"
        )
        status=$?
        [ ! -e "$TMP_DIR" ] || exit 3
        [ "$status" -eq ${fail ? 1 : 0} ] || exit 4
      `,
    });
    const first = run(false);
    expect(first).toMatch(/^add :99 MIT-MAGIC-COOKIE-1 [0-9a-f]{32}\n$/);
    expect(run(false)).not.toEqual(first);
    expect(run(false, true)).toMatch(/^add :98 MIT-MAGIC-COOKIE-1 [0-9a-f]{32}\n$/);
    expect(run(true)).toBe("");
  });

  it("skips absent desktop processes when handling x11vnc startup failure", () => {
    const script = buildLinuxStartXvfbScript("test", 1024, 640, "testonly");
    const cleanup = script.slice(script.indexOf("  for pid in"), script.indexOf("  done", script.indexOf("  for pid in")) + 6);
    const output = execFileSync("sh", ["-s"], {
      encoding: "utf8",
      input: `
        exec 3>&1
        VNC_PID=101 TERM_PID=0 PANEL_PID=0 WM_PID=0 XVFB_PID=105
        record_signal() { echo "$*" >&3; }
        ${cleanup.replaceAll("kill ", "record_signal ")}
      `,
    });
    expect(output.trim().split("\n")).toEqual(["101", "105"]);
  });

  it("generates sanitized .rdp connection files without embedding passwords", () => {
    const content = buildRdpConnectionFileContent("127.0.0.1:45123", "Administrator\r\n");
    expect(content).toContain("full address:s:127.0.0.1:45123\r\n");
    expect(content).toContain("username:s:Administrator\r\n");
    expect(content).toContain("prompt for credentials:i:1\r\n");
    expect(content).not.toMatch(/password/i);
  });
});

describe("RDCleanPath ASN.1 DER codecs and loopback bridges", () => {
  it("round-trips RDCleanPath requests and encodes response/error PDUs", () => {
    const x224Req = Buffer.from([0x03, 0x00, 0x00, 0x13, 0x0e, 0xe0, 0x00, 0x00]);
    const der = buildRDCleanPathRequestDer({
      destination: "127.0.0.1:3389",
      proxyAuth: "secret-token-123",
      preconnectionBlob: "pcb-test",
      x224ConnectionPdu: x224Req,
    });

    const parsed = parseRDCleanPathRequest(der);
    expect(parsed.version).toBe(RDCLEANPATH_VERSION_1);
    expect(parsed.destination).toBe("127.0.0.1:3389");
    expect(parsed.proxyAuth).toBe("secret-token-123");
    expect(parsed.preconnectionBlob).toBe("pcb-test");
    expect(parsed.x224ConnectionPdu.equals(x224Req)).toBe(true);

    const resp = encodeRDCleanPathResponse({
      x224ConnectionPdu: Buffer.from([0x03, 0x00, 0x00, 0x0b]),
      serverCertChain: [Buffer.from([0x30, 0x82, 0x01, 0x00])],
      serverAddr: "127.0.0.1:3389",
    });
    expect(resp[0]).toBe(0x30);
    expect(resp.includes(Buffer.from("127.0.0.1:3389", "utf8"))).toBe(true);

    const errPdu = encodeRDCleanPathError({
      errorCode: RDCLEANPATH_ERROR_GENERAL,
      httpStatusCode: 403,
    });
    expect(errPdu[0]).toBe(0x30);
  });

  it("enforces token auth and pipes binary VNC frames over loopback WS-to-TCP bridge", async () => {
    const echoServer = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        socket.write(Buffer.concat([Buffer.from("ECHO:"), chunk]));
      });
    });
    await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", () => resolve()));
    const tcpPort = (echoServer.address() as net.AddressInfo).port;

    const bridge = await createVncTcpBridge({
      targetHost: "127.0.0.1",
      targetPort: tcpPort,
      expectedToken: "vnc-tok-1",
    });

    try {
      // Unauthorized token must be rejected with close code 1008
      const rejectedCode = await new Promise<number>((resolve) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${bridge.port}?token=wrong`, ["binary"]);
        badWs.once("close", (code) => resolve(code));
      });
      expect(rejectedCode).toBe(1008);

      // Authorized token pipes raw RFB bytes bidirectionally
      const echoed = await new Promise<Buffer>((resolve, reject) => {
        const ws = new WebSocket(bridge.wsUrl, ["binary"]);
        ws.once("open", () => {
          ws.send(Buffer.from("RFB 003.008\n"), { binary: true });
        });
        ws.once("message", (data) => {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          ws.close();
          resolve(buf);
        });
        ws.once("error", reject);
      });
      expect(echoed.toString("utf8")).toBe("ECHO:RFB 003.008\n");
    } finally {
      await bridge.close();
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
    }
  });

  it("rejects mismatched RDCleanPath proxyAuth tokens with a DER error PDU", async () => {
    const bridge = await createRdpCleanPathBridge({
      targetHost: "127.0.0.1",
      targetPort: 1,
      expectedToken: "rdp-tok-valid",
    });

    try {
      const result = await new Promise<{ message: Buffer | null; closeCode: number }>((resolve) => {
        let firstMsg: Buffer | null = null;
        const ws = new WebSocket(bridge.wsUrl);
        ws.once("open", () => {
          const badReq = buildRDCleanPathRequestDer({
            destination: "127.0.0.1:3389",
            proxyAuth: "wrong-proxy-auth",
            x224ConnectionPdu: Buffer.from([0x03, 0x00, 0x00, 0x0b]),
          });
          ws.send(badReq, { binary: true });
        });
        ws.once("message", (data) => {
          firstMsg = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        });
        ws.once("close", (code) => resolve({ message: firstMsg, closeCode: code }));
      });

      expect(result.closeCode).toBe(1008);
      expect(result.message).not.toBeNull();
      expect(result.message?.[0]).toBe(0x30);
    } finally {
      await bridge.close();
    }
  });
});
