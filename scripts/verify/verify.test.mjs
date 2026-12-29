import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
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

test("quality requires exactly the selected jobs, including optional L2 UI", () => {
  const quality = fs.readFileSync(path.join(root, ".github/workflows/quality.yml"), "utf8");
  const script = quality.split("run: |").at(-1);
  const accepts = (LEVEL, CORE, UI, UI_TESTS = "[]", LESSONS = "success") =>
    run("bash", ["-ec", script], { env: { LEVEL, CORE, UI, UI_TESTS, LESSONS } }).status === 0;
  for (const level of ["L0", "L1"]) assert.ok(accepts(level, "skipped", "skipped"));
  assert.ok(accepts("L2", "success", "skipped"));
  assert.ok(accepts("L2", "success", "success", '["a"]'));
  assert.ok(!accepts("L2", "success", "skipped", '["a"]'));
  assert.ok(!accepts("L2", "failure", "skipped"));
  assert.ok(accepts("L3", "success", "success"));
  assert.ok(!accepts("L3", "success", "skipped"));
  assert.ok(!accepts("L1", "skipped", "skipped", "[]", "failure"));
  assert.ok(!accepts("", "success", "success"));
});

test("focused CI cannot silently run with empty or invalid paths", () => {
  for (const SELECTED_TESTS of ["[]", '["--passWithNoTests"]', '["../src/a.test.ts"]']) {
    const result = run(process.execPath, ["scripts/verify/affected.mjs", "ci-unit"], {
      env: { SELECTED_TESTS },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid unit selection/);
  }
});

test("Semgrep is fail-closed locally and in the PR quality workflow", () => {
  const review = fs.readFileSync(path.join(root, "scripts/verify/review.sh"), "utf8");
  const quality = fs.readFileSync(path.join(root, ".github/workflows/quality.yml"), "utf8");
  assert.match(review, /run_semgrep\(\) \(/);
  assert.match(review, /semgrep scan --metrics=off --error --config \.semgrep\.yml/);
  assert.match(quality, /semgrep==1\.168\.0/);
  assert.match(quality, /review.sh --ci/);

  const ruleSelfTest = run(process.execPath, ["scripts/test-semgrep-rules.mjs"]);
  assert.equal(ruleSelfTest.status, 0, ruleSelfTest.stderr || ruleSelfTest.stdout);
});

// Run the actual shell dispatcher with stand-in executables. No production bypass flags.
function review(t, mode, extra = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "verify commands "));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const executable = (name, body) =>
    fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  executable(
    "pnpm",
    [
      'echo "pnpm $*"',
      'if [ "$1" = pi:runtime:check ]; then',
      '  test "$PI_RUNTIME_DOCTOR_CREDENTIAL_PRESENT" = true && test -f "$PI_RUNTIME_DOCTOR_CATALOG" || exit 42',
      "fi",
      'if [ "$1" = "$FAIL_COMMAND" ]; then exit 17; fi',
      "exit 0",
    ].join("\n"),
  );
  executable("semgrep", 'echo "semgrep $*"; exit "${SCAN_EXIT:-0}"');
  executable("uname", "echo Linux");
  return run("bash", ["scripts/verify/review.sh", mode], {
    env: { PATH: bin + path.delimiter + process.env.PATH, GITHUB_ACTIONS: "false", ...extra },
  });
}

test("full local verification checks the isolated Pi runtime and never packages", (t) => {
  const result = review(t, "--full");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Passed 11 checks/);
  for (const cmd of [
    "test",
    "typecheck",
    "build",
    "test:pi-integration",
    "test:electron-recovery",
    "pi:runtime:check",
  ])
    assert.ok(result.stdout.includes("pnpm " + cmd + "\n"));
  assert.doesNotMatch(result.stdout, /package-linux|package-smoke|electron-builder/);
  assert.notEqual(review(t, "--ci").status, 0);
  assert.notEqual(review(t, "--invalid").status, 0);
});

test("the first failing check stops the run and preserves its exit code", (t) => {
  const fail = review(t, "--full", { FAIL_COMMAND: "test" });
  assert.equal(fail.status, 17);
  assert.match(fail.stderr, /\[failed\] unit-tests/);
  assert.doesNotMatch(fail.stdout, /pnpm typecheck|pnpm build/);
  const scan = review(t, "--full", { SCAN_EXIT: "7" });
  assert.equal(scan.status, 7);
  assert.doesNotMatch(scan.stdout, /pnpm build/);
});

test("focused runs keep typecheck and Semgrep, full CI adds package smoke", (t) => {
  for (const mode of ["--focused", "--ci-focused"]) {
    const focused = review(t, mode, {
      GITHUB_ACTIONS: "true",
      SELECTED_TESTS: '["src/example.test.ts"]',
      npm_execpath: "",
    });
    assert.equal(focused.status, 0, focused.stderr);
    assert.match(
      focused.stdout,
      mode === "--focused" ? /pnpm test:affected/ : /pnpm exec vitest run .*src\/example.test.ts/,
    );
    assert.match(focused.stdout, /pnpm typecheck/);
    assert.match(focused.stdout, /semgrep scan/);
    assert.doesNotMatch(focused.stdout, /pnpm build|pnpm package:smoke|pnpm test:pi-integration/);
  }
  const ci = review(t, "--ci", { GITHUB_ACTIONS: "true" });
  assert.equal(ci.status, 0, ci.stderr);
  assert.match(ci.stdout, /pnpm exec electron-builder .*--publish never/);
  assert.match(ci.stdout, /pnpm package:smoke -- release\//);
  assert.doesNotMatch(ci.stdout, /pnpm lessons:check|pnpm diff:check/);
});

test("doctor reports missing tools without starting any services", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.symlinkSync("/usr/bin/dirname", path.join(dir, "dirname"));
  const result = run("/bin/bash", ["scripts/verify/doctor.sh"], { env: { HOME: dir, PATH: dir } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\[missing\] semgrep/);
});
