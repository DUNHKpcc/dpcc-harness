import { describe, expect, it } from "vitest";
import type {
  PccRemoteClaudeAccountSnapshot,
  PccRemotePerformanceSnapshot,
} from "@shared/types/pcc-remote";
import {
  isRemoteClaudeAccountSnapshot,
  isRemotePerformanceSnapshot,
  PCC_REMOTE_ACCOUNT_CACHE_KEY,
  PCC_REMOTE_PERFORMANCE_CACHE_KEY,
  readProfileSnapshotMap,
  writeProfileSnapshotMap,
} from "../pcc-remote-panel-cache";

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

const SAMPLE_PERF: PccRemotePerformanceSnapshot = {
  sampledAt: 1_700_000_000_000,
  platform: "Linux",
  architecture: "x86_64",
  processor: "Xeon Gold",
  logicalCores: 2,
  cpuPercent: 14.4,
  memory: { usedBytes: 600 * 1024 ** 2, totalBytes: 1024 * 1024 ** 2 },
  storage: { usedBytes: 5 * 1024 ** 3, totalBytes: 20 * 1024 ** 3 },
  processes: [{ pid: 100, name: "sshd", cpuPercent: 1.2, memoryBytes: 6 * 1024 ** 2 }],
};

const SAMPLE_ACCOUNT: PccRemoteClaudeAccountSnapshot = {
  sampledAt: 1_700_000_001_000,
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  email: "dev@example.com",
  orgName: "Acme",
  subscriptionType: "max",
  rateLimitTier: "default_claude_max_20x",
  customGatewayHost: null,
  quotaStatus: "ok",
  quota: {
    fiveHour: { utilization: 35, resetsAt: "2026-12-10T15:00:00Z" },
    sevenDay: { utilization: 20, resetsAt: "2026-12-15T15:00:00Z" },
    sevenDaySonnet: null,
    sevenDayOpus: null,
    extraUsage: null,
  },
  activity: {
    totalTokens: 5400,
    peakDayTokens: 5400,
    currentStreak: 1,
    days: [{ date: "2026-12-10", tokens: 5400, count: 4 }],
  },
};

describe("PCC Remote panel persistent cache", () => {
  it("persists and hydrates performance and account snapshots by profileId", () => {
    const storage = createMemoryStorage();
    const perfMap = new Map([["node-1", SAMPLE_PERF]]);
    const accountMap = new Map([["node-1", SAMPLE_ACCOUNT]]);

    writeProfileSnapshotMap(storage, PCC_REMOTE_PERFORMANCE_CACHE_KEY, perfMap);
    writeProfileSnapshotMap(storage, PCC_REMOTE_ACCOUNT_CACHE_KEY, accountMap);

    const hydratedPerf = readProfileSnapshotMap(
      storage,
      PCC_REMOTE_PERFORMANCE_CACHE_KEY,
      isRemotePerformanceSnapshot,
    );
    const hydratedAccount = readProfileSnapshotMap(
      storage,
      PCC_REMOTE_ACCOUNT_CACHE_KEY,
      isRemoteClaudeAccountSnapshot,
    );

    expect(hydratedPerf.get("node-1")).toEqual(SAMPLE_PERF);
    expect(hydratedAccount.get("node-1")).toEqual(SAMPLE_ACCOUNT);
  });

  it("ignores corrupted entries and caps cached profiles to the 16 most recent", () => {
    const storage = createMemoryStorage();
    storage.setItem(PCC_REMOTE_PERFORMANCE_CACHE_KEY, "{not-json");
    expect(
      readProfileSnapshotMap(storage, PCC_REMOTE_PERFORMANCE_CACHE_KEY, isRemotePerformanceSnapshot)
        .size,
    ).toBe(0);

    storage.setItem(
      PCC_REMOTE_ACCOUNT_CACHE_KEY,
      JSON.stringify({
        valid: SAMPLE_ACCOUNT,
        invalid: { sampledAt: 1, quotaStatus: "bogus" },
      }),
    );
    const partial = readProfileSnapshotMap(
      storage,
      PCC_REMOTE_ACCOUNT_CACHE_KEY,
      isRemoteClaudeAccountSnapshot,
    );
    expect([...partial.keys()]).toEqual(["valid"]);

    const many = new Map<string, PccRemotePerformanceSnapshot>();
    for (let i = 0; i < 20; i += 1) {
      many.set(`host-${i}`, { ...SAMPLE_PERF, sampledAt: 1000 + i });
    }
    writeProfileSnapshotMap(storage, PCC_REMOTE_PERFORMANCE_CACHE_KEY, many);
    const trimmed = readProfileSnapshotMap(
      storage,
      PCC_REMOTE_PERFORMANCE_CACHE_KEY,
      isRemotePerformanceSnapshot,
    );
    expect(trimmed.size).toBe(16);
    expect(trimmed.has("host-19")).toBe(true);
    expect(trimmed.has("host-0")).toBe(false);
  });
});
