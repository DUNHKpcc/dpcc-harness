import { describe, expect, it, vi } from "vitest";
import type { PccRemoteProvisionProgressEvent } from "@shared/types/pcc-remote";

vi.mock("../logger", () => ({
  log: vi.fn(),
}));

import {
  WINDOWS_WSL_SWITCH_SCRIPT,
  buildSshPasswordSpawnSpec,
  buildSshSpawnSpec,
  isClaudeVersionSupported,
  parseClaudeSemver,
  redactProvisionOutput,
  runPccRemoteProvision,
} from "../pcc-remote-provision";

describe("PCC Remote remote provisioning engine", () => {
  it("parses Claude semver and enforces >= 2.1.248", () => {
    expect(parseClaudeSemver("2.1.250 (Claude Code)")).toBe("2.1.250");
    expect(parseClaudeSemver("not-a-version")).toBeNull();
    expect(isClaudeVersionSupported("2.1.248")).toBe(true);
    expect(isClaudeVersionSupported("2.2.0")).toBe(true);
    expect(isClaudeVersionSupported("2.1.247")).toBe(false);
    expect(isClaudeVersionSupported(null)).toBe(false);
  });

  it("builds non-interactive OpenSSH argv preserving custom flags", () => {
    const spec = buildSshSpawnSpec("ssh -p 2222 -i ~/.ssh/id_ed25519", "ubuntu@10.0.0.5", "uname -s");
    expect(spec.command).toBe("ssh");
    expect(spec.args).toEqual([
      "-p",
      "2222",
      "-i",
      "~/.ssh/id_ed25519",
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
      "ubuntu@10.0.0.5",
      "uname -s",
    ]);

    const pwSpec = buildSshPasswordSpawnSpec(
      "ssh -p 2222 -i ~/.ssh/id_ed25519 -o BatchMode=yes",
      "root@10.0.0.5",
      "echo hi",
    );
    expect(pwSpec.command).toBe("ssh");
    expect(pwSpec.args).toContain("-p");
    expect(pwSpec.args).toContain("2222");
    expect(pwSpec.args).not.toContain("-i");
    expect(pwSpec.args).toContain("PubkeyAuthentication=no");
    expect(pwSpec.args).toContain("NumberOfPasswordPrompts=1");
    expect(pwSpec.args).toContain("StrictHostKeyChecking=accept-new");
  });

  it("installs missing claude, pipes DPCC token strictly via stdin, redacts secrets, and verifies via doctor", async () => {
    const secretToken = "sk-dpcc-super-secret-token-987654";
    const events: PccRemoteProvisionProgressEvent[] = [];
    const sshCalls: Array<{ remoteScript: string; stdin?: string }> = [];

    const execSsh = vi.fn(async (params: {
      sshCommand: string;
      host: string;
      remoteScript: string;
      stdin?: string;
      timeoutMs: number;
      onChunk?: (chunk: string) => void;
    }) => {
      sshCalls.push({ remoteScript: params.remoteScript, stdin: params.stdin });
      if (sshCalls.length === 1) {
        return {
          code: 0,
          stdout: "PCC_OS=Linux\nPCC_ARCH=x86_64\nPCC_CLAUDE_BIN=\nPCC_CLAUDE_VER=\n",
          stderr: "",
          timedOut: false,
        };
      }
      if (sshCalls.length === 2) {
        params.onChunk?.("Installing Claude Code...\n");
        return {
          code: 0,
          stdout: "PCC_CLAUDE_BIN_AFTER=/home/ubuntu/.local/bin/claude\nPCC_CLAUDE_VER_AFTER=2.1.250 (Claude Code)\n",
          stderr: "",
          timedOut: false,
        };
      }
      // Step 3: configure — intentionally echo token in chunk to verify redaction
      params.onChunk?.(`echoed ${secretToken} updated settings\n`);
      return {
        code: 0,
        stdout: "Updated ~/.claude/settings.json (via node, mode 0600)\n",
        stderr: "",
        timedOut: false,
      };
    });

    const runDoctor = vi.fn(async () => ({
      ok: true,
      host: "devbox",
      binaryPath: "/app/resources/pcc-remote/darwin-arm64/cc-remote",
      ccRemoteVersion: "0.1.0",
      remoteClaudeVersion: "2.1.250 (Claude Code)",
      output: "ok",
      durationMs: 120,
    }));

    const res = await runPccRemoteProvision(
      {
        runId: "prov_test_1",
        host: "devbox",
        sshCommand: "ssh -p 2222",
        upstreamMode: "dpcc",
      },
      {
        onProgress: (evt) => events.push(evt),
        execSsh,
        runDoctor,
        resolveDpcc: () => ({
          available: true,
          baseUrl: "https://origin-api.dpccgaming.xyz",
          token: secretToken,
          model: "claude-sonnet-4-6",
        }),
        resolveHostFallback: () => ({ host: null, source: "none" }),
      },
    );

    expect(res.ok).toBe(true);
    expect(res.remoteClaudeVersion).toBe("2.1.250 (Claude Code)");
    expect(sshCalls).toHaveLength(3);

    // Token must NEVER appear in remote shell command arguments
    expect(sshCalls[2].remoteScript).not.toContain(secretToken);
    // Token MUST be delivered strictly via stdin JSON payload
    expect(JSON.parse(sshCalls[2].stdin ?? "{}")).toEqual({
      baseUrl: "https://origin-api.dpccgaming.xyz",
      authToken: secretToken,
      model: "claude-sonnet-4-6",
    });

    // Token must be redacted from both streamed chunks and final output
    expect(res.output).not.toContain(secretToken);
    expect(res.output).toContain("[REDACTED]");
    for (const evt of events) {
      expect(evt.chunk ?? "").not.toContain(secretToken);
      expect(evt.message ?? "").not.toContain(secretToken);
    }
    expect(runDoctor).toHaveBeenCalledTimes(1);
  });

  it("skips installation when remote claude already satisfies >= 2.1.248", async () => {
    const execSsh = vi.fn(async () => ({
      code: 0,
      stdout: "PCC_OS=Linux\nPCC_ARCH=aarch64\nPCC_CLAUDE_BIN=/home/u/.local/bin/claude\nPCC_CLAUDE_VER=2.1.260 (Claude Code)\n",
      stderr: "",
      timedOut: false,
    }));
    const runDoctor = vi.fn(async () => ({
      ok: true,
      host: "gpu-box",
      binaryPath: "/bin/cc-remote",
      ccRemoteVersion: "0.1.0",
      remoteClaudeVersion: "2.1.260 (Claude Code)",
      output: "ok",
      durationMs: 80,
    }));

    const res = await runPccRemoteProvision(
      {
        runId: "prov_test_2",
        host: "gpu-box",
        sshCommand: "",
        upstreamMode: "keep",
      },
      {
        execSsh,
        runDoctor,
        resolveHostFallback: () => ({ host: null, source: "none" }),
      },
    );

    expect(res.ok).toBe(true);
    // Only the initial SSH probe should run (install + configure both skipped)
    expect(execSsh).toHaveBeenCalledTimes(1);
    expect(runDoctor).toHaveBeenCalledTimes(1);
  });

  it("fails closed with dpcc_unauthenticated before opening SSH when DPCC is not signed in", async () => {
    const execSsh = vi.fn();
    const res = await runPccRemoteProvision(
      {
        runId: "prov_test_3",
        host: "devbox",
        sshCommand: "",
        upstreamMode: "dpcc",
      },
      {
        execSsh,
        resolveDpcc: () => ({ available: false, baseUrl: null, token: "", model: "" }),
        resolveHostFallback: () => ({ host: null, source: "none" }),
      },
    );

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("dpcc_unauthenticated");
    expect(execSsh).not.toHaveBeenCalled();
  });

  it("redacts ANSI escapes, bearer headers, and explicit secrets", () => {
    const out = redactProvisionOutput(
      "\x1b[32mAuthorization: Bearer topsecret123\x1b[0m token=sk-abc123456",
      ["sk-abc123456"],
    );
    expect(out).not.toContain("topsecret123");
    expect(out).not.toContain("sk-abc123456");
    expect(out).toContain("[REDACTED]");
  });

  it("bootstraps pubkey auth using a one-time SSH password and redacts the password everywhere", async () => {
    const oneTimePw = "MySuperSecretRootPass#42";
    const events: PccRemoteProvisionProgressEvent[] = [];
    const execSshWithPassword = vi.fn(async (params: {
      sshCommand: string;
      host: string;
      password: string;
      remoteScript: string;
      stdin?: string;
      timeoutMs: number;
      onChunk?: (chunk: string) => void;
    }) => {
      expect(params.password).toBe(oneTimePw);
      expect(params.stdin?.trim()).toBe("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey pcc-remote");
      // Intentionally echo password in chunk to confirm redaction
      params.onChunk?.(`bootstrap ok (leaked ${oneTimePw})\n`);
      return {
        code: 0,
        stdout: "Added local SSH public key to ~/.ssh/authorized_keys\nEnabled PubkeyAuthentication and reloaded sshd\n",
        stderr: "",
        timedOut: false,
      };
    });

    const execSsh = vi.fn(async () => ({
      code: 0,
      stdout: "PCC_OS=Linux\nPCC_ARCH=x86_64\nPCC_CLAUDE_BIN=/root/.local/bin/claude\nPCC_CLAUDE_VER=2.1.260 (Claude Code)\n",
      stderr: "",
      timedOut: false,
    }));

    const runDoctor = vi.fn(async () => ({
      ok: true,
      host: "new-api-node-2",
      binaryPath: "/bin/cc-remote",
      ccRemoteVersion: "0.1.0",
      remoteClaudeVersion: "2.1.260 (Claude Code)",
      output: "ok",
      durationMs: 90,
    }));

    const res = await runPccRemoteProvision(
      {
        runId: "prov_pw_1",
        host: "new-api-node-2",
        sshCommand: "",
        sshPassword: oneTimePw,
        upstreamMode: "keep",
      },
      {
        onProgress: (evt) => events.push(evt),
        ensurePubKey: async () => ({
          publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey pcc-remote",
          keyPath: "/Users/me/.ssh/id_ed25519.pub",
          generated: false,
        }),
        execSshWithPassword,
        execSsh,
        runDoctor,
        resolveHostFallback: () => ({ host: null, source: "none" }),
      },
    );

    expect(res.ok).toBe(true);
    expect(execSshWithPassword).toHaveBeenCalledTimes(1);
    expect(execSsh).toHaveBeenCalledTimes(1);
    expect(res.output).not.toContain(oneTimePw);
    for (const evt of events) {
      expect(evt.chunk ?? "").not.toContain(oneTimePw);
      expect(evt.message ?? "").not.toContain(oneTimePw);
    }
  });

  it("classifies rejected one-time SSH password as ssh_password_invalid", async () => {
    const res = await runPccRemoteProvision(
      {
        runId: "prov_pw_bad",
        host: "new-api-node-2",
        sshCommand: "",
        sshPassword: "wrong-password-123",
        upstreamMode: "keep",
      },
      {
        ensurePubKey: async () => ({
          publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey pcc-remote",
          keyPath: "/Users/me/.ssh/id_ed25519.pub",
          generated: false,
        }),
        execSshWithPassword: async () => ({
          code: 255,
          stdout: "",
          stderr: "root@165.254.188.47: Permission denied (password).",
          timedOut: false,
        }),
        execSsh: vi.fn(),
        resolveHostFallback: () => ({ host: null, source: "none" }),
      },
    );

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("ssh_password_invalid");
  });

  it("detects native Windows without WSL and returns windows_wsl_required with setup command", async () => {
    let call = 0;
    const execSsh = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return {
          code: 1,
          stdout: "",
          stderr: "'export' is not recognized as an internal or external command.",
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: [
          "PCC_WIN_OS=Windows_NT",
          "PCC_WIN_HOST=WIN-VPS01",
          "PCC_WIN_ADMIN=1",
          "PCC_WSL_EXE=1",
          "PCC_BASH_EXE=0",
          "PCC_WSL_FEATURE=0",
          "PCC_WSL_DISTROS=",
          "PCC_WSL_READY=0",
          "PCC_SSH_SHELL=",
        ].join("\n"),
        stderr: "",
        timedOut: false,
      };
    });

    const res = await runPccRemoteProvision(
      {
        runId: "prov_win_no_wsl",
        host: "win-reality",
        sshCommand: "",
        upstreamMode: "keep",
      },
      {
        execSsh,
        resolveHostFallback: () => ({ host: null, source: "none" }),
      },
    );

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("windows_wsl_required");
    expect(res.wslSetupCommand).toContain("Microsoft-Windows-Subsystem-Linux");
  });

  it("detects Windows with WSL feature enabled but missing distro", async () => {
    let call = 0;
    const execSsh = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return { code: 1, stdout: "", stderr: "'export' is not recognized", timedOut: false };
      }
      return {
        code: 0,
        stdout: [
          "PCC_WIN_OS=Windows_NT",
          "PCC_WIN_HOST=WIN-VPS02",
          "PCC_WIN_ADMIN=1",
          "PCC_WSL_EXE=1",
          "PCC_BASH_EXE=1",
          "PCC_WSL_FEATURE=1",
          "PCC_WSL_DISTROS=",
          "PCC_WSL_READY=0",
          "PCC_SSH_SHELL=",
        ].join("\n"),
        stderr: "",
        timedOut: false,
      };
    });

    const res = await runPccRemoteProvision(
      {
        runId: "prov_win_no_distro",
        host: "win-reality",
        sshCommand: "",
        upstreamMode: "keep",
      },
      {
        execSsh,
        resolveHostFallback: () => ({ host: null, source: "none" }),
      },
    );

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("windows_wsl_distro_missing");
    expect(res.wslSetupCommand).toContain("wsl --install -d Ubuntu");
  });

  it.each([
    { admin: true, confirm: false, error: "windows_wsl_cancelled" },
    { admin: false, confirm: true, error: "windows_wsl_admin_required" },
  ])("does not change the global SSH shell without administrator approval ($error)", async ({ admin, confirm, error }) => {
    const execSsh = vi.fn()
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "unknown command" })
      .mockResolvedValueOnce({
        code: 0,
        stdout: [
          "PCC_WIN_OS=Windows_NT", "PCC_WIN_ADMIN=" + Number(admin), "PCC_BASH_EXE=1",
          "PCC_WSL_FEATURE=1", "PCC_WSL_DISTROS=Ubuntu", "PCC_WSL_READY=1",
        ].join("\n"),
      });
    const confirmShellChange = vi.fn(async () => confirm);
    const result = await runPccRemoteProvision(
      { runId: "windows", host: "fixture", sshCommand: "", upstreamMode: "keep" },
      { execSsh, confirmShellChange, resolveHostFallback: () => ({ host: null, source: "none" }) },
    );
    expect(result.errorCode).toBe(error);
    expect(confirmShellChange).toHaveBeenCalledTimes(admin ? 1 : 0);
    expect(execSsh).toHaveBeenCalledTimes(2);
    expect(result.wslSetupCommand).toBeUndefined();
  });

  it("backs up only the shell values, never recreates the OpenSSH key and restores the original types", () => {
    expect(WINDOWS_WSL_SWITCH_SCRIPT).not.toMatch(/New-Item|DeleteSubKey/);
    expect(WINDOWS_WSL_SWITCH_SCRIPT).toContain("OpenSubKey('SOFTWARE\\OpenSSH', $true)");
    expect(WINDOWS_WSL_SWITCH_SCRIPT.indexOf("Export-Clixml")).toBeLessThan(WINDOWS_WSL_SWITCH_SCRIPT.indexOf("$key.SetValue"));
    expect(WINDOWS_WSL_SWITCH_SCRIPT).toContain("if (!$commit)");
    expect(WINDOWS_WSL_SWITCH_SCRIPT).toContain("$key.SetValue($name, $saved[$name].Value, $saved[$name].Kind)");
    expect(WINDOWS_WSL_SWITCH_SCRIPT).toContain("$read.Wait(40000)");
    expect(WINDOWS_WSL_SWITCH_SCRIPT).toContain("$ack[0] -eq 89");
  });
});
