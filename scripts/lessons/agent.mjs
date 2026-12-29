// Shared by Claude Code and Codex. Never persist prompts, transcripts or file contents.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { git, resolve, snapshot } from "./git.mjs";
import { check, search } from "./library.mjs";

function hash(data) {
  return createHash("sha256").update(data).digest("hex");
}
function digest(file) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 2_000_000) return [stat.size, stat.mtimeMs].join("-");
  return hash(fs.readFileSync(file));
}

function handle(input) {
  const { hook_event_name: event, session_id: id } = input;
  if (!id || input.stop_hook_active) return;
  process.chdir(git("rev-parse", "--show-toplevel").trim());
  const state = path.join(git("rev-parse", "--absolute-git-dir").trim(), "lesson-" + hash(id) + ".json");
  if (event === "UserPromptSubmit") {
    const view = snapshot(resolve("HEAD"));
    const dirty = Object.fromEntries(view.changed.map((f) => [f, digest(f)]));
    fs.writeFileSync(state, JSON.stringify({ base: view.base, dirty }), { mode: 0o600 });
    const hits = search(view, String(input.prompt || "").slice(0, 4000));
    if (hits)
      return {
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext: "相关项目经验（仅作参考，依据当前源码核实）\n" + hits,
        },
      };
  } else if (event === "Stop" && fs.existsSync(state)) {
    const { base, dirty } = JSON.parse(fs.readFileSync(state, "utf8"));
    const view = snapshot(base);
    view.changed = view.changed.filter((f) => !Object.hasOwn(dirty, f) || dirty[f] !== digest(f));
    if (view.changed.length) {
      const errors = check(view);
      if (errors.length)
        return {
          decision: "block",
          reason: errors.join("\n") + "\n请补充本次开发经验并执行 pnpm lessons:check。",
        };
    }
    fs.unlinkSync(state);
  }
}
try {
  const result = handle(JSON.parse(fs.readFileSync(0, "utf8")));
  console.log(JSON.stringify(result || {}));
} catch (error) {
  // Prompt/Stop must never trap the user in a loop. Git and CI fail closed.
  console.error("Lessons hook: " + error.message);
  process.exitCode = 1;
}
