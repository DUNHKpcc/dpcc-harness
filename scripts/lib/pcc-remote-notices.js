const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

// v0.1.0 predates LICENSE. Keep a reviewed, offline copy outside the ignored
// vendor checkout and staging tree. Revisit both pins when updating cc-remote.
const revision = "063f81524e84b7ad40a203d4c7da6f92fcfd2e41";
const licenseSha256 = "61cf6d473311a5fabab78963a92ff9fc78723812b6fa7426c468abbe17a697bb";
const noticesDir = path.resolve(__dirname, "../../build/cc-remote");
const noticeFiles = ["LICENSE", "THIRD_PARTY_NOTICES.md"];

function readNotice(dir, name) {
  const file = path.join(dir, name);
  if (!fs.lstatSync(file).isFile()) throw new Error(`Expected regular file: ${file}`);
  return fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n");
}

function reviewedNotices() {
  const [license, notice] = noticeFiles.map((name) => readNotice(noticesDir, name));
  if (createHash("sha256").update(license).digest("hex") !== licenseSha256) {
    throw new Error(`Invalid cc-remote LICENSE in ${noticesDir}`);
  }
  if (!notice.includes(`https://github.com/AkaraChen/cc-remote/tree/${revision}`)
      || !notice.includes("Copyright (c) 2026 AkaraChen")
      || !notice.includes("[MIT License](LICENSE)")) {
    throw new Error(`Invalid cc-remote THIRD_PARTY_NOTICES.md in ${noticesDir}`);
  }
  return [license, notice];
}

function stageNotices(dir) {
  const contents = reviewedNotices();
  noticeFiles.forEach((name, index) => fs.writeFileSync(path.join(dir, name), contents[index]));
}

// Local/quality builds can intentionally omit the bridge. Once present, the
// target directory must contain both the executable and its own notices.
function checkPccRemote(resourcesDir, platform, requiredTarget) {
  const root = path.join(resourcesDir, "pcc-remote");
  const entries = fs.existsSync(root) ? fs.readdirSync(root) : [];
  if (!requiredTarget && entries.length === 0) return;
  const [target] = entries;
  if (entries.length !== 1 || (requiredTarget && target !== requiredTarget)
      || !target.startsWith(`${platform}-`) || !/^(darwin-arm64|(linux|win32)-(arm64|x64))$/.test(target)) {
    throw new Error(`Expected ${requiredTarget ?? platform} cc-remote bundle in ${root}, found: ${entries.join(", ")}`);
  }
  const dir = path.join(root, target);
  const binary = path.join(dir, platform === "win32" ? "cc-remote.exe" : "cc-remote");
  const stat = fs.lstatSync(binary);
  if (!stat.isFile() || !stat.size) throw new Error(`Invalid cc-remote binary: ${binary}`);
  const contents = reviewedNotices();
  noticeFiles.forEach((name, index) => {
    if (readNotice(dir, name) !== contents[index]) {
      throw new Error(`Bundled cc-remote ${name} differs from the reviewed copy in ${noticesDir}`);
    }
  });
}

module.exports = { revision, stageNotices, checkPccRemote };
