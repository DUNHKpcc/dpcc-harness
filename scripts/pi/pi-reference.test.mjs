import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
    timeout: options.timeout ?? 120_000,
  });
}

test("Pi reference pins all shipped sources and passes 30-scenario Recall@5", () => {
  const check = run(process.execPath, ["scripts/pi/pi-reference.mjs", "check", "--json"]);
  assert.equal(check.status, 0, check.stderr || check.stdout);
  const contract = JSON.parse(check.stdout);
  assert.equal(contract.sources.length, 3);
  assert.equal(contract.scenarios, 30);

  const benchmark = run(process.execPath, ["scripts/pi/pi-reference.mjs", "benchmark", "--json"]);
  assert.equal(benchmark.status, 0, benchmark.stderr || benchmark.stdout);
  const result = JSON.parse(benchmark.stdout);
  assert.equal(result.total, 30);
  assert.equal(result.passed / result.total, result.recallAt5);
  assert.ok(result.recallAt5 >= 0.9);
});

test("Pi reference query returns app, pinned source, and official documentation paths", () => {
  const query = run(process.execPath, [
    "scripts/pi/pi-reference.mjs",
    "--",
    "query",
    "Electron restart recovery cannot attach an absent ACP runtime",
    "--json",
  ]);
  assert.equal(query.status, 0, query.stderr || query.stdout);
  const result = JSON.parse(query.stdout);
  assert.equal(result.results[0].id, "recovery");
  assert.ok(result.results[0].appPaths.includes("electron/src/lib/e2e/acp-recovery-harness.ts"));
  assert.ok(result.results[0].sourcePaths.some((file) => file.includes("pi-acp")));
  assert.ok(result.results[0].officialDocs.some((url) => url.startsWith("https://pi.dev/")));
});

test("the documented Chinese query finds session recovery", () => {
  const query = run(process.execPath, ["scripts/pi/pi-reference.mjs", "--", "query", "会话恢复"]);
  assert.equal(query.status, 0, query.stderr || query.stdout);
  assert.equal(JSON.parse(query.stdout).results[0].id, "recovery");
});
