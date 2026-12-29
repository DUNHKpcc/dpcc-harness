import fs from "node:fs";
import path from "node:path";
import { git } from "./git.mjs";

if (process.argv.includes("--auto") && (process.env.CI || !fs.existsSync(".git"))) process.exit(0);

// Only install into this clone. Never replace unrelated hooks or a global hooksPath.
function install() {
  const hooks = path.resolve(git("rev-parse", "--git-path", "hooks").trim());
  const local = path.resolve(git("rev-parse", "--git-common-dir").trim(), "hooks");
  fs.mkdirSync(local, { recursive: true });
  if (!fs.existsSync(hooks) || fs.realpathSync(local) !== fs.realpathSync(hooks)) {
    throw Error("Custom hooksPath, chain .githooks/pre-push manually: " + hooks);
  }
  const file = path.join(hooks, "pre-push");
  const entry = '#!/bin/sh\nexec sh "$(git rev-parse --show-toplevel)/.githooks/pre-push" "$@"\n';
  if (fs.existsSync(file)) {
    if (!fs.lstatSync(file).isFile() || fs.readFileSync(file, "utf8") !== entry) {
      throw Error("Preserved existing pre-push. Chain .githooks/pre-push manually.");
    }
    fs.chmodSync(file, 0o755);
  } else fs.writeFileSync(file, entry, { flag: "wx", mode: 0o755 });
  console.log("Installed project pre-push in " + hooks);
}
try {
  install();
} catch (error) {
  console.error(error.message);
  if (!process.argv.includes("--auto")) process.exitCode = 1;
}
