import fs from "node:fs";
import { check, search } from "./library.mjs";
import { classify, describe, needsParser } from "./classify.mjs";
import { ciSnapshot, diffCheck, git, localBase, resolve, snapshot } from "./git.mjs";

function validate(view, diff = false, plan = classify(view)) {
  console.log(describe(plan));
  if (diff) diffCheck(view);
  const errors = check(view, plan);
  if (errors.length) throw Error(errors.join("\n"));
  console.log("Lessons OK (" + view.changed.length + " changed files)");
}

function prePush() {
  for (const line of fs.readFileSync(0, "utf8").trim().split("\n").filter(Boolean)) {
    const [, local, ref, remote] = line.split(" ");
    if (!ref?.startsWith("refs/heads/") || /^0+$/.test(local)) continue;
    const end = resolve(local);
    // A newly created topic branch has no old remote tip.
    const base = /^0+$/.test(remote)
      ? git("merge-base", "refs/remotes/origin/master", end).trim()
      : resolve(remote);
    validate(snapshot(base, end), true);
  }
}

function main([mode, ...args]) {
  args = args.filter((a) => a !== "--");
  if (mode === "pre-push") return prePush();
  if (mode === "parsers" || mode === "ci") {
    const view = ciSnapshot();
    const output = (key, value) => fs.appendFileSync(process.env.GITHUB_OUTPUT, key + "=" + value + "\n");
    if (mode === "parsers") return output("parsers", view.changed.some(needsParser));
    const plan = classify(view, { forceFull: !view.changed.length });
    validate(view, true, plan);
    output("level", plan.level);
    output("unit", JSON.stringify(plan.unit));
    output("ui", JSON.stringify(plan.ui));
    return;
  }
  const view = snapshot(localBase());
  if (mode === "search") {
    const paths =
      args[0] === "--file" ? args.slice(1) : !args.length || args.includes("--changed") ? view.changed : [];
    console.log(search(view, args.filter((a) => a !== "--changed").join(" "), paths) || "没有匹配的经验");
  } else if (mode === "check") validate(view);
  else if (mode === "diff") diffCheck(view);
  else throw Error("Unknown command: " + mode);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
