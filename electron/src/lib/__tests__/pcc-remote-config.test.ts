import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PCC_REMOTE_ICON } from "@shared/types/registry";
import {
  buildDoctorSshCommand,
  buildPccRemoteAgentDefinition,
  buildPccRemoteSessionMeta,
  isPccRemoteRootHost,
  listSshConfigHosts,
  parsePccRemoteDoctorOutput,
  parseSshConfigHosts,
  resolvePccRemoteBinary,
  runPccRemoteDoctor,
} from "../pcc-remote-config";
import { parsePccRemotePerformance, PCC_REMOTE_PERFORMANCE_SCRIPT } from "../pcc-remote-performance";

const tempDirs: string[] = [];

describe("PCC Remote performance sampling", () => {
  it("validates the sample and bounds the process list without exposing SSH banners", () => {
    const rows = Array.from({ length: 6 }, (_, index) =>
      ["PCC_PERF_PROCESS", 50 + index, 130 - index, 65536, "Test Worker"].join("\t"),
    );
    const result = parsePccRemotePerformance([
      "SSH welcome banner",
      ["PCC_PERF_V1", "Linux", "aarch64", "Example CPU", 4, 22.5, 512, 1024, 8192, 16384].join("\t"),
      "PCC_PERF_PROCESS\tnot-a-pid\t100\t1024\tignored",
      ...rows,
    ].join("\n"));

    expect(result).toMatchObject({
      ok: true,
      snapshot: {
        platform: "Linux", cpuPercent: 22.5, logicalCores: 4,
        memory: { usedBytes: 512, totalBytes: 1024 },
        storage: { usedBytes: 8192, totalBytes: 16384 },
      },
    });
    if (!result.ok) throw new Error("Expected a parsed sample");
    expect(result.snapshot.processes).toHaveLength(5);
    expect(result.snapshot.processes[0]).toEqual({ pid: 50, name: "Test Worker", cpuPercent: 130, memoryBytes: 65536 });
  });

  it("reports unsupported hosts and rejects missing or zero capacity samples", () => {
    expect(parsePccRemotePerformance("PCC_PERF_UNSUPPORTED\n")).toEqual({ ok: false, error: "unsupported_platform" });
    expect(parsePccRemotePerformance("unrelated output")).toEqual({ ok: false, error: "invalid_sample" });
    const invalid = ["PCC_PERF_V1", "Linux", "aarch64", "CPU", 4, 22, 0, 0, 8192, 16384].join("\t");
    expect(parsePccRemotePerformance(invalid)).toEqual({ ok: false, error: "invalid_sample" });
  });

  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "reads and parses a sample with the local POSIX system tools",
    () => {
      const output = execFileSync("sh", ["-s"], {
        input: PCC_REMOTE_PERFORMANCE_SCRIPT,
        encoding: "utf8",
        timeout: 10_000,
      });
      const result = parsePccRemotePerformance(output);
      expect(result).toMatchObject({
        ok: true,
        snapshot: { platform: process.platform === "darwin" ? "Darwin" : "Linux" },
      });
      if (!result.ok) throw new Error("Expected a successful local sample");
      expect(result.snapshot.logicalCores).toBeGreaterThan(0);
      expect(result.snapshot.processes.length).toBeGreaterThan(0);
      expect(result.snapshot.processes.length).toBeLessThanOrEqual(5);
    },
    12_000,
  );
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PCC Remote main-process helpers", () => {
  it("parses concrete Host aliases from ~/.ssh/config and skips wildcards/comments", () => {
    const hosts = parseSshConfigHosts(`
      # Global defaults
      Host *
        ServerAliveInterval 60

      Host devbox work-box
        HostName 10.0.0.12
        User alice
        Port 2222

      Host *.internal !bastion-excluded
        User ops

      Host gpu-1
        HostName gpu.example.com
        User root
    `);

    expect(hosts).toEqual([
      { alias: "devbox", hostName: "10.0.0.12", user: "alice", port: "2222" },
      { alias: "work-box", hostName: "10.0.0.12", user: "alice", port: "2222" },
      { alias: "gpu-1", hostName: "gpu.example.com", user: "root" },
    ]);
  });

  it("follows Include globs in ~/.ssh/config safely without duplicates or cycles", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pcc-remote-ssh-"));
    tempDirs.push(tmp);
    const includeDir = path.join(tmp, "config.d");
    fs.mkdirSync(includeDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "config"),
      [
        "Include config.d/*.conf",
        "Host main-box",
        "  HostName 192.168.1.10",
        "  User dev",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(includeDir, "a.conf"),
      [
        "Include ../config",
        "Host prod-a",
        "  HostName 10.1.0.5",
        "  User ubuntu",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(includeDir, "b.conf"),
      [
        "Host prod-b",
        "  HostName 10.1.0.6",
        "  Port 2200",
      ].join("\n"),
      "utf8",
    );

    const hosts = listSshConfigHosts(path.join(tmp, "config"));
    expect(hosts).toEqual([
      { alias: "prod-a", hostName: "10.1.0.5", user: "ubuntu" },
      { alias: "prod-b", hostName: "10.1.0.6", port: "2200" },
      { alias: "main-box", hostName: "192.168.1.10", user: "dev" },
    ]);
  });

  it("builds a managed InstalledAgent definition preserving cached config options and PCC Remote icon", () => {
    const def = buildPccRemoteAgentDefinition(
      {
        id: "devbox",
        name: "PCC Remote · devbox",
        enabled: true,
        host: "devbox",
        sshCommand: "ssh -p 2222",
        startupTimeoutMs: 45_000,
      },
      "/opt/app/resources/pcc-remote/darwin-arm64/cc-remote",
      {
        id: "pcc-remote:devbox",
        name: "Old Name",
        engine: "acp",
        cachedConfigOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "claude-sonnet-4-6",
            options: [{ value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
          },
        ],
      },
    );

    expect(def).toMatchObject({
      id: "pcc-remote:devbox",
      name: "PCC Remote · devbox",
      engine: "acp",
      icon: PCC_REMOTE_ICON,
      binary: "/opt/app/resources/pcc-remote/darwin-arm64/cc-remote",
      args: ["--host", "devbox"],
      env: { CC_REMOTE_SSH: "ssh -p 2222" },
    });
    expect(def.cachedConfigOptions).toHaveLength(1);
  });

  it("classifies doctor output for success and common SSH/Claude failure modes", () => {
    expect(
      parsePccRemoteDoctorOutput(
        "cc-remote 0.1.0 (claude-agent-acp 0.99.1)\nhost: devbox via ssh\nremote claude: 2.1.250 (Claude Code)\nok",
        false,
        false,
      ),
    ).toEqual({
      ccRemoteVersion: "0.1.0 (claude-agent-acp 0.99.1)",
      remoteClaudeVersion: "2.1.250 (Claude Code)",
    });

    expect(
      parsePccRemoteDoctorOutput("ssh: Could not resolve hostname badhost", true, false).errorCode,
    ).toBe("ssh_failed");
    expect(
      parsePccRemoteDoctorOutput(
        "Permission denied (publickey).\ncc-remote: could not run claude on devbox",
        true,
        false,
      ).errorCode,
    ).toBe("ssh_failed");
    expect(
      parsePccRemoteDoctorOutput("cc-remote: could not run claude on devbox", true, false).errorCode,
    ).toBe("remote_claude_missing");
    expect(buildDoctorSshCommand("")).toBe(
      "ssh -o BatchMode=yes -o ConnectTimeout=15 -o ControlMaster=no",
    );
    expect(buildDoctorSshCommand("ssh -p 2222")).toBe(
      "ssh -p 2222 -o BatchMode=yes -o ConnectTimeout=15 -o ControlMaster=no",
    );
    expect(
      parsePccRemoteDoctorOutput("cc-remote: remote claude is older than 2.1.248.", true, false).errorCode,
    ).toBe("remote_claude_outdated");
    expect(parsePccRemoteDoctorOutput("", true, true).errorCode).toBe("timeout");
  });

  it("resolves packaged bundled binary before dev workspace fallbacks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pcc-remote-bin-"));
    tempDirs.push(tmp);
    const exe = process.platform === "win32" ? "cc-remote.exe" : "cc-remote";
    const bundledPath = path.join(tmp, "resources", "pcc-remote", `${process.platform}-${process.arch}`, exe);
    fs.mkdirSync(path.dirname(bundledPath), { recursive: true });
    fs.writeFileSync(bundledPath, "#!/bin/sh\necho 0.1.0\n", "utf8");
    if (process.platform !== "win32") fs.chmodSync(bundledPath, 0o755);

    const resolved = await resolvePccRemoteBinary("", {
      isPackaged: true,
      resourcesPath: path.join(tmp, "resources"),
      homeDir: tmp,
      skipVersionProbe: true,
    });

    expect(resolved).toEqual({
      available: true,
      source: "bundled",
      resolvedPath: bundledPath,
      version: null,
    });
  });

  it("executes a fake cc-remote binary via runPccRemoteDoctor and parses structured output", async () => {
    if (process.platform === "win32") return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pcc-remote-doc-"));
    tempDirs.push(tmp);
    const fakeBin = path.join(tmp, "cc-remote");
    fs.writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "0.1.0 (cc-remote, claude-agent-acp 0.99.1)"; exit 0; fi',
        'echo "cc-remote 0.1.0 (claude-agent-acp 0.99.1)"',
        'echo "host: $2 via ${CC_REMOTE_SSH:-ssh}"',
        'echo "remote claude: 2.1.250 (Claude Code)"',
        'echo "ok"',
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(fakeBin, 0o755);

    const res = await runPccRemoteDoctor({
      binaryPath: fakeBin,
      host: "devbox",
      sshCommand: "ssh -p 2222",
      startupTimeoutMs: 10_000,
    });

    expect(res.ok).toBe(true);
    expect(res.host).toBe("devbox");
    expect(res.ccRemoteVersion).toContain("0.1.0");
    expect(res.remoteClaudeVersion).toBe("2.1.250 (Claude Code)");
  });

  it("opts root PCC Remote hosts out of bypassPermissions via _meta.claudeCode.options", () => {
    const sshHosts = [
      { alias: "root-alias", hostName: "10.0.0.2", user: "root" },
      { alias: "ubuntu-alias", hostName: "10.0.0.3", user: "ubuntu" },
    ];

    expect(isPccRemoteRootHost("root@165.254.188.47", sshHosts)).toBe(true);
    expect(isPccRemoteRootHost("root-alias", sshHosts)).toBe(true);
    expect(isPccRemoteRootHost("ubuntu@165.254.188.47", sshHosts)).toBe(false);
    expect(isPccRemoteRootHost("ubuntu-alias", sshHosts)).toBe(false);

    expect(
      buildPccRemoteSessionMeta(
        { id: "pcc-remote:vps", args: ["--host", "root@165.254.188.47"] },
        { sshHosts, fallbackHost: null },
      ),
    ).toEqual({
      claudeCode: {
        options: {
          allowDangerouslySkipPermissions: false,
        },
      },
    });

    expect(
      buildPccRemoteSessionMeta(
        { id: "pcc-remote:dev", args: ["--host", "ubuntu-alias"] },
        { sshHosts, fallbackHost: null },
      ),
    ).toBeUndefined();

    expect(
      buildPccRemoteSessionMeta(
        { id: "pi-acp", args: ["--host", "root@165.254.188.47"] },
        { sshHosts, fallbackHost: null },
      ),
    ).toBeUndefined();
  });
});
