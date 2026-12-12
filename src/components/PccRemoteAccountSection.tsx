import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AccountSubscriptionDetails } from "@/components/AccountSubscriptionDetails";
import { PccAgentLogo } from "@/components/PccAgentLogo";
import { PccRemoteLogo } from "@/components/PccRemoteLogo";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/hooks/useAccount";
import { useAccountAuth } from "@/hooks/useAccountAuth";
import { useUsageStats } from "@/hooks/useUsageStats";
import { reportError } from "@/lib/analytics/analytics";
import {
  getCachedRemoteClaudeAccount,
  setCachedRemoteClaudeAccount,
} from "@/lib/pcc-remote-panel-cache";
import {
  buildHeatmapGrid,
  formatCompactNumber,
  HEATMAP_COLORS,
  HEATMAP_MODES,
  HEATMAP_MONTHS_EN,
  type HeatmapMode,
} from "@/lib/usage-format";
import { resolveAccountSubscription } from "@shared/lib/account-display";
import {
  isDpccOfficialGatewayHost,
  resolveClaudeSubscriptionBadge,
  type PccRemoteClaudeAccountResult,
  type PccRemoteClaudeAccountSnapshot,
  type PccRemoteClaudeDailyUsage,
  type PccRemoteClaudeQuotaWindow,
  type PccRemoteClaudeTierKind,
} from "@shared/types/pcc-remote";

const ACCOUNT_REFRESH_MS = 180_000;
const RECENT_HEATMAP_WEEKS = 20;

const TIER_BADGE_CLASSES: Record<PccRemoteClaudeTierKind, string> = {
  ultra: "border border-amber-500/35 bg-gradient-to-r from-amber-500/20 via-orange-500/20 to-rose-500/20 text-amber-800 dark:text-amber-300",
  max: "border border-amber-600/25 bg-amber-500/15 text-amber-800 dark:text-amber-300",
  pro: "border border-primary/25 bg-primary/10 text-primary",
  team: "border border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  enterprise: "border border-indigo-500/25 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
  free: "bg-foreground/[0.06] text-muted-foreground",
  other: "bg-foreground/[0.06] text-muted-foreground",
};

function shouldShowOrgName(email: string | null, orgName: string | null): boolean {
  if (!orgName) return false;
  if (!email) return true;
  const normalizedOrg = orgName.trim().toLowerCase();
  const normalizedEmail = email.trim().toLowerCase();
  return normalizedOrg !== normalizedEmail && normalizedOrg !== `${normalizedEmail}'s organization`;
}

function formatResetCountdown(
  resetsAt: string | null,
  lang: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | null {
  if (!resetsAt) return null;
  const ts = Date.parse(resetsAt);
  if (!Number.isFinite(ts)) return null;
  const diffMs = ts - Date.now();
  if (diffMs <= 60_000) return t("account.resetSoon");
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return t("account.resetInDays", { days, hours });
  }
  if (hours > 0) {
    return t("account.resetInHours", { hours, minutes });
  }
  if (minutes > 0) {
    return t("account.resetInMinutes", { minutes });
  }
  return new Date(ts).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
}

function QuotaBar({
  label,
  windowData,
  lang,
  t,
}: {
  label: string;
  windowData: PccRemoteClaudeQuotaWindow;
  lang: string;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  const resetText = formatResetCountdown(windowData.resetsAt, lang, t);
  return (
    <div className="grid min-w-0 gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-muted-foreground">{label}</span>
        <span className="shrink-0 font-medium tabular-nums">
          {windowData.utilization.toFixed(1)}%
        </span>
      </div>
      <progress
        aria-label={label}
        value={windowData.utilization}
        max={100}
        className="h-1.5 w-full appearance-none overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary/75"
      />
      {resetText && (
        <div className="text-[10px] text-muted-foreground tabular-nums">{resetText}</div>
      )}
    </div>
  );
}

const CompactUsageHeatmap = memo(function CompactUsageHeatmap({
  totalTokens,
  peakDayTokens,
  currentStreak,
  days,
}: {
  totalTokens: number;
  peakDayTokens: number;
  currentStreak: number;
  days: PccRemoteClaudeDailyUsage[];
}) {
  const { t, i18n } = useTranslation("settings");
  const lang = i18n.language;
  const [mode, setMode] = useState<HeatmapMode>("daily");

  const grid = useMemo(() => {
    const full = buildHeatmapGrid(days, mode);
    const offset = Math.max(0, full.weeks - RECENT_HEATMAP_WEEKS);
    const cells = full.cells.slice(offset);
    const visibleWeeks = cells.length;
    const monthLabels = full.monthLabels
      .filter((lbl) => lbl.col >= offset)
      .map((lbl) => ({ col: lbl.col - offset, month: lbl.month }))
      .filter((lbl, idx, arr) => {
        if (lbl.col >= visibleWeeks - 1) return false;
        const prev = arr[idx - 1];
        return !prev || lbl.col - prev.col >= 3;
      });
    return { weeks: visibleWeeks, cells, monthLabels };
  }, [days, mode]);

  const cols = grid.weeks;
  const gridColsStyle = { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` };
  const monthLabel = (month: number) => (lang.startsWith("zh") ? `${month + 1}月` : HEATMAP_MONTHS_EN[month]);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {t("account.usage.title")}
        </span>
        <div className="flex items-center gap-2.5 text-[11px]">
          {HEATMAP_MODES.map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              className={mode === m
                ? "font-medium text-foreground"
                : "text-muted-foreground/70 hover:text-foreground"}
            >
              {t(`account.usage.${m}`)}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-3 divide-x divide-border/60 rounded-lg border border-border/60 py-2 text-center">
        <div className="min-w-0 px-1.5">
          <div className="truncate text-sm font-semibold tabular-nums">
            {formatCompactNumber(totalTokens, lang)}
          </div>
          <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
            {t("account.usage.totalTokens")}
          </div>
        </div>
        <div className="min-w-0 px-1.5">
          <div className="truncate text-sm font-semibold tabular-nums">
            {formatCompactNumber(peakDayTokens, lang)}
          </div>
          <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
            {t("account.usage.peakDayTokens")}
          </div>
        </div>
        <div className="min-w-0 px-1.5">
          <div className="truncate text-sm font-semibold tabular-nums">
            {currentStreak} {t("account.usage.days")}
          </div>
          <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
            {t("account.usage.currentStreak")}
          </div>
        </div>
      </div>

      {days.length > 0 ? (
        <div className="pt-0.5">
          <div className="mb-1 grid gap-[3px] text-[10px] text-muted-foreground" style={gridColsStyle}>
            {grid.monthLabels.map((lbl) => (
              <span key={lbl.col} className="whitespace-nowrap" style={{ gridColumnStart: lbl.col + 1 }}>
                {monthLabel(lbl.month)}
              </span>
            ))}
          </div>
          <div className="grid gap-[3px]" style={gridColsStyle}>
            {grid.cells.map((col, ci) => (
              <div key={ci} className="flex flex-col gap-[3px]">
                {col.map((cell, ri) => (
                  <div
                    key={ri}
                    className="aspect-square rounded-[2.5px]"
                    style={{ backgroundColor: HEATMAP_COLORS[cell.level] }}
                    title={cell.date ? `${cell.date} · ${formatCompactNumber(cell.tokens, lang)}` : undefined}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">{t("account.usage.noData")}</p>
      )}
    </div>
  );
});

const PccRemoteDpccAccountView = memo(function PccRemoteDpccAccountView({
  onRefreshProbe,
}: {
  onRefreshProbe: () => void;
}) {
  const { t } = useTranslation("settings");
  const { t: tWorkspace } = useTranslation("workspace");
  const { t: tChat } = useTranslation("chat", { keyPrefix: "remotePerformance" });

  const auth = useAccountAuth();
  const connected = auth.snapshot?.status === "connected" || auth.snapshot?.status === "expiring";
  const account = useAccount(connected, { loadModels: false });
  const usage = useUsageStats(connected);

  const subscription = resolveAccountSubscription(
    account.subscription,
    auth.snapshot?.account,
  );
  const hasActiveSubscription = Boolean(
    subscription && (subscription.items.length > 0 || subscription.state === "active"),
  );

  const handleRefresh = useCallback(() => {
    onRefreshProbe();
    if (connected) {
      void account.refresh();
      if (usage.hasLoaded) {
        void usage.refresh();
      }
    }
  }, [account, connected, onRefreshProbe, usage]);

  const spinning = account.loading || usage.loading;

  return (
    <div
      data-slot="pcc-remote-dpcc-account"
      className="space-y-3 rounded-xl border border-border bg-popover p-3 shadow-md"
    >
      <div className="flex items-center gap-2">
        <PccAgentLogo className="size-4 shrink-0 rounded" />
        <h3 className="min-w-0 truncate font-medium">
          {auth.snapshot?.account?.displayName ?? "DPCC API"}
        </h3>
        <span className="shrink-0 rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          {tChat("account.dpccBadge")}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="ms-auto size-6 text-muted-foreground hover:text-foreground"
          onClick={handleRefresh}
          disabled={spinning}
          aria-label={t("account.refresh")}
          title={t("account.refresh")}
        >
          <RefreshCw className={`size-3.5 ${spinning ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {!connected ? (
        <p className="text-[11px] text-muted-foreground">{tChat("account.dpccNotConnected")}</p>
      ) : (
        <>
          <div className="rounded-lg border border-border/60 bg-background/40 px-3 py-2.5">
            {account.balance ? (
              account.balance.unlimited ? (
                <div className="flex items-baseline justify-between gap-2">
                  <div>
                    <div className="text-[11px] text-muted-foreground">{tWorkspace("account.used")}</div>
                    <div className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                      ${account.balance.usedUsd.toFixed(2)}
                    </div>
                  </div>
                  <span className="rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    {tWorkspace("account.unlimited")}
                  </span>
                </div>
              ) : (
                <div className="flex items-baseline justify-between gap-2">
                  <div>
                    <div className="text-[11px] text-muted-foreground">{tWorkspace("account.balance")}</div>
                    <div className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                      ${account.balance.remainingUsd.toFixed(2)}
                    </div>
                  </div>
                  <div className="text-end text-[11px] tabular-nums text-muted-foreground">
                    ${account.balance.usedUsd.toFixed(2)} / ${account.balance.totalUsd.toFixed(2)}
                  </div>
                </div>
              )
            ) : (
              <p className="text-[11px] text-muted-foreground">
                {account.error ? tWorkspace("account.balanceError") : tWorkspace("account.balanceUnavailable")}
              </p>
            )}
          </div>

          {hasActiveSubscription && (
            <div className="rounded-lg border border-border/60 bg-background/40 px-3 py-2.5">
              <AccountSubscriptionDetails subscription={subscription} variant="popover" />
            </div>
          )}

          {usage.stats ? (
            <CompactUsageHeatmap
              totalTokens={usage.stats.totalTokens}
              peakDayTokens={usage.stats.peakDayTokens}
              currentStreak={usage.stats.currentStreak}
              days={usage.stats.days}
            />
          ) : (
            <div className="space-y-2">
              <span className="text-xs font-medium text-foreground">
                {t("account.usage.title")}
              </span>
              {!usage.hasLoaded && (
                <button
                  type="button"
                  onClick={() => void usage.load()}
                  disabled={usage.loading}
                  className="w-full rounded-md border border-dashed border-foreground/15 px-3 py-2.5 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground disabled:opacity-60"
                >
                  {t("account.usage.load")}
                </button>
              )}
              {usage.hasLoaded && usage.loading && (
                <div className="h-20 animate-pulse rounded-lg bg-foreground/[0.04]" />
              )}
              {usage.hasLoaded && !usage.loading && (
                <p className="text-[11px] text-muted-foreground">
                  {usage.error === "not_configured"
                    ? t("account.usage.notConfigured")
                    : usage.error
                      ? t("account.usage.error")
                      : t("account.usage.noData")}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
});

export const PccRemoteAccountSection = memo(function PccRemoteAccountSection({
  profileId,
}: {
  profileId: string;
}) {
  const { t, i18n } = useTranslation("chat", { keyPrefix: "remotePerformance" });
  const [snapshot, setSnapshot] = useState<PccRemoteClaudeAccountSnapshot | undefined>(
    () => getCachedRemoteClaudeAccount(profileId),
  );
  const [error, setError] = useState<Extract<PccRemoteClaudeAccountResult, { ok: false }>["error"]>();
  const [loading, setLoading] = useState(false);
  const disposedRef = useRef(false);
  const pendingRef = useRef(false);

  const fetchAccount = useCallback(async (forceRefresh: boolean) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setLoading(true);
    try {
      const result = await window.claude.pccRemote.getClaudeAccount(
        profileId,
        forceRefresh ? { forceRefresh: true } : undefined,
      );
      if (disposedRef.current) return;
      if (result.ok) {
        setCachedRemoteClaudeAccount(profileId, result.snapshot);
        setSnapshot(result.snapshot);
        setError(undefined);
      } else {
        setError(result.error);
      }
    } catch (cause) {
      if (disposedRef.current) return;
      reportError("PCC_REMOTE_CLAUDE_ACCOUNT_ERR", cause);
      setError("ssh_failed");
    } finally {
      pendingRef.current = false;
      if (!disposedRef.current) setLoading(false);
    }
  }, [profileId]);

  useEffect(() => {
    disposedRef.current = false;
    const initial = window.setTimeout(() => void fetchAccount(false), 0);
    const timer = window.setInterval(() => void fetchAccount(false), ACCOUNT_REFRESH_MS);
    return () => {
      disposedRef.current = true;
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [fetchAccount]);

  const handleManualRefresh = useCallback(() => {
    void fetchAccount(true);
  }, [fetchAccount]);

  // Hide cleanly when the profile is unavailable or points at a third-party custom gateway.
  if (error === "profile_unavailable") return null;
  if (snapshot?.customGatewayHost) {
    if (isDpccOfficialGatewayHost(snapshot.customGatewayHost)) {
      return <PccRemoteDpccAccountView onRefreshProbe={handleManualRefresh} />;
    }
    return null;
  }

  const tierBadge = resolveClaudeSubscriptionBadge(
    snapshot?.subscriptionType,
    snapshot?.rateLimitTier,
  );
  const quota = snapshot?.quota ?? null;
  const hasAnyQuotaWindow = Boolean(
    quota && (
      quota.fiveHour
      || quota.sevenDay
      || quota.sevenDaySonnet
      || quota.sevenDayOpus
      || quota.extraUsage?.isEnabled
    ),
  );

  return (
    <div
      data-slot="pcc-remote-claude-account"
      className="space-y-3 rounded-xl border border-border bg-popover p-3 shadow-md"
    >
      <div className="flex items-center gap-2">
        <PccRemoteLogo className="size-4 shrink-0" />
        <h3 className="font-medium">{t("account.title")}</h3>
        {tierBadge && (
          <span
            data-slot="claude-tier-badge"
            data-tier={tierBadge.kind}
            title={snapshot?.rateLimitTier ?? snapshot?.subscriptionType ?? undefined}
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold tracking-tight ${TIER_BADGE_CLASSES[tierBadge.kind]}`}
          >
            {tierBadge.label}
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="ms-auto size-6 text-muted-foreground hover:text-foreground"
          onClick={handleManualRefresh}
          disabled={loading}
          aria-label={t("account.refresh")}
          title={t("account.refresh")}
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {!snapshot && !error && (
        <p role="status" className="text-[11px] text-muted-foreground">{t("account.loading")}</p>
      )}

      {!snapshot && error && (
        <p role="status" className="text-[11px] text-muted-foreground">
          {t(`account.errors.${error}`)}
        </p>
      )}

      {snapshot && (
        <>
          <div className="space-y-0.5">
            {snapshot.email ? (
              <p className="truncate font-medium text-foreground" title={snapshot.email}>
                {snapshot.email}
              </p>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                {snapshot.loggedIn ? t("account.loggedInGeneric") : t("account.notLoggedIn")}
              </p>
            )}
            {shouldShowOrgName(snapshot.email, snapshot.orgName) && (
              <p className="truncate text-[11px] text-muted-foreground" title={snapshot.orgName ?? undefined}>
                {snapshot.orgName}
              </p>
            )}
          </div>

          {hasAnyQuotaWindow && quota && (
            <div className="space-y-2.5 rounded-lg border border-border/60 bg-background/40 px-3 py-2.5">
              {quota.fiveHour && (
                <QuotaBar
                  label={t("account.fiveHour")}
                  windowData={quota.fiveHour}
                  lang={i18n.language}
                  t={t}
                />
              )}
              {quota.sevenDay && (
                <QuotaBar
                  label={t("account.sevenDay")}
                  windowData={quota.sevenDay}
                  lang={i18n.language}
                  t={t}
                />
              )}
              {quota.sevenDaySonnet && (
                <QuotaBar
                  label={t("account.sevenDaySonnet")}
                  windowData={quota.sevenDaySonnet}
                  lang={i18n.language}
                  t={t}
                />
              )}
              {quota.sevenDayOpus && (
                <QuotaBar
                  label={t("account.sevenDayOpus")}
                  windowData={quota.sevenDayOpus}
                  lang={i18n.language}
                  t={t}
                />
              )}
              {quota.extraUsage?.isEnabled && (
                <div className="flex items-baseline justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>{t("account.extraUsage")}</span>
                  <span className="font-medium tabular-nums text-foreground">
                    {quota.extraUsage.utilization !== null
                      ? `${quota.extraUsage.utilization.toFixed(1)}%`
                      : quota.extraUsage.usedCredits !== null && quota.extraUsage.monthlyLimit !== null
                        ? `${quota.extraUsage.usedCredits} / ${quota.extraUsage.monthlyLimit}`
                        : t("account.enabled")}
                  </span>
                </div>
              )}
            </div>
          )}

          {snapshot.quotaStatus !== "ok" && (
            <p role="status" className="text-[11px] text-muted-foreground">
              {snapshot.quotaStatus === "not_oauth" && !snapshot.loggedIn
                ? t("account.quotaStatus.not_logged_in")
                : t(`account.quotaStatus.${snapshot.quotaStatus}`)}
            </p>
          )}

          {snapshot.activity && snapshot.activity.days.length > 0 && (
            <CompactUsageHeatmap
              totalTokens={snapshot.activity.totalTokens}
              peakDayTokens={snapshot.activity.peakDayTokens}
              currentStreak={snapshot.activity.currentStreak}
              days={snapshot.activity.days}
            />
          )}
        </>
      )}
    </div>
  );
});
