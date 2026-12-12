// Local SSH stand-in for process ownership tests. Never executes received scripts.
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const [, , root, ...args] = process.argv;
const file = name => path.join(root, name);
const raw = args.at(-1);
const cmd = raw.includes("-EncodedCommand") ? Buffer.from(raw.split(" ").at(-1), "base64").toString("utf16le") : raw;
if (!args.includes("-T") || process.env.LANG || process.env.TERM_PROGRAM || process.env.TEST_SSH_SECRET) {
  throw new Error("Unsanitized SSH environment");
}
if (args.includes("-L")) {
  const port = Number(args[args.indexOf("-L") + 1].split(":")[1]);
  fs.writeFileSync(file("port"), String(port));
  net.createServer(socket => socket.end()).listen(port, "127.0.0.1");
} else if (cmd.includes("PCC_WIN_OS=")) {
  console.log("PCC_WIN_OS=Windows_NT\nPCC_WIN_ADMIN=1\nPCC_BASH_EXE=1\nPCC_WSL_FEATURE=1\nPCC_WSL_DISTROS=Ubuntu\nPCC_WSL_READY=1");
} else if (cmd.includes("PCC_WSL_PENDING")) {
  fs.writeFileSync(file("pending"), "");
  process.stdout.write("PCC_WSL_");
  setTimeout(() => console.log("PENDING"), 10);
  process.stdin.once("data", chunk => {
    fs.writeFileSync(file("ack"), chunk);
    console.log(chunk.toString() === "Y" ? "PCC_WSL_COMMITTED" : "PCC_WSL_RESTORED");
  });
} else if (cmd.includes("PCC_OS=")) {
  if (!fs.existsSync(file("pending"))) process.exitCode = 1;
  else if (fs.existsSync(file("fail"))) console.log("PCC_OS=unknown");
  else console.log("PCC_OS=Linux\nPCC_ARCH=x86_64\nPCC_CLAUDE_BIN=/bin/claude\nPCC_CLAUDE_VER=2.1.250");
} else if (cmd === "uname -s") {
  console.log("Linux");
} else {
  const script = fs.readFileSync(0, "utf8");
  if (script.includes("PCC_DESKTOP_LINUX_V1")) {
    const installed = Number(fs.existsSync(file("installed")));
    console.log(["PCC_DESKTOP_LINUX_V1", "wsl", installed, installed, 0, "5902,5903", ":0,:2", "", 1, "apt", 1, "", installed, "5902=:2"].join("\t"));
  } else if (script.includes("PCC_DESKTOP_WIN_V1")) {
    console.log("PCC_DESKTOP_WIN_V1\tbox\t1\t3389\t1\t1\tuser");
  } else if (script.includes("apt-get") && script.includes("xauth")) {
    fs.writeFileSync(file("installed"), "");
  } else if (script.includes("PCC_DESKTOP_XVFB_V1")) {
    console.log("PCC_DESKTOP_XVFB_V1\t:99\t5920\t501\t0\t502\t/tmp/pcc-remote-desktop-fixture\t0\t0");
  } else if (script.includes("PCC_APP_OK")) {
    fs.writeFileSync(file("launch"), script);
    console.log("PCC_APP_OK\txterm");
  } else if (script.includes("kill ")) {
    fs.writeFileSync(file("cleanup"), script);
  } else {
    throw new Error("Unexpected SSH command");
  }
}
