/**
 * Stage the standalone cc-remote binary and its notices into build/pcc-remote/<platform>-<arch>/
 * so electron-builder bundles only the matching target binary into extraResources.
 *
 * Usage:
 *   node scripts/bundle-pcc-remote.mjs [--platform darwin|linux|win32] [--arch arm64|x64] [--skip-compile]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { revision, stageNotices } from "./lib/pcc-remote-notices.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR_DIR = path.join(ROOT, "vendor", "cc-remote");
const OUTPUT_ROOT = path.join(ROOT, "build", "pcc-remote");

const TARGET_MAP = {
  "darwin-arm64": { script: "build:darwin-arm64", distFile: "cc-remote-darwin-arm64", outFile: "cc-remote" },
  "linux-x64": { script: "build:linux-x64", distFile: "cc-remote-linux-x64", outFile: "cc-remote" },
  "linux-arm64": { script: "build:linux-arm64", distFile: "cc-remote-linux-arm64", outFile: "cc-remote" },
  "win32-x64": { script: "build:windows-x64", distFile: "cc-remote-windows-x64.exe", outFile: "cc-remote.exe" },
  "win32-arm64": { script: "build:windows-arm64", distFile: "cc-remote-windows-arm64.exe", outFile: "cc-remote.exe" },
};

function parseArgs(argv) {
  let platform = process.platform;
  let arch = os.arch();
  let skipCompile = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--platform" && argv[i + 1]) platform = argv[++i];
    else if (arg === "--arch" && argv[i + 1]) arch = argv[++i];
    else if (arg === "--skip-compile") skipCompile = true;
  }
  return { platform, arch, skipCompile };
}

function main() {
  const { platform, arch, skipCompile } = parseArgs(process.argv.slice(2));
  const key = `${platform}-${arch}`;
  const target = TARGET_MAP[key];
  if (!target) {
    console.error(`[bundle-pcc-remote] Unsupported target: ${key}`);
    console.error(`[bundle-pcc-remote] Supported targets: ${Object.keys(TARGET_MAP).join(", ")}`);
    process.exit(1);
  }

  if (!fs.existsSync(VENDOR_DIR)) {
    console.error(`[bundle-pcc-remote] Missing vendor/cc-remote at ${VENDOR_DIR}`);
    process.exit(1);
  }

  // Do not attach the pinned release attribution to a different checkout.
  if (fs.existsSync(path.join(VENDOR_DIR, ".git")) || process.env.PCC_REQUIRE_BUNDLED_REMOTE === "1") {
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: VENDOR_DIR, encoding: "utf8" });
    if (head.status !== 0 || head.stdout.trim() !== revision) {
      throw new Error(`Expected vendor/cc-remote at ${revision}. Review the notices before changing the pin.`);
    }
  }

  const distCandidate = path.join(VENDOR_DIR, "dist", target.distFile);
  const altDistCandidate = path.join(VENDOR_DIR, "dist", target.distFile.replace(/\.exe$/, ""));

  if (!skipCompile && !fs.existsSync(distCandidate) && !fs.existsSync(altDistCandidate)) {
    console.log(`[bundle-pcc-remote] Compiling ${key} via bun run ${target.script}...`);
    const res = spawnSync("bun", ["run", "--cwd", VENDOR_DIR, target.script], {
      stdio: "inherit",
    });
    if (res.status !== 0) {
      process.exit(res.status ?? 1);
    }
  }

  const sourcePath = fs.existsSync(distCandidate)
    ? distCandidate
    : fs.existsSync(altDistCandidate)
      ? altDistCandidate
      : null;

  if (!sourcePath) {
    console.error(`[bundle-pcc-remote] Compiled artifact not found: ${distCandidate}`);
    process.exit(1);
  }

  const outDir = path.join(OUTPUT_ROOT, key);
  const outPath = path.join(outDir, target.outFile);
  fs.mkdirSync(outDir, { recursive: true });
  stageNotices(outDir);
  fs.copyFileSync(sourcePath, outPath);
  if (platform !== "win32") {
    fs.chmodSync(outPath, 0o755);
  }

  const sizeMb = (fs.statSync(outPath).size / (1024 * 1024)).toFixed(1);
  console.log(`[bundle-pcc-remote] Staged ${key}: ${path.relative(ROOT, outPath)} (${sizeMb} MB)`);
}

main();
