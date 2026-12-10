import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isDpccOfficialGatewayHost,
  resolveClaudeSubscriptionBadge,
} from "@shared/types/pcc-remote";
import {
  buildSanitizedSshEnv,
  parsePccRemoteClaudeAccount,
  PCC_REMOTE_CLAUDE_ACCOUNT_SCRIPT,
} from "../pcc-remote-account";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcc-remote-account-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PCC Remote Claude account & quota probe", () => {
  it("strips local locale, app, and API secrets from SSH spawn env", () => {
    const sanitized = buildSanitizedSshEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/alice",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      LANG: "zh_CN.UTF-8",
      LC_ALL: "zh_CN.UTF-8",
      LC_CTYPE: "UTF-8",
      TERM_PROGRAM: "Apple_Terminal",
      ANTHROPIC_API_KEY: "sk-ant-local-secret",
      ANTHROPIC_AUTH_TOKEN: "dpcc-local-token",
      ELECTRON_RUN_AS_NODE: "1",
    });

    expect(sanitized).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/alice",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    });
  });

  it("never imports local HTTP clients in pcc-remote-account.ts (all requests execute on the remote server)", () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "../pcc-remote-account.ts"),
      "utf8",
    );
    const importLines = source
      .split("\n")
      .filter((line) => /^\s*import\s/.test(line))
      .join("\n");

    expect(importLines).not.toMatch(/node:http|node:https|undici|axios|\bnet\b/);
    // Top-level TypeScript code outside the remote shell script string must not call fetch().
    const tsCodeOnly = source.replace(/export const PCC_REMOTE_CLAUDE_ACCOUNT_SCRIPT = String\.raw`[\s\S]*?`;/, "");
    expect(tsCodeOnly).not.toMatch(/\bfetch\s*\(/);
  });

  it("distinguishes DPCC official gateway hosts from third-party custom gateways", () => {
    expect(isDpccOfficialGatewayHost("origin-api.dpccgaming.xyz")).toBe(true);
    expect(isDpccOfficialGatewayHost("api.dpccgaming.xyz")).toBe(true);
    expect(isDpccOfficialGatewayHost("edge.dpccgaming.xyz")).toBe(true);
    expect(isDpccOfficialGatewayHost("ORIGIN-API.DPCCGAMING.XYZ")).toBe(true);
    expect(isDpccOfficialGatewayHost("proxy.example.com")).toBe(false);
    expect(isDpccOfficialGatewayHost("dpccgaming.xyz.evil.com")).toBe(false);
    expect(isDpccOfficialGatewayHost(null)).toBe(false);
  });

  it("normalizes official Claude subscription badges from rateLimitTier and subscriptionType", () => {
    expect(resolveClaudeSubscriptionBadge("max", "default_claude_max_20x")).toEqual({
      kind: "ultra",
      label: "Ultra",
    });
    expect(resolveClaudeSubscriptionBadge("max", "default_claude_ultra")).toEqual({
      kind: "ultra",
      label: "Ultra",
    });
    expect(resolveClaudeSubscriptionBadge("max", "default_claude_max_5x")).toEqual({
      kind: "max",
      label: "Max",
    });
    expect(resolveClaudeSubscriptionBadge("pro", "default_claude_pro")).toEqual({
      kind: "pro",
      label: "Pro",
    });
    expect(resolveClaudeSubscriptionBadge("team", null)).toEqual({
      kind: "team",
      label: "Team",
    });
    expect(resolveClaudeSubscriptionBadge("enterprise", null)).toEqual({
      kind: "enterprise",
      label: "Enterprise",
    });
    expect(resolveClaudeSubscriptionBadge(null, "default_claude_ai")).toEqual({
      kind: "free",
      label: "Free",
    });
    expect(resolveClaudeSubscriptionBadge(null, null)).toBeNull();
  });

  it("parses official Claude account and quota payloads while ignoring SSH banners", () => {
    const payload = {
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      email: "dev@example.com",
      orgName: "Acme Corp",
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_20x",
      customGatewayHost: null,
      quotaStatus: "ok",
      quota: {
        fiveHour: { utilization: 37.5, resetsAt: "2026-12-10T15:00:00Z" },
        sevenDay: { utilization: 26, resetsAt: "2026-12-15T15:00:00Z" },
        sevenDaySonnet: { utilization: 4.2, resetsAt: "2026-12-16T00:00:00Z" },
        sevenDayOpus: null,
        extraUsage: { isEnabled: false, utilization: null, usedCredits: null, monthlyLimit: null },
      },
      activity: {
        totalTokens: 12500,
        peakDayTokens: 8000,
        currentStreak: 2,
        days: [
          { date: "2026-12-09", tokens: 4500, count: 3 },
          { date: "2026-12-10", tokens: 8000, count: 5 },
        ],
      },
    };
    const result = parsePccRemoteClaudeAccount(
      `Welcome to Ubuntu 24.04\nPCC_CLAUDE_ACCOUNT_V1\t${JSON.stringify(payload)}\n`,
      1_700_000_000_000,
    );

    expect(result).toEqual({
      ok: true,
      snapshot: {
        sampledAt: 1_700_000_000_000,
        ...payload,
      },
    });
  });

  it("handles missing claude binary, raw auth fallback, and invalid samples", () => {
    expect(parsePccRemoteClaudeAccount("banner\nPCC_CLAUDE_MISSING\n")).toEqual({
      ok: false,
      error: "claude_missing",
    });

    expect(parsePccRemoteClaudeAccount("unrelated output")).toEqual({
      ok: false,
      error: "invalid_sample",
    });

    const badUtil = parsePccRemoteClaudeAccount(
      `PCC_CLAUDE_ACCOUNT_V1\t${JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        email: "dev@example.com",
        orgName: null,
        subscriptionType: "pro",
        customGatewayHost: null,
        quotaStatus: "ok",
        quota: {
          fiveHour: { utilization: 150, resetsAt: null },
          sevenDay: null,
          sevenDaySonnet: null,
          sevenDayOpus: null,
          extraUsage: null,
        },
      })}`,
    );
    expect(badUtil).toEqual({ ok: false, error: "invalid_sample" });

    const fallback = parsePccRemoteClaudeAccount(
      `PCC_CLAUDE_AUTH_RAW\t{"loggedIn":true,"authMethod":"claude.ai","email":"fallback@example.com","subscriptionType":"pro"}\n`,
      1234,
    );
    expect(fallback).toMatchObject({
      ok: true,
      snapshot: {
        sampledAt: 1234,
        loggedIn: true,
        email: "fallback@example.com",
        subscriptionType: "pro",
        quotaStatus: "request_failed",
      },
    });
  });

  it.runIf(process.platform !== "win32")(
    "executes remote probe script safely against DPCC gateway, custom gateway, and expired OAuth without leaking tokens",
    () => {
      const root = makeTempDir();
      const binDir = path.join(root, "bin");
      const claudeDir = path.join(root, ".claude");
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(claudeDir, { recursive: true });

      const fakeClaude = path.join(binDir, "claude");
      fs.writeFileSync(
        fakeClaude,
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then echo "2.1.341 (Claude Code)"; exit 0; fi',
          'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
          `  printf '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"alice@example.com","orgName":"Alice Org","subscriptionType":"max","configDirectory":"%s"}\\n' "${claudeDir}"`,
          "  exit 0",
          "fi",
          "exit 1",
        ].join("\n"),
        { mode: 0o755 },
      );

      const secretToken = "sk-ant-oat01-SUPER-SECRET-NEVER-PRINT";
      const secretPrompt = "TOP_SECRET_USER_PROMPT_CONTENT_DO_NOT_LEAK";
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: secretToken,
            expiresAt: 1_000, // already expired -> no HTTP request
            rateLimitTier: "default_claude_max_20x",
          },
        }),
      );

      // Seed remote ~/.claude/projects/demo/session.jsonl with duplicate streaming chunks
      const today = new Date().toISOString().slice(0, 10);
      const projDir = path.join(claudeDir, "projects", "demo-proj");
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(
        path.join(projDir, "sess.jsonl"),
        [
          JSON.stringify({ type: "user", timestamp: `${today}T08:00:00Z`, message: { content: secretPrompt } }),
          // First streaming chunk for msg_1 (should be deduplicated by the larger final chunk)
          JSON.stringify({
            type: "assistant",
            timestamp: `${today}T08:00:01Z`,
            message: { id: "msg_1", usage: { input_tokens: 100, output_tokens: 20 } },
          }),
          // Final chunk for msg_1 (total = 100 + 80 + 200 + 500 = 880)
          JSON.stringify({
            type: "assistant",
            timestamp: `${today}T08:00:05Z`,
            message: {
              id: "msg_1",
              usage: {
                input_tokens: 100,
                output_tokens: 80,
                cache_creation_input_tokens: 200,
                cache_read_input_tokens: 500,
              },
            },
          }),
          // Second turn msg_2 (total = 300 + 120 = 420)
          JSON.stringify({
            type: "assistant",
            timestamp: `${today}T09:00:00Z`,
            message: { id: "msg_2", usage: { input_tokens: 300, output_tokens: 120 } },
          }),
        ].join("\n"),
      );

      // Case 1: Official OAuth with expired token (offline, zero token/prompt leak, remote activity aggregated)
      const expiredOut = execFileSync("sh", ["-s"], {
        input: PCC_REMOTE_CLAUDE_ACCOUNT_SCRIPT,
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HOME: root,
        },
        timeout: 10_000,
      });
      expect(expiredOut).not.toContain(secretToken);
      expect(expiredOut).not.toContain(secretPrompt);
      expect(parsePccRemoteClaudeAccount(expiredOut)).toMatchObject({
        ok: true,
        snapshot: {
          loggedIn: true,
          authMethod: "claude.ai",
          email: "alice@example.com",
          orgName: "Alice Org",
          subscriptionType: "max",
          rateLimitTier: "default_claude_max_20x",
          customGatewayHost: null,
          quotaStatus: "token_expired",
          quota: null,
          activity: {
            totalTokens: 1300,
            peakDayTokens: 1300,
            currentStreak: 1,
            days: [{ date: today, tokens: 1300, count: 2 }],
          },
        },
      });

      // Case 2: DPCC official gateway configured in ~/.claude/settings.json
      fs.writeFileSync(
        path.join(claudeDir, "settings.json"),
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: "https://origin-api.dpccgaming.xyz",
            ANTHROPIC_AUTH_TOKEN: "dpcc-secret-never-print",
          },
        }),
      );
      const dpccOut = execFileSync("sh", ["-s"], {
        input: PCC_REMOTE_CLAUDE_ACCOUNT_SCRIPT,
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HOME: root,
        },
        timeout: 10_000,
      });
      expect(dpccOut).not.toContain("dpcc-secret-never-print");
      expect(dpccOut).not.toContain(secretToken);
      expect(parsePccRemoteClaudeAccount(dpccOut)).toMatchObject({
        ok: true,
        snapshot: {
          customGatewayHost: "origin-api.dpccgaming.xyz",
          quotaStatus: "custom_gateway",
          quota: null,
        },
      });

      // Case 3: Third-party custom gateway
      fs.writeFileSync(
        path.join(claudeDir, "settings.json"),
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: "https://relay.custom-proxy.dev/anthropic",
          },
        }),
      );
      const customOut = execFileSync("sh", ["-s"], {
        input: PCC_REMOTE_CLAUDE_ACCOUNT_SCRIPT,
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HOME: root,
        },
        timeout: 10_000,
      });
      expect(parsePccRemoteClaudeAccount(customOut)).toMatchObject({
        ok: true,
        snapshot: {
          customGatewayHost: "relay.custom-proxy.dev",
          quotaStatus: "custom_gateway",
          quota: null,
        },
      });
    },
    15_000,
  );
});
