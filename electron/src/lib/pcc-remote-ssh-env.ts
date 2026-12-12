/**
 * Strip local locale, terminal, app, and API environment variables before spawning
 * the local `ssh` binary so no local client metadata is forwarded to the remote host.
 */
export function buildSanitizedSshEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const allowedKeys = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SSH_AUTH_SOCK",
    "TMPDIR",
    "SYSTEMROOT",
    "COMSPEC",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedKeys) {
    const value = sourceEnv[key];
    if (typeof value === "string" && value.length > 0) {
      env[key] = value;
    }
  }
  return env;
}
