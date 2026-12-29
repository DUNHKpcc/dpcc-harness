import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { planChanges } from "../agent-workflow/affected.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const lesson =
  "# 远程桌面断开后清理资源\n关联：src/a.ts\n## 问题\n连接过期\n## 决策\n清理过期会话\n## 验证\n本地回归";
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "lesson check "));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[key];
  function run(cmd, args, input = "", extra = {}) {
    return spawnSync(cmd, args, { cwd, input, encoding: "utf8", env: { ...env, ...extra }, timeout: 15000 });
  }
  function ok(result) {
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  }
  const git = (...args) => ok(run("git", args));
  const write = (file, data) => {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  };
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const cli = (mode, input, extra) => run(process.execPath, ["scripts/lessons/cli.mjs", mode], input, extra);
  const hook = (event, extra = {}) =>
    JSON.parse(
      ok(
        run(
          process.execPath,
          ["scripts/lessons/agent.mjs"],
          JSON.stringify({ hook_event_name: event, session_id: "session", ...extra }),
        ),
      ),
    );
  git("init", "-q", "-b", "master");
  for (const f of ["agent", "library", "cli", "git", "install"]) {
    const file = "scripts/lessons/" + f + ".mjs";
    write(file, fs.readFileSync(path.join(root, file)));
  }
  write(".githooks/pre-push", fs.readFileSync(path.join(root, ".githooks/pre-push")));
  write("src/a.ts", "original\n");
  write("package.json", '{"version":"1"}');
  const base = commit();
  const push = (end) =>
    run("sh", [".git/hooks/pre-push"], "refs/heads/master " + end + " refs/heads/master " + base + "\n");
  return { base, git, commit, write, cli, hook, push, cwd, ok, run };
}

test("actual hook checks pushed objects, allows layered commits, preserves existing hooks", (t) => {
  const { ok, run, write, push, commit, cwd } = fixture(t);
  const install = () => run(process.execPath, ["scripts/lessons/install.mjs"]);
  write(".git/hooks/pre-commit", "old");
  ok(install());
  ok(install());
  assert.equal(fs.readFileSync(path.join(cwd, ".git/hooks/pre-commit"), "utf8"), "old");
  write("src/a.ts", "modified\n");
  const first = commit();
  write("lessons/one.md", lesson);
  assert.match(push(first).stderr, /LESSON001/);
  const second = commit();
  write("lessons/one.md", "invalid");
  ok(push(second));
  write(".git/hooks/pre-push", "other");
  assert.notEqual(install().status, 0);
});

test("worktree and index include untracked files, reject unrelated, empty, stale or unsafe notes", (t) => {
  const { ok, write, git, commit, cli } = fixture(t);
  write("lessons/one.md", lesson);
  commit();
  write("src/b.ts", "new");
  assert.match(cli("check").stderr, /LESSON001/);
  git("add", "src/b.ts");
  write("lessons/one.md", lesson.replace("src/a.ts", "src/b.ts"));
  assert.match(cli("check").stderr, /LESSON004/);
  write("lessons/two.md", lesson.replace("连接过期", "TODO"));
  assert.match(cli("check").stderr, /LESSON003/);
  assert.match(cli("check").stderr, /LESSON006/);
  write("lessons/two.md", lesson.replace("src/a.ts", "src/c.ts"));
  assert.match(cli("check").stderr, /LESSON005/);
  write("lessons/two.md", lesson + "\napi_key=" + "x".repeat(22));
  assert.match(cli("check").stderr, /LESSON007/);
});

test("prompt retrieves Chinese experience, read-only dirty turns pass, Stop blocks once on new edits", (t) => {
  const { write, commit, hook } = fixture(t);
  write("lessons/one.md", lesson);
  commit();
  write("src/a.ts", "already dirty");
  const hit = hook("UserPromptSubmit", { prompt: "修复远程桌面问题" });
  assert.match(hit.hookSpecificOutput.additionalContext, /清理过期会话/);
  assert.deepEqual(hook("Stop"), {});
  hook("UserPromptSubmit");
  write("src/a.ts", "new change");
  assert.equal(hook("Stop").decision, "block");
  assert.deepEqual(hook("Stop", { stop_hook_active: true }), {});
  write("lessons/one.md", lesson + "已覆盖断开链路");
  assert.deepEqual(hook("Stop"), {});
});

test("CI validates the before/after range, even in a clean checkout", (t) => {
  const { write, base, commit, cli, cwd, ok } = fixture(t);
  function ci(head) {
    write(".git/event.json", JSON.stringify({ ref: "refs/heads/master", before: base }));
    return cli("ci", "", {
      GITHUB_SHA: head,
      GITHUB_EVENT_PATH: ".git/event.json",
      GITHUB_OUTPUT: ".git/output",
    });
  }
  write("README.md", "docs");
  ok(ci(commit()));
  assert.match(fs.readFileSync(path.join(cwd, ".git/output"), "utf8"), /light=true/);
  write("src/a.ts", "code");
  assert.match(ci(commit()).stderr, /LESSON001/);
  write("lessons/one.md", lesson);
  ok(ci(commit()));
  assert.match(fs.readFileSync(path.join(cwd, ".git/output"), "utf8"), /light=false/);
});

test("release metadata exemption excludes dependency changes", (t) => {
  const { write, ok, cli } = fixture(t);
  write("package.json", '{"version":"2"}');
  ok(cli("check"));
  write("package.json", '{"version":"2","dependencies":{}}');
  assert.match(cli("check").stderr, /LESSON001/);
});

test("mapped renderer unit/UI selection, docs path and conservative fallback", () => {
  const file = "src/components/Foo.tsx";
  const map = [{ sources: [file], tests: ["src/foo.test.ts", "tests/ui/foo.e2e.ts"] }];
  assert.deepEqual(planChanges([file], map), {
    kind: "focused",
    unit: ["src/foo.test.ts"],
    ui: ["tests/ui/foo.e2e.ts"],
  });
  assert.equal(planChanges(["README.md"], map).kind, "docs");
  for (const paths of [[file, "shared/api.ts"], ["electron/src/main.ts"], ["package.json"], []])
    assert.equal(planChanges(paths, map).kind, "full");
});

test("deletion summaries must name a real removed path", (t) => {
  const { git, write, cli, ok } = fixture(t);
  git("rm", "src/a.ts");
  write("lessons/one.md", lesson.replace("关联：", "移除："));
  ok(cli("check"));
  write("lessons/one.md", lesson.replace("关联：src/a.ts", "移除：src/b.ts"));
  assert.match(cli("check").stderr, /LESSON005/);
});

test("release only publishes complete downloads and stops on upload failure", (t) => {
  const { run, write, ok, cwd } = fixture(t);
  const env = { PATH: path.join(cwd, "bin") + path.delimiter + process.env.PATH, GITHUB_REF_NAME: "v1" };
  const publish = () => run("bash", [path.join(root, "scripts/publish-assets.sh"), "dist-assets"], "", env);
  // The test process never invokes GitHub or reads a token.
  write("bin/yq", "#!/bin/sh\necho 1\n");
  write(
    "bin/gh",
    `#!/bin/sh
echo "$2" >> calls
case "$2" in
  view) test -e names && cat names ;;
  create) touch names ;;
  upload)
    test ! -f reject || exit 44
    shift 3
    for f in "$@"; do
      if test -f "$f"; then basename "$f" >> names; fi
    done ;;
esac
`,
  );
  for (const tool of ["gh", "yq"]) fs.chmodSync(path.join(cwd, "bin", tool), 0o755);
  for (const [os, files] of Object.entries({
    mac: ["x64.dmg", "arm64.dmg", "x64.zip", "arm64.zip", "latest-mac.yml"],
    win: ["setup.exe", "latest.yml"],
    linux: ["x64.deb", "arm64.deb", "x64.AppImage", "latest-linux.yml"],
  }))
    for (const file of files) write("dist-assets/PccAgent-" + os + "/1/" + file, "artifact");
  assert.match(publish().stderr, /Incomplete platform artifacts/);
  assert.equal(fs.existsSync(path.join(cwd, "calls")), false);
  write("dist-assets/PccAgent-linux/1/arm64.AppImage", "artifact");
  write("reject", "");
  assert.equal(publish().status, 44);
  assert.doesNotMatch(fs.readFileSync(path.join(cwd, "calls"), "utf8"), /edit/);
  fs.unlinkSync(path.join(cwd, "reject"));
  ok(publish());
  assert.match(fs.readFileSync(path.join(cwd, "calls"), "utf8"), /upload\nupload\nview\nedit/);
});
