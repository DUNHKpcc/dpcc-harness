import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { classify } from "./classify.mjs";

const locale = "src/i18n/locales/zh/common.json";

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
  for (const f of ["agent", "library", "classify", "cli", "git", "install"]) {
    const file = "scripts/lessons/" + f + ".mjs";
    write(file, fs.readFileSync(path.join(root, file)));
  }
  write(".githooks/pre-push", fs.readFileSync(path.join(root, ".githooks/pre-push")));
  write("src/a.ts", "original\n");
  write(locale, '{"hello":"你好 {{actor}}"}');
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
  assert.match(fs.readFileSync(path.join(cwd, ".git/output"), "utf8"), /level=L0/);
  write("src/a.ts", "code");
  assert.match(ci(commit()).stderr, /LESSON001/);
  write("lessons/one.md", lesson);
  ok(ci(commit()));
  assert.match(fs.readFileSync(path.join(cwd, ".git/output"), "utf8"), /level=L3/);
});

test("release metadata exemption excludes dependency changes", (t) => {
  const { write, ok, cli } = fixture(t);
  write("package.json", '{"version":"2"}');
  ok(cli("check"));
  write("package.json", '{"version":"2","dependencies":{}}');
  assert.match(cli("check").stderr, /LESSON001/);
});

test("translation exemption agrees across Stop, pre-push and CI, mixed work still needs a relevant note", (t) => {
  const { write, cli, ok, run, push, commit, hook, base, cwd } = fixture(t);
  ok(run(process.execPath, ["scripts/lessons/install.mjs"]));
  hook("UserPromptSubmit");
  write(locale, '{"hello":"欢迎 {{actor}}"}');
  assert.deepEqual(hook("Stop"), {});
  assert.match(ok(cli("check")), /L1/);
  const head = commit();
  assert.match(ok(push(head)), /L1/);
  const env = { GITHUB_SHA: head, GITHUB_EVENT_PATH: ".git/event", GITHUB_OUTPUT: ".git/output" };
  write(".git/event", JSON.stringify({ ref: "refs/heads/master", before: base }));
  ok(cli("parsers", "", env));
  ok(cli("ci", "", env));
  assert.match(
    fs.readFileSync(path.join(cwd, ".git/output"), "utf8"),
    /parsers=false\nlevel=L1\nunit=\[\]\nui=\[\]/,
  );
  for (const event of [
    { schedule: "17 19 * * *" },
    { ref: "refs/tags/v1" },
    { ref: "refs/heads/master", inputs: {} },
  ]) {
    write(".git/event", JSON.stringify(event));
    assert.match(ok(cli("ci", "", env)), /L3/);
  }
  hook("UserPromptSubmit");
  write(locale, '{"hello":"早上好 {{actor}}"}');
  write("src/a.ts", "logic");
  write("lessons/one.md", lesson.replace("src/a.ts", locale));
  assert.equal(hook("Stop").decision, "block");
  assert.match(cli("check").stderr, /LESSON001/);
  assert.match(push(commit()).stderr, /LESSON001/);
});

const component = "src/components/Foo.tsx";
const unit = "src/foo.test.ts";
const ui = "tests/ui/foo.e2e.ts";
function change(file, before, after, tests = [unit, ui]) {
  const mapFile = "shared/contracts/code-review-map.json";
  const files = new Set([file, mapFile, unit, ui]);
  return classify({
    changed: [file],
    files,
    original: files,
    base: "base",
    read: (f, ref) =>
      f === mapFile
        ? JSON.stringify({ relationships: [{ sources: [component], tests }] })
        : ref
          ? before
          : after,
  });
}

test("only static presentation changes and ordinary comments take the short path", () => {
  const code = '<button className="flex px-2 text-white" onClick={save}>保存</button>';
  const edit = (old, next) => change(component, code, code.replace(old, next)).level;
  assert.equal(edit("<button", "// 说明\n<button"), "L0");
  assert.equal(edit("<button", "// @ts-ignore\n<button"), "L3");
  assert.equal(edit("保存", "确认保存"), "L1");
  assert.equal(edit("px-2 text-white", "px-3 text-black"), "L1");
  assert.equal(edit("flex", "hidden"), "L2");
  assert.equal(edit("保存", "{save()}"), "L2");
  assert.equal(edit("save", "save("), "L3");
  const plan = change(component, code, code.replace("save", "send"));
  assert.equal(plan.level, "L2");
  assert.deepEqual(plan.unit, [unit]);
  assert.deepEqual(plan.ui, [ui]);
  assert.deepEqual(plan.touched, [component]);
  assert.equal(change(component, "x()", "y()", [unit]).level, "L2");
  for (const tests of [[ui], [unit, "src/missing.test.ts"], [unit, "scripts/foo.test.mjs"]])
    assert.equal(change(component, "x()", "y()", tests).level, "L3");
  for (const path of [
    "src/components/Other.tsx",
    "shared/api.ts",
    "electron/src/main.ts",
    "package.json",
    ".github/workflows/quality.yml",
  ])
    assert.equal(change(path, "x()", "y()").level, "L3");
  assert.equal(change("src/components/PccRemote.tsx", code, code.replace("保存", "保存好")).level, "L3");
  assert.equal(change("README.md", "x", "y").level, "L0");
});

test("CSS layout, dynamic values and new selectors cannot hide behind a color edit", () => {
  const original = ".badge { color: #aaa; margin: 4px; }";
  const css = (next) => change("src/index.css", original, next).level;
  assert.equal(css(".badge { color: #ffeedd; margin: 6px; }"), "L1");
  for (const next of [
    ".badge { display: none; }",
    ".badge { color: #fff; margin: 4px; } body {}",
    ".badge { color: url(x); margin: 4px; }",
  ])
    assert.equal(css(next), "L3");
});

test("only same-sized existing PNG icons can skip the full suite", () => {
  const file = "src/assets/contact/qq-icon.png";
  const files = new Set([file]);
  const png = (name) => fs.readFileSync(path.join(root, "src/assets/contact", name + ".png"));
  const changeIcon = (bytes) =>
    classify({
      changed: [file],
      files,
      original: files,
      base: "base",
      readBytes: (_, ref) => (ref ? png("qq-icon") : bytes),
    }).level;
  assert.equal(changeIcon(png("tg-icon")), "L1");
  assert.equal(changeIcon(png("tg-icon").subarray(0, 42)), "L3");
  assert.equal(changeIcon(png("qq-support")), "L3");
});

test("locale changes preserve keys, values, markup and placeholder multiplicity", () => {
  const original = '{"msg":"{{actor}} {{time}}"}';
  assert.equal(change(locale, original, '{ "msg": "{{actor}} {{time}}" }').level, "L0");
  assert.equal(change(locale, original, '{"msg":"{{time}} 来自 {{actor}}"}').level, "L1");
  for (const next of [
    "{}",
    '{"msg":""}',
    '{"msg":1}',
    '{"msg":"{{actor}} {{actor}}"}',
    '{"msg":"<b>{{actor}} {{time}}</b>"}',
  ])
    assert.equal(change(locale, original, next).level, "L3");
  assert.throws(() => change(locale, original, "{"), SyntaxError);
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
