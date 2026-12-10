import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(root, ".semgrep.yml");

function semgrepEnv(stateDir) {
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(stateDir, "semgrep-config"),
    XDG_CACHE_HOME: path.join(stateDir, "semgrep-cache"),
    SEMGREP_LOG_FILE: path.join(stateDir, "semgrep.log"),
    SEMGREP_SETTINGS_FILE: path.join(stateDir, "semgrep-settings.yml"),
    SEMGREP_SEND_METRICS: "off",
    SEMGREP_ENABLE_VERSION_CHECK: "0",
  };
  if (fs.existsSync("/etc/ssl/cert.pem")) {
    env.SSL_CERT_FILE = env.SSL_CERT_FILE || "/etc/ssl/cert.pem";
    env.REQUESTS_CA_BUNDLE = env.REQUESTS_CA_BUNDLE || "/etc/ssl/cert.pem";
  }
  const localBin = path.join(os.homedir(), ".local", "bin");
  if (fs.existsSync(localBin) && !(env.PATH || "").includes(localBin)) {
    env.PATH = `${localBin}:${env.PATH || ""}`;
  }
  return env;
}

function writeFixture(baseDir, relPath, content) {
  const fullPath = path.join(baseDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
}

export function verifySemgrepRules() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "harnss-semgrep-rules-"));
  const stateDir = path.join(tmpDir, ".state");
  const fixtureDir = path.join(tmpDir, "repo");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(fixtureDir, { recursive: true });

  try {
    // ── Positive fixtures (MUST trigger) ──
    writeFixture(
      fixtureDir,
      "electron/src/bad-security.ts",
      [
        "const win = { webPreferences: { contextIsolation: true, nodeIntegration: true } };",
        "declare const shell: { openExternal(u: string): void };",
        "export function openUserUrl(url: string) { shell.openExternal(url); return win; }",
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "src/bad-boundary.ts",
      [
        'import fs from "node:fs";',
        'import { app } from "electron";',
        'import { helper } from "../electron/src/lib/helper";',
        "export const leak = [fs, app, helper];",
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "shared/bad-shared.ts",
      [
        'import React from "react";',
        'import fs from "node:fs";',
        "export const invalid = [React, fs];",
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "electron/src/bad-electron.ts",
      [
        'import { useState } from "react";',
        'import { thing } from "@/lib/thing";',
        "export const invalid = [useState, thing];",
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "electron/src/bad-pi-spawn.ts",
      [
        'import { spawn } from "node:child_process";',
        'export function badSpawn() { return spawn("pi-acp", ["--stdio"]); }',
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "electron/src/good-runtime-imports.ts",
      [
        'import { query } from "@anthropic-ai/claude-agent-sdk";',
        'import { Codex } from "@openai/codex-sdk";',
        "export { query, Codex };",
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "src/bad-storage.ts",
      [
        'export function leakToken(v: string) { localStorage.setItem("dpcc_api_token", v); }',
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "src/bad-escape.ts",
      [
        "export function unsafe(input: unknown) {",
        "  const coerced = input as any;",
        "  const typed: any = coerced;",
        "  // @ts-ignore intentional bad fixture",
        "  try { return typed; } catch {}",
        "}",
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "src/bad-rendering.tsx",
      [
        'export const badStyle = { contentVisibility: "auto" };',
      ].join("\n"),
    );

    // ── Negative fixtures (MUST NOT trigger) ──
    writeFixture(
      fixtureDir,
      "src/good-renderer.ts",
      [
        'import type { ACPSessionEvent } from "@shared/types/acp";',
        'export function saveTheme(theme: string) { localStorage.setItem("pcc-agent-theme", theme); }',
        "export function parseEvent(raw: unknown): ACPSessionEvent | null {",
        "  try {",
        "    return raw ? (raw as ACPSessionEvent) : null;",
        "  } catch { /* benign parse fallback */ }",
        "  return null;",
        "}",
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "src/__tests__/allowed-test.test.ts",
      [
        'import fs from "node:fs";',
        "export const testFixture: any = fs;",
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "electron/src/good-main.ts",
      [
        'import { spawn } from "node:child_process";',
        'import type { ACPSessionEvent } from "@shared/types/acp";',
        "export function launchBundled(bundledHost: string, args: string[]) {",
        "  return spawn(bundledHost, args);",
        "}",
        'export function openDocs(shell: { openExternal(u: string): void }) { shell.openExternal("https://pi.dev/docs"); }',
        "export type Ev = ACPSessionEvent;",
      ].join("\n"),
    );

    writeFixture(
      fixtureDir,
      "shared/good-shared.ts",
      [
        "export interface PureContract { id: string; }",
        "export function normalizeId(value: string): string { return value.trim(); }",
      ].join("\n"),
    );

    const scan = spawnSync(
      "semgrep",
      ["scan", "--metrics=off", "--no-git-ignore", "--json", "--config", configPath, "."],
      {
        cwd: fixtureDir,
        encoding: "utf8",
        env: semgrepEnv(stateDir),
        timeout: 60_000,
      },
    );

    assert.equal(
      scan.status,
      0,
      `semgrep scan failed (exit ${scan.status}):\n${scan.stderr}\n${scan.stdout}`,
    );

    const parsed = JSON.parse(scan.stdout);
    assert.equal(
      (parsed.errors || []).length,
      0,
      `semgrep returned rule/parse errors: ${JSON.stringify(parsed.errors, null, 2)}`,
    );

    const findingsByRule = new Map();
    const findingsByPath = new Map();
    for (const item of parsed.results || []) {
      const ruleId = String(item.check_id || "").split(".").at(-1);
      const rel = String(item.path || "").replaceAll("\\", "/");
      if (!findingsByRule.has(ruleId)) findingsByRule.set(ruleId, []);
      findingsByRule.get(ruleId).push(rel);
      if (!findingsByPath.has(rel)) findingsByPath.set(rel, []);
      findingsByPath.get(rel).push(ruleId);
    }

    const expectedPositive = [
      ["harnss-electron-node-integration-enabled", "electron/src/bad-security.ts"],
      ["harnss-shell-open-external-unvalidated", "electron/src/bad-security.ts"],
      ["harnss-renderer-no-electron-or-node-imports", "src/bad-boundary.ts"],
      ["harnss-shared-no-runtime-imports", "shared/bad-shared.ts"],
      ["harnss-electron-no-renderer-imports", "electron/src/bad-electron.ts"],
      ["harnss-no-system-path-pi-spawn", "electron/src/bad-pi-spawn.ts"],
      ["harnss-no-credentials-in-localstorage", "src/bad-storage.ts"],
      ["harnss-no-explicit-any", "src/bad-escape.ts"],
      ["harnss-no-ts-ignore", "src/bad-escape.ts"],
      ["harnss-no-empty-catch", "src/bad-escape.ts"],
      ["harnss-no-content-visibility-auto", "src/bad-rendering.tsx"],
    ];

    for (const [ruleId, expectedPath] of expectedPositive) {
      const matches = findingsByRule.get(ruleId) || [];
      assert.ok(
        matches.includes(expectedPath),
        `Expected rule ${ruleId} to match ${expectedPath}, got: ${JSON.stringify(matches)}`,
      );
    }

    const expectedCleanPaths = [
      "src/good-renderer.ts",
      "src/__tests__/allowed-test.test.ts",
      "electron/src/good-main.ts",
      "electron/src/good-runtime-imports.ts",
      "shared/good-shared.ts",
    ];

    for (const cleanPath of expectedCleanPaths) {
      const unexpected = findingsByPath.get(cleanPath) || [];
      assert.deepEqual(
        unexpected,
        [],
        `Expected ${cleanPath} to have 0 findings, got: ${JSON.stringify(unexpected)}`,
      );
    }

    return {
      rulesTested: expectedPositive.length,
      cleanFilesVerified: expectedCleanPaths.length,
      totalPositiveFindings: (parsed.results || []).length,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const summary = verifySemgrepRules();
  console.log(
    `semgrep rule self-test passed (${summary.rulesTested} rules verified, ${summary.cleanFilesVerified} clean fixtures, ${summary.totalPositiveFindings} expected findings)`,
  );
}
