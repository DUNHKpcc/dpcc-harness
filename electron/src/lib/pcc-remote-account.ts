import { execFile } from "node:child_process";
import { z } from "zod";
import { PccRemoteHostSchema, PccRemoteProfileIdSchema } from "@shared/contracts/pcc-remote-schema";
import type {
  PccRemoteClaudeAccountResult,
  PccRemoteClaudeAccountSnapshot,
  PccRemoteClaudeActivity,
  PccRemoteClaudeDailyUsage,
  PccRemoteClaudeExtraUsage,
  PccRemoteClaudeQuota,
  PccRemoteClaudeQuotaWindow,
} from "@shared/types/pcc-remote";
import { readPccRemoteSettings, resolveFallbackHost } from "./pcc-remote-config";
import { buildSshSpawnSpec } from "./pcc-remote-provision";

// All account inspection and OAuth usage HTTP requests execute strictly on the
// remote host over SSH. No HTTP request is ever made from the local desktop
// machine, no local locale/app env vars are forwarded, and no OAuth token ever
// leaves the remote host.
export const PCC_REMOTE_CLAUDE_ACCOUNT_SCRIPT = String.raw`
export LC_ALL=C
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
CLAUDE_BIN=$(command -v claude 2>/dev/null || true)
if [ -z "$CLAUDE_BIN" ]; then
  printf 'PCC_CLAUDE_MISSING\n'
  exit 0
fi
CLAUDE_VERSION=$("$CLAUDE_BIN" --version 2>/dev/null | head -n 1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
if [ -z "$CLAUDE_VERSION" ]; then
  CLAUDE_VERSION="2.1.0"
fi

if command -v python3 >/dev/null 2>&1; then
  python3 - "$CLAUDE_BIN" "$CLAUDE_VERSION" <<'PYEOF'
import json, os, subprocess, sys, time, urllib.error, urllib.parse, urllib.request

claude_bin = sys.argv[1]
claude_ver = sys.argv[2]

def run_cmd(args, timeout=6):
    try:
        proc = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return proc.returncode, proc.stdout or ""
    except Exception:
        return 1, ""

def parse_auth():
    for args in ([claude_bin, "auth", "status", "--json"], [claude_bin, "auth", "status"]):
        _, out = run_cmd(args, 6)
        raw = out.strip()
        if not raw:
            continue
        start = raw.find("{")
        end = raw.rfind("}")
        if start != -1 and end > start:
            try:
                data = json.loads(raw[start:end + 1])
                if isinstance(data, dict):
                    return data
            except Exception:
                pass
    return None

def clean_str(val, max_len=200):
    if not isinstance(val, str):
        return None
    s = " ".join(val.strip().split())
    return s[:max_len] if s else None

def detect_custom_gateway(config_dir):
    candidates = []
    env_url = os.environ.get("ANTHROPIC_BASE_URL")
    if isinstance(env_url, str) and env_url.strip():
        candidates.append(env_url.strip())
    settings_path = os.path.join(config_dir, "settings.json")
    try:
        with open(settings_path, "r", encoding="utf-8") as fh:
            settings = json.load(fh)
        if isinstance(settings, dict):
            env_map = settings.get("env")
            if isinstance(env_map, dict):
                url = env_map.get("ANTHROPIC_BASE_URL")
                if isinstance(url, str) and url.strip():
                    candidates.append(url.strip())
    except Exception:
        pass
    for url in candidates:
        try:
            host = (urllib.parse.urlparse(url).hostname or "").strip().lower()
        except Exception:
            host = ""
        if host and host != "api.anthropic.com" and not host.endswith(".anthropic.com"):
            return host[:200]
    return None

def read_oauth_credentials(config_dir):
    cred_path = os.path.join(config_dir, ".credentials.json")
    try:
        with open(cred_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and isinstance(data.get("claudeAiOauth"), dict):
            return data["claudeAiOauth"]
    except Exception:
        pass
    if sys.platform == "darwin":
        rc, out = run_cmd(["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"], 3)
        if rc == 0 and out.strip():
            try:
                data = json.loads(out.strip())
                if isinstance(data, dict) and isinstance(data.get("claudeAiOauth"), dict):
                    return data["claudeAiOauth"]
            except Exception:
                pass
    return None

def parse_window(raw):
    if not isinstance(raw, dict):
        return None
    util = raw.get("utilization")
    if not isinstance(util, (int, float)) or isinstance(util, bool):
        return None
    clamped = max(0.0, min(100.0, float(util)))
    resets = clean_str(raw.get("resets_at"), 64)
    return {"utilization": round(clamped, 1), "resetsAt": resets}

def parse_extra(raw):
    if not isinstance(raw, dict):
        return None
    enabled = bool(raw.get("is_enabled"))
    def num_or_none(v):
        return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None
    return {
        "isEnabled": enabled,
        "utilization": num_or_none(raw.get("utilization")),
        "usedCredits": num_or_none(raw.get("used_credits")),
        "monthlyLimit": num_or_none(raw.get("monthly_limit")),
    }

def collect_remote_activity(config_dir):
    projects_dir = os.path.join(config_dir, "projects")
    if not os.path.isdir(projects_dir):
        return None
    now_ts = time.time()
    cutoff_ts = now_ts - 145 * 86400
    cutoff_day = time.strftime("%Y-%m-%d", time.gmtime(cutoff_ts))
    candidates = []
    for root, dirs, files in os.walk(projects_dir, followlinks=False):
        dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(root, d))]
        for name in files:
            if not name.endswith(".jsonl"):
                continue
            full = os.path.join(root, name)
            try:
                st = os.stat(full)
            except Exception:
                continue
            if st.st_mtime >= cutoff_ts:
                candidates.append((st.st_mtime, full))
    candidates.sort(key=lambda item: item[0], reverse=True)
    candidates = candidates[:400]

    dedup = {}
    anon_rows = []
    deadline = time.monotonic() + 2.5
    for _, full in candidates:
        if time.monotonic() > deadline:
            break
        try:
            with open(full, "r", encoding="utf-8", errors="ignore") as fh:
                for line in fh:
                    if '"usage"' not in line:
                        continue
                    try:
                        obj = json.loads(line)
                    except Exception:
                        continue
                    if not isinstance(obj, dict):
                        continue
                    msg = obj.get("message")
                    usage = msg.get("usage") if isinstance(msg, dict) else obj.get("usage")
                    if not isinstance(usage, dict):
                        continue
                    tokens = 0
                    for k in ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"):
                        v = usage.get(k)
                        if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0:
                            tokens += int(v)
                    if tokens <= 0:
                        continue
                    ts = obj.get("timestamp")
                    if not isinstance(ts, str) or len(ts) < 10:
                        continue
                    day = ts[:10]
                    if day < cutoff_day or len(day) != 10 or day[4] != "-" or day[7] != "-":
                        continue
                    key = None
                    if isinstance(msg, dict) and isinstance(msg.get("id"), str) and msg.get("id"):
                        key = msg.get("id")
                    elif isinstance(obj.get("requestId"), str) and obj.get("requestId"):
                        key = obj.get("requestId")
                    if key:
                        prev = dedup.get(key)
                        if prev is None or tokens > prev[1]:
                            dedup[key] = (day, tokens)
                    else:
                        anon_rows.append((day, tokens))
        except Exception:
            continue

    by_day = {}
    for day, tokens in list(dedup.values()) + anon_rows:
        prev = by_day.get(day)
        if prev is None:
            by_day[day] = [tokens, 1]
        else:
            prev[0] += tokens
            prev[1] += 1

    days = [{"date": d, "tokens": v[0], "count": v[1]} for d, v in sorted(by_day.items())]
    total_tokens = sum(item["tokens"] for item in days)
    peak_day = max((item["tokens"] for item in days), default=0)

    streak = 0
    if by_day:
        today_num = int(now_ts // 86400)
        cursor = today_num if time.strftime("%Y-%m-%d", time.gmtime(today_num * 86400)) in by_day else today_num - 1
        while time.strftime("%Y-%m-%d", time.gmtime(cursor * 86400)) in by_day:
            streak += 1
            cursor -= 1

    return {
        "totalTokens": total_tokens,
        "peakDayTokens": peak_day,
        "currentStreak": streak,
        "days": days,
    }

auth = parse_auth() or {}
config_dir = clean_str(auth.get("configDirectory"), 400) or os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
logged_in = bool(auth.get("loggedIn"))
auth_method = clean_str(auth.get("authMethod"), 64)
api_provider = clean_str(auth.get("apiProvider"), 64)
email = clean_str(auth.get("email"), 200)
org_name = clean_str(auth.get("orgName"), 200)
sub_type = clean_str(auth.get("subscriptionType"), 64)
custom_gateway = detect_custom_gateway(config_dir)

if not auth and not custom_gateway:
    # claude auth status produced neither JSON nor a custom gateway config.
    logged_in = False

quota_status = "not_oauth"
quota = None
rate_limit_tier = None

if custom_gateway:
    quota_status = "custom_gateway"
elif logged_in and auth_method == "claude.ai":
    oauth = read_oauth_credentials(config_dir)
    if isinstance(oauth, dict):
        rate_limit_tier = clean_str(oauth.get("rateLimitTier"), 96)
        if not sub_type:
            sub_type = clean_str(oauth.get("subscriptionType"), 64)
    token = oauth.get("accessToken") if isinstance(oauth, dict) else None
    expires_at = oauth.get("expiresAt") if isinstance(oauth, dict) else None
    if not isinstance(token, str) or not token.strip():
        quota_status = "missing_credentials"
    else:
        expired = False
        if isinstance(expires_at, (int, float)) and not isinstance(expires_at, bool):
            exp_ms = float(expires_at) * 1000.0 if expires_at < 1e12 else float(expires_at)
            if exp_ms <= time.time() * 1000.0:
                expired = True
        if expired:
            quota_status = "token_expired"
        else:
            req = urllib.request.Request(
                "https://api.anthropic.com/api/oauth/usage",
                headers={
                    "Authorization": "Bearer " + token.strip(),
                    "anthropic-beta": "oauth-2025-04-20",
                    "User-Agent": "claude-code/" + claude_ver,
                    "Accept": "application/json",
                },
                method="GET",
            )
            try:
                with urllib.request.urlopen(req, timeout=8) as resp:
                    body = json.loads(resp.read(65536).decode("utf-8", "replace"))
                if isinstance(body, dict):
                    quota = {
                        "fiveHour": parse_window(body.get("five_hour")),
                        "sevenDay": parse_window(body.get("seven_day")),
                        "sevenDaySonnet": parse_window(body.get("seven_day_sonnet")),
                        "sevenDayOpus": parse_window(body.get("seven_day_opus")),
                        "extraUsage": parse_extra(body.get("extra_usage")),
                    }
                    quota_status = "ok"
                else:
                    quota_status = "request_failed"
            except urllib.error.HTTPError as err:
                if err.code in (401, 403):
                    quota_status = "token_expired"
                elif err.code == 429:
                    quota_status = "rate_limited"
                else:
                    quota_status = "request_failed"
            except Exception:
                quota_status = "request_failed"

            if not rate_limit_tier and quota_status == "ok":
                prof_req = urllib.request.Request(
                    "https://api.anthropic.com/api/oauth/profile",
                    headers={
                        "Authorization": "Bearer " + token.strip(),
                        "anthropic-beta": "oauth-2025-04-20",
                        "User-Agent": "claude-code/" + claude_ver,
                        "Accept": "application/json",
                    },
                    method="GET",
                )
                try:
                    with urllib.request.urlopen(prof_req, timeout=5) as prof_resp:
                        prof = json.loads(prof_resp.read(32768).decode("utf-8", "replace"))
                    if isinstance(prof, dict):
                        org = prof.get("organization")
                        if isinstance(org, dict):
                            rate_limit_tier = clean_str(org.get("rate_limit_tier"), 96) or rate_limit_tier
                            if not sub_type:
                                sub_type = clean_str(org.get("organization_type"), 64) or sub_type
                except Exception:
                    pass

activity = None if custom_gateway else collect_remote_activity(config_dir)

payload = {
    "loggedIn": logged_in,
    "authMethod": auth_method,
    "apiProvider": api_provider,
    "email": email,
    "orgName": org_name,
    "subscriptionType": sub_type,
    "rateLimitTier": rate_limit_tier,
    "customGatewayHost": custom_gateway,
    "quotaStatus": quota_status,
    "quota": quota,
    "activity": activity,
}
print("PCC_CLAUDE_ACCOUNT_V1\t" + json.dumps(payload, separators=(",", ":")))
PYEOF
  exit 0
fi

if command -v node >/dev/null 2>&1; then
  node - "$CLAUDE_BIN" "$CLAUDE_VERSION" <<'NODEEOF'
const cp = require("node:child_process");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

const claudeBin = process.argv[2];
const claudeVer = process.argv[3];

const cleanStr = (val, maxLen = 200) => {
  if (typeof val !== "string") return null;
  const s = val.trim().replace(/\s+/g, " ");
  return s ? s.slice(0, maxLen) : null;
};

const runCmd = (cmd, args, timeout = 6000) => {
  try {
    const r = cp.spawnSync(cmd, args, { encoding: "utf8", timeout });
    return { status: r.status ?? 1, stdout: r.stdout || "" };
  } catch {
    return { status: 1, stdout: "" };
  }
};

const parseAuth = () => {
  for (const args of [["auth", "status", "--json"], ["auth", "status"]]) {
    const raw = runCmd(claudeBin, args).stdout.trim();
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(raw.slice(start, end + 1));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch { /* ignore non-JSON auth output */ }
    }
  }
  return null;
};

const detectCustomGateway = (configDir) => {
  const urls = [];
  if (process.env.ANTHROPIC_BASE_URL) urls.push(process.env.ANTHROPIC_BASE_URL.trim());
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(configDir, "settings.json"), "utf8"));
    if (settings && typeof settings.env?.ANTHROPIC_BASE_URL === "string") {
      urls.push(settings.env.ANTHROPIC_BASE_URL.trim());
    }
  } catch { /* settings.json optional */ }
  for (const raw of urls) {
    try {
      const host = new URL(raw).hostname.trim().toLowerCase();
      if (host && host !== "api.anthropic.com" && !host.endsWith(".anthropic.com")) {
        return host.slice(0, 200);
      }
    } catch { /* ignore invalid gateway URL */ }
  }
  return null;
};

const readOAuth = (configDir) => {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(configDir, ".credentials.json"), "utf8"));
    if (parsed && typeof parsed.claudeAiOauth === "object") return parsed.claudeAiOauth;
  } catch { /* credentials file optional */ }
  if (process.platform === "darwin") {
    const res = runCmd("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], 3000);
    if (res.status === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout.trim());
        if (parsed && typeof parsed.claudeAiOauth === "object") return parsed.claudeAiOauth;
      } catch { /* ignore non-JSON keychain entry */ }
    }
  }
  return null;
};

const parseWindow = (raw) => {
  if (!raw || typeof raw !== "object" || typeof raw.utilization !== "number" || !Number.isFinite(raw.utilization)) {
    return null;
  }
  const clamped = Math.max(0, Math.min(100, raw.utilization));
  return { utilization: Math.round(clamped * 10) / 10, resetsAt: cleanStr(raw.resets_at, 64) };
};

const parseExtra = (raw) => {
  if (!raw || typeof raw !== "object") return null;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    isEnabled: Boolean(raw.is_enabled),
    utilization: num(raw.utilization),
    usedCredits: num(raw.used_credits),
    monthlyLimit: num(raw.monthly_limit),
  };
};

const collectRemoteActivity = (configDir) => {
  const projectsDir = path.join(configDir, "projects");
  if (!fs.existsSync(projectsDir)) return null;
  const nowMs = Date.now();
  const cutoffMs = nowMs - 145 * 86400000;
  const cutoffDay = new Date(cutoffMs).toISOString().slice(0, 10);
  const candidates = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { /* ignore unreadable subdir */ return; }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= cutoffMs) candidates.push({ mtime: st.mtimeMs, full });
        } catch { /* ignore vanished file */ }
      }
    }
  };
  walk(projectsDir);
  candidates.sort((a, b) => b.mtime - a.mtime);

  const dedup = new Map();
  const anon = [];
  const deadline = Date.now() + 2500;
  for (const item of candidates.slice(0, 400)) {
    if (Date.now() > deadline) break;
    let text;
    try {
      text = fs.readFileSync(item.full, "utf8");
    } catch { /* ignore unreadable jsonl */ continue; }
    for (const line of text.split("\n")) {
      if (!line.includes('"usage"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch { /* ignore partial jsonl line */ continue; }
      if (!obj || typeof obj !== "object") continue;
      const msg = obj.message && typeof obj.message === "object" ? obj.message : null;
      const usage = msg && msg.usage && typeof msg.usage === "object"
        ? msg.usage
        : obj.usage && typeof obj.usage === "object" ? obj.usage : null;
      if (!usage) continue;
      let tokens = 0;
      for (const k of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]) {
        if (typeof usage[k] === "number" && Number.isFinite(usage[k]) && usage[k] > 0) {
          tokens += Math.floor(usage[k]);
        }
      }
      if (tokens <= 0) continue;
      const ts = typeof obj.timestamp === "string" ? obj.timestamp : "";
      const day = ts.slice(0, 10);
      if (day.length !== 10 || day[4] !== "-" || day[7] !== "-" || day < cutoffDay) continue;
      const key = (msg && typeof msg.id === "string" && msg.id)
        || (typeof obj.requestId === "string" && obj.requestId)
        || "";
      if (key) {
        const prev = dedup.get(key);
        if (!prev || tokens > prev.tokens) dedup.set(key, { day, tokens });
      } else {
        anon.push({ day, tokens });
      }
    }
  }

  const byDay = new Map();
  for (const row of [...dedup.values(), ...anon]) {
    const prev = byDay.get(row.day);
    if (prev) {
      prev.tokens += row.tokens;
      prev.count += 1;
    } else {
      byDay.set(row.day, { tokens: row.tokens, count: 1 });
    }
  }
  const days = [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, v]) => ({ date, tokens: v.tokens, count: v.count }));
  let totalTokens = 0;
  let peakDayTokens = 0;
  for (const d of days) {
    totalTokens += d.tokens;
    if (d.tokens > peakDayTokens) peakDayTokens = d.tokens;
  }
  let currentStreak = 0;
  if (byDay.size > 0) {
    const todayNum = Math.floor(nowMs / 86400000);
    const fmt = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
    let cursor = byDay.has(fmt(todayNum)) ? todayNum : todayNum - 1;
    while (byDay.has(fmt(cursor))) {
      currentStreak += 1;
      cursor -= 1;
    }
  }
  return { totalTokens, peakDayTokens, currentStreak, days };
};

const fetchUsage = (token) => new Promise((resolve) => {
  const req = https.request("https://api.anthropic.com/api/oauth/usage", {
    method: "GET",
    timeout: 8000,
    headers: {
      Authorization: "Bearer " + token,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "claude-code/" + claudeVer,
      Accept: "application/json",
    },
  }, (res) => {
    let body = "";
    res.on("data", (chunk) => { if (body.length < 65536) body += chunk.toString("utf8"); });
    res.on("end", () => {
      if (res.statusCode === 200) {
        try {
          const parsed = JSON.parse(body);
          resolve({
            status: "ok",
            quota: {
              fiveHour: parseWindow(parsed.five_hour),
              sevenDay: parseWindow(parsed.seven_day),
              sevenDaySonnet: parseWindow(parsed.seven_day_sonnet),
              sevenDayOpus: parseWindow(parsed.seven_day_opus),
              extraUsage: parseExtra(parsed.extra_usage),
            },
          });
          return;
        } catch { /* invalid JSON response from usage endpoint */ }
        resolve({ status: "request_failed", quota: null });
      } else if (res.statusCode === 401 || res.statusCode === 403) {
        resolve({ status: "token_expired", quota: null });
      } else if (res.statusCode === 429) {
        resolve({ status: "rate_limited", quota: null });
      } else {
        resolve({ status: "request_failed", quota: null });
      }
    });
  });
  req.on("timeout", () => { req.destroy(); resolve({ status: "request_failed", quota: null }); });
  req.on("error", () => resolve({ status: "request_failed", quota: null }));
  req.end();
});

(async () => {
  const auth = parseAuth() || {};
  const configDir = cleanStr(auth.configDirectory, 400) || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const loggedIn = Boolean(auth.loggedIn);
  const authMethod = cleanStr(auth.authMethod, 64);
  const customGatewayHost = detectCustomGateway(configDir);

  let quotaStatus = "not_oauth";
  let quota = null;
  let rateLimitTier = null;
  let subscriptionType = cleanStr(auth.subscriptionType, 64);
  if (customGatewayHost) {
    quotaStatus = "custom_gateway";
  } else if (loggedIn && authMethod === "claude.ai") {
    const oauth = readOAuth(configDir);
    if (oauth && typeof oauth === "object") {
      rateLimitTier = cleanStr(oauth.rateLimitTier, 96);
      if (!subscriptionType) subscriptionType = cleanStr(oauth.subscriptionType, 64);
    }
    const token = typeof oauth?.accessToken === "string" ? oauth.accessToken.trim() : "";
    const exp = oauth?.expiresAt;
    if (!token) {
      quotaStatus = "missing_credentials";
    } else if (typeof exp === "number" && Number.isFinite(exp) && (exp < 1e12 ? exp * 1000 : exp) <= Date.now()) {
      quotaStatus = "token_expired";
    } else {
      const res = await fetchUsage(token);
      quotaStatus = res.status;
      quota = res.quota;
    }
  }

  const activity = customGatewayHost ? null : collectRemoteActivity(configDir);

  const payload = {
    loggedIn,
    authMethod,
    apiProvider: cleanStr(auth.apiProvider, 64),
    email: cleanStr(auth.email, 200),
    orgName: cleanStr(auth.orgName, 200),
    subscriptionType,
    rateLimitTier,
    customGatewayHost,
    quotaStatus,
    quota,
    activity,
  };
  process.stdout.write("PCC_CLAUDE_ACCOUNT_V1\t" + JSON.stringify(payload) + "\n");
})();
NODEEOF
  exit 0
fi

RAW_AUTH=$("$CLAUDE_BIN" auth status --json 2>/dev/null | tr '\n' ' ' || true)
if [ -n "$RAW_AUTH" ]; then
  printf 'PCC_CLAUDE_AUTH_RAW\t%s\n' "$RAW_AUTH"
fi
`;

const DEFAULT_CACHE_TTL_MS = 180_000; // 3 minutes
const RATE_LIMIT_COOLDOWN_MS = 600_000; // 10 minutes
const MANUAL_REFRESH_MIN_GAP_MS = 15_000; // 15 seconds anti-spam

const QuotaWindowSchema: z.ZodType<PccRemoteClaudeQuotaWindow> = z.object({
  utilization: z.number().min(0).max(100),
  resetsAt: z.string().trim().min(1).max(64).nullable(),
});

const ExtraUsageSchema: z.ZodType<PccRemoteClaudeExtraUsage> = z.object({
  isEnabled: z.boolean(),
  utilization: z.number().min(0).max(1000).nullable(),
  usedCredits: z.number().nonnegative().nullable(),
  monthlyLimit: z.number().nonnegative().nullable(),
});

const QuotaSchema: z.ZodType<PccRemoteClaudeQuota> = z.object({
  fiveHour: QuotaWindowSchema.nullable(),
  sevenDay: QuotaWindowSchema.nullable(),
  sevenDaySonnet: QuotaWindowSchema.nullable(),
  sevenDayOpus: QuotaWindowSchema.nullable(),
  extraUsage: ExtraUsageSchema.nullable(),
});

const QuotaStatusSchema = z.enum([
  "ok",
  "custom_gateway",
  "not_oauth",
  "missing_credentials",
  "token_expired",
  "rate_limited",
  "request_failed",
]);

const DailyUsageSchema: z.ZodType<PccRemoteClaudeDailyUsage> = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  tokens: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
});

const ActivitySchema: z.ZodType<PccRemoteClaudeActivity> = z.object({
  totalTokens: z.number().int().nonnegative(),
  peakDayTokens: z.number().int().nonnegative(),
  currentStreak: z.number().int().nonnegative(),
  days: z.array(DailyUsageSchema).max(200),
});

const AccountPayloadSchema = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().trim().min(1).max(64).nullable(),
  apiProvider: z.string().trim().min(1).max(64).nullable(),
  email: z.string().trim().min(1).max(200).nullable(),
  orgName: z.string().trim().min(1).max(200).nullable(),
  subscriptionType: z.string().trim().min(1).max(64).nullable(),
  rateLimitTier: z.string().trim().min(1).max(96).nullable().optional(),
  customGatewayHost: z.string().trim().min(1).max(200).nullable(),
  quotaStatus: QuotaStatusSchema,
  quota: QuotaSchema.nullable(),
  activity: ActivitySchema.nullable().optional(),
});

const RawAuthFallbackSchema = z.object({
  loggedIn: z.boolean().optional(),
  authMethod: z.string().trim().min(1).max(64).nullish(),
  apiProvider: z.string().trim().min(1).max(64).nullish(),
  email: z.string().trim().min(1).max(200).nullish(),
  orgName: z.string().trim().min(1).max(200).nullish(),
  subscriptionType: z.string().trim().min(1).max(64).nullish(),
});

const RequestOptionsSchema = z
  .object({
    forceRefresh: z.boolean().optional(),
  })
  .optional();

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

export function parsePccRemoteClaudeAccount(
  output: string,
  now = Date.now(),
): PccRemoteClaudeAccountResult {
  const lines = output.split(/\r?\n/);
  const marker = lines.findLastIndex(
    (line) =>
      line.startsWith("PCC_CLAUDE_ACCOUNT_V1\t")
      || line.startsWith("PCC_CLAUDE_AUTH_RAW\t")
      || line === "PCC_CLAUDE_MISSING",
  );
  if (marker === -1) return { ok: false, error: "invalid_sample" };

  const line = lines[marker];
  if (line === "PCC_CLAUDE_MISSING") {
    return { ok: false, error: "claude_missing" };
  }

  if (line.startsWith("PCC_CLAUDE_ACCOUNT_V1\t")) {
    const rawJson = line.slice("PCC_CLAUDE_ACCOUNT_V1\t".length);
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawJson);
    } catch {
      // Malformed JSON from remote script; surface as invalid_sample.
      return { ok: false, error: "invalid_sample" };
    }
    const parsed = AccountPayloadSchema.safeParse(decoded);
    if (!parsed.success) return { ok: false, error: "invalid_sample" };
    return {
      ok: true,
      snapshot: {
        sampledAt: now,
        ...parsed.data,
        rateLimitTier: parsed.data.rateLimitTier ?? null,
        activity: parsed.data.activity ?? null,
      },
    };
  }

  // Fallback when neither python3 nor node exists on the remote host.
  const rawAuth = line.slice("PCC_CLAUDE_AUTH_RAW\t".length);
  const start = rawAuth.indexOf("{");
  const end = rawAuth.lastIndexOf("}");
  if (start === -1 || end <= start) return { ok: false, error: "invalid_sample" };
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawAuth.slice(start, end + 1));
  } catch {
    // Malformed auth status JSON from remote claude CLI.
    return { ok: false, error: "invalid_sample" };
  }
  const parsed = RawAuthFallbackSchema.safeParse(decoded);
  if (!parsed.success) return { ok: false, error: "invalid_sample" };
  return {
    ok: true,
    snapshot: {
      sampledAt: now,
      loggedIn: Boolean(parsed.data.loggedIn),
      authMethod: parsed.data.authMethod ?? null,
      apiProvider: parsed.data.apiProvider ?? null,
      email: parsed.data.email ?? null,
      orgName: parsed.data.orgName ?? null,
      subscriptionType: parsed.data.subscriptionType ?? null,
      rateLimitTier: null,
      customGatewayHost: null,
      quotaStatus: parsed.data.loggedIn && parsed.data.authMethod === "claude.ai" ? "request_failed" : "not_oauth",
      quota: null,
      activity: null,
    },
  };
}

interface CacheEntry {
  fetchedAt: number;
  expiresAt: number;
  rateLimitedUntil: number;
  lastQuota: PccRemoteClaudeQuota | null;
  pending: Promise<PccRemoteClaudeAccountResult>;
}

const cache = new Map<string, CacheEntry>();

export async function getPccRemoteClaudeAccount(
  rawProfileId: unknown,
  rawOptions?: unknown,
): Promise<PccRemoteClaudeAccountResult> {
  const id = PccRemoteProfileIdSchema.safeParse(rawProfileId);
  if (!id.success) return { ok: false, error: "profile_unavailable" };

  const parsedOptions = RequestOptionsSchema.safeParse(rawOptions);
  const forceRefresh = parsedOptions.success ? Boolean(parsedOptions.data?.forceRefresh) : false;

  const profile = readPccRemoteSettings().profiles.find(
    (candidate) => candidate.id === id.data && candidate.enabled,
  );
  if (!profile) return { ok: false, error: "profile_unavailable" };

  const host = PccRemoteHostSchema.safeParse(profile.host || resolveFallbackHost().host);
  if (!host.success || !host.data || host.data.includes("\0")) {
    return { ok: false, error: "profile_unavailable" };
  }
  const sshCommand = profile.sshCommand || process.env.CC_REMOTE_SSH || "";

  const now = Date.now();
  const key = JSON.stringify([host.data, sshCommand]);
  const existing = cache.get(key);

  if (existing) {
    // Always respect active 429 rate-limit cooldown, even on manual refresh.
    if (existing.rateLimitedUntil > now) {
      return existing.pending;
    }
    if (!forceRefresh && existing.expiresAt > now) {
      return existing.pending;
    }
    if (forceRefresh && now - existing.fetchedAt < MANUAL_REFRESH_MIN_GAP_MS) {
      return existing.pending;
    }
  }

  const previousQuota = existing?.lastQuota ?? null;
  const { command, args } = buildSshSpawnSpec(sshCommand, host.data, "sh -s");

  const entry: CacheEntry = {
    fetchedAt: now,
    expiresAt: now + DEFAULT_CACHE_TTL_MS,
    rateLimitedUntil: 0,
    lastQuota: previousQuota,
    pending: Promise.resolve({ ok: false, error: "ssh_failed" }),
  };

  entry.pending = new Promise<PccRemoteClaudeAccountResult>((resolve) => {
    const child = execFile(
      command,
      args,
      {
        timeout: 20_000,
        killSignal: "SIGKILL",
        maxBuffer: 65_536,
        windowsHide: true,
        env: buildSanitizedSshEnv(),
      },
      (error, stdout) => {
        if (error) {
          // Short cache on transient SSH failure so manual refresh or next cycle can retry cleanly.
          entry.expiresAt = Date.now() + MANUAL_REFRESH_MIN_GAP_MS;
          resolve({ ok: false, error: "ssh_failed" });
          return;
        }
        const parsed = parsePccRemoteClaudeAccount(stdout);
        if (!parsed.ok) {
          entry.expiresAt = Date.now() + MANUAL_REFRESH_MIN_GAP_MS;
          resolve(parsed);
          return;
        }

        const snapshot: PccRemoteClaudeAccountSnapshot = parsed.snapshot;
        if (snapshot.quotaStatus === "ok" && snapshot.quota) {
          entry.lastQuota = snapshot.quota;
        } else if (snapshot.quotaStatus === "rate_limited") {
          entry.rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
          entry.expiresAt = entry.rateLimitedUntil;
          if (!snapshot.quota && previousQuota) {
            resolve({
              ok: true,
              snapshot: {
                ...snapshot,
                quota: previousQuota,
              },
            });
            return;
          }
        }
        resolve({ ok: true, snapshot });
      },
    );
    child.stdin?.on("error", () => {
      // SSH can exit before reading stdin; the execFile callback owns the result.
    });
    child.stdin?.end(PCC_REMOTE_CLAUDE_ACCOUNT_SCRIPT);
  });

  cache.set(key, entry);
  return entry.pending;
}
