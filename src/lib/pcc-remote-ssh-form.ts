/**
 * Pure bidirectional helpers mapping structured visual SSH host fields
 * (HostName, Port, User, IdentityFile, ProxyJump, extra args) to and from
 * the `--host` + `CC_REMOTE_SSH` arguments accepted by `cc-remote`.
 */

export interface CustomSshHostFields {
  hostName: string;
  port: string;
  user: string;
  identityFile: string;
  proxyJump: string;
  extraArgs: string;
}

export interface CustomSshFieldValidation {
  hostName?: "required" | "invalid";
  port?: "invalid";
  user?: "invalid";
  identityFile?: "whitespace";
  proxyJump?: "whitespace";
}

export function emptyCustomSshFields(): CustomSshHostFields {
  return {
    hostName: "",
    port: "22",
    user: "",
    identityFile: "",
    proxyJump: "",
    extraArgs: "",
  };
}

/**
 * Parse stored `host` (`user@hostname` or `hostname`) and `sshCommand`
 * (`ssh -p 2222 -i ~/.ssh/id_ed25519 -J bastion ...`) back into visual fields.
 */
export function parseSshCustomFields(
  host: string,
  sshCommand: string,
): CustomSshHostFields {
  const trimmedHost = host.trim();
  const atIdx = trimmedHost.indexOf("@");
  const user = atIdx > 0 ? trimmedHost.slice(0, atIdx) : "";
  const hostName = atIdx > 0 ? trimmedHost.slice(atIdx + 1) : trimmedHost;

  let port = "22";
  let identityFile = "";
  let proxyJump = "";
  const remaining: string[] = [];

  const tokens = sshCommand.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  // Skip leading `ssh` / `ssh.exe` binary name
  if (tokens.length > 0 && /^ssh(\.exe)?$/i.test(tokens[0].split(/[\\/]/).pop() ?? "")) {
    i = 1;
  }

  while (i < tokens.length) {
    const token = tokens[i];
    if (token === "-p" && i + 1 < tokens.length) {
      port = tokens[i + 1];
      i += 2;
      continue;
    }
    if (token.startsWith("-p") && token.length > 2) {
      port = token.slice(2);
      i += 1;
      continue;
    }
    if (token === "-i" && i + 1 < tokens.length) {
      identityFile = tokens[i + 1];
      i += 2;
      continue;
    }
    if (token === "-J" && i + 1 < tokens.length) {
      proxyJump = tokens[i + 1];
      i += 2;
      continue;
    }
    remaining.push(token);
    i += 1;
  }

  return {
    hostName,
    port,
    user,
    identityFile,
    proxyJump,
    extraArgs: remaining.join(" "),
  };
}

/** Validate structured custom host fields before composing into `cc-remote` args. */
export function validateCustomSshFields(
  fields: CustomSshHostFields,
): CustomSshFieldValidation {
  const errors: CustomSshFieldValidation = {};
  const hostName = fields.hostName.trim();
  const user = fields.user.trim();
  const portRaw = fields.port.trim();
  const identityFile = fields.identityFile.trim();
  const proxyJump = fields.proxyJump.trim();

  if (!hostName) {
    errors.hostName = "required";
  } else if (/^[-]|[\s@]/.test(hostName)) {
    errors.hostName = "invalid";
  }

  if (user && /[\s@]/.test(user)) {
    errors.user = "invalid";
  }

  if (portRaw) {
    const parsedPort = Number(portRaw);
    if (!/^\d+$/.test(portRaw) || parsedPort < 1 || parsedPort > 65535) {
      errors.port = "invalid";
    }
  }

  // `cc-remote` splits CC_REMOTE_SSH on whitespace, so -i / -J paths cannot contain spaces.
  if (identityFile && /\s/.test(identityFile)) {
    errors.identityFile = "whitespace";
  }
  if (proxyJump && /\s/.test(proxyJump)) {
    errors.proxyJump = "whitespace";
  }

  return errors;
}

/**
 * Compose visual fields into `{ host, sshCommand }` compatible with `cc-remote`.
 * Leaves `sshCommand` empty when only default port 22 and no extra flags are set.
 */
export function composeSshCustomFields(fields: CustomSshHostFields): {
  host: string;
  sshCommand: string;
} {
  const hostName = fields.hostName.trim();
  const user = fields.user.trim();
  const host = hostName ? (user ? `${user}@${hostName}` : hostName) : "";

  const flags: string[] = [];
  const port = fields.port.trim();
  if (port && port !== "22") {
    flags.push("-p", port);
  }
  const identityFile = fields.identityFile.trim();
  if (identityFile) {
    flags.push("-i", identityFile);
  }
  const proxyJump = fields.proxyJump.trim();
  if (proxyJump) {
    flags.push("-J", proxyJump);
  }
  const extra = fields.extraArgs.trim();
  if (extra) {
    flags.push(...extra.split(/\s+/).filter(Boolean));
  }

  const sshCommand = flags.length > 0 ? ["ssh", ...flags].join(" ") : "";
  return { host, sshCommand };
}

/** Build a human-readable preview of the SSH invocation for the custom host form. */
export function buildSshPreviewCommand(fields: CustomSshHostFields): string {
  const { host, sshCommand } = composeSshCustomFields(fields);
  const base = sshCommand || "ssh";
  return host ? `${base} ${host}` : `${base} <host>`;
}
