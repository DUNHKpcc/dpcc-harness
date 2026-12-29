import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  launchPccRemoteDesktopApp, openPccRemoteNativeRdp, provisionPccRemoteDesktop,
  startPccRemoteDesktop, stopAllPccRemoteDesktops, stopPccRemoteDesktop,
} from "../pcc-remote-desktop";
import { runPccRemoteProvision } from "../pcc-remote-provision";

const profile = vi.hoisted(() => ({ id: "fixture", host: "fixture", enabled: true, sshCommand: "" }));
vi.mock("../pcc-remote-config", () => ({
  readPccRemoteSettings: () => ({ profiles: [profile] }),
  resolveDpccClaudeProvisionInfo: vi.fn(),
  resolveFallbackHost: () => ({ host: null, source: "none" }),
}));
vi.mock("../logger", () => ({ log: vi.fn() }));

let root: string;
const file = (name: string) => path.join(root, name);
const read = (name: string) => fs.readFileSync(file(name), "utf8");
const request = { profileId: "fixture", runId: "test" };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-ssh-"));
  // sshCommand is whitespace-delimited. Keep paths to the stand-in independent
  // of the checkout location (including macOS volume names with spaces).
  const fixture = file("desktop-ssh.cjs");
  fs.copyFileSync(path.join(__dirname, "fixtures/desktop-ssh.cjs"), fixture);
  profile.sshCommand = [process.execPath, fixture, root].join(" ");
  vi.stubEnv("TEST_SSH_SECRET", "excluded");
  vi.stubEnv("LANG", "excluded");
  vi.stubEnv("TERM_PROGRAM", "excluded");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await stopAllPccRemoteDesktops();
  fs.rmSync(root, { recursive: true, force: true });
});

function tunnelOpen(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(Number(read("port")), "127.0.0.1");
    socket.once("error", () => resolve(false));
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
  });
}

describe("remote desktop SSH child lifecycle", () => {
  it("installs into WSL and passes the isolated Xauthority to later launches", async () => {
    expect(await provisionPccRemoteDesktop(request)).toMatchObject({ ok: true });
    const result = await startPccRemoteDesktop({ ...request, protocol: "vnc", linuxMode: "xvfb" });
    if (!result.ok) throw new Error(result.error);
    expect(result.session.os).toBe("linux");
    expect(result.session.xauthorityPath).toBe("/tmp/pcc-remote-desktop-fixture/Xauthority");
    const sessionId = result.session.sessionId;
    expect(await launchPccRemoteDesktopApp({ sessionId, preset: "terminal" })).toMatchObject({ ok: true });
    expect(read("launch")).toContain("export XAUTHORITY='/tmp/pcc-remote-desktop-fixture/Xauthority'");
    expect(read("launch")).toContain("export DISPLAY=':99'");
    await stopPccRemoteDesktop(sessionId);
    expect(read("cleanup")).toContain("kill 502 501");
    expect(read("cleanup")).not.toMatch(/\s0\s/);
    await expect.poll(tunnelOpen).toBe(false);
  }, 15000);

  it("uses the selected VNC listener's display and declines unknown mappings", async () => {
    for (const vncPort of [5902, 5903]) {
      const result = await startPccRemoteDesktop({ ...request, protocol: "vnc", linuxMode: "existing-vnc", vncPort });
      if (!result.ok) throw new Error(result.error);
      const launch = await launchPccRemoteDesktopApp({ sessionId: result.session.sessionId, preset: "terminal" });
      if (vncPort === 5902) {
        expect(launch.ok).toBe(true);
        expect(read("launch")).toContain("export DISPLAY=':2'");
      } else {
        expect(result.session.remoteDisplay).toBeUndefined();
        expect(launch).toMatchObject({ ok: false, error: "unsupported_mode" });
      }
    }
  }, 15000);

  it.skipIf(process.platform === "win32")("cleans failed native launches without stopping a borrowed tunnel", async () => {
    let temp = "";
    const openPath = async (p: string) => { temp = p; return "No handler"; };
    const failed = await openPccRemoteNativeRdp(request, { openPath });
    expect(failed).toMatchObject({ ok: false, error: "native_client_missing" });
    expect(temp).toMatch(/\.rdp$/);
    expect(fs.existsSync(temp)).toBe(false);
    await expect.poll(tunnelOpen).toBe(false);

    const result = await startPccRemoteDesktop({ ...request, protocol: "rdp" });
    if (!result.ok) throw new Error(result.error);
    const { sessionId } = result.session;
    const reused = await openPccRemoteNativeRdp({ ...request, sessionId }, { openPath });
    expect(reused.ok).toBe(false);
    expect(await tunnelOpen()).toBe(true);
    await stopPccRemoteDesktop(sessionId);
    expect(fs.existsSync(temp)).toBe(false);
  }, 15000);

  it.each([true, false])("acknowledges a Windows shell change only after verified Linux login (%s)", async (success) => {
    if (!success) fs.writeFileSync(file("fail"), "");
    const runDoctor = vi.fn(async () => ({
      ok: true, host: profile.host, binaryPath: "fixture", ccRemoteVersion: "0.1.0",
      remoteClaudeVersion: "2.1.250", output: "ok", durationMs: 1,
    }));
    const confirmShellChange = vi.fn(async () => true);
    const result = await runPccRemoteProvision(
      { ...request, sshCommand: profile.sshCommand, host: profile.host, upstreamMode: "keep" },
      { confirmShellChange, runDoctor },
    );
    expect(confirmShellChange).toHaveBeenCalledWith(profile.host);
    expect(read("ack")).toBe(success ? "Y" : "N");
    expect(result.ok).toBe(success);
    expect(runDoctor).toHaveBeenCalledTimes(success ? 1 : 0);
    if (!success) expect(result.output).toContain("restored");
  }, 15000);
});
