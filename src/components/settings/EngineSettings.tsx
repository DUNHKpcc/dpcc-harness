import { memo, useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ChevronRight, RefreshCw, Shield } from "lucide-react";
import { PiLogo } from "@/components/PiLogo";
import { PccRemoteLogo } from "@/components/PccRemoteLogo";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { SettingRow, SettingsHeader, SettingsSection } from "@/components/settings/shared";
import { CODEX_GATEWAY_MODEL_PRESETS, buildGatewayModelMappings } from "@/lib/gateway-models";
import { resolveGatewayConfigSource } from "@shared/lib/upstream-routing";
import { OpenAiGatewayEditor } from "./GatewaySettings";
import { PccRemoteConfigPanel } from "./PccRemoteConfigPanel";
import type { AppSettings, PccRemoteStatus, PiGatewaySettings } from "@/types";
import type { PiRuntimeBinaryStatus, PiRuntimeStatus } from "@shared/types/registry";

export type EngineDetailView = "pi" | "pcc-remote";

interface EngineSettingsProps {
  appSettings: AppSettings | null;
  onUpdateAppSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onAgentsChanged?: () => Promise<void>;
  initialDetail?: EngineDetailView | null;
  onInitialDetailConsumed?: () => void;
  initialPccRemoteProfileId?: string | null;
  onInitialPccRemoteProfileConsumed?: () => void;
}

const PI_GATEWAY_DEFAULT: PiGatewaySettings = {
  enabled: false,
  name: "",
  baseUrl: "",
  apiKey: "",
  model: "",
  modelMappings: CODEX_GATEWAY_MODEL_PRESETS,
};

export function RuntimeBinaryDetails({ status }: { status: PiRuntimeBinaryStatus }) {
  const { t } = useTranslation("settings");
  const statusClass = status.status === "ok"
    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
    : status.status === "missing"
      ? "bg-red-500/15 text-red-700 dark:text-red-300"
      : "bg-amber-500/15 text-amber-700 dark:text-amber-300";

  return (
    <div className="flex min-w-0 flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="flex shrink-0 items-center gap-2">
        <code className="text-sm font-medium text-foreground">{status.binary}</code>
        <span className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium ${statusClass}`}>
          {t(`engines.pi.runtimeStatus.${status.status}`)}
        </span>
      </div>
      <div className="w-full min-w-0 text-xs sm:max-w-[70%] sm:text-right">
        {status.resolvedPath ? (
          <p
            className="truncate font-mono text-foreground/80"
            title={status.resolvedPath}
          >
            {status.resolvedPath}
          </p>
        ) : (
          <p className="text-foreground/80">{t("engines.pi.runtimeRepairHint")}</p>
        )}
        <p className="mt-1 text-muted-foreground">
          {status.actualVersion
            ? t("engines.pi.runtimeVersion", {
              actual: status.actualVersion,
              expected: status.expectedVersion,
            })
            : status.available
              ? t("engines.pi.runtimeVersionUnreadable", { expected: status.expectedVersion })
              : t("engines.pi.runtimeRepairHint")}
        </p>
      </div>
    </div>
  );
}

const SdkStatusPill = memo(function SdkStatusPill({
  tone,
  label,
}: {
  tone: "ok" | "error" | "muted";
  label: string;
}) {
  const toneClass = tone === "ok"
    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
    : tone === "error"
      ? "bg-red-500/15 text-red-700 dark:text-red-300"
      : "bg-foreground/[0.06] text-muted-foreground";

  return (
    <span className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium ${toneClass}`}>
      {label}
    </span>
  );
});

const SdkOverviewCard = memo(function SdkOverviewCard({
  icon,
  title,
  builtInLabel,
  statusTone,
  statusLabel,
  description,
  metaItems,
  onOpen,
}: {
  icon: ReactNode;
  title: string;
  builtInLabel: string;
  statusTone: "ok" | "error" | "muted";
  statusLabel: string;
  description: string;
  metaItems: string[];
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full items-center gap-4 rounded-xl border border-foreground/[0.07] bg-foreground/[0.015] p-4 text-start transition-colors hover:border-foreground/[0.15] hover:bg-foreground/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-background shadow-xs ring-1 ring-foreground/[0.06]">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-foreground">{title}</span>
          <Badge variant="secondary" className="gap-1 text-[10px]">
            <Shield className="h-2.5 w-2.5" />
            {builtInLabel}
          </Badge>
          <SdkStatusPill tone={statusTone} label={statusLabel} />
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{description}</p>
        {metaItems.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground/80">
            {metaItems.map((item) => (
              <span key={item} className="truncate font-mono">
                {item}
              </span>
            ))}
          </div>
        )}
      </div>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
    </button>
  );
});

const SdkDetailHeader = memo(function SdkDetailHeader({
  icon,
  title,
  description,
  backLabel,
  onBack,
  refreshLabel,
  refreshing,
  onRefresh,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  backLabel: string;
  onBack: () => void;
  refreshLabel: string;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  return (
    <div className="border-b border-foreground/[0.06] px-6 pt-4 pb-4">
      <div className="mb-3.5 flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onBack}
          className="-ms-2 h-7 gap-1.5 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{backLabel}</span>
        </Button>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={refreshLabel}
                disabled={refreshing}
                onClick={onRefresh}
              >
                <RefreshCw className={refreshing ? "animate-spin" : ""} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{refreshLabel}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-background shadow-xs ring-1 ring-foreground/[0.06]">
          {icon}
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        </div>
      </div>
    </div>
  );
});

export const EngineSettings = memo(function EngineSettings({
  appSettings,
  onUpdateAppSettings,
  onAgentsChanged,
  initialDetail,
  onInitialDetailConsumed,
  initialPccRemoteProfileId,
  onInitialPccRemoteProfileConsumed,
}: EngineSettingsProps) {
  const { t } = useTranslation("settings");
  const [activeDetail, setActiveDetail] = useState<EngineDetailView | null>(
    initialDetail ?? (initialPccRemoteProfileId ? "pcc-remote" : null),
  );
  const [pccRemoteSubEditing, setPccRemoteSubEditing] = useState(false);

  const [piGateway, setPiGateway] = useState<PiGatewaySettings>(PI_GATEWAY_DEFAULT);
  const [piGatewayOpen, setPiGatewayOpen] = useState(false);
  const [piUpstreamModels, setPiUpstreamModels] = useState<string[]>([]);
  const [piUpstreamError, setPiUpstreamError] = useState<string | null>(null);
  const [piModelsLoading, setPiModelsLoading] = useState(false);
  const [piRuntimeStatus, setPiRuntimeStatus] = useState<PiRuntimeStatus | null>(null);
  const [piRuntimeLoading, setPiRuntimeLoading] = useState(false);
  const [piRuntimeError, setPiRuntimeError] = useState(false);

  const [pccRemoteStatus, setPccRemoteStatus] = useState<PccRemoteStatus | null>(null);
  const [pccRemoteLoading, setPccRemoteLoading] = useState(false);
  const [pccRemoteRefreshToken, setPccRemoteRefreshToken] = useState(0);

  useEffect(() => {
    if (!initialDetail && !initialPccRemoteProfileId) return;
    setActiveDetail(initialDetail ?? "pcc-remote");
    onInitialDetailConsumed?.();
  }, [initialDetail, initialPccRemoteProfileId, onInitialDetailConsumed]);

  useEffect(() => {
    if (!appSettings) return;
    setPiGateway({
      ...PI_GATEWAY_DEFAULT,
      ...appSettings.piGateway,
      modelMappings: buildGatewayModelMappings("pi", appSettings.piGateway?.modelMappings),
    });
  }, [appSettings]);

  const refreshPiRuntimeStatus = useCallback(async () => {
    setPiRuntimeLoading(true);
    setPiRuntimeError(false);
    try {
      setPiRuntimeStatus(await window.claude.agents.getPiRuntimeStatus());
    } catch {
      setPiRuntimeError(true);
    } finally {
      setPiRuntimeLoading(false);
    }
  }, []);

  const refreshPccRemoteStatus = useCallback(async () => {
    setPccRemoteLoading(true);
    try {
      setPccRemoteStatus(await window.claude.pccRemote.getStatus());
    } catch {
      /* overview card falls back to unavailable state if IPC fails */
      setPccRemoteStatus(null);
    } finally {
      setPccRemoteLoading(false);
    }
  }, []);

  const refreshAll = useCallback(() => {
    void refreshPiRuntimeStatus();
    void refreshPccRemoteStatus();
    setPccRemoteRefreshToken((n) => n + 1);
  }, [refreshPiRuntimeStatus, refreshPccRemoteStatus]);

  useEffect(() => {
    void refreshPiRuntimeStatus();
    void refreshPccRemoteStatus();
  }, [refreshPiRuntimeStatus, refreshPccRemoteStatus]);

  const handlePiGatewayChange = useCallback(
    async (patch: Partial<PiGatewaySettings>) => {
      const next = { ...piGateway, ...patch };
      setPiGateway(next);
      await onUpdateAppSettings({
        piGateway: next,
        piCliConfigSource: resolveGatewayConfigSource({
          enabled: next.enabled,
          baseUrl: next.baseUrl,
          credential: next.apiKey,
        }),
      });
    },
    [onUpdateAppSettings, piGateway],
  );

  const handlePiGatewayEnabledChange = useCallback(
    (checked: boolean) => {
      setPiGatewayOpen(checked);
      void handlePiGatewayChange({ enabled: checked }).catch(() => {
        /* save error toast is already handled by updateAppSettings */
      });
    },
    [handlePiGatewayChange],
  );

  const fetchPiGatewayModels = useCallback(async () => {
    setPiModelsLoading(true);
    setPiUpstreamError(null);
    try {
      const result = await window.claude.ccConfig.probeModels({
        baseUrl: piGateway.baseUrl,
        token: piGateway.apiKey,
      });
      setPiUpstreamModels(result.models ?? []);
      setPiUpstreamError(result.error);
    } finally {
      setPiModelsLoading(false);
    }
  }, [piGateway.apiKey, piGateway.baseUrl]);

  // ── Secondary Panel: Pi ACP ──
  if (activeDetail === "pi") {
    return (
      <div className="flex h-full flex-col">
        <SdkDetailHeader
          icon={<PiLogo size={20} />}
          title={t("engines.pi.section")}
          description={t("engines.pi.cardSummary")}
          backLabel={t("engines.backToOverview")}
          onBack={() => setActiveDetail(null)}
          refreshLabel={t("engines.pi.runtimeRefresh")}
          refreshing={piRuntimeLoading}
          onRefresh={() => void refreshPiRuntimeStatus()}
        />
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-6 py-2">
            <SettingsSection label={t("engines.pi.runtimeLabel")} first>
              <div className="py-2">
                <p className="text-xs text-muted-foreground">
                  {t("engines.pi.runtimeDesc")}
                </p>
                {piRuntimeStatus && (
                  <p className={`mt-2 text-xs font-medium ${
                    piRuntimeStatus.offlineReady
                      ? "text-emerald-700 dark:text-emerald-300"
                      : "text-red-700 dark:text-red-300"
                  }`}>
                    {t(piRuntimeStatus.offlineReady
                      ? "engines.pi.runtimeOfflineReady"
                      : "engines.pi.runtimeOfflineUnavailable")}
                  </p>
                )}
                <div className="mt-2 divide-y divide-foreground/[0.06]">
                  {piRuntimeStatus ? (
                    <>
                      <RuntimeBinaryDetails status={piRuntimeStatus.pi} />
                      <RuntimeBinaryDetails status={piRuntimeStatus.piAcp} />
                      <RuntimeBinaryDetails status={piRuntimeStatus.piMcpAdapter} />
                    </>
                  ) : (
                    <p className="py-3 text-xs text-muted-foreground">
                      {piRuntimeError
                        ? t("engines.pi.runtimeLoadFailed")
                        : t("engines.pi.runtimeLoading")}
                    </p>
                  )}
                </div>
              </div>
            </SettingsSection>

            <SettingsSection label={t("engines.pi.gateway.toggleLabel")}>
              <SettingRow
                label={t("engines.pi.gateway.toggleLabel")}
                description={t("engines.pi.gateway.toggleDesc")}
              >
                <Switch
                  checked={piGateway.enabled}
                  onCheckedChange={handlePiGatewayEnabledChange}
                />
              </SettingRow>
              {piGateway.enabled && (
                <OpenAiGatewayEditor
                  engine="pi"
                  gateway={piGateway}
                  open={piGatewayOpen}
                  onOpenChange={setPiGatewayOpen}
                  upstreamModels={piUpstreamModels}
                  upstreamError={piUpstreamError}
                  loading={piModelsLoading}
                  onFetch={fetchPiGatewayModels}
                  onChange={handlePiGatewayChange}
                />
              )}
            </SettingsSection>
          </div>
        </ScrollArea>
      </div>
    );
  }

  // ── Secondary Panel: PCC Remote ──
  if (activeDetail === "pcc-remote") {
    return (
      <div className="flex h-full flex-col">
        {!pccRemoteSubEditing && (
          <SdkDetailHeader
            icon={<PccRemoteLogo size={20} />}
            title={t("engines.pccRemote.section")}
            description={t("engines.pccRemote.cardSummary")}
            backLabel={t("engines.backToOverview")}
            onBack={() => {
              setPccRemoteSubEditing(false);
              setActiveDetail(null);
            }}
            refreshLabel={t("engines.refreshAll")}
            refreshing={pccRemoteLoading}
            onRefresh={() => {
              void refreshPccRemoteStatus();
              setPccRemoteRefreshToken((n) => n + 1);
            }}
          />
        )}
        <div className="min-h-0 flex-1">
          <PccRemoteConfigPanel
            onAgentsChanged={onAgentsChanged}
            onStatusChange={setPccRemoteStatus}
            onEditingChange={setPccRemoteSubEditing}
            refreshToken={pccRemoteRefreshToken}
            initialEditProfileId={initialPccRemoteProfileId}
            onInitialEditConsumed={onInitialPccRemoteProfileConsumed}
          />
        </div>
      </div>
    );
  }

  // ── Level 1: SDK Overview ──
  const piStatusTone: "ok" | "error" | "muted" = piRuntimeStatus
    ? (piRuntimeStatus.offlineReady ? "ok" : "error")
    : piRuntimeError
      ? "error"
      : "muted";
  const piStatusLabel = piRuntimeStatus
    ? t(piRuntimeStatus.offlineReady ? "engines.statusReady" : "engines.statusUnavailable")
    : piRuntimeError
      ? t("engines.statusUnavailable")
      : t("engines.statusChecking");

  const piMeta: string[] = [];
  if (piRuntimeStatus?.piAcp.actualVersion) {
    piMeta.push(`pi-acp ${piRuntimeStatus.piAcp.actualVersion}`);
  }
  if (piRuntimeStatus?.pi.actualVersion) {
    piMeta.push(`pi ${piRuntimeStatus.pi.actualVersion}`);
  }
  piMeta.push(
    piGateway.enabled
      ? t("engines.pi.gatewaySummaryEnabled", {
        name: piGateway.name.trim() || t("engines.pi.gateway.toggleLabel"),
      })
      : t("engines.pi.gatewaySummaryDisabled"),
  );

  const enabledRemoteProfiles = pccRemoteStatus?.settings.profiles.filter((p) => p.enabled) ?? [];
  const totalRemoteProfiles = pccRemoteStatus?.settings.profiles.length ?? 0;
  const pccRemoteStatusTone: "ok" | "error" | "muted" = pccRemoteStatus
    ? (pccRemoteStatus.binary.available ? "ok" : "error")
    : pccRemoteLoading
      ? "muted"
      : "error";
  const pccRemoteStatusLabel = pccRemoteStatus
    ? (pccRemoteStatus.binary.available
      ? `${t(`pccRemote.binarySource.${pccRemoteStatus.binary.source}`)}${
        pccRemoteStatus.binary.version ? ` · ${pccRemoteStatus.binary.version.split(" ")[0]}` : ""
      }`
      : t("pccRemote.binarySource.missing"))
    : pccRemoteLoading
      ? t("engines.statusChecking")
      : t("engines.statusUnavailable");

  const pccRemoteMeta: string[] = [];
  if (enabledRemoteProfiles.length > 0) {
    const previewHosts = enabledRemoteProfiles
      .slice(0, 3)
      .map((p) => p.host || p.name)
      .join(", ");
    pccRemoteMeta.push(
      t("engines.pccRemote.hostsSummaryEnabled", {
        count: enabledRemoteProfiles.length,
        hosts: previewHosts,
      }),
    );
  } else if (totalRemoteProfiles > 0) {
    pccRemoteMeta.push(
      t("engines.pccRemote.hostsSummaryDisabled", { count: totalRemoteProfiles }),
    );
  } else {
    pccRemoteMeta.push(t("engines.pccRemote.hostsSummaryEmpty"));
  }

  return (
    <div className="flex h-full flex-col">
      <SettingsHeader
        title={t("engines.title")}
        description={t("engines.description")}
        actions={
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("engines.refreshAll")}
                  disabled={piRuntimeLoading || pccRemoteLoading}
                  onClick={refreshAll}
                >
                  <RefreshCw className={piRuntimeLoading || pccRemoteLoading ? "animate-spin" : ""} />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("engines.refreshAll")}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        }
      />
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-3 px-6 py-4">
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            {t("engines.builtInGroup")}
          </p>

          <SdkOverviewCard
            icon={<PiLogo size={24} />}
            title={t("engines.pi.section")}
            builtInLabel={t("agents.builtIn")}
            statusTone={piStatusTone}
            statusLabel={piStatusLabel}
            description={t("engines.pi.cardSummary")}
            metaItems={piMeta}
            onOpen={() => setActiveDetail("pi")}
          />

          <SdkOverviewCard
            icon={<PccRemoteLogo size={24} />}
            title={t("engines.pccRemote.section")}
            builtInLabel={t("agents.builtIn")}
            statusTone={pccRemoteStatusTone}
            statusLabel={pccRemoteStatusLabel}
            description={t("engines.pccRemote.cardSummary")}
            metaItems={pccRemoteMeta}
            onOpen={() => setActiveDetail("pcc-remote")}
          />
        </div>
      </ScrollArea>
    </div>
  );
});
