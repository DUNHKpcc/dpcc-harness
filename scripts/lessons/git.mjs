import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function git(...args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const names = (...args) =>
  git(...args)
    .split("\0")
    .filter(Boolean);
export const resolve = (ref) => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
export const docsOnly = (paths) =>
  paths.every((file) => /^(?:[^/]+\.md$|LICENSE$|(?:docs|lessons)\/.+\.md$|assets\/readme\/)/.test(file));
export function localBase() {
  // Include local commits when the upstream is behind, never incoming changes.
  const branch = git("branch", "--show-current").trim();
  if (branch && git("for-each-ref", "--format=%(upstream)", "refs/heads/" + branch).trim()) {
    return git("merge-base", "HEAD", "@{upstream}").trim();
  }
  return resolve("HEAD");
}

export function snapshot(base, end) {
  const revisions = end ? [base, end] : [base];
  const changed = names("diff", "--name-only", "--no-renames", "-z", ...revisions, "--");
  if (!end) changed.push(...names("ls-files", "-o", "--exclude-standard", "-z"));
  const files = new Set(
    end
      ? names("ls-tree", "-rz", "--name-only", end)
      : names("ls-files", "-co", "--exclude-standard", "-z").filter((file) => fs.existsSync(file)),
  );
  function readBytes(file, ref = end) {
    if (ref) return execFileSync("git", ["show", ref + ":" + file], { maxBuffer: 32 * 1024 * 1024 });
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== path.resolve(file)) {
      throw Error("Expected a regular file: " + file);
    }
    return fs.readFileSync(file);
  }
  const read = (file, ref) => readBytes(file, ref).toString("utf8");
  const original = new Set(names("ls-tree", "-rz", "--name-only", base));
  return { base, end, files, original, changed: [...new Set(changed)], read, readBytes };
}

export function diffCheck({ base, end }) {
  const args = end ? [base, end] : [base];
  try {
    git("diff", "--check", ...args, "--");
    if (!end) git("diff", "--cached", "--check", "--");
  } catch (error) {
    throw Error(error.stdout || error.stderr || error.message);
  }
}

export function ciSnapshot() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  if (event.pull_request) {
    const end = resolve(event.pull_request.head.sha);
    return snapshot(git("merge-base", resolve(event.pull_request.base.sha), end).trim(), end);
  }
  const end = resolve(process.env.GITHUB_SHA);
  if (event.ref === "refs/heads/master" && event.before && !/^0+$/.test(event.before)) {
    return snapshot(resolve(event.before), end);
  }
  // Tag/manual release already passed the branch range check. Always run full CI.
  return snapshot(end, end);
}
