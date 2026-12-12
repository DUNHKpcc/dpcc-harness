import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  CheckCircle2,
  Circle,
  Copy,
  KeyRound,
  Loader2,
  Rocket,
  Server,
  XCircle,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { PccRemoteLogo } from "@/components/PccRemoteLogo";
import { reportError } from "@/lib/analytics/analytics";
import type {
  PccRemoteProvisionProgressEvent,
  PccRemoteProvisionResult,
  PccRemoteProvisionStep,
  PccRemoteProvisionUpstreamMode,
} from "@/types";

export interface ProvisionTarget {
  key: string;
  label: string;
  host: string;
  sshCommand: string;
  binaryPath?: string;
  startupTimeoutMs: number;
  /** Pre-open the one-time SSH password -> pubkey bootstrap section (e.g. after Permission denied (password)). */
  needsPasswordBootstrap?: boolean;
}

interface PccRemoteProvisionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: ProvisionTarget | null;
  dpccAvailable: boolean;
  dpccBaseUrl: string | null;
  onSucceeded?: (targetKey: string, result: PccRemoteProvisionResult) => void;
}

type StepVisualState = "pending" | "running" | "done" | "error";

interface StepRowState {
  status: StepVisualState;
  message?: string;
}

const ORDERED_STEPS: readonly PccRemoteProvisionStep[] = [
  "ssh",
  "install",
  "configure",
  "verify",
];

function initialStepMap(): Record<PccRemoteProvisionStep, StepRowState> {
  return {
    ssh: { status: "pending" },
    install: { status: "pending" },
    configure: { status: "pending" },
    verify: { status: "pending" },
  };
}

function createRunId(): string {
  return `prov_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export const PccRemoteProvisionDialog = memo(function PccRemoteProvisionDialog({
  open,
  onOpenChange,
  target,
  dpccAvailable,
  dpccBaseUrl,
  onSucceeded,
}: PccRemoteProvisionDialogProps) {
  const { t } = useTranslation("settings");
  const [upstreamMode, setUpstreamMode] = useState<PccRemoteProvisionUpstreamMode>(
    dpccAvailable ? "dpcc" : "keep",
  );
  const [usePasswordBootstrap, setUsePasswordBootstrap] = useState(false);
  const [sshPassword, setSshPassword] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customAuthToken, setCustomAuthToken] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const [running, setRunning] = useState(false);
  const [steps, setSteps] = useState<Record<PccRemoteProvisionStep, StepRowState>>(initialStepMap);
  const [logs, setLogs] = useState("");
  const [result, setResult] = useState<PccRemoteProvisionResult | null>(null);
  const [copiedWslCmd, setCopiedWslCmd] = useState(false);

  const activeRunIdRef = useRef<string | null>(null);
  const logBoxRef = useRef<HTMLPreElement | null>(null);

  // Reset ephemeral dialog state whenever opened for a fresh target
  useEffect(() => {
    if (!open) {
      // Clear sensitive ephemeral secrets from memory when dialog closes
      setSshPassword("");
      setCustomAuthToken("");
      return;
    }
    setUpstreamMode(dpccAvailable ? "dpcc" : "keep");
    setUsePasswordBootstrap(Boolean(target?.needsPasswordBootstrap));
    setSshPassword("");
    setFormError(null);
    setSteps(initialStepMap());
    setLogs("");
    setResult(null);
    activeRunIdRef.current = null;
  }, [open, target?.key, target?.host, target?.needsPasswordBootstrap, dpccAvailable]);

  // Subscribe to streamed progress events from main process
  useEffect(() => {
    if (!open) return;
    const unsubscribe = window.claude.pccRemote.onProvisionProgress(
      (evt: PccRemoteProvisionProgressEvent) => {
        if (!activeRunIdRef.current || evt.runId !== activeRunIdRef.current) return;
        setSteps((prev) => ({
          ...prev,
          [evt.step]: {
            status: evt.status,
            message: evt.message ?? prev[evt.step].message,
          },
        }));
        if (evt.chunk) {
          setLogs((prev) => {
            const next = prev + evt.chunk;
            return next.length > 16_000 ? next.slice(next.length - 16_000) : next;
          });
        }
      },
    );
    return unsubscribe;
  }, [open]);

  // Keep streaming log pinned to bottom via ref (no state churn)
  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [logs]);

  const handleStart = useCallback(async () => {
    if (!target || running) return;
    if (usePasswordBootstrap && !sshPassword) {
      setFormError(t("pccRemote.provision.errors.sshPasswordRequired"));
      return;
    }
    if (upstreamMode === "custom") {
      if (!customBaseUrl.trim() || !/^https?:\/\/\S+$/i.test(customBaseUrl.trim())) {
        setFormError(t("pccRemote.provision.errors.baseUrlInvalid"));
        return;
      }
      if (!customAuthToken.trim()) {
        setFormError(t("pccRemote.provision.errors.tokenRequired"));
        return;
      }
    }

    const runId = createRunId();
    activeRunIdRef.current = runId;
    setFormError(null);
    setRunning(true);
    setResult(null);
    setLogs("");
    setSteps(initialStepMap());

    try {
      const res = await window.claude.pccRemote.provision({
        runId,
        binaryPath: target.binaryPath,
        host: target.host,
        sshCommand: target.sshCommand,
        ...(usePasswordBootstrap && sshPassword ? { sshPassword } : {}),
        upstreamMode,
        ...(upstreamMode === "custom"
          ? {
              customBaseUrl: customBaseUrl.trim(),
              customAuthToken: customAuthToken.trim(),
              ...(customModel.trim() ? { customModel: customModel.trim() } : {}),
            }
          : {}),
        startupTimeoutMs: target.startupTimeoutMs,
      });
      setResult(res);
      if (res.ok) {
        setSshPassword("");
        onSucceeded?.(target.key, res);
      } else if (
        res.errorCode === "ssh_failed" &&
        /permission denied|password|authentication/i.test(res.output)
      ) {
        // Automatically reveal the one-time password bootstrap input so user can recover in-place
        setUsePasswordBootstrap(true);
      }
    } catch (err) {
      reportError("PCC_REMOTE_PROVISION", err);
      setResult({
        ok: false,
        host: target.host || null,
        remoteClaudeVersion: null,
        upstreamConfigured: upstreamMode,
        output: err instanceof Error ? err.message : String(err),
        errorCode: "unknown",
        durationMs: 0,
      });
    } finally {
      setRunning(false);
    }
  }, [
    target,
    running,
    usePasswordBootstrap,
    sshPassword,
    upstreamMode,
    customBaseUrl,
    customAuthToken,
    customModel,
    onSucceeded,
    t,
  ]);

  if (!target) return null;

  const hasStarted = running || result !== null;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (running) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="flex max-h-[85vh] max-w-lg flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b border-foreground/[0.06] px-6 py-4">
          <DialogTitle className="flex items-center gap-2 text-sm">
            <PccRemoteLogo size={18} />
            <span>{t("pccRemote.provision.title")}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("pccRemote.provision.description")}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
          {/* Target host summary */}
          <div className="flex items-center gap-2 rounded-lg border border-foreground/[0.06] bg-foreground/[0.02] px-3 py-2 text-xs">
            <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate font-mono font-medium text-foreground">
              {target.host || t("pccRemote.noHostBadge")}
            </span>
            {target.sshCommand && (
              <span
                className="ms-auto max-w-[55%] truncate font-mono text-[11px] text-muted-foreground/75"
                title={target.sshCommand}
              >
                {target.sshCommand}
              </span>
            )}
          </div>

          {/* Optional one-time SSH password -> automatic pubkey setup */}
          <div className="space-y-2.5 rounded-lg border border-foreground/[0.07] bg-foreground/[0.015] px-3 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <KeyRound className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <p className="text-xs font-medium text-foreground">
                    {t("pccRemote.provision.sshPasswordToggle")}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {t("pccRemote.provision.sshPasswordToggleDesc")}
                  </p>
                </div>
              </div>
              <Switch
                checked={usePasswordBootstrap}
                disabled={running}
                onCheckedChange={(checked) => {
                  setUsePasswordBootstrap(checked);
                  if (!checked) setSshPassword("");
                  setFormError(null);
                }}
              />
            </div>
            {usePasswordBootstrap && (
              <div className="space-y-1.5 border-t border-foreground/[0.06] pt-2.5">
                <label className="text-[11px] font-medium text-muted-foreground">
                  {t("pccRemote.provision.sshPasswordLabel")} <span className="text-destructive">*</span>
                </label>
                <Input
                  type="password"
                  value={sshPassword}
                  disabled={running}
                  autoComplete="off"
                  onChange={(e) => {
                    setSshPassword(e.target.value);
                    setFormError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !running && sshPassword) {
                      void handleStart();
                    }
                  }}
                  placeholder={t("pccRemote.provision.sshPasswordPlaceholder")}
                  className="h-8 font-mono text-xs"
                />
                <p className="text-[11px] text-muted-foreground/70">
                  {t("pccRemote.provision.sshPasswordSecurityNote")}
                </p>
              </div>
            )}
          </div>

          {/* Upstream mode selector */}
          <div className="space-y-2">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              {t("pccRemote.provision.upstreamHeading")}
            </p>
            <div className="space-y-1.5">
              {/* Option 1: DPCC */}
              <button
                type="button"
                disabled={running || !dpccAvailable}
                onClick={() => {
                  setUpstreamMode("dpcc");
                  setFormError(null);
                }}
                className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-start transition-colors ${
                  upstreamMode === "dpcc"
                    ? "border-primary/40 bg-primary/5"
                    : "border-foreground/[0.07] hover:border-foreground/[0.14]"
                } ${!dpccAvailable ? "cursor-not-allowed opacity-55" : ""}`}
              >
                <span
                  className={`mt-0.5 h-3.5 w-3.5 shrink-0 rounded-full border ${
                    upstreamMode === "dpcc"
                      ? "border-primary bg-primary"
                      : "border-muted-foreground/40"
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-foreground">
                    {t("pccRemote.provision.modeDpcc")}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {dpccAvailable
                      ? t("pccRemote.provision.modeDpccDesc", { url: dpccBaseUrl ?? "" })
                      : t("pccRemote.provision.modeDpccUnavailable")}
                  </p>
                </div>
              </button>

              {/* Option 2: Custom Gateway */}
              <button
                type="button"
                disabled={running}
                onClick={() => {
                  setUpstreamMode("custom");
                  setFormError(null);
                }}
                className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-start transition-colors ${
                  upstreamMode === "custom"
                    ? "border-primary/40 bg-primary/5"
                    : "border-foreground/[0.07] hover:border-foreground/[0.14]"
                }`}
              >
                <span
                  className={`mt-0.5 h-3.5 w-3.5 shrink-0 rounded-full border ${
                    upstreamMode === "custom"
                      ? "border-primary bg-primary"
                      : "border-muted-foreground/40"
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-foreground">
                    {t("pccRemote.provision.modeCustom")}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {t("pccRemote.provision.modeCustomDesc")}
                  </p>
                </div>
              </button>

              {/* Option 3: Keep remote */}
              <button
                type="button"
                disabled={running}
                onClick={() => {
                  setUpstreamMode("keep");
                  setFormError(null);
                }}
                className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-start transition-colors ${
                  upstreamMode === "keep"
                    ? "border-primary/40 bg-primary/5"
                    : "border-foreground/[0.07] hover:border-foreground/[0.14]"
                }`}
              >
                <span
                  className={`mt-0.5 h-3.5 w-3.5 shrink-0 rounded-full border ${
                    upstreamMode === "keep"
                      ? "border-primary bg-primary"
                      : "border-muted-foreground/40"
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-foreground">
                    {t("pccRemote.provision.modeKeep")}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {t("pccRemote.provision.modeKeepDesc")}
                  </p>
                </div>
              </button>
            </div>

            {upstreamMode === "custom" && (
              <div className="space-y-2.5 rounded-lg border border-foreground/[0.06] bg-foreground/[0.015] p-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-muted-foreground">
                    Base URL <span className="text-destructive">*</span>
                  </label>
                  <Input
                    value={customBaseUrl}
                    disabled={running}
                    onChange={(e) => {
                      setCustomBaseUrl(e.target.value);
                      setFormError(null);
                    }}
                    placeholder="https://origin-api.dpccgaming.xyz"
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-muted-foreground">
                      Auth Token <span className="text-destructive">*</span>
                    </label>
                    <Input
                      type="password"
                      value={customAuthToken}
                      disabled={running}
                      onChange={(e) => {
                        setCustomAuthToken(e.target.value);
                        setFormError(null);
                      }}
                      placeholder="sk-..."
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-muted-foreground">
                      {t("pccRemote.provision.customModelLabel")}
                    </label>
                    <Input
                      value={customModel}
                      disabled={running}
                      onChange={(e) => setCustomModel(e.target.value)}
                      placeholder="claude-sonnet-4-6"
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground/70">
                  {t("pccRemote.provision.secretSecurityNote")}
                </p>
              </div>
            )}

            {formError && <p className="text-xs text-destructive">{formError}</p>}
          </div>

          {/* 4-step progress checklist & live log */}
          {hasStarted && (
            <div className="space-y-2.5 rounded-lg border border-foreground/[0.06] bg-foreground/[0.015] p-3">
              <div className="space-y-1.5">
                {ORDERED_STEPS.map((step) => {
                  const row = steps[step];
                  return (
                    <div key={step} className="flex items-center gap-2 text-xs">
                      {row.status === "running" ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                      ) : row.status === "done" ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      ) : row.status === "error" ? (
                        <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" />
                      ) : (
                        <Circle className="h-3.5 w-3.5 shrink-0 text-muted-foreground/35" />
                      )}
                      <span
                        className={
                          row.status === "pending"
                            ? "text-muted-foreground/70"
                            : "font-medium text-foreground"
                        }
                      >
                        {t(`pccRemote.provision.steps.${step}`)}
                      </span>
                      {row.message && (
                        <span className="ms-auto max-w-[55%] truncate font-mono text-[10.5px] text-muted-foreground">
                          {row.message}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>

              {(logs || result?.output) && (
                <pre
                  ref={logBoxRef}
                  className="max-h-36 overflow-auto whitespace-pre-wrap wrap-break-word rounded bg-background/80 p-2.5 font-mono text-[10.5px] text-foreground/80 ring-1 ring-foreground/[0.05]"
                >
                  {result?.output || logs}
                </pre>
              )}

              {result && (
                <div
                  className={`rounded-md px-3 py-2 text-xs font-medium ${
                    result.ok
                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : "bg-destructive/10 text-destructive"
                  }`}
                >
                  {result.ok
                    ? t("pccRemote.provision.succeeded", {
                        version: result.remoteClaudeVersion ?? "ok",
                      })
                    : t(`pccRemote.provision.errors.${result.errorCode ?? "unknown"}`)}
                </div>
              )}

              {result && !result.ok && result.wslSetupCommand && (
                <div className="space-y-2 rounded-md border border-foreground/[0.08] bg-background/70 p-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground/85">
                      {t("pccRemote.provision.wslSetupTitle")}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 gap-1 px-2 text-[11px]"
                      onClick={() => {
                        void navigator.clipboard.writeText(result.wslSetupCommand ?? "").then(() => {
                          setCopiedWslCmd(true);
                          setTimeout(() => setCopiedWslCmd(false), 1800);
                        }).catch(() => {
                          // Clipboard write may fail when unfocused.
                        });
                      }}
                    >
                      {copiedWslCmd ? (
                        <Check className="h-3 w-3 text-emerald-500" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      {copiedWslCmd
                        ? t("pccRemote.provision.copiedCommand")
                        : t("pccRemote.provision.copyCommand")}
                    </Button>
                  </div>
                  <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-muted/50 p-2 font-mono text-[10.5px] text-foreground/90">
                    {result.wslSetupCommand}
                  </pre>
                  <p className="text-[11px] text-muted-foreground">
                    {t("pccRemote.provision.wslSetupHint")}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="shrink-0 border-t border-foreground/[0.06] px-6 py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={running}
            onClick={() => onOpenChange(false)}
          >
            {result?.ok ? t("pccRemote.provision.done") : t("agents.cancel")}
          </Button>
          {!result?.ok && (
            <Button
              type="button"
              size="sm"
              className="gap-1.5"
              disabled={running}
              onClick={() => void handleStart()}
            >
              {running ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Rocket className="h-3.5 w-3.5" />
              )}
              {running
                ? t("pccRemote.provision.running")
                : result
                  ? t("pccRemote.provision.retry")
                  : t("pccRemote.provision.start")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
