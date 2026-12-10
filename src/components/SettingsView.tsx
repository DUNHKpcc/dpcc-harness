import { memo, useState, useCallback, useEffect, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  SlidersHorizontal,
  Bell,
  Info,
  Wrench,
  Palette,
  Sparkles,
  Users,
  ArrowLeft,
  Smartphone,
  Contact,
  Cpu,
  FileSliders,
} from "lucide-react";
import { PccAgentLogo } from "@/components/PccAgentLogo";
import { WeChatSettings } from "@/components/settings/WeChatSettings";
import { AppearanceSettings } from "@/components/settings/AppearanceSettings";
import { GeneralSettings } from "@/components/settings/GeneralSettings";
import { AccountSettings } from "@/components/settings/AccountSettings";
import { NotificationsSettings } from "@/components/settings/NotificationsSettings";
import { McpSettings } from "@/components/settings/McpSettings";
import { AdvancedSettings } from "@/components/settings/AdvancedSettings";
import { EngineSettings } from "@/components/settings/EngineSettings";
import { PlaceholderSection } from "@/components/settings/PlaceholderSection";
import { AboutSettings } from "@/components/settings/AboutSettings";
import { CurrentConfigSettings } from "@/components/settings/CurrentConfigSettings";
import { ContactSettings } from "@/components/settings/ContactSettings";
import { setAppSettingsChecked } from "@/lib/app-settings-ipc";
import { isMac } from "@/lib/utils";
import type { AppSettings } from "@/types";

// ── Section definitions ──

export type SettingsSection = "general" | "account" | "appearance" | "notifications" |
  "mcp" | "engines" | "wechat" | "current-config" | "skills" |
  "custom-agents" | "advanced" | "contact" | "about";

interface NavItem {
  id: SettingsSection;
  /** i18n key under the "settings" namespace, resolved at render time */
  labelKey: string;
  icon?: ComponentType<{ className?: string }>;
  /** Renders a subtle "soon" indicator next to the label */
  comingSoon?: boolean;
}

const NAV_ITEMS: NavItem[] = [
  { id: "account", labelKey: "nav.account" },
  { id: "general", labelKey: "nav.general", icon: SlidersHorizontal },
  { id: "appearance", labelKey: "nav.appearance", icon: Palette },
  { id: "notifications", labelKey: "nav.notifications", icon: Bell },
  { id: "engines", labelKey: "nav.engines", icon: Cpu },
  { id: "wechat", labelKey: "nav.wechat", icon: Smartphone },
  { id: "current-config", labelKey: "nav.currentConfig", icon: FileSliders },
  { id: "custom-agents", labelKey: "nav.customAgents", icon: Users, comingSoon: true },
  { id: "advanced", labelKey: "nav.advanced", icon: Wrench },
  { id: "contact", labelKey: "nav.contact", icon: Contact },
  { id: "about", labelKey: "nav.about", icon: Info },
];

// ── Props ──

interface SettingsViewProps {
  onClose: () => void;
  glassSupported: boolean;
  macLiquidGlassSupported: boolean;
  /** Resets the welcome wizard so it shows again. */
  onReplayWelcome: () => void;
  /** Open directly to a specific section. */
  initialSection?: SettingsSection;
  /** Refresh live ACP agent list after built-in runtime profile changes (e.g. PCC Remote). */
  onAgentsChanged?: () => Promise<void>;
  /** Optional SDK sub-panel to open directly (e.g. "pcc-remote"). */
  initialEngineDetail?: "pi" | "pcc-remote" | null;
  onInitialEngineDetailConsumed?: () => void;
  /** Optional PCC Remote profile ID to edit immediately upon opening SDK settings. */
  initialPccRemoteProfileId?: string | null;
  onInitialPccRemoteProfileConsumed?: () => void;
}

// ── Component ──

export const SettingsView = memo(function SettingsView({
  onClose,
  glassSupported,
  macLiquidGlassSupported,
  onReplayWelcome,
  initialSection,
  onAgentsChanged,
  initialEngineDetail,
  onInitialEngineDetailConsumed,
  initialPccRemoteProfileId,
  onInitialPccRemoteProfileConsumed,
}: SettingsViewProps) {
  const { t } = useTranslation("settings");
  const [activeSection, setActiveSection] = useState<SettingsSection>(initialSection ?? "account");
  const [pendingEngineDetail, setPendingEngineDetail] = useState<"pi" | "pcc-remote" | null>(
    initialEngineDetail ?? null,
  );
  const settingsNavTopPaddingClass = isMac ? "pt-[3.25rem]" : "pt-2";
  const settingsContentTopPaddingClass = isMac ? "pt-[3.25rem]" : "pt-2";

  // ── Main-process app settings (loaded once, updated optimistically) ──
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);

  useEffect(() => {
    window.claude.settings.get().then((s: AppSettings | null) => {
      if (s) setAppSettings(s);
    });
  }, []);

  const updateAppSettings = useCallback(async (patch: Partial<AppSettings>) => {
    const previousSettings = appSettings;
    setAppSettings((prev) => (prev ? { ...prev, ...patch } : null));
    try {
      await setAppSettingsChecked(patch);
    } catch (error) {
      try {
        setAppSettings((await window.claude.settings.get()) ?? previousSettings);
      } catch {
        setAppSettings(previousSettings);
      }
      toast.error(t("saveFailed"));
      throw error;
    }
  }, [appSettings, t]);

  // Escape key closes settings
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const renderSection = useCallback(() => {
    switch (activeSection) {
      case "general":
        return (
          <GeneralSettings
            appSettings={appSettings}
            onUpdateAppSettings={updateAppSettings}
          />
        );
      case "account":
        return <AccountSettings />;
      case "appearance":
        return (
          <AppearanceSettings
            glassSupported={glassSupported}
            macLiquidGlassSupported={macLiquidGlassSupported}
          />
        );
      case "notifications":
        return (
          <NotificationsSettings
            appSettings={appSettings}
            onUpdateAppSettings={updateAppSettings}
          />
        );
      case "mcp":
        return <McpSettings />;
      case "wechat":
        return <WeChatSettings />;
      case "engines":
        return (
          <EngineSettings
            appSettings={appSettings}
            onUpdateAppSettings={updateAppSettings}
            onAgentsChanged={onAgentsChanged}
            initialDetail={pendingEngineDetail}
            onInitialDetailConsumed={() => {
              setPendingEngineDetail(null);
              onInitialEngineDetailConsumed?.();
            }}
            initialPccRemoteProfileId={initialPccRemoteProfileId}
            onInitialPccRemoteProfileConsumed={onInitialPccRemoteProfileConsumed}
          />
        );
      case "current-config":
        return (
          <CurrentConfigSettings
            onNavigateToEngines={(detail) => {
              setPendingEngineDetail(detail ?? null);
              setActiveSection("engines");
            }}
          />
        );
      case "advanced":
        return (
          <AdvancedSettings
            appSettings={appSettings}
            onUpdateAppSettings={updateAppSettings}
            onReplayWelcome={onReplayWelcome}
          />
        );
      case "skills":
        return (
          <PlaceholderSection
            title={t("placeholder.skills.title")}
            description={t("placeholder.skills.description")}
            icon={Sparkles}
            comingSoon
          />
        );
      case "custom-agents":
        return (
          <PlaceholderSection
            title={t("placeholder.customAgents.title")}
            description={t("placeholder.customAgents.description")}
            icon={Users}
            comingSoon
          />
        );
      case "contact":
        return <ContactSettings />;
      case "about":
        return <AboutSettings />;
      default:
        return null;
    }
  }, [
    activeSection,
    appSettings,
    updateAppSettings,
    glassSupported,
    macLiquidGlassSupported,
    onReplayWelcome,
    onAgentsChanged,
    pendingEngineDetail,
    onInitialEngineDetailConsumed,
    initialPccRemoteProfileId,
    onInitialPccRemoteProfileConsumed,
    t,
  ]);

  return (
    <div className="flex h-full w-full flex-1 flex-col overflow-hidden rounded-none bg-background">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Settings nav sidebar */}
        <div className="flex w-44 shrink-0 flex-col border-e border-foreground/[0.06]">
          {/* Nav items */}
          <nav className={`drag-region flex flex-1 flex-col min-h-0 gap-0.5 overflow-y-auto px-1.5 pb-2 ${settingsNavTopPaddingClass}`}>
            <button
              aria-label={t("nav.backHome")}
              onClick={onClose}
              className="no-drag mb-1 flex w-full items-center justify-start gap-2 rounded-md px-2 py-1.5 text-[13px] font-medium text-start text-muted-foreground transition-colors hover:bg-foreground/[0.03] hover:text-foreground"
            >
              <ArrowLeft className="h-4 w-4 shrink-0" />
              <span className="flex-1">{t("nav.backHome")}</span>
            </button>
            {NAV_ITEMS.map((item) => {
              const isActive = activeSection === item.id;
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  data-settings-section={item.id}
                  onClick={() => setActiveSection(item.id)}
                  aria-current={isActive ? "page" : undefined}
                  className={`no-drag flex w-full items-center justify-start gap-2 rounded-md px-2 py-1.5 text-[13px] text-start transition-colors ${isActive
                      ? "bg-foreground/[0.06] font-medium text-foreground"
                      : "text-muted-foreground hover:bg-foreground/[0.03] hover:text-foreground"
                    }`}
                >
                  {Icon ? (
                    <Icon className="h-4 w-4 shrink-0" />
                  ) : (
                    <PccAgentLogo className="h-4 w-4 rounded-[3px]" />
                  )}
                  <span className="flex-1">{t(item.labelKey)}</span>
                  {item.comingSoon && (
                    <span className="rounded bg-foreground/[0.06] px-1.5 py-px text-[10px] font-medium text-muted-foreground/70">
                      {t("nav.comingSoon")}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Content area — centered container with max width */}
        <div className={`drag-region flex min-w-0 flex-1 justify-center overflow-hidden ${settingsContentTopPaddingClass}`}>
          <div className="no-drag flex min-h-0 w-full max-w-3xl flex-1 flex-col">
            {renderSection()}
          </div>
        </div>
      </div>
    </div>
  );
});
