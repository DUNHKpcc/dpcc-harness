import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  AlertCircle,
  Check,
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  Globe,
  KeyRound,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  Play,
  PlugZap,
  Power,
  RefreshCw,
  Scaling,
  TerminalSquare,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { reportError } from "@/lib/analytics/analytics";
import type {
  PccRemoteDesktopProbeSnapshot,
  PccRemoteDesktopProvisionProgressEvent,
  PccRemoteDesktopSession,
} from "@shared/types/pcc-remote";
import { registerDesktopPanel } from "./desktop-preview";
import { RdpCanvas, type RdpCredentials } from "./RdpCanvas";
import { VncCanvas, type RemoteDesktopCanvasHandle } from "./VncCanvas";

interface RemoteDesktopPanelProps {
  chatId: string | null;
  profileId: string | null;
  headerControls?: ReactNode;
}

type ResolutionKey = "960x600" | "1024x640" | "1280x800" | "1440x900" | "1920x1080";

const RESOLUTIONS: Record<ResolutionKey, { width: number; height: number; label: string }> = {
  "960x600": { width: 960, height: 600, label: "960 × 600 (Low BW)" },
  "1024x640": { width: 1024, height: 640, label: "1024 × 640 (Fast)" },
  "1280x800": { width: 1280, height: 800, label: "1280 × 800" },
  "1440x900": { width: 1440, height: 900, label: "1440 × 900" },
  "1920x1080": { width: 1920, height: 1080, label: "1920 × 1080" },
};

const WINDOWS_ENABLE_RDP_PS =
  "Set-ItemProperty -Path 'HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server' -Name 'fDenyTSConnections' -Value 0; Enable-NetFirewallRule -DisplayGroup 'Remote Desktop'; Start-Service TermService";

type PanelPhase =
  | "idle"
  | "probing"
  | "probe-error"
  | "setup"
  | "starting"
  | "connecting"
  | "connected";

export function RemoteDesktopPanel(props: RemoteDesktopPanelProps) {
  // Remount synchronously on profile changes. Never render a previous host's
  // canvas or credentials under the new host, even for a single frame.
  return <ProfileDesktopPanel key={props.profileId} {...props} />;
}

function ProfileDesktopPanel({ chatId, profileId, headerControls }: RemoteDesktopPanelProps) {
  const { t } = useTranslation("tools", { keyPrefix: "remoteDesktop" });

  const generation = useRef(0);
  const submitVncPassword = useRef<((password: string) => void) | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasHandleRef = useRef<RemoteDesktopCanvasHandle | null>(null);
  const activeSessionRef = useRef<PccRemoteDesktopSession | null>(null);

  const [phase, setPhase] = useState<PanelPhase>(profileId ? "probing" : "idle");
  const [probe, setProbe] = useState<PccRemoteDesktopProbeSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [session, setSession] = useState<PccRemoteDesktopSession | null>(null);
  const [desktopTitle, setDesktopTitle] = useState<string | null>(null);

  // Viewport controls
  const [scaleViewport, setScaleViewport] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [resolution, setResolution] = useState<ResolutionKey>("1024x640");
  const [copiedDisplay, setCopiedDisplay] = useState(false);
  const [launchingApp, setLaunchingApp] = useState<string | null>(null);
  const [openingNativeRdp, setOpeningNativeRdp] = useState(false);
  const [nativeRdpTunnel, setNativeRdpTunnel] = useState<{ sessionId: string; address: string } | null>(null);
  const nativeRdpSessionIdRef = useRef<string | null>(null);
  const [customAppOpen, setCustomAppOpen] = useState(false);
  const [customAppCmd, setCustomAppCmd] = useState("");
  const [showXvfbHint, setShowXvfbHint] = useState(true);

  // Linux options & provisioning state
  const [selectedVncPort, setSelectedVncPort] = useState<string>("");
  const [vncManualPassword, setVncManualPassword] = useState("");
  const [vncAuthPromptOpen, setVncAuthPromptOpen] = useState(false);
  const [provisioning, setProvisioning] = useState(false);
  const [provisionLogs, setProvisionLogs] = useState<string>("");
  const [manualInstallCmd, setManualInstallCmd] = useState<string | null>(null);

  // Windows RDP credentials — kept strictly in component state (never persisted).
  const [rdpUsername, setRdpUsername] = useState("");
  const [rdpPassword, setRdpPassword] = useState("");
  const [rdpDomain, setRdpDomain] = useState("");
  const [submittedRdpCreds, setSubmittedRdpCreds] = useState<RdpCredentials | null>(null);

  const connected = phase === "connected";
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !chatId || !profileId) return;
    return registerDesktopPanel(chatId, {
      profileId,
      canvas: connected ? root.querySelector("canvas") : null,
      focus: () => {
        if (canvasHandleRef.current) canvasHandleRef.current.focus();
        else root.focus();
      },
    });
  }, [chatId, profileId, connected]);

  const stopActiveSession = useCallback(async () => {
    generation.current++;
    submitVncPassword.current = null;
    const current = activeSessionRef.current;
    const nativeId = nativeRdpSessionIdRef.current;
    activeSessionRef.current = null;
    nativeRdpSessionIdRef.current = null;
    setSession(null);
    setNativeRdpTunnel(null);
    setSubmittedRdpCreds(null);
    setRdpPassword("");
    setVncManualPassword("");
    setVncAuthPromptOpen(false);
    setDesktopTitle(null);
    if (current) {
      try {
        await window.claude.pccRemote.stopDesktop(current.sessionId);
      } catch (err) {
        reportError("PCC_REMOTE_DESKTOP_STOP_ERR", err);
      }
    }
    if (nativeId && nativeId !== current?.sessionId) {
      try {
        await window.claude.pccRemote.stopDesktop(nativeId);
      } catch (err) {
        reportError("PCC_REMOTE_DESKTOP_STOP_ERR", err);
      }
    }
  }, []);

  const runProbe = useCallback(async (targetProfileId: string) => {
    const request = ++generation.current;
    setPhase("probing");
    setErrorMessage(null);
    setManualInstallCmd(null);
    try {
      const res = await window.claude.pccRemote.probeDesktop(targetProfileId);
      if (request !== generation.current) return;
      if (!res.ok) {
        setProbe(null);
        setErrorMessage(res.message || t(`errors.${res.error}`, { defaultValue: res.error }));
        setPhase("probe-error");
        return;
      }
      setProbe(res.probe);
      if (res.probe.linux && res.probe.linux.existingVncPorts.length > 0) {
        setSelectedVncPort(String(res.probe.linux.existingVncPorts[0]));
      } else {
        setSelectedVncPort("");
      }
      if (res.probe.windows?.defaultUsername) {
        setRdpUsername((prev) => prev || res.probe.windows?.defaultUsername || "");
      }
      setPhase("setup");
    } catch (err) {
      if (request !== generation.current) return;
      reportError("PCC_REMOTE_DESKTOP_PROBE_ERR", err);
      setProbe(null);
      setErrorMessage(err instanceof Error ? err.message : t("errors.ssh_failed"));
      setPhase("probe-error");
    }
  }, [t]);

  useLayoutEffect(() => {
    return () => { void stopActiveSession(); };
  }, [stopActiveSession]);

  const probeOnMount = useEffectEvent(runProbe);
  useEffect(() => {
    if (profileId) void probeOnMount(profileId);
  }, [profileId]);

  // A start can finish after unmount, disconnect or a newer operation. The
  // caller still owns the returned session until it has been adopted.
  const discardStaleSession = useCallback((request: number, sessionId?: string) => {
    if (request === generation.current) return false;
    if (sessionId) {
      void window.claude.pccRemote.stopDesktop(sessionId).catch((err) => {
        reportError("PCC_REMOTE_DESKTOP_STOP_ERR", err);
      });
    }
    return true;
  }, []);

  // Listen for main-process tunnel exit status events.
  useEffect(() => {
    return window.claude.pccRemote.onDesktopStatus((event) => {
      if (event.state !== "closed" && event.state !== "error") return;
      if (nativeRdpSessionIdRef.current === event.sessionId) {
        nativeRdpSessionIdRef.current = null;
        setNativeRdpTunnel(null);
        setErrorMessage(event.message || t("errors.tunnel_closed"));
      }
      const current = activeSessionRef.current;
      if (!current || current.sessionId !== event.sessionId) return;
      void stopActiveSession();
      setErrorMessage(event.message || t("errors.tunnel_closed"));
      setPhase("setup");
    });
  }, [stopActiveSession, t]);

  // Track native fullscreen changes on the panel container.
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(document.fullscreenElement === rootRef.current);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const handleToggleFullscreen = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) {
      void document.exitFullscreen().catch(() => {
        // Ignore fullscreen exit rejection.
      });
    } else {
      void el.requestFullscreen().catch(() => {
        // Ignore fullscreen enter rejection.
      });
    }
  }, []);

  const handleStartLinux = useCallback(
    async (linuxMode: "existing-vnc" | "xvfb") => {
      if (!profileId || provisioning || openingNativeRdp) return;
      const request = ++generation.current;
      setPhase("starting");
      setErrorMessage(null);
      setVncAuthPromptOpen(false);
      const dims = RESOLUTIONS[resolution];
      const vncPort = linuxMode === "existing-vnc" && selectedVncPort
        ? Number.parseInt(selectedVncPort, 10)
        : undefined;

      try {
        const res = await window.claude.pccRemote.startDesktop({
          profileId,
          protocol: "vnc",
          linuxMode,
          ...(vncPort ? { vncPort } : {}),
          width: dims.width,
          height: dims.height,
        });
        if (discardStaleSession(request, res.ok ? res.session.sessionId : undefined)) return;
        if (!res.ok) {
          setErrorMessage(res.message || t(`errors.${res.error}`, { defaultValue: res.error }));
          setPhase("setup");
          return;
        }
        activeSessionRef.current = res.session;
        setSession(res.session);
        setShowXvfbHint(res.session.mode === "xvfb");
        setPhase("connecting");
      } catch (err) {
        if (request !== generation.current) return;
        reportError("PCC_REMOTE_DESKTOP_START_ERR", err);
        setErrorMessage(err instanceof Error ? err.message : t("errors.tunnel_failed"));
        setPhase("setup");
      }
    },
    [discardStaleSession, openingNativeRdp, profileId, provisioning, resolution, selectedVncPort, t],
  );

  const handleStartWindowsRdp = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!profileId || openingNativeRdp || provisioning) return;
      const trimmedUser = rdpUsername.trim();
      if (!trimmedUser) {
        setErrorMessage(t("windows.usernameRequired"));
        return;
      }
      const request = ++generation.current;
      setPhase("starting");
      setErrorMessage(null);
      const dims = RESOLUTIONS[resolution];

      try {
        const res = await window.claude.pccRemote.startDesktop({
          profileId,
          protocol: "rdp",
          width: dims.width,
          height: dims.height,
        });
        if (discardStaleSession(request, res.ok ? res.session.sessionId : undefined)) return;
        if (!res.ok) {
          setErrorMessage(res.message || t(`errors.${res.error}`, { defaultValue: res.error }));
          setPhase("setup");
          return;
        }
        activeSessionRef.current = res.session;
        setSubmittedRdpCreds({
          username: trimmedUser,
          password: rdpPassword,
          domain: rdpDomain.trim() || undefined,
        });
        setSession(res.session);
        setPhase("connecting");
      } catch (err) {
        if (request !== generation.current) return;
        reportError("PCC_REMOTE_DESKTOP_START_ERR", err);
        setErrorMessage(err instanceof Error ? err.message : t("errors.tunnel_failed"));
        setPhase("setup");
      }
    },
    [discardStaleSession, openingNativeRdp, profileId, provisioning, rdpDomain, rdpPassword, rdpUsername, resolution, t],
  );

  const handleProvisionLinux = useCallback(async () => {
    if (!profileId || provisioning || openingNativeRdp) return;
    const request = ++generation.current;
    setProvisioning(true);
    setProvisionLogs("");
    setManualInstallCmd(null);
    setErrorMessage(null);

    const runId = `rd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const unsubscribe = window.claude.pccRemote.onDesktopProvisionProgress(
      (event: PccRemoteDesktopProvisionProgressEvent) => {
        if (request !== generation.current || event.runId !== runId) return;
        if (event.chunk) {
          setProvisionLogs((prev) => `${prev}${event.chunk}`.slice(-6000));
        } else if (event.message) {
          setProvisionLogs((prev) => `${prev}${prev ? "\n" : ""}[${event.step}] ${event.message}`.slice(-6000));
        }
      },
    );

    try {
      const res = await window.claude.pccRemote.provisionDesktop({ runId, profileId });
      if (request !== generation.current) return;
      if (res.ok) {
        toast.success(t("linux.installSuccess"));
        await runProbe(profileId);
      } else {
        if (res.manualCommand) {
          setManualInstallCmd(res.manualCommand);
        }
        setErrorMessage(
          res.errorCode
            ? t(`provisionErrors.${res.errorCode}`, { defaultValue: res.errorCode })
            : t("provisionErrors.install_failed"),
        );
      }
    } catch (err) {
      if (request !== generation.current) return;
      reportError("PCC_REMOTE_DESKTOP_PROVISION_ERR", err);
      setErrorMessage(err instanceof Error ? err.message : t("provisionErrors.install_failed"));
    } finally {
      unsubscribe();
      setProvisioning(false);
    }
  }, [openingNativeRdp, profileId, provisioning, runProbe, t]);

  const handleDisconnect = useCallback(async () => {
    await stopActiveSession();
    setPhase(probe ? "setup" : "idle");
  }, [probe, stopActiveSession]);

  const handleCopyText = useCallback((text: string, label?: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      toast.success(label ?? t("copied"));
    }).catch(() => {
      // Clipboard API may be unavailable in restricted contexts.
    });
  }, [t]);

  const handleCopyDisplay = useCallback(() => {
    if (!session?.remoteDisplay) return;
    const environment = [`DISPLAY=${session.remoteDisplay}`];
    if (session.xauthorityPath) environment.push(`XAUTHORITY=${session.xauthorityPath}`);
    void navigator.clipboard.writeText(environment.join(" ")).then(() => {
      setCopiedDisplay(true);
      setTimeout(() => setCopiedDisplay(false), 1800);
    }).catch(() => {
      // Clipboard API may be unavailable.
    });
  }, [session?.remoteDisplay, session?.xauthorityPath]);

  const handleSyncClipboard = useCallback(() => {
    void navigator.clipboard.readText().then((text) => {
      if (!text) return;
      canvasHandleRef.current?.syncClipboardToRemote(text);
      toast.success(t("clipboardSent"));
    }).catch(() => {
      // Clipboard read may be denied.
    });
  }, [t]);

  const handleLaunchDesktopApp = useCallback(
    async (preset: "terminal" | "browser" | "custom", command?: string) => {
      const current = activeSessionRef.current;
      if (!current || launchingApp) return;
      setLaunchingApp(preset);
      try {
        const res = await window.claude.pccRemote.launchDesktopApp({
          sessionId: current.sessionId,
          preset,
          ...(command ? { command } : {}),
        });
        if (res.ok) {
          toast.success(t("linux.appLaunched", { app: res.launched }));
          setShowXvfbHint(false);
          if (preset === "custom") {
            setCustomAppOpen(false);
            setCustomAppCmd("");
          }
          canvasHandleRef.current?.focus();
        } else {
          toast.error(res.message || t(`linux.appLaunchErrors.${res.error}`, { defaultValue: res.error }));
        }
      } catch (err) {
        reportError("PCC_REMOTE_DESKTOP_LAUNCH_APP_ERR", err);
        toast.error(t("linux.appLaunchErrors.ssh_failed"));
      } finally {
        setLaunchingApp(null);
      }
    },
    [launchingApp, t],
  );

  const handleOpenNativeRdp = useCallback(async () => {
    if (!profileId || openingNativeRdp) return;
    const request = ++generation.current;
    setOpeningNativeRdp(true);
    setErrorMessage(null);
    try {
      const existingId = activeSessionRef.current?.protocol === "rdp"
        ? activeSessionRef.current.sessionId
        : nativeRdpSessionIdRef.current ?? undefined;
      const res = await window.claude.pccRemote.openNativeRdp({
        profileId,
        ...(existingId ? { sessionId: existingId } : {}),
        ...(rdpUsername.trim() ? { username: rdpUsername.trim() } : {}),
      });
      if (discardStaleSession(request, res.ok ? res.sessionId : undefined)) return;
      if (res.ok) {
        nativeRdpSessionIdRef.current = res.sessionId;
        setNativeRdpTunnel({ sessionId: res.sessionId, address: res.address });
        toast.success(t("windows.nativeRdpLaunched", { address: res.address }));
      } else {
        setErrorMessage(
          res.error === "native_client_missing"
            ? t("windows.nativeRdpMissing")
            : res.message || t(`errors.${res.error}`, { defaultValue: res.error }),
        );
      }
    } catch (err) {
      if (request !== generation.current) return;
      reportError("PCC_REMOTE_NATIVE_RDP_ERR", err);
      setErrorMessage(err instanceof Error ? err.message : t("errors.tunnel_failed"));
    } finally {
      setOpeningNativeRdp(false);
    }
  }, [discardStaleSession, openingNativeRdp, profileId, rdpUsername, t]);

  const handleCanvasConnected = useCallback(() => {
    setPhase("connected");
    setErrorMessage(null);
    setVncAuthPromptOpen(false);
  }, []);

  const handleVncDisconnected = useCallback(
    (reason: string) => {
      if (!activeSessionRef.current) return;
      void stopActiveSession();
      if (reason !== "closed") {
        setErrorMessage(
          t(`errors.${reason}`, { defaultValue: reason }),
        );
      }
      setPhase("setup");
    },
    [stopActiveSession, t],
  );

  const handleRdpDisconnected = useCallback(
    (reason: string, errorCode?: string) => {
      if (!activeSessionRef.current) return;
      void stopActiveSession();
      if (errorCode !== "closed") {
        setErrorMessage(
          errorCode
            ? t(`rdpErrors.${errorCode}`, { defaultValue: reason })
            : reason,
        );
      }
      setPhase("setup");
    },
    [stopActiveSession, t],
  );

  const handleVncCredentialsRequired = useCallback((submit: (password: string) => void) => {
    submitVncPassword.current = submit;
    setVncAuthPromptOpen(true);
  }, []);

  const handleSubmitVncPassword = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const password = new FormData(event.currentTarget).get("vncPassword");
      if (typeof password !== "string" || !submitVncPassword.current) return;
      const submit = submitVncPassword.current;
      submitVncPassword.current = null;
      setVncAuthPromptOpen(false);
      submit(password);
    },
    [],
  );

  const protocolBadgeLabel = useMemo(() => {
    if (session) {
      if (session.mode === "rdp") return "RDP";
      if (session.mode === "xvfb") return "Xvfb · VNC";
      return "VNC";
    }
    if (probe?.os === "windows") return probe.isWsl ? "Windows (WSL) · RDP" : "Windows · RDP";
    if (probe?.os === "linux") return "Linux · VNC / Xvfb";
    return null;
  }, [probe?.isWsl, probe?.os, session]);

  const effectiveVncPassword = session?.vncPassword ?? (vncManualPassword || undefined);
  const isLive = phase === "connecting" || phase === "connected";

  return (
    <div
      ref={rootRef}
      data-slot="remote-desktop-panel"
      tabIndex={-1}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background text-foreground"
    >
      {/* Top header bar */}
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3">
        <Monitor className="h-3.5 w-3.5 shrink-0 text-emerald-600/80 dark:text-emerald-400/80" />
        <span className="truncate text-xs font-medium">
          {desktopTitle || probe?.hostname || t("title")}
        </span>
        {protocolBadgeLabel && (
          <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-[10px] font-normal">
            {protocolBadgeLabel}
          </Badge>
        )}
        {isLive && (
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              phase === "connected"
                ? "bg-emerald-500"
                : "animate-pulse bg-amber-500"
            }`}
            title={phase === "connected" ? t("status.connected") : t("status.connecting")}
          />
        )}

        {session?.remoteDisplay && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={handleCopyDisplay}
                className="flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <span>DISPLAY={session.remoteDisplay}</span>
                {copiedDisplay ? (
                  <Check className="h-2.5 w-2.5 text-emerald-500" />
                ) : (
                  <Copy className="h-2.5 w-2.5" />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="text-xs">
              {t("linux.copyDisplayTooltip")}
            </TooltipContent>
          </Tooltip>
        )}

        <div className="ms-auto flex items-center gap-1">
          {isLive && (
            <>
              {session?.protocol === "rdp" && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-6 w-6"
                      disabled={openingNativeRdp || provisioning}
                      onClick={() => void handleOpenNativeRdp()}
                      aria-label={t("windows.openNativeRdp")}
                    >
                      {openingNativeRdp ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ExternalLink className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="text-xs">
                    {t("windows.openNativeRdp")}
                  </TooltipContent>
                </Tooltip>
              )}
              {session?.os === "linux" && session.remoteDisplay && (
                <>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        disabled={launchingApp !== null}
                        onClick={() => void handleLaunchDesktopApp("terminal")}
                        aria-label={t("actions.openTerminal")}
                      >
                        {launchingApp === "terminal" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <TerminalSquare className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="text-xs">
                      {t("actions.openTerminal")}
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        disabled={launchingApp !== null}
                        onClick={() => void handleLaunchDesktopApp("browser")}
                        aria-label={t("actions.openBrowser")}
                      >
                        {launchingApp === "browser" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Globe className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="text-xs">
                      {t("actions.openBrowser")}
                    </TooltipContent>
                  </Tooltip>

                  <Popover open={customAppOpen} onOpenChange={setCustomAppOpen}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <PopoverTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6"
                            disabled={launchingApp !== null}
                            aria-label={t("actions.runGuiCommand")}
                          >
                            <Play className="h-3.5 w-3.5" />
                          </Button>
                        </PopoverTrigger>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" className="text-xs">
                        {t("actions.runGuiCommand")}
                      </TooltipContent>
                    </Tooltip>
                    <PopoverContent side="bottom" align="end" className="w-72 p-3">
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (customAppCmd.trim()) {
                            void handleLaunchDesktopApp("custom", customAppCmd.trim());
                          }
                        }}
                        className="space-y-2"
                      >
                        <div className="text-xs font-medium">{t("linux.runGuiTitle")}</div>
                        <Input
                          value={customAppCmd}
                          onChange={(e) => setCustomAppCmd(e.target.value)}
                          placeholder="xterm / chromium http://localhost:3000"
                          className="h-8 font-mono text-xs"
                          autoFocus
                        />
                        <div className="flex justify-end">
                          <Button
                            type="submit"
                            size="sm"
                            disabled={!customAppCmd.trim() || launchingApp !== null}
                          >
                            {launchingApp === "custom" ? (
                              <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Play className="me-1.5 h-3.5 w-3.5" />
                            )}
                            {t("actions.launch")}
                          </Button>
                        </div>
                      </form>
                    </PopoverContent>
                  </Popover>
                </>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant={scaleViewport ? "secondary" : "ghost"}
                    size="icon"
                    className="h-6 w-6"
                    onClick={() => setScaleViewport((v) => !v)}
                    aria-label={t("actions.toggleScale")}
                  >
                    <Scaling className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="text-xs">
                  {scaleViewport ? t("actions.scaleFit") : t("actions.scaleActual")}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    onClick={handleSyncClipboard}
                    aria-label={t("actions.sendClipboard")}
                  >
                    <ClipboardPaste className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="text-xs">
                  {t("actions.sendClipboard")}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    onClick={() => canvasHandleRef.current?.sendCtrlAltDel()}
                    aria-label={t("actions.ctrlAltDel")}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="text-xs">
                  {t("actions.ctrlAltDel")}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    onClick={handleToggleFullscreen}
                    aria-label={t("actions.fullscreen")}
                  >
                    {isFullscreen ? (
                      <Minimize2 className="h-3.5 w-3.5" />
                    ) : (
                      <Maximize2 className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="text-xs">
                  {isFullscreen ? t("actions.exitFullscreen") : t("actions.fullscreen")}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 text-destructive/80 hover:text-destructive"
                    onClick={() => void handleDisconnect()}
                    aria-label={t("actions.disconnect")}
                  >
                    <Power className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="text-xs">
                  {t("actions.disconnect")}
                </TooltipContent>
              </Tooltip>
            </>
          )}

          {!isLive && profileId && phase !== "probing" && phase !== "starting" && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 text-muted-foreground hover:text-foreground"
                  disabled={provisioning || openingNativeRdp}
                  onClick={() => void runProbe(profileId)}
                  aria-label={t("actions.refresh")}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs">
                {t("actions.refresh")}
              </TooltipContent>
            </Tooltip>
          )}

          {headerControls}
        </div>
      </div>

      {/* Main content body */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {phase === "idle" && (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
            <Monitor className="h-8 w-8 opacity-30" />
            <p className="max-w-xs wrap-break-word">{t("noProfile")}</p>
          </div>
        )}

        {(phase === "probing" || phase === "starting") && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            <p className="text-xs text-muted-foreground">
              {phase === "probing" ? t("status.probing") : t("status.starting")}
            </p>
          </div>
        )}

        {phase === "probe-error" && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertCircle className="h-7 w-7 text-destructive/80" />
            <p className="max-w-sm wrap-break-word text-xs text-muted-foreground">
              {errorMessage || t("errors.ssh_failed")}
            </p>
            {profileId && (
              <Button size="sm" variant="outline" onClick={() => void runProbe(profileId)}>
                <RefreshCw className="me-1.5 h-3.5 w-3.5" />
                {t("actions.retry")}
              </Button>
            )}
          </div>
        )}

        {phase === "setup" && probe && (
          <div className="flex-1 overflow-y-auto p-4">
            <div className="mx-auto max-w-md space-y-4">
              {errorMessage && (
                <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="wrap-break-word">{errorMessage}</span>
                </div>
              )}

              {/* Windows RDP Setup */}
              {probe.os === "windows" && probe.windows && (
                <div className="space-y-4 rounded-xl border border-border/70 bg-card/50 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-medium">{t("windows.title")}</h3>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t("windows.subtitle", { port: probe.windows.rdpPort })}
                      </p>
                    </div>
                    <Badge variant={probe.windows.rdpEnabled && probe.windows.termServiceRunning ? "default" : "destructive"}>
                      {probe.windows.rdpEnabled && probe.windows.termServiceRunning
                        ? t("windows.rdpReady")
                        : t("windows.rdpDisabled")}
                    </Badge>
                  </div>

                  {!probe.windows.rdpEnabled || !probe.windows.termServiceRunning ? (
                    <div className="space-y-2.5 rounded-lg border border-border/60 bg-muted/30 p-3 text-xs">
                      <p className="text-muted-foreground">{t("windows.enableHint")}</p>
                      <pre className="overflow-x-auto rounded bg-background/80 p-2 font-mono text-[11px] text-foreground/90">
                        {WINDOWS_ENABLE_RDP_PS}
                      </pre>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => handleCopyText(WINDOWS_ENABLE_RDP_PS)}
                        >
                          <Copy className="me-1.5 h-3.5 w-3.5" />
                          {t("actions.copyCommand")}
                        </Button>
                        {profileId && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={provisioning || openingNativeRdp}
                            onClick={() => void runProbe(profileId)}
                          >
                            <RefreshCw className="me-1.5 h-3.5 w-3.5" />
                            {t("actions.recheck")}
                          </Button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <form onSubmit={(e) => void handleStartWindowsRdp(e)} className="space-y-3">
                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-muted-foreground">
                          {t("windows.username")}
                        </label>
                        <Input
                          value={rdpUsername}
                          onChange={(e) => setRdpUsername(e.target.value)}
                          placeholder="Administrator"
                          autoComplete="username"
                          className="h-8 text-xs"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-muted-foreground">
                          {t("windows.password")}
                        </label>
                        <Input
                          type="password"
                          value={rdpPassword}
                          onChange={(e) => setRdpPassword(e.target.value)}
                          placeholder={t("windows.passwordPlaceholder")}
                          autoComplete="current-password"
                          className="h-8 text-xs"
                        />
                      </div>

                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="space-y-1.5">
                          <label className="text-xs font-medium text-muted-foreground">
                            {t("windows.domainOptional")}
                          </label>
                          <Input
                            value={rdpDomain}
                            onChange={(e) => setRdpDomain(e.target.value)}
                            placeholder="WORKGROUP"
                            className="h-8 text-xs"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <label className="text-xs font-medium text-muted-foreground">
                            {t("resolution")}
                          </label>
                          <Select
                            value={resolution}
                            onValueChange={(v) => setResolution(v as ResolutionKey)}
                          >
                            <SelectTrigger className="h-8 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {Object.entries(RESOLUTIONS).map(([key, item]) => (
                                <SelectItem key={key} value={key} className="text-xs">
                                  {item.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>

                      <p className="text-[11px] text-muted-foreground">
                        {t("windows.securityNote")}
                      </p>

                      <div className="flex flex-col gap-2">
                        <Button type="submit" size="sm" className="w-full" disabled={provisioning || openingNativeRdp}>
                          <PlugZap className="me-1.5 h-3.5 w-3.5" />
                          {t("windows.connectButton")}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="w-full"
                          disabled={openingNativeRdp || provisioning}
                          onClick={() => void handleOpenNativeRdp()}
                        >
                          {openingNativeRdp ? (
                            <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <ExternalLink className="me-1.5 h-3.5 w-3.5" />
                          )}
                          {t("windows.openNativeRdpButton")}
                        </Button>
                      </div>

                      {nativeRdpTunnel && (
                        <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                          <span className="truncate font-mono">
                            SSH Tunnel: {nativeRdpTunnel.address}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-[11px]"
                            onClick={() => void stopActiveSession()}
                          >
                            {t("actions.disconnect")}
                          </Button>
                        </div>
                      )}
                    </form>
                  )}
                </div>
              )}

              {/* Linux VNC / Xvfb Setup (also shown as optional secondary option on WSL) */}
              {probe.linux && (probe.os === "linux" || probe.isWsl) && (
                <div className="space-y-3">
                  {/* Existing VNC option if discovered */}
                  {probe.linux.existingVncPorts.length > 0 && (
                    <div className="space-y-3 rounded-xl border border-border/70 bg-card/50 p-4">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <h3 className="text-sm font-medium">{t("linux.existingVncTitle")}</h3>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {t("linux.existingVncDesc")}
                          </p>
                        </div>
                        <Badge variant="default">VNC</Badge>
                      </div>

                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="space-y-1.5">
                          <label className="text-xs font-medium text-muted-foreground">
                            {t("linux.vncPort")}
                          </label>
                          <Select value={selectedVncPort} onValueChange={setSelectedVncPort}>
                            <SelectTrigger className="h-8 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {probe.linux.existingVncPorts.map((port) => (
                                <SelectItem key={port} value={String(port)} className="text-xs">
                                  {probe.linux?.vncDisplays[port]} (port {port})
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1.5">
                          <label className="text-xs font-medium text-muted-foreground">
                            {t("linux.vncPasswordOptional")}
                          </label>
                          <Input
                            type="password"
                            value={vncManualPassword}
                            onChange={(e) => setVncManualPassword(e.target.value)}
                            placeholder="••••••••"
                            className="h-8 text-xs"
                          />
                        </div>
                      </div>

                      <Button
                        type="button"
                        size="sm"
                        className="w-full"
                        disabled={provisioning || openingNativeRdp}
                        onClick={() => void handleStartLinux("existing-vnc")}
                      >
                        <PlugZap className="me-1.5 h-3.5 w-3.5" />
                        {t("linux.connectVncButton")}
                      </Button>
                    </div>
                  )}

                  {/* On-demand Xvfb + x11vnc card */}
                  <div className="space-y-3 rounded-xl border border-border/70 bg-card/50 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-medium">{t("linux.xvfbTitle")}</h3>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {t("linux.xvfbDesc")}
                        </p>
                      </div>
                      <Badge variant={probe.linux.hasXvfb && probe.linux.hasX11vnc && probe.linux.hasXauth ? "secondary" : "outline"}>
                        Xvfb
                      </Badge>
                    </div>

                    <div className="flex flex-wrap gap-1.5 text-[11px]">
                      <Badge variant={probe.linux.hasXvfb ? "secondary" : "destructive"} className="font-mono text-[10px]">
                        Xvfb: {probe.linux.hasXvfb ? "OK" : t("linux.missing")}
                      </Badge>
                      <Badge variant={probe.linux.hasX11vnc ? "secondary" : "destructive"} className="font-mono text-[10px]">
                        x11vnc: {probe.linux.hasX11vnc ? "OK" : t("linux.missing")}
                      </Badge>
                      <Badge variant={probe.linux.hasXauth ? "secondary" : "destructive"} className="font-mono text-[10px]">
                        xauth: {probe.linux.hasXauth ? "OK" : t("linux.missing")}
                      </Badge>
                      {probe.linux.windowManagers.length > 0 && (
                        <Badge variant="outline" className="font-mono text-[10px]">
                          WM: {probe.linux.windowManagers[0]}
                        </Badge>
                      )}
                    </div>

                    {probe.linux.hasXvfb && probe.linux.hasX11vnc && probe.linux.hasXauth ? (
                      <div className="space-y-3">
                        <div className="space-y-1.5">
                          <label className="text-xs font-medium text-muted-foreground">
                            {t("resolution")}
                          </label>
                          <Select
                            value={resolution}
                            onValueChange={(v) => setResolution(v as ResolutionKey)}
                          >
                            <SelectTrigger className="h-8 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {Object.entries(RESOLUTIONS).map(([key, item]) => (
                                <SelectItem key={key} value={key} className="text-xs">
                                  {item.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>

                        <Button
                          type="button"
                          size="sm"
                          variant={probe.linux.existingVncPorts.length > 0 ? "outline" : "default"}
                          className="w-full"
                          disabled={openingNativeRdp || provisioning}
                          onClick={() => void handleStartLinux("xvfb")}
                        >
                          <TerminalSquare className="me-1.5 h-3.5 w-3.5" />
                          {t("linux.launchXvfbButton")}
                        </Button>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <p className="text-xs text-muted-foreground">
                          {t("linux.missingDepsHint")}
                        </p>

                        <Button
                          type="button"
                          size="sm"
                          className="w-full"
                          disabled={provisioning || openingNativeRdp}
                          onClick={() => void handleProvisionLinux()}
                        >
                          {provisioning ? (
                            <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Download className="me-1.5 h-3.5 w-3.5" />
                          )}
                          {provisioning ? t("linux.installing") : t("linux.installButton")}
                        </Button>

                        {provisionLogs && (
                          <pre className="max-h-36 overflow-auto rounded-lg bg-muted/50 p-2.5 font-mono text-[10px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
                            {provisionLogs}
                          </pre>
                        )}

                        {manualInstallCmd && (
                          <div className="space-y-2 rounded-lg border border-border/60 bg-muted/30 p-2.5 text-xs">
                            <p className="text-[11px] text-muted-foreground">
                              {t("linux.manualInstallHint")}
                            </p>
                            <pre className="overflow-x-auto rounded bg-background/80 p-2 font-mono text-[11px]">
                              {manualInstallCmd}
                            </pre>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => handleCopyText(manualInstallCmd)}
                            >
                              <Copy className="me-1.5 h-3.5 w-3.5" />
                              {t("actions.copyCommand")}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Unsupported OS (e.g. Darwin / unknown) */}
              {probe.os !== "windows" && probe.os !== "linux" && (
                <div className="rounded-xl border border-border/70 bg-card/50 p-4 text-center text-xs text-muted-foreground">
                  <p className="wrap-break-word">{t("errors.unsupported_os")}</p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Active VNC canvas */}
        {isLive && session && session.protocol === "vnc" && (
          <div className="relative min-h-0 flex-1">
            <VncCanvas
              ref={canvasHandleRef}
              wsUrl={session.wsUrl}
              password={effectiveVncPassword}
              scaleViewport={scaleViewport}
              onConnected={handleCanvasConnected}
              onDisconnected={handleVncDisconnected}
              onCredentialsRequired={handleVncCredentialsRequired}
              onDesktopName={setDesktopTitle}
            />
            {phase === "connected" && session.mode === "xvfb" && showXvfbHint && (
              <div className="pointer-events-auto absolute inset-x-3 bottom-3 z-10 flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/90 px-3 py-2 text-xs shadow-md backdrop-blur-sm">
                <span className="truncate text-muted-foreground">
                  {t("linux.xvfbReadyHint", { display: session.remoteDisplay ?? ":99" })}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-6 px-2 text-[11px]"
                    disabled={launchingApp !== null}
                    onClick={() => void handleLaunchDesktopApp("terminal")}
                  >
                    <TerminalSquare className="me-1 h-3 w-3" />
                    {t("actions.openTerminal")}
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-6 w-6"
                    onClick={() => setShowXvfbHint(false)}
                    aria-label={t("actions.cancel")}
                  >
                    <X className="h-3 w-3" />
                  </Button>
                </div>
              </div>
            )}
            {vncAuthPromptOpen && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/80 backdrop-blur-sm">
                <form
                  onSubmit={handleSubmitVncPassword}
                  className="w-72 space-y-3 rounded-xl border border-border bg-card p-4 shadow-lg"
                >
                  <h4 className="text-xs font-medium">{t("linux.vncAuthTitle")}</h4>
                  <Input
                    type="password"
                    autoFocus
                    name="vncPassword"
                    required
                    placeholder={t("linux.vncPasswordPlaceholder")}
                    className="h-8 text-xs"
                  />
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void handleDisconnect()}
                    >
                      {t("actions.cancel")}
                    </Button>
                    <Button type="submit" size="sm">
                      {t("actions.connect")}
                    </Button>
                  </div>
                </form>
              </div>
            )}
          </div>
        )}

        {/* Active Windows IronRDP canvas */}
        {isLive && session && session.protocol === "rdp" && session.rdpDestination && submittedRdpCreds && (
          <div className="relative min-h-0 flex-1">
            <RdpCanvas
              ref={canvasHandleRef}
              wsUrl={session.wsUrl}
              proxyToken={session.proxyToken}
              destination={session.rdpDestination}
              credentials={submittedRdpCreds}
              width={session.width}
              height={session.height}
              scaleViewport={scaleViewport}
              onConnected={handleCanvasConnected}
              onDisconnected={handleRdpDisconnected}
            />
          </div>
        )}
      </div>
    </div>
  );
}
