import { spawnSync } from "node:child_process";
import { diffCheck, localBase, snapshot } from "../lessons/git.mjs";
import { check, search } from "../lessons/library.mjs";
import { classify, describe, testPatterns } from "../lessons/classify.mjs";

function run(...args) {
  const cli = process.env.npm_execpath;
  const result = cli
    ? spawnSync(process.execPath, [cli, ...args], { stdio: "inherit" })
    : spawnSync("pnpm", args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function selected(kind, tests) {
  if (
    !Array.isArray(tests) ||
    !tests.length ||
    tests.some((t) => typeof t !== "string" || !testPatterns[kind].test(t))
  )
    throw Error("Missing or invalid " + kind + " selection");
  if (kind === "ui") run("test:ui", ...tests);
  else run("exec", "vitest", "run", "--config", "vitest.config.electron.ts", ...tests);
}

async function main(mode) {
  // CI used the full push/PR range in the lessons job. A shallow checkout cannot reconstruct it.
  if (mode === "ci-unit" || mode === "ci-ui")
    return selected(mode.slice(3), JSON.parse(process.env.SELECTED_TESTS));

  const view = snapshot(localBase());
  const plan = classify(view);
  const { level, unit, ui } = plan;
  console.log(describe(plan));
  if (mode === "plan") {
    if (level === "L2") console.log("Vitest:", unit.join(", "));
    if (ui.length) console.log("Playwright:", ui.join(", "));
    return;
  }
  const hits = search(view, "");
  if (hits) console.log("相关经验\n" + hits);
  if (level === "L0" || level === "L1") {
    diffCheck(view);
    const errors = check(view, plan);
    if (errors.length) throw Error(errors.join("\n"));
    console.log("无需新增经验，跳过应用回归");
    await import("../check-release-docs.mjs");
    await import("../check-test-map.mjs");
    return;
  }
  if (mode === "verify") {
    if (level === "L3") run("verify:full");
    else run("exec", "bash", "scripts/verify/review.sh", "--focused");
    if (ui.length) selected("ui", ui);
  } else if (level === "L3") run("test");
  else selected("unit", unit);
}
main(process.argv[2]).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
