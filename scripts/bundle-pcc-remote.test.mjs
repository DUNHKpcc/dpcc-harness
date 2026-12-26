import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkPccRemote, revision } from "./lib/pcc-remote-notices.js";

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..");

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cc-remote-test-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const file of [
    "scripts/bundle-pcc-remote.mjs", "scripts/lib/pcc-remote-notices.js",
    "build/cc-remote", "electron-builder.config.js",
  ]) {
    fs.cpSync(path.join(root, file), path.join(cwd, file), { recursive: true });
  }
  const dist = path.join(cwd, "vendor/cc-remote/dist");
  fs.mkdirSync(dist, { recursive: true });
  function stage(platform, arch, source) {
    fs.writeFileSync(path.join(dist, source), "fixture binary");
    execFileSync(process.execPath, [
      "scripts/bundle-pcc-remote.mjs", "--skip-compile", "--platform", platform, "--arch", arch,
    ], { cwd, stdio: "pipe", env: { ...process.env, PCC_REQUIRE_BUNDLED_REMOTE: "0" } });
  }
  return { cwd, stage };
}

test("release checkouts match the attribution pin", () => {
  const workflow = fs.readFileSync(path.join(root, ".github/workflows/build.yml"), "utf8");
  const pins = [...workflow.matchAll(/repository: AkaraChen\/cc-remote\s+ref: (\w+)/g)];
  assert.deepEqual(pins.map((match) => match[1]), [revision, revision, revision]);
});

for (const [platform, arch, source] of [
  ["darwin", "arm64", "cc-remote-darwin-arm64"],
  ["linux", "x64", "cc-remote-linux-x64"],
  ["linux", "arm64", "cc-remote-linux-arm64"],
  ["win32", "x64", "cc-remote-windows-x64.exe"],
  ["win32", "arm64", "cc-remote-windows-arm64"],
]) {
  test(`stages and checks ${platform}-${arch} after target pruning`, async (t) => {
    const { cwd, stage } = fixture(t);
    stage(platform, arch, source);
    const config = require(path.join(cwd, "electron-builder.config.js"));
    const resource = config.extraResources.find(({ to }) => to === "pcc-remote");
    const resources = platform === "darwin"
      ? path.join(cwd, "PccAgent.app/Contents/Resources")
      : path.join(cwd, "resources");
    const remote = path.join(resources, resource.to);
    fs.cpSync(path.join(cwd, resource.from), remote, { recursive: true });
    fs.mkdirSync(path.join(remote, "foreign-target"));
    const context = {
      appOutDir: cwd, electronPlatformName: platform, arch: arch === "x64" ? 1 : 3,
      packager: { appInfo: { productFilename: "PccAgent" } },
    };
    await config.afterPack(context);
    const target = `${platform}-${arch}`;
    assert.deepEqual(fs.readdirSync(remote), [target]);
    checkPccRemote(resources, platform);
    const dir = path.join(remote, target);
    const binary = path.join(dir, platform === "win32" ? "cc-remote.exe" : "cc-remote");
    assert.equal(fs.readFileSync(binary, "utf8"), "fixture binary");
    if (platform !== "win32" && process.platform !== "win32") {
      assert.equal(fs.statSync(binary).mode & 0o777, 0o755);
    }
    const license = path.join(dir, "LICENSE");
    const notice = path.join(dir, "THIRD_PARTY_NOTICES.md");
    fs.unlinkSync(binary);
    assert.throws(() => checkPccRemote(resources, platform), /cc-remote/);
    fs.writeFileSync(binary, "fixture binary");
    fs.writeFileSync(license, "MIT License");
    assert.throws(() => checkPccRemote(resources, platform), /LICENSE/);
    fs.copyFileSync(path.join(root, "build/cc-remote/LICENSE"), license);
    fs.unlinkSync(notice);
    await assert.rejects(config.afterPack(context), /THIRD_PARTY_NOTICES/);
    fs.rmSync(remote, { recursive: true });
    await assert.rejects(config.afterPack(context), /cc-remote/);
  });
}

test("missing or substituted source license stops staging before copying the binary", (t) => {
  const { cwd, stage } = fixture(t);
  const license = path.join(cwd, "build/cc-remote/LICENSE");
  fs.unlinkSync(license);
  const bundle = () => stage("linux", "x64", "cc-remote-linux-x64");
  assert.throws(bundle, /LICENSE/);
  fs.copyFileSync(path.join(root, "LICENSE"), license);
  assert.throws(bundle, /LICENSE/);
  assert.equal(fs.existsSync(path.join(cwd, "build/pcc-remote/linux-x64/cc-remote")), false);
});

test("wrong vendor checkout cannot be labeled as the release pin", (t) => {
  const { cwd, stage } = fixture(t);
  const vendor = path.join(cwd, "vendor/cc-remote");
  execFileSync("git", ["init", "-q"], { cwd: vendor });
  assert.throws(() => stage("linux", "x64", "cc-remote-linux-x64"), /Expected vendor/);
});

test("optional builds may omit cc-remote, releases require it on supported targets", async (t) => {
  const { cwd } = fixture(t);
  const config = require(path.join(cwd, "electron-builder.config.js"));
  const context = { appOutDir: cwd, electronPlatformName: "linux", arch: 3 };
  const previous = process.env.PCC_REQUIRE_BUNDLED_REMOTE;
  t.after(() => {
    if (previous === undefined) delete process.env.PCC_REQUIRE_BUNDLED_REMOTE;
    else process.env.PCC_REQUIRE_BUNDLED_REMOTE = previous;
  });
  process.env.PCC_REQUIRE_BUNDLED_REMOTE = "0";
  await config.afterPack(context);
  checkPccRemote(path.join(cwd, "resources"), "linux");
  process.env.PCC_REQUIRE_BUNDLED_REMOTE = "1";
  await assert.rejects(config.afterPack(context), /linux-arm64/);
  const mac = path.join(cwd, "PccAgent.app/Contents/Resources/pcc-remote");
  fs.mkdirSync(path.join(mac, "darwin-arm64"), { recursive: true });
  await config.afterPack({
    appOutDir: cwd, electronPlatformName: "darwin", arch: 1,
    packager: { appInfo: { productFilename: "PccAgent" } },
  });
  assert.equal(fs.existsSync(mac), false);
});
