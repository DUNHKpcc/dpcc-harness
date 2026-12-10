import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  Activity,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  FolderOpen,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Rocket,
  Search,
  Server,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PccRemoteLogo } from "@/components/PccRemoteLogo";
import {
  PccRemoteProvisionDialog,
  type ProvisionTarget,
} from "@/components/settings/PccRemoteProvisionDialog";
import {
  PCC_REMOTE_DEFAULT_TIMEOUT_MS,
  toPccRemoteAgentId,
  type PccRemoteDoctorResult,
  type PccRemoteProfile,
  type PccRemoteProvisionResult,
  type PccRemoteSettings,
  type PccRemoteStatus,
  type SshConfigHostSuggestion,
} from "@/types";
import {
  PccRemoteHostSchema,
  PccRemoteProfileIdSchema,
  PccRemoteSshCommandSchema,
} from "@shared/contracts/pcc-remote-schema";
import {
  buildSshPreviewCommand,
  composeSshCustomFields,
  emptyCustomSshFields,
  parseSshCustomFields,
  validateCustomSshFields,
  type CustomSshHostFields,
} from "@/lib/pcc-remote-ssh-form";
import { reportError } from "@/lib/analytics/analytics";

interface PccRemoteConfigPanelProps {
  onAgentsChanged?: () => Promise<void>;
  /** Notify parent whenever PCC Remote status loads or saves so overview cards stay fresh. */
  onStatusChange?: (status: PccRemoteStatus) => void;
  /** Notify parent when entering/leaving the profile editor sub-view (prevents stacked headers). */
  onEditingChange?: (editing: boolean) => void;
  /** Optional profile ID to jump straight into editing (from My Agents edit action). */
  initialEditProfileId?: string | null;
  onInitialEditConsumed?: () => void;
  /** Render inline inside a parent scroll container without a nested ScrollArea. */
  embedded?: boolean;
  /** Increment to trigger a status/SSH-host reload from a parent header button. */
  refreshToken?: number;
}

type HostInputMode = "custom" | "alias";

interface ProfileFormState {
  id: string;
  name: string;
  enabled: boolean;
  hostMode: HostInputMode;
  host: string;
  sshCommand: string;
  custom: CustomSshHostFields;
  startupTimeoutMs: number;
}

interface ProfileFormErrors {
  id?: string;
  name?: string;
  host?: string;
  hostName?: string;
  port?: string;
  user?: string;
  identityFile?: string;
  proxyJump?: string;
  sshCommand?: string;
  general?: string;
}

const TIMEOUT_OPTIONS = [15_000, 30_000, 60_000, 120_000] as const;

function slugifyProfileId(raw: string, existingIds: Set<string>): string {
  const base = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 40) || "default";
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base.slice(0, 36)}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${base.slice(0, 32)}-${Date.now().toString(36).slice(-4)}`;
}

function emptyProfileForm(
  existingIds: Set<string>,
  options?: { presetHost?: string; mode?: HostInputMode; sshSuggestion?: SshConfigHostSuggestion },
): ProfileFormState {
  const host = options?.presetHost?.trim() ?? "";
  const mode: HostInputMode = options?.mode ?? (host ? "alias" : "custom");
  const isFirst = existingIds.size === 0;
  const id = slugifyProfileId(host || (isFirst ? "default" : "host"), existingIds);
  const name = host
    ? (isFirst ? "PCC Remote" : `PCC Remote · ${host}`)
    : (isFirst ? "PCC Remote" : `PCC Remote (${id})`);
  const custom: CustomSshHostFields = options?.sshSuggestion
    ? {
        hostName: options.sshSuggestion.hostName ?? options.sshSuggestion.alias,
        port: options.sshSuggestion.port ?? "22",
        user: options.sshSuggestion.user ?? "",
        identityFile: "",
        proxyJump: "",
        extraArgs: "",
      }
    : emptyCustomSshFields();

  return {
    id,
    name,
    enabled: true,
    hostMode: mode,
    host,
    sshCommand: "",
    custom,
    startupTimeoutMs: PCC_REMOTE_DEFAULT_TIMEOUT_MS,
  };
}

function profileToForm(
  profile: PccRemoteProfile,
  sshHosts: SshConfigHostSuggestion[],
): ProfileFormState {
  const matchedAlias = sshHosts.find((item) => item.alias === profile.host.trim());
  const useAliasMode = Boolean(matchedAlias && !profile.sshCommand.trim());
  const parsedCustom = parseSshCustomFields(profile.host, profile.sshCommand);
  return {
    id: profile.id,
    name: profile.name,
    enabled: profile.enabled,
    hostMode: useAliasMode ? "alias" : "custom",
    host: profile.host,
    sshCommand: profile.sshCommand,
    custom: matchedAlias && useAliasMode
      ? {
          hostName: matchedAlias.hostName ?? matchedAlias.alias,
          port: matchedAlias.port ?? "22",
          user: matchedAlias.user ?? "",
          identityFile: "",
          proxyJump: "",
          extraArgs: "",
        }
      : parsedCustom,
    startupTimeoutMs: profile.startupTimeoutMs,
  };
}

function resolveEffectiveHostAndSsh(form: ProfileFormState): {
  host: string;
  sshCommand: string;
} {
  if (form.hostMode === "custom") {
    return composeSshCustomFields(form.custom);
  }
  return {
    host: form.host.trim(),
    sshCommand: form.sshCommand.trim(),
  };
}

const DoctorResultCard = memo(function DoctorResultCard({
  result,
  onProvision,
}: {
  result: PccRemoteDoctorResult;
  onProvision?: (needsPasswordBootstrap: boolean) => void;
}) {
  const { t } = useTranslation("settings");
  const canAutoFixClaude =
    !result.ok &&
    (result.errorCode === "remote_claude_missing" || result.errorCode === "remote_claude_outdated");
  const canAutoFixPasswordSsh =
    !result.ok &&
    result.errorCode === "ssh_failed" &&
    /permission denied|password|authentication/i.test(result.output);

  return (
    <div
      className={`rounded-lg border px-3.5 py-2.5 text-xs ${
        result.ok
          ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          : "border-destructive/30 bg-destructive/10 text-destructive"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 font-medium">
          {result.ok ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <XCircle className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="truncate">
            {result.ok
              ? t("pccRemote.doctor.passed", {
                  host: result.host ?? "",
                  ms: result.durationMs,
                })
              : t(`pccRemote.doctor.errors.${result.errorCode ?? "unknown"}`)}
          </span>
        </div>
        {(canAutoFixClaude || canAutoFixPasswordSsh) && onProvision && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-6 shrink-0 gap-1 border-destructive/30 bg-background/80 px-2 text-[11px] text-foreground hover:bg-background"
            onClick={() => onProvision(canAutoFixPasswordSsh)}
          >
            {canAutoFixPasswordSsh ? (
              <KeyRound className="h-3 w-3" />
            ) : (
              <Rocket className="h-3 w-3" />
            )}
            {canAutoFixPasswordSsh
              ? t("pccRemote.provision.quickFixPasswordButton")
              : t("pccRemote.provision.quickFixButton")}
          </Button>
        )}
      </div>
      {(result.ccRemoteVersion || result.remoteClaudeVersion) && (
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] opacity-85">
          {result.ccRemoteVersion && (
            <span className="font-mono">cc-remote: {result.ccRemoteVersion}</span>
          )}
          {result.remoteClaudeVersion && (
            <span className="font-mono">remote claude: {result.remoteClaudeVersion}</span>
          )}
        </div>
      )}
      {result.output && !result.ok && (
        <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap wrap-break-word rounded bg-background/60 p-2 font-mono text-[11px] text-foreground/80">
          {result.output}
        </pre>
      )}
    </div>
  );
});

const SshHostPicker = memo(function SshHostPicker({
  hosts,
  selectedHost,
  configuredHosts,
  onSelect,
  title,
  maxListHeightClass = "max-h-56",
}: {
  hosts: SshConfigHostSuggestion[];
  selectedHost?: string;
  configuredHosts?: Set<string>;
  onSelect: (host: SshConfigHostSuggestion) => void;
  title: string;
  maxListHeightClass?: string;
}) {
  const { t } = useTranslation("settings");
  const [query, setQuery] = useState("");

  const trimmedQuery = query.trim().toLowerCase();
  const filteredHosts = useMemo(() => {
    if (!trimmedQuery) return hosts;
    return hosts.filter((item) => {
      const haystack = [item.alias, item.hostName, item.user, item.port]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(trimmedQuery);
    });
  }, [hosts, trimmedQuery]);

  if (hosts.length === 0) return null;

  return (
    <div className="min-w-0 space-y-2 text-start">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          {title}
        </span>
        <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/70">
          {trimmedQuery
            ? t("pccRemote.sshSearchCountFiltered", {
                shown: filteredHosts.length,
                total: hosts.length,
              })
            : t("pccRemote.sshSearchCount", { total: hosts.length })}
        </span>
      </div>

      {/* Search bar */}
      <div className="relative">
        <Search className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("pccRemote.sshSearchPlaceholder")}
          className="h-8 ps-8 pe-8 text-xs"
        />
        {query && (
          <button
            type="button"
            aria-label={t("pccRemote.sshSearchClear")}
            onClick={() => setQuery("")}
            className="absolute end-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground/60 transition-colors hover:text-foreground"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>

      {/* Scrollable full list — all hosts, single-line ellipsis */}
      <div
        className={`${maxListHeightClass} min-w-0 overflow-y-auto overscroll-contain rounded-lg border border-foreground/[0.06] bg-background/70 p-1`}
      >
        {filteredHosts.length === 0 ? (
          <p className="px-3 py-4 text-center text-xs text-muted-foreground/70">
            {t("pccRemote.sshSearchEmpty")}
          </p>
        ) : (
          <div className="space-y-0.5">
            {filteredHosts.map((item) => {
              const isSelected = selectedHost?.trim() === item.alias;
              const isAdded = configuredHosts?.has(item.alias) ?? false;
              const endpoint = [
                item.user ? `${item.user}@` : "",
                item.hostName ?? "",
                item.port ? `:${item.port}` : "",
              ].join("");
              const showEndpoint = Boolean(endpoint) && endpoint !== item.alias;
              const tooltip = showEndpoint ? `${item.alias} (${endpoint})` : item.alias;

              return (
                <button
                  key={item.alias}
                  type="button"
                  title={tooltip}
                  onClick={() => onSelect(item)}
                  className={`group flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-start transition-colors ${
                    isSelected
                      ? "bg-primary/10 text-foreground"
                      : "text-foreground/85 hover:bg-foreground/[0.04] hover:text-foreground"
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">
                      {item.alias}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {showEndpoint && (
                      <span className="hidden max-w-[180px] truncate font-mono text-[10.5px] text-muted-foreground/65 sm:inline">
                        {endpoint}
                      </span>
                    )}
                    {isAdded && (
                      <Badge variant="secondary" className="h-4 px-1.5 text-[9.5px]">
                        {t("pccRemote.sshHostAdded")}
                      </Badge>
                    )}
                    {isSelected ? (
                      <Check className="h-3.5 w-3.5 shrink-0 text-primary" />
                    ) : (
                      <Plus className="h-3.5 w-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-foreground" />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});

export const PccRemoteConfigPanel = memo(function PccRemoteConfigPanel({
  onAgentsChanged,
  onStatusChange,
  onEditingChange,
  initialEditProfileId,
  onInitialEditConsumed,
  embedded = false,
  refreshToken = 0,
}: PccRemoteConfigPanelProps) {
  const { t } = useTranslation("settings");
  const [status, setStatus] = useState<PccRemoteStatus | null>(null);
  const [sshHosts, setSshHosts] = useState<SshConfigHostSuggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Binary override state
  const [binaryOpen, setBinaryOpen] = useState(false);
  const [binaryDraft, setBinaryDraft] = useState("");
  const [savingBinary, setSavingBinary] = useState(false);

  // Profile editor state
  const [editingMode, setEditingMode] = useState<"create" | "edit" | null>(null);
  const [form, setForm] = useState<ProfileFormState | null>(null);
  const [idManuallyEdited, setIdManuallyEdited] = useState(false);
  const [errors, setErrors] = useState<ProfileFormErrors>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // Diagnostics & provisioning state
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [doctorByKey, setDoctorByKey] = useState<Record<string, PccRemoteDoctorResult>>({});
  const [provisionTarget, setProvisionTarget] = useState<ProvisionTarget | null>(null);

  const handleProvisionSucceeded = useCallback(
    (targetKey: string, res: PccRemoteProvisionResult) => {
      setDoctorByKey((prev) => ({
        ...prev,
        [targetKey]: {
          ok: true,
          host: res.host,
          binaryPath: status?.binary.resolvedPath ?? null,
          ccRemoteVersion: status?.binary.version ?? null,
          remoteClaudeVersion: res.remoteClaudeVersion,
          output: res.output,
          durationMs: res.durationMs,
        },
      }));
    },
    [status],
  );

  const loadStatus = useCallback(async () => {
    try {
      const [nextStatus, hosts] = await Promise.all([
        window.claude.pccRemote.getStatus(),
        window.claude.pccRemote.listSshHosts().catch(() => [] as SshConfigHostSuggestion[]),
      ]);
      setStatus(nextStatus);
      onStatusChange?.(nextStatus);
      setBinaryDraft(nextStatus.settings.binaryPath);
      setSshHosts(hosts);
    } catch (err) {
      reportError("PCC_REMOTE_LOAD_STATUS", err);
    } finally {
      setLoading(false);
    }
  }, [onStatusChange]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, refreshToken]);

  useEffect(() => {
    onEditingChange?.(editingMode !== null && form !== null);
  }, [editingMode, form, onEditingChange]);

  // Jump directly into a requested profile when opened from My Agents edit button
  useEffect(() => {
    if (!initialEditProfileId || !status) return;
    const match = status.settings.profiles.find((p) => p.id === initialEditProfileId);
    if (match) {
      setForm(profileToForm(match, sshHosts));
      setEditingMode("edit");
      setIdManuallyEdited(true);
      setAdvancedOpen(Boolean(match.sshCommand || match.startupTimeoutMs !== PCC_REMOTE_DEFAULT_TIMEOUT_MS));
      setErrors({});
    }
    onInitialEditConsumed?.();
  }, [initialEditProfileId, status, sshHosts, onInitialEditConsumed]);

  const persistSettings = useCallback(
    async (nextSettings: PccRemoteSettings): Promise<boolean> => {
      setSaving(true);
      try {
        const res = await window.claude.pccRemote.saveSettings(nextSettings);
        if (!res.ok) {
          toast.error(res.error);
          return false;
        }
        setStatus(res.status);
        onStatusChange?.(res.status);
        setBinaryDraft(res.status.settings.binaryPath);
        await onAgentsChanged?.();
        return true;
      } catch (err) {
        reportError("PCC_REMOTE_SAVE", err);
        toast.error(t("pccRemote.saveFailed"));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [onAgentsChanged, onStatusChange, t],
  );

  const handleSaveBinary = useCallback(async () => {
    if (!status) return;
    setSavingBinary(true);
    try {
      const ok = await persistSettings({
        ...status.settings,
        binaryPath: binaryDraft.trim(),
      });
      if (ok) toast.success(t("pccRemote.saved"));
    } finally {
      setSavingBinary(false);
    }
  }, [status, binaryDraft, persistSettings, t]);

  const handleBrowseBinary = useCallback(async () => {
    try {
      const res = await window.claude.pccRemote.pickBinary();
      if (!res.canceled && res.path) {
        setBinaryDraft(res.path);
      }
    } catch (err) {
      reportError("PCC_REMOTE_PICK_BINARY", err);
    }
  }, []);

  const handleStartCreate = useCallback(
    (options?: { presetHost?: string; mode?: HostInputMode; sshSuggestion?: SshConfigHostSuggestion }) => {
      const existingIds = new Set((status?.settings.profiles ?? []).map((p) => p.id));
      setForm(emptyProfileForm(existingIds, options));
      setEditingMode("create");
      setIdManuallyEdited(false);
      setAdvancedOpen(false);
      setErrors({});
    },
    [status],
  );

  const handleStartEdit = useCallback(
    (profile: PccRemoteProfile) => {
      setForm(profileToForm(profile, sshHosts));
      setEditingMode("edit");
      setIdManuallyEdited(true);
      setAdvancedOpen(Boolean(profile.sshCommand || profile.startupTimeoutMs !== PCC_REMOTE_DEFAULT_TIMEOUT_MS));
      setErrors({});
    },
    [sshHosts],
  );

  const handleToggleProfile = useCallback(
    async (profileId: string, enabled: boolean) => {
      if (!status) return;
      const nextProfiles = status.settings.profiles.map((p) =>
        p.id === profileId ? { ...p, enabled } : p,
      );
      await persistSettings({ ...status.settings, profiles: nextProfiles });
    },
    [status, persistSettings],
  );

  const handleDeleteProfile = useCallback(
    async (profileId: string) => {
      if (!status) return;
      const nextProfiles = status.settings.profiles.filter((p) => p.id !== profileId);
      const ok = await persistSettings({ ...status.settings, profiles: nextProfiles });
      if (ok) toast.success(t("pccRemote.deleted"));
    },
    [status, persistSettings, t],
  );

  const handleRunDoctor = useCallback(
    async (key: string, params: { host: string; sshCommand: string; startupTimeoutMs: number }) => {
      setTestingKey(key);
      try {
        const result = await window.claude.pccRemote.doctor({
          binaryPath: binaryDraft.trim(),
          host: params.host,
          sshCommand: params.sshCommand,
          startupTimeoutMs: params.startupTimeoutMs,
        });
        setDoctorByKey((prev) => ({ ...prev, [key]: result }));
      } catch (err) {
        reportError("PCC_REMOTE_DOCTOR", err);
      } finally {
        setTestingKey((current) => (current === key ? null : current));
      }
    },
    [binaryDraft],
  );

  const validateForm = useCallback(
    (candidate: ProfileFormState): ProfileFormErrors => {
      const next: ProfileFormErrors = {};
      const existingIds = new Set((status?.settings.profiles ?? []).map((p) => p.id));

      const idCheck = PccRemoteProfileIdSchema.safeParse(candidate.id);
      if (!idCheck.success) next.id = idCheck.error.issues[0]?.message;
      else if (editingMode === "create" && existingIds.has(idCheck.data)) {
        next.id = t("pccRemote.errors.duplicateId");
      }

      if (!candidate.name.trim()) {
        next.name = t("pccRemote.errors.nameRequired");
      }

      if (candidate.hostMode === "custom") {
        const customErrors = validateCustomSshFields(candidate.custom);
        if (customErrors.hostName === "required") next.hostName = t("pccRemote.errors.hostNameRequired");
        else if (customErrors.hostName === "invalid") next.hostName = t("pccRemote.errors.hostNameInvalid");
        if (customErrors.port === "invalid") next.port = t("pccRemote.errors.portInvalid");
        if (customErrors.user === "invalid") next.user = t("pccRemote.errors.userInvalid");
        if (customErrors.identityFile === "whitespace") next.identityFile = t("pccRemote.errors.noSpaces");
        if (customErrors.proxyJump === "whitespace") next.proxyJump = t("pccRemote.errors.noSpaces");
      }

      const effective = resolveEffectiveHostAndSsh(candidate);
      const hostCheck = PccRemoteHostSchema.safeParse(effective.host);
      if (!hostCheck.success) {
        if (candidate.hostMode === "custom") next.hostName ??= hostCheck.error.issues[0]?.message;
        else next.host = hostCheck.error.issues[0]?.message;
      }

      const sshCheck = PccRemoteSshCommandSchema.safeParse(effective.sshCommand);
      if (!sshCheck.success) next.sshCommand = sshCheck.error.issues[0]?.message;

      return next;
    },
    [status, editingMode, t],
  );

  const handleSaveForm = useCallback(async () => {
    if (!status || !form) return;
    const nextErrors = validateForm(form);
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }

    const effective = resolveEffectiveHostAndSsh(form);
    const normalized: PccRemoteProfile = {
      id: form.id.trim(),
      name: form.name.trim(),
      enabled: form.enabled,
      host: effective.host,
      sshCommand: effective.sshCommand,
      startupTimeoutMs: form.startupTimeoutMs,
    };

    const nextProfiles =
      editingMode === "edit"
        ? status.settings.profiles.map((p) => (p.id === normalized.id ? normalized : p))
        : [...status.settings.profiles, normalized];

    const ok = await persistSettings({
      ...status.settings,
      binaryPath: binaryDraft.trim(),
      profiles: nextProfiles,
    });
    if (ok) {
      toast.success(t("pccRemote.saved"));
      setEditingMode(null);
      setForm(null);
      setErrors({});
    }
  }, [status, form, editingMode, binaryDraft, validateForm, persistSettings, t]);

  if (loading || !status) {
    return (
      <div className={embedded ? "flex items-center py-4 text-xs text-muted-foreground" : "flex h-full items-center justify-center text-xs text-muted-foreground"}>
        <Loader2 className="me-2 h-4 w-4 animate-spin" />
        {t("pccRemote.loading")}
      </div>
    );
  }

  const provisionDialog = (
    <PccRemoteProvisionDialog
      open={provisionTarget !== null}
      onOpenChange={(open) => {
        if (!open) setProvisionTarget(null);
      }}
      target={provisionTarget}
      dpccAvailable={status.dpccProvisionAvailable}
      dpccBaseUrl={status.dpccProvisionBaseUrl}
      onSucceeded={handleProvisionSucceeded}
    />
  );

  // ── Profile Editor View ──
  if (editingMode && form) {
    const editorDoctor = doctorByKey["__editor__"];
    const existingIds = new Set(status.settings.profiles.map((p) => p.id));

    const openEditorProvision = (needsPasswordBootstrap = false) => {
      const effective = resolveEffectiveHostAndSsh(form);
      setProvisionTarget({
        key: "__editor__",
        label: form.name.trim() || effective.host || "PCC Remote",
        host: effective.host,
        sshCommand: effective.sshCommand,
        binaryPath: binaryDraft.trim(),
        startupTimeoutMs: form.startupTimeoutMs,
        needsPasswordBootstrap,
      });
    };

    const switchHostMode = (nextMode: HostInputMode) => {
      setForm((prev) => {
        if (!prev || prev.hostMode === nextMode) return prev;
        if (nextMode === "custom") {
          const matched = sshHosts.find((item) => item.alias === prev.host.trim());
          const parsed = parseSshCustomFields(prev.host, prev.sshCommand);
          return {
            ...prev,
            hostMode: "custom",
            custom: matched && !prev.sshCommand.trim()
              ? {
                  hostName: matched.hostName ?? matched.alias,
                  port: matched.port ?? "22",
                  user: matched.user ?? "",
                  identityFile: prev.custom.identityFile,
                  proxyJump: prev.custom.proxyJump,
                  extraArgs: prev.custom.extraArgs,
                }
              : parsed,
          };
        }
        const composed = composeSshCustomFields(prev.custom);
        return {
          ...prev,
          hostMode: "alias",
          host: composed.host || prev.host,
          sshCommand: composed.sshCommand,
        };
      });
      setErrors({});
    };

    const updateCustomField = <K extends keyof CustomSshHostFields>(
      key: K,
      value: CustomSshHostFields[K],
    ) => {
      setForm((prev) => {
        if (!prev) return prev;
        const nextCustom = { ...prev.custom, [key]: value };
        const nextId =
          key === "hostName" && editingMode === "create" && !idManuallyEdited
            ? slugifyProfileId(value.trim() || "default", existingIds)
            : prev.id;
        const nextName =
          key === "hostName" &&
          editingMode === "create" &&
          (prev.name === "PCC Remote" || prev.name.startsWith("PCC Remote"))
            ? value.trim()
              ? (existingIds.size === 0 ? "PCC Remote" : `PCC Remote · ${value.trim()}`)
              : prev.name
            : prev.name;
        return { ...prev, custom: nextCustom, id: nextId, name: nextName };
      });
      setErrors((prev) => ({ ...prev, [key]: undefined, host: undefined, sshCommand: undefined, id: undefined }));
    };

    const editorBody = (
      <div className={embedded ? "space-y-4 p-4" : "space-y-5 px-6 py-5"}>
        {editorDoctor && (
          <DoctorResultCard result={editorDoctor} onProvision={openEditorProvision} />
        )}

            {/* Mode Switcher: Custom Host Visual Form vs SSH Config Alias */}
            <div className="inline-flex rounded-lg border border-foreground/[0.08] bg-foreground/[0.025] p-0.5">
              <button
                type="button"
                onClick={() => switchHostMode("custom")}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  form.hostMode === "custom"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t("pccRemote.modeCustom")}
              </button>
              <button
                type="button"
                onClick={() => switchHostMode("alias")}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  form.hostMode === "alias"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t("pccRemote.modeSshConfig")}
              </button>
            </div>

            {form.hostMode === "custom" ? (
              <div className="space-y-4 rounded-lg border border-foreground/[0.06] bg-foreground/[0.015] p-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5 sm:col-span-2">
                    <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      {t("pccRemote.customForm.hostNameLabel")} <span className="text-destructive">*</span>
                    </label>
                    <Input
                      value={form.custom.hostName}
                      onChange={(e) => updateCustomField("hostName", e.target.value)}
                      placeholder={t("pccRemote.customForm.hostNamePlaceholder")}
                      className="font-mono text-xs"
                      aria-invalid={!!errors.hostName}
                    />
                    {errors.hostName && <p className="text-xs text-destructive">{errors.hostName}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      {t("pccRemote.customForm.portLabel")}
                    </label>
                    <Input
                      value={form.custom.port}
                      onChange={(e) => updateCustomField("port", e.target.value)}
                      placeholder="22"
                      inputMode="numeric"
                      className="font-mono text-xs"
                      aria-invalid={!!errors.port}
                    />
                    {errors.port && <p className="text-xs text-destructive">{errors.port}</p>}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      {t("pccRemote.customForm.userLabel")}
                    </label>
                    <Input
                      value={form.custom.user}
                      onChange={(e) => updateCustomField("user", e.target.value)}
                      placeholder={t("pccRemote.customForm.userPlaceholder")}
                      className="font-mono text-xs"
                      aria-invalid={!!errors.user}
                    />
                    {errors.user && <p className="text-xs text-destructive">{errors.user}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      {t("pccRemote.customForm.identityFileLabel")}
                    </label>
                    <Input
                      value={form.custom.identityFile}
                      onChange={(e) => updateCustomField("identityFile", e.target.value)}
                      placeholder="~/.ssh/id_ed25519"
                      className="font-mono text-xs"
                      aria-invalid={!!errors.identityFile}
                    />
                    {errors.identityFile && <p className="text-xs text-destructive">{errors.identityFile}</p>}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      {t("pccRemote.customForm.proxyJumpLabel")}
                    </label>
                    <Input
                      value={form.custom.proxyJump}
                      onChange={(e) => updateCustomField("proxyJump", e.target.value)}
                      placeholder={t("pccRemote.customForm.proxyJumpPlaceholder")}
                      className="font-mono text-xs"
                      aria-invalid={!!errors.proxyJump}
                    />
                    {errors.proxyJump && <p className="text-xs text-destructive">{errors.proxyJump}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      {t("pccRemote.customForm.extraArgsLabel")}
                    </label>
                    <Input
                      value={form.custom.extraArgs}
                      onChange={(e) => updateCustomField("extraArgs", e.target.value)}
                      placeholder="-o StrictHostKeyChecking=accept-new"
                      className="font-mono text-xs"
                      aria-invalid={!!errors.sshCommand}
                    />
                    {errors.sshCommand && <p className="text-xs text-destructive">{errors.sshCommand}</p>}
                  </div>
                </div>

                {/* Live SSH command preview */}
                <div className="space-y-1 pt-0.5">
                  <span className="text-[10.5px] font-medium text-muted-foreground/75">
                    {t("pccRemote.customForm.previewLabel")}
                  </span>
                  <p
                    className="truncate rounded-md bg-background/80 px-2.5 py-1.5 font-mono text-[11px] text-foreground/85 ring-1 ring-foreground/[0.06]"
                    title={buildSshPreviewCommand(form.custom)}
                  >
                    {buildSshPreviewCommand(form.custom)}
                  </p>
                </div>

                <p className="text-[11px] text-muted-foreground/70">
                  {t("pccRemote.hostHint")}
                </p>
              </div>
            ) : (
              /* SSH Config Alias Mode */
              <div className="space-y-1.5">
                <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t("pccRemote.hostLabel")}
                </label>
                <Input
                  value={form.host}
                  onChange={(e) => {
                    const nextHost = e.target.value;
                    setForm((prev) => {
                      if (!prev) return prev;
                      const nextId =
                        editingMode === "create" && !idManuallyEdited
                          ? slugifyProfileId(nextHost.trim() || "default", existingIds)
                          : prev.id;
                      return { ...prev, host: nextHost, id: nextId };
                    });
                    setErrors((prev) => ({ ...prev, host: undefined, id: undefined }));
                  }}
                  placeholder={t("pccRemote.hostPlaceholder")}
                  className="font-mono"
                  aria-invalid={!!errors.host}
                />
                {errors.host && <p className="text-xs text-destructive">{errors.host}</p>}
                <p className="text-[11px] text-muted-foreground/70">
                  {t("pccRemote.hostHint")}
                  {status.fallbackHost && (
                    <span className="ms-1 font-mono text-foreground/70">
                      ({t("pccRemote.fallbackHost", { host: status.fallbackHost })})
                    </span>
                  )}
                </p>

                {/* ~/.ssh/config full searchable picker */}
                {sshHosts.length > 0 && (
                  <div className="pt-2">
                    <SshHostPicker
                      hosts={sshHosts}
                      selectedHost={form.host}
                      configuredHosts={new Set(status.settings.profiles.map((p) => p.host.trim()).filter(Boolean))}
                      title={t("pccRemote.sshConfigSuggestions")}
                      maxListHeightClass="max-h-48"
                      onSelect={(item) => {
                        setForm((prev) => {
                          if (!prev) return prev;
                          const nextId =
                            editingMode === "create" && !idManuallyEdited
                              ? slugifyProfileId(item.alias, existingIds)
                              : prev.id;
                          const nextName =
                            editingMode === "create" &&
                            (prev.name === "PCC Remote" || prev.name.startsWith("PCC Remote"))
                              ? existingIds.size === 0
                                ? "PCC Remote"
                                : `PCC Remote · ${item.alias}`
                              : prev.name;
                          return { ...prev, host: item.alias, id: nextId, name: nextName };
                        });
                        setErrors((prev) => ({ ...prev, host: undefined, id: undefined }));
                      }}
                    />
                  </div>
                )}
              </div>
            )}

            {/* Display Name */}
            <div className="space-y-1.5">
              <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t("pccRemote.nameLabel")} <span className="text-destructive">*</span>
              </label>
              <Input
                value={form.name}
                onChange={(e) => {
                  setForm((prev) => (prev ? { ...prev, name: e.target.value } : prev));
                  setErrors((prev) => ({ ...prev, name: undefined }));
                }}
                placeholder="PCC Remote"
                aria-invalid={!!errors.name}
              />
              {errors.name && <p className="text-xs text-destructive">{errors.name}</p>}
            </div>

            {/* Profile ID */}
            <div className="space-y-1.5">
              <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t("pccRemote.profileIdLabel")} <span className="text-destructive">*</span>
              </label>
              <Input
                value={form.id}
                disabled={editingMode === "edit"}
                onChange={(e) => {
                  setIdManuallyEdited(true);
                  setForm((prev) => (prev ? { ...prev, id: e.target.value } : prev));
                  setErrors((prev) => ({ ...prev, id: undefined }));
                }}
                placeholder="devbox"
                className={`font-mono ${editingMode === "edit" ? "opacity-60" : ""}`}
                aria-invalid={!!errors.id}
              />
              {errors.id && <p className="text-xs text-destructive">{errors.id}</p>}
              <p className="font-mono text-[11px] text-muted-foreground/60">
                Agent ID: {toPccRemoteAgentId(form.id.trim() || "...")}
              </p>
            </div>

            {/* Enable Switch */}
            <div className="flex items-center justify-between rounded-lg border border-foreground/[0.06] px-3.5 py-2.5">
              <div>
                <p className="text-xs font-medium text-foreground">{t("pccRemote.enableProfile")}</p>
                <p className="text-[11px] text-muted-foreground/70">{t("pccRemote.enableProfileHint")}</p>
              </div>
              <Switch
                checked={form.enabled}
                onCheckedChange={(checked) =>
                  setForm((prev) => (prev ? { ...prev, enabled: checked } : prev))
                }
              />
            </div>

            {/* Advanced Collapsible */}
            <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex w-full items-center justify-between rounded-md py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  <span>{t("pccRemote.advanced")}</span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition-transform ${advancedOpen ? "rotate-180" : ""}`}
                  />
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-4 pt-3">
                {form.hostMode === "alias" && (
                  <div className="space-y-1.5">
                    <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      {t("pccRemote.sshCommandLabel")}
                    </label>
                    <Input
                      value={form.sshCommand}
                      onChange={(e) => {
                        setForm((prev) => (prev ? { ...prev, sshCommand: e.target.value } : prev));
                        setErrors((prev) => ({ ...prev, sshCommand: undefined }));
                      }}
                      placeholder="ssh -p 2222 -i ~/.ssh/id_ed25519"
                      className="font-mono"
                      aria-invalid={!!errors.sshCommand}
                    />
                    {errors.sshCommand && (
                      <p className="text-xs text-destructive">{errors.sshCommand}</p>
                    )}
                    <p className="text-[11px] text-muted-foreground/70">
                      {t("pccRemote.sshCommandHint")}
                    </p>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    {t("pccRemote.timeoutLabel")}
                  </label>
                  <Select
                    value={String(form.startupTimeoutMs)}
                    onValueChange={(value) =>
                      setForm((prev) =>
                        prev ? { ...prev, startupTimeoutMs: Number(value) } : prev,
                      )
                    }
                  >
                    <SelectTrigger className="w-44 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TIMEOUT_OPTIONS.map((ms) => (
                        <SelectItem key={ms} value={String(ms)}>
                          {t("pccRemote.timeoutSeconds", { seconds: ms / 1000 })}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-[11px] text-muted-foreground/70">
                    {t("pccRemote.timeoutHint")}
                  </p>
                </div>
              </CollapsibleContent>
            </Collapsible>
      </div>
    );

    const editorHeader = (
      <div className={`border-b border-foreground/[0.06] ${embedded ? "px-4 py-3" : "px-6 pt-4 pb-4"}`}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ms-2 h-7 gap-1.5 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={() => {
              setEditingMode(null);
              setForm(null);
            }}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>PCC Remote</span>
          </Button>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5 text-xs"
              onClick={() => openEditorProvision(false)}
            >
              <Rocket className="h-3 w-3" />
              {t("pccRemote.provision.button")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5 text-xs"
              disabled={testingKey === "__editor__"}
              onClick={() => {
                const effective = resolveEffectiveHostAndSsh(form);
                void handleRunDoctor("__editor__", {
                  host: effective.host,
                  sshCommand: effective.sshCommand,
                  startupTimeoutMs: form.startupTimeoutMs,
                });
              }}
            >
              {testingKey === "__editor__" ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Activity className="h-3 w-3" />
              )}
              {t("pccRemote.testConnection")}
            </Button>
          </div>
        </div>
        <div className="flex items-center gap-2.5">
          <PccRemoteLogo size={18} />
          <h3 className="text-sm font-semibold text-foreground">
            {editingMode === "edit"
              ? t("pccRemote.editProfile")
              : t("pccRemote.addProfile")}
          </h3>
        </div>
      </div>
    );

    const editorFooter = (
      <div className={`flex items-center justify-between border-t border-foreground/[0.06] ${embedded ? "px-4 py-3" : "px-6 py-3"}`}>
        <p className="text-[11px] text-muted-foreground/60">
          {t("pccRemote.applyNewSessionsHint")}
        </p>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => {
              setEditingMode(null);
              setForm(null);
            }}
          >
            {t("agents.cancel")}
          </Button>
          <Button size="sm" disabled={saving} onClick={() => void handleSaveForm()}>
            {saving ? t("agents.saving") : t("pccRemote.saveProfile")}
          </Button>
        </div>
      </div>
    );

    if (embedded) {
      return (
        <>
          <div className="my-2 overflow-hidden rounded-lg border border-foreground/[0.08] bg-foreground/[0.015]">
            {editorHeader}
            {editorBody}
            {editorFooter}
          </div>
          {provisionDialog}
        </>
      );
    }

    return (
      <>
        <div className="flex h-full flex-col">
          {editorHeader}
          <ScrollArea className="min-h-0 flex-1">
            {editorBody}
          </ScrollArea>
          {editorFooter}
        </div>
        {provisionDialog}
      </>
    );
  }

  // ── Main Multi-Profile Overview ──
  const binaryBadgeLabel = status.binary.available
    ? t(`pccRemote.binarySource.${status.binary.source}`)
    : t("pccRemote.binarySource.missing");

  const configuredHostSet = new Set(
    status.settings.profiles.map((p) => p.host.trim()).filter(Boolean),
  );

  const overviewContent = (
    <div className={embedded ? "min-w-0 space-y-4 py-2" : "min-w-0 space-y-5 px-6 py-4"}>
        {/* Compact Collapsible Runtime Bar */}
        <Collapsible open={binaryOpen} onOpenChange={setBinaryOpen}>
          <div className="min-w-0 overflow-hidden rounded-lg border border-foreground/[0.06] bg-foreground/[0.015]">
            <div className="flex min-w-0 items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    status.binary.available ? "bg-emerald-500" : "bg-destructive"
                  }`}
                />
                <span className="shrink-0 text-xs font-medium text-foreground">
                  {t("pccRemote.runtimeBarLabel")}
                </span>
                <code className="hidden text-xs text-muted-foreground sm:inline">cc-remote</code>
                <Badge
                  variant={status.binary.available ? "secondary" : "destructive"}
                  className="text-[10px]"
                >
                  {binaryBadgeLabel}
                  {status.binary.version ? ` · ${status.binary.version.split(" ")[0]}` : ""}
                </Badge>
              </div>
              <CollapsibleTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  <span>{t("pccRemote.runtimeDetailsToggle")}</span>
                  <ChevronDown
                    className={`h-3 w-3 transition-transform ${binaryOpen ? "rotate-180" : ""}`}
                  />
                </Button>
              </CollapsibleTrigger>
            </div>
            <CollapsibleContent className="space-y-3 border-t border-foreground/[0.06] px-3.5 py-3">
              <p className="text-xs text-muted-foreground">
                {t("pccRemote.overviewDesc")}
              </p>
              {status.binary.resolvedPath && (
                <div className="space-y-1">
                  <p className="text-[11px] font-medium text-muted-foreground/80">
                    {t("pccRemote.currentBinaryPath")}
                  </p>
                  <p
                    className="truncate rounded bg-foreground/[0.03] px-2.5 py-1.5 font-mono text-[11px] text-foreground/80"
                    title={status.binary.resolvedPath}
                  >
                    {status.binary.resolvedPath}
                  </p>
                </div>
              )}
              <div className="space-y-1.5">
                <p className="text-[11px] font-medium text-muted-foreground/80">
                  {t("pccRemote.binaryOverrideToggle")}
                </p>
                <div className="flex items-center gap-2">
                  <Input
                    value={binaryDraft}
                    onChange={(e) => setBinaryDraft(e.target.value)}
                    placeholder={t("pccRemote.binaryPlaceholder")}
                    className="h-8 flex-1 font-mono text-xs"
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 shrink-0 gap-1 text-xs"
                    onClick={() => void handleBrowseBinary()}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    {t("pccRemote.browse")}
                  </Button>
                  <Button
                    size="sm"
                    className="h-8 shrink-0 text-xs"
                    disabled={savingBinary || binaryDraft.trim() === status.settings.binaryPath}
                    onClick={() => void handleSaveBinary()}
                  >
                    {savingBinary ? t("agents.saving") : t("agents.saveChanges")}
                  </Button>
                </div>
                <p className="text-[11px] text-muted-foreground/70">
                  {t("pccRemote.binaryOverrideHint")}
                </p>
              </div>
            </CollapsibleContent>
          </div>
        </Collapsible>

        {/* Remote Host Profiles List */}
        <div className="min-w-0 space-y-2.5">
          <div className="flex items-center justify-between gap-3">
            <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("pccRemote.profilesHeading")} ({status.settings.profiles.length})
            </h4>
            <Button
              size="sm"
              className="h-7 shrink-0 gap-1.5 px-2.5 text-xs"
              onClick={() => handleStartCreate({ mode: "custom" })}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("pccRemote.addCustomProfile")}
            </Button>
          </div>

          {status.settings.profiles.length === 0 ? (
            <div className="rounded-lg border border-dashed border-foreground/[0.1] px-5 py-6 text-center">
              <div className="mx-auto mb-2.5 flex h-9 w-9 items-center justify-center rounded-full bg-muted/40">
                <PccRemoteLogo size={20} />
              </div>
              <p className="text-sm font-medium text-foreground">{t("pccRemote.emptyTitle")}</p>
              <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
                {t("pccRemote.emptyHint")}
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {status.settings.profiles.map((profile) => {
                const cardDoctor = doctorByKey[profile.id];
                const isTesting = testingKey === profile.id;
                return (
                  <div
                    key={profile.id}
                    className="space-y-2.5 rounded-lg border border-foreground/[0.06] px-4 py-3 transition-colors hover:border-foreground/[0.12]"
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted/40">
                        <PccRemoteLogo size={20} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {profile.name}
                          </span>
                          <Badge variant="outline" className="max-w-full truncate font-mono text-[10px]">
                            {profile.host || status.fallbackHost || t("pccRemote.noHostBadge")}
                          </Badge>
                          <span className="font-mono text-[10px] text-muted-foreground/60">
                            {toPccRemoteAgentId(profile.id)}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground/70">
                          <span>
                            {t("pccRemote.timeoutBadge", {
                              seconds: Math.round(profile.startupTimeoutMs / 1000),
                            })}
                          </span>
                          {profile.sshCommand && (
                            <span className="truncate font-mono">{profile.sshCommand}</span>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 gap-1 px-2 text-xs"
                          onClick={() =>
                            setProvisionTarget({
                              key: profile.id,
                              label: profile.name,
                              host: profile.host,
                              sshCommand: profile.sshCommand,
                              binaryPath: binaryDraft.trim(),
                              startupTimeoutMs: profile.startupTimeoutMs,
                            })
                          }
                        >
                          <Rocket className="h-3 w-3" />
                          {t("pccRemote.provision.shortButton")}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 gap-1 px-2 text-xs"
                          disabled={isTesting}
                          onClick={() =>
                            void handleRunDoctor(profile.id, {
                              host: profile.host,
                              sshCommand: profile.sshCommand,
                              startupTimeoutMs: profile.startupTimeoutMs,
                            })
                          }
                        >
                          {isTesting ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Activity className="h-3 w-3" />
                          )}
                          {t("pccRemote.testShort")}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => handleStartEdit(profile)}
                          aria-label={t("agents.edit")}
                        >
                          <Pencil className="h-3 w-3" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          className="text-destructive hover:text-destructive"
                          disabled={saving}
                          onClick={() => void handleDeleteProfile(profile.id)}
                          aria-label={t("agents.delete")}
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                        <Switch
                          checked={profile.enabled}
                          disabled={saving}
                          onCheckedChange={(checked) => void handleToggleProfile(profile.id, checked)}
                        />
                      </div>
                    </div>
                    {cardDoctor && (
                      <DoctorResultCard
                        result={cardDoctor}
                        onProvision={(needsPasswordBootstrap) =>
                          setProvisionTarget({
                            key: profile.id,
                            label: profile.name,
                            host: profile.host,
                            sshCommand: profile.sshCommand,
                            binaryPath: binaryDraft.trim(),
                            startupTimeoutMs: profile.startupTimeoutMs,
                            needsPasswordBootstrap,
                          })
                        }
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Full searchable ~/.ssh/config directory (always accessible, zero truncation) */}
        {sshHosts.length > 0 && (
          <div className="min-w-0 rounded-lg border border-foreground/[0.06] bg-foreground/[0.015] p-3.5">
            <SshHostPicker
              hosts={sshHosts}
              configuredHosts={configuredHostSet}
              title={t("pccRemote.quickAddFromSsh")}
              maxListHeightClass="max-h-60"
              onSelect={(item) =>
                handleStartCreate({
                  presetHost: item.alias,
                  mode: "alias",
                  sshSuggestion: item,
                })
              }
            />
          </div>
        )}
      </div>
    );

  if (embedded) {
    return (
      <>
        {overviewContent}
        {provisionDialog}
      </>
    );
  }

  return (
    <>
      <ScrollArea className="h-full">
        {overviewContent}
      </ScrollArea>
      {provisionDialog}
    </>
  );
});
