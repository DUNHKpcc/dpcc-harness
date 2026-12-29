import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { docsOnly, localBase, snapshot } from "../lessons/git.mjs";
import { search } from "../lessons/library.mjs";

export function planChanges(files, map) {
  const changes = files.filter((file) => !docsOnly([file]));
  if (!changes.length && files.length) return { kind: "docs" };
  const matching = map.filter((r) => changes.some((f) => r.sources.includes(f) || r.tests.includes(f)));
  const tests = [...new Set(matching.flatMap((r) => r.tests))];
  const unit = tests.filter((f) => /\.test\.tsx?$/.test(f));
  const ui = tests.filter((f) => f.endsWith(".e2e.ts"));
  // Runtime, IPC, shared contracts and unmapped files require all local gates.
  const focused =
    unit.length &&
    changes.every(
      (file) =>
        /^src\/(components|i18n)\//.test(file) &&
        matching.some((r) => r.sources.includes(file) || r.tests.includes(file)),
    ) &&
    tests.length === ui.length + unit.length;
  return { kind: focused ? "focused" : "full", unit, ui };
}

function run(...args) {
  const cli = process.env.npm_execpath;
  const result = cli
    ? spawnSync(process.execPath, [cli, ...args], { stdio: "inherit" })
    : spawnSync("pnpm", args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main(mode) {
  const view = snapshot(localBase());
  const hits = search(view, "");
  if (hits) console.log("相关经验\n" + hits);
  const map = JSON.parse(fs.readFileSync("shared/contracts/code-review-map.json", "utf8"));
  const { kind, unit, ui } = planChanges(view.changed, map.relationships);
  console.log("Test selection:", kind);
  if (mode === "verify") {
    if (kind === "full") run("verify:full");
    else if (kind === "focused") run("workflow:review", "--", "--focused");
    else {
      run("lessons:check");
      run("diff:check");
      run("docs:check");
      run("test-map:check");
    }
    if (ui?.length) run("test:ui", ...ui);
  } else if (kind === "docs") run("docs:check");
  else if (kind === "full") run("test");
  else run("exec", "vitest", "run", "--config", "vitest.config.electron.ts", ...unit);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2]);
