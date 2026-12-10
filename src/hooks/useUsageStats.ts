import { useState, useCallback, useEffect } from "react";
import type { UsageStats } from "@shared/types/account";
import type { AccountAuthSnapshot } from "@shared/types/account-auth";
import { shouldClearAccountDetails } from "@/hooks/useAccount";

let cachedUsageStats: UsageStats | null = null;

export interface UseUsageStatsResult {
  stats: UsageStats | null;
  loading: boolean;
  hasLoaded: boolean;
  /** Non-null when the fetch failed (e.g. not configured, endpoint disabled). */
  error: string | null;
  /** Load cached stats when available; otherwise fetch from the upstream account log. */
  load: () => Promise<void>;
  /** Force a fresh fetch, bypassing the main-process cache. */
  refresh: () => Promise<void>;
}

/**
 * Loads Token-activity stats from the upstream account log. When `active` is
 * true, it only hydrates an existing disk cache; fresh network loads stay
 * user-triggered because the log endpoint can require many paginated requests.
 */
export function useUsageStats(active: boolean): UseUsageStatsResult {
  const [stats, setStats] = useState<UsageStats | null>(() => cachedUsageStats);
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(() => cachedUsageStats !== null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (force: boolean) => {
    setLoading(true);
    setHasLoaded(true);
    setError(null);
    try {
      const res = await window.claude.account.getUsageStats(force);
      if ("error" in res) {
        if (!cachedUsageStats) setStats(null);
        setError(res.error);
      } else {
        cachedUsageStats = res;
        setStats(res);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const hydrateCache = useCallback(async () => {
    try {
      const cached = await window.claude.account.getCachedUsageStats();
      if (cached) {
        cachedUsageStats = cached;
        setStats(cached);
        setHasLoaded(true);
        setError(null);
      }
    } catch {
      /* Cache hydration is best-effort; the manual load path reports errors. */
    }
  }, []);

  useEffect(() => {
    const handleSnapshot = (snapshot: AccountAuthSnapshot) => {
      if (shouldClearAccountDetails(snapshot.status)) {
        cachedUsageStats = null;
        setStats(null);
        setHasLoaded(false);
        setError(null);
      }
    };
    return window.claude.accountAuth.onChanged(handleSnapshot);
  }, []);

  useEffect(() => {
    if (active) void hydrateCache();
  }, [active, hydrateCache]);

  const loadCached = useCallback(() => load(false), [load]);
  const refresh = useCallback(() => load(true), [load]);

  return { stats, loading, hasLoaded, error, load: loadCached, refresh };
}
