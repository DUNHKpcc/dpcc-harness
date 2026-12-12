import { useEffect, useState } from "react";
import { Activity, Minus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { PccRemoteAccountSection } from "@/components/PccRemoteAccountSection";
import { RemoteDesktopCard } from "@/components/remote-desktop/RemoteDesktopCard";
import { reportError } from "@/lib/analytics/analytics";
import { PCC_REMOTE_PERFORMANCE_RAIL_WIDTH_PX } from "@/lib/layout/constants";
import {
  getCachedRemotePerformance,
  setCachedRemotePerformance,
} from "@/lib/pcc-remote-panel-cache";
import type { PccRemotePerformanceResult, PccRemotePerformanceSnapshot } from "@shared/types/pcc-remote";

const REFRESH_MS = 30_000;

function formatBytes(bytes: number, formatter: Intl.NumberFormat): string {
  if (bytes >= 1024 ** 4) return `${formatter.format(bytes / 1024 ** 4)} TiB`;
  if (bytes >= 1024 ** 3) return `${formatter.format(bytes / 1024 ** 3)} GiB`;
  return `${formatter.format(bytes / 1024 ** 2)} MiB`;
}

function formatBytePair(
  usedBytes: number,
  totalBytes: number,
  formatter: Intl.NumberFormat,
): string {
  const unit = totalBytes >= 1024 ** 4
    ? { scale: 1024 ** 4, suffix: "TiB" }
    : totalBytes >= 1024 ** 3
      ? { scale: 1024 ** 3, suffix: "GiB" }
      : { scale: 1024 ** 2, suffix: "MiB" };
  if (usedBytes >= unit.scale * 0.1 || usedBytes === 0) {
    return `${formatter.format(usedBytes / unit.scale)} / ${formatter.format(totalBytes / unit.scale)} ${unit.suffix}`;
  }
  return `${formatBytes(usedBytes, formatter)} / ${formatBytes(totalBytes, formatter)}`;
}

function Usage({ label, percent, capacity }: { label: string; percent: number; capacity?: string }) {
  return (
    <div className="grid min-w-0 gap-1">
      <div className="flex justify-between gap-2">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-medium tabular-nums">{percent.toFixed(1)}%</span>
      </div>
      <progress
        aria-label={label}
        value={percent}
        max={100}
        className="h-1.5 w-full overflow-hidden rounded-full appearance-none [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary/75"
      />
      {capacity && <div className="text-[10px] text-muted-foreground tabular-nums">{capacity}</div>}
    </div>
  );
}

interface PccRemotePerformancePanelProps {
  profileId: string;
  chatId: string;
  islandLayout: boolean;
  onHide: () => void;
  onOpenDesktop: () => void;
}

export function PccRemotePerformancePanel({
  profileId, chatId, islandLayout, onHide, onOpenDesktop,
}: PccRemotePerformancePanelProps) {
  return (
    <div
      data-slot="pcc-remote-rail"
      className={`no-drag absolute end-0 bottom-0 z-10 space-y-2.5 overflow-y-auto overscroll-contain ps-5 pe-3 pt-1 pb-4 text-xs text-popover-foreground scrollbar-none ${islandLayout ? "top-8" : "top-[3.25rem]"}`}
      style={{ width: PCC_REMOTE_PERFORMANCE_RAIL_WIDTH_PX }}
    >
      <PerformanceCard profileId={profileId} onHide={onHide} />
      <RemoteDesktopCard chatId={chatId} profileId={profileId} onOpen={onOpenDesktop} />
      <PccRemoteAccountSection profileId={profileId} />
    </div>
  );
}

function PerformanceCard({ profileId, onHide }: { profileId: string; onHide: () => void }) {
  const { t, i18n } = useTranslation("chat", { keyPrefix: "remotePerformance" });
  const [snapshot, setSnapshot] = useState<PccRemotePerformanceSnapshot | undefined>(
    () => getCachedRemotePerformance(profileId),
  );
  const [error, setError] = useState<Extract<PccRemotePerformanceResult, { ok: false }>["error"]>();

  useEffect(() => {
    let disposed = false;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await window.claude.pccRemote.getPerformance(profileId);
        if (disposed) return;
        if (result.ok) {
          setCachedRemotePerformance(profileId, result.snapshot);
          setSnapshot(result.snapshot);
        }
        setError(result.ok ? undefined : result.error);
      } catch (cause) {
        if (disposed) return;
        reportError("PCC_REMOTE_PERFORMANCE_ERR", cause);
        setError("ssh_failed");
      } finally {
        pending = false;
      }
    };
    const initialRefresh = window.setTimeout(() => void refresh(), 0);
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      disposed = true;
      window.clearTimeout(initialRefresh);
      window.clearInterval(timer);
    };
  }, [profileId]);

  const bytes = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 });
  const formatCapacity = ({ usedBytes, totalBytes }: PccRemotePerformanceSnapshot["memory"]) =>
    formatBytePair(usedBytes, totalBytes, bytes);

  return (
    <section
      aria-label={t("title")}
      data-slot="pcc-remote-performance"
      className="rounded-xl border border-border bg-popover shadow-md"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1.5">
        <Activity className="size-3.5 text-primary" aria-hidden="true" />
        <h2 className="font-medium">{t("title")}</h2>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="ms-auto size-6"
          onClick={onHide}
          aria-label={t("hide")}
          title={t("hide")}
        >
          <Minus className="size-3.5" />
        </Button>
      </div>
      <div className="space-y-3 p-3">
        {error && <p role="status" className="text-xs text-muted-foreground">{t(`errors.${error}`)}</p>}
        {!snapshot && !error && <p role="status" className="text-muted-foreground">{t("loading")}</p>}
        {snapshot && (
          <>
            <div className="grid grid-cols-3 items-start gap-3">
              <Usage label="CPU" percent={snapshot.cpuPercent} />
              <Usage
                label={t("memory")}
                percent={100 * snapshot.memory.usedBytes / snapshot.memory.totalBytes}
                capacity={formatCapacity(snapshot.memory)}
              />
              <Usage
                label={t("storage")}
                percent={100 * snapshot.storage.usedBytes / snapshot.storage.totalBytes}
                capacity={formatCapacity(snapshot.storage)}
              />
            </div>
            <div className="border-t border-border/60 pt-2">
              <h3 className="mb-1 font-medium">{t("hardware")}</h3>
              <p className="wrap-break-word text-muted-foreground">{snapshot.processor}</p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {snapshot.platform} · {snapshot.architecture} · {t("cores", { count: snapshot.logicalCores })}
              </p>
            </div>
            <div className="border-t border-border/60 pt-2">
              <h3 className="font-medium">{t("processes")}</h3>
              {snapshot.processes.length > 0 ? (
                <table className="mt-1 w-full table-fixed text-[11px] tabular-nums">
                  <thead className="text-muted-foreground">
                    <tr>
                      <th scope="col" className="text-start font-normal">{t("process")}</th>
                      <th scope="col" className="w-12 text-end font-normal">CPU</th>
                      <th scope="col" className="w-19 text-end font-normal">RSS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.processes.map((process) => (
                      <tr key={process.pid}>
                        <td className="truncate py-0.5 pe-2" title={`${process.name} · PID ${process.pid}`}>
                          {process.name} <span className="text-muted-foreground">{process.pid}</span>
                        </td>
                        <td className="text-end">{process.cpuPercent.toFixed(1)}%</td>
                        <td className="text-end">{formatBytes(process.memoryBytes, bytes)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <p className="mt-1 text-muted-foreground">{t("noProcesses")}</p>}
            </div>
            <div className="flex flex-wrap justify-between gap-x-3 text-[10px] text-muted-foreground">
              <span>{t("updated", { time: new Date(snapshot.sampledAt).toLocaleTimeString(i18n.language) })}</span>
              <span>{t("interval")}</span>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
