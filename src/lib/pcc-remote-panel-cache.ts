import type {
  PccRemoteClaudeAccountSnapshot,
  PccRemoteClaudeActivity,
  PccRemoteClaudeExtraUsage,
  PccRemoteClaudeQuota,
  PccRemoteClaudeQuotaStatus,
  PccRemoteClaudeQuotaWindow,
  PccRemotePerformanceSnapshot,
} from "@shared/types/pcc-remote";

export const PCC_REMOTE_PERFORMANCE_CACHE_KEY = "pcc-agent-remote-performance-v1";
export const PCC_REMOTE_ACCOUNT_CACHE_KEY = "pcc-agent-remote-account-v1";

const MAX_CACHED_PROFILES = 16;

type PanelCacheStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const VALID_QUOTA_STATUSES = new Set<PccRemoteClaudeQuotaStatus>([
  "ok",
  "custom_gateway",
  "not_oauth",
  "missing_credentials",
  "token_expired",
  "rate_limited",
  "request_failed",
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isQuotaWindow(value: unknown): value is PccRemoteClaudeQuotaWindow {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PccRemoteClaudeQuotaWindow>;
  return isFiniteNumber(candidate.utilization)
    && candidate.utilization >= 0
    && candidate.utilization <= 100
    && (candidate.resetsAt === null || typeof candidate.resetsAt === "string");
}

function isExtraUsage(value: unknown): value is PccRemoteClaudeExtraUsage {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PccRemoteClaudeExtraUsage>;
  return typeof candidate.isEnabled === "boolean"
    && (candidate.utilization === null || isFiniteNumber(candidate.utilization))
    && (candidate.usedCredits === null || isFiniteNumber(candidate.usedCredits))
    && (candidate.monthlyLimit === null || isFiniteNumber(candidate.monthlyLimit));
}

function isQuota(value: unknown): value is PccRemoteClaudeQuota {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PccRemoteClaudeQuota>;
  return (candidate.fiveHour === null || isQuotaWindow(candidate.fiveHour))
    && (candidate.sevenDay === null || isQuotaWindow(candidate.sevenDay))
    && (candidate.sevenDaySonnet === null || isQuotaWindow(candidate.sevenDaySonnet))
    && (candidate.sevenDayOpus === null || isQuotaWindow(candidate.sevenDayOpus))
    && (candidate.extraUsage === null || isExtraUsage(candidate.extraUsage));
}

export function isRemotePerformanceSnapshot(value: unknown): value is PccRemotePerformanceSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PccRemotePerformanceSnapshot>;
  return isFiniteNumber(candidate.sampledAt)
    && (candidate.platform === "Linux" || candidate.platform === "Darwin")
    && typeof candidate.architecture === "string"
    && typeof candidate.processor === "string"
    && isFiniteNumber(candidate.logicalCores)
    && candidate.logicalCores > 0
    && isFiniteNumber(candidate.cpuPercent)
    && !!candidate.memory
    && isFiniteNumber(candidate.memory.usedBytes)
    && isFiniteNumber(candidate.memory.totalBytes)
    && candidate.memory.totalBytes > 0
    && !!candidate.storage
    && isFiniteNumber(candidate.storage.usedBytes)
    && isFiniteNumber(candidate.storage.totalBytes)
    && candidate.storage.totalBytes > 0
    && Array.isArray(candidate.processes);
}

function isActivity(value: unknown): value is PccRemoteClaudeActivity {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PccRemoteClaudeActivity>;
  return isFiniteNumber(candidate.totalTokens)
    && candidate.totalTokens >= 0
    && isFiniteNumber(candidate.peakDayTokens)
    && candidate.peakDayTokens >= 0
    && isFiniteNumber(candidate.currentStreak)
    && candidate.currentStreak >= 0
    && Array.isArray(candidate.days)
    && candidate.days.every(
      (d) =>
        !!d
        && typeof d === "object"
        && typeof (d as { date?: unknown }).date === "string"
        && isFiniteNumber((d as { tokens?: unknown }).tokens)
        && isFiniteNumber((d as { count?: unknown }).count),
    );
}

export function isRemoteClaudeAccountSnapshot(
  value: unknown,
): value is PccRemoteClaudeAccountSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PccRemoteClaudeAccountSnapshot>;
  return isFiniteNumber(candidate.sampledAt)
    && typeof candidate.loggedIn === "boolean"
    && (candidate.authMethod === null || typeof candidate.authMethod === "string")
    && (candidate.apiProvider === null || typeof candidate.apiProvider === "string")
    && (candidate.email === null || typeof candidate.email === "string")
    && (candidate.orgName === null || typeof candidate.orgName === "string")
    && (candidate.subscriptionType === null || typeof candidate.subscriptionType === "string")
    && (candidate.rateLimitTier === undefined || candidate.rateLimitTier === null || typeof candidate.rateLimitTier === "string")
    && (candidate.customGatewayHost === null || typeof candidate.customGatewayHost === "string")
    && typeof candidate.quotaStatus === "string"
    && VALID_QUOTA_STATUSES.has(candidate.quotaStatus as PccRemoteClaudeQuotaStatus)
    && (candidate.quota === null || isQuota(candidate.quota))
    && (candidate.activity === undefined || candidate.activity === null || isActivity(candidate.activity));
}

function getStorage(): PanelCacheStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    // Accessing localStorage can throw in restricted contexts; fall back to memory cache only.
    return null;
  }
}

export function readProfileSnapshotMap<T>(
  storage: PanelCacheStorage | null,
  storageKey: string,
  guard: (value: unknown) => value is T,
): Map<string, T> {
  const result = new Map<string, T>();
  if (!storage) return result;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return result;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
    for (const [profileId, entry] of Object.entries(parsed)) {
      if (profileId && guard(entry)) {
        result.set(profileId, entry);
      }
    }
  } catch {
    // Ignore corrupted cache entries; live IPC refresh will repopulate cleanly.
  }
  return result;
}

export function writeProfileSnapshotMap<T extends { sampledAt: number }>(
  storage: PanelCacheStorage | null,
  storageKey: string,
  map: Map<string, T>,
): void {
  if (!storage) return;
  try {
    if (map.size === 0) {
      storage.removeItem(storageKey);
      return;
    }
    const entries = [...map.entries()]
      .sort((a, b) => b[1].sampledAt - a[1].sampledAt)
      .slice(0, MAX_CACHED_PROFILES);
    storage.setItem(storageKey, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Best-effort persistence; quota errors must never disrupt panel rendering.
  }
}

const performanceCache = readProfileSnapshotMap(
  getStorage(),
  PCC_REMOTE_PERFORMANCE_CACHE_KEY,
  isRemotePerformanceSnapshot,
);

const accountCache = readProfileSnapshotMap(
  getStorage(),
  PCC_REMOTE_ACCOUNT_CACHE_KEY,
  isRemoteClaudeAccountSnapshot,
);

export function getCachedRemotePerformance(
  profileId: string,
): PccRemotePerformanceSnapshot | undefined {
  return performanceCache.get(profileId);
}

export function setCachedRemotePerformance(
  profileId: string,
  snapshot: PccRemotePerformanceSnapshot,
): void {
  performanceCache.set(profileId, snapshot);
  writeProfileSnapshotMap(getStorage(), PCC_REMOTE_PERFORMANCE_CACHE_KEY, performanceCache);
}

export function getCachedRemoteClaudeAccount(
  profileId: string,
): PccRemoteClaudeAccountSnapshot | undefined {
  return accountCache.get(profileId);
}

export function setCachedRemoteClaudeAccount(
  profileId: string,
  snapshot: PccRemoteClaudeAccountSnapshot,
): void {
  accountCache.set(profileId, snapshot);
  writeProfileSnapshotMap(getStorage(), PCC_REMOTE_ACCOUNT_CACHE_KEY, accountCache);
}
