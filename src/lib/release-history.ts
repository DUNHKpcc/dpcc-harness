export interface ReleaseHistoryEntry {
  version: string;
  date: string;
  changeKeys: readonly string[];
  releaseUrl: string;
}

export const INITIAL_RELEASE_HISTORY_LIMIT = 3;

const RELEASES_BASE_URL = "https://github.com/DUNHKpcc/dpcc-harness/releases/tag";

function release(version: string, date: string, changeKeys: readonly string[]): ReleaseHistoryEntry {
  return {
    version,
    date,
    changeKeys,
    releaseUrl: `${RELEASES_BASE_URL}/v${version}`,
  };
}

/** Bundled release history, newest first, so settings remain useful offline. */
export const RELEASE_HISTORY: readonly ReleaseHistoryEntry[] = [
  release("3.2.0", "2026-12-13", [
    "remoteDesktop",
    "remoteWslProvisioning",
    "remoteCardsAndContext",
    "remoteDesktopReliability",
  ]),
  release("3.1.0", "2026-12-10", [
    "pccRemote",
    "pccRemoteTelemetry",
    "questionNavigation",
    "messageDeletion",
    "modelAndSessionReliability",
  ]),
  release("3.0.3", "2026-10-03", [
    "attachmentTiles",
    "windowAlwaysOnTop",
    "piRetryRecovery",
    "sessionTitleCleanup",
    "piShellCompatibility",
  ]),
  release("3.0.2", "2026-09-14", [
    "windowsPiPackagedSmoke",
    "sessionReliability",
  ]),
  release("3.0.1", "2026-09-14", [
    "windowsPiAcpStartup",
    "sessionReliability",
  ]),
  release("3.0.0", "2026-09-13", [
    "piFirstRuntime",
    "workspaceTools",
    "fileWorkspace",
    "sessionReliability",
  ]),
  release("2.2.4", "2026-08-18", [
    "piConfiguration",
    "modelThinkingControls",
    "macExperience",
    "terminalReliability",
    "sessionRecovery",
    "runtimeUpdate",
  ]),
  release("2.2.3", "2026-08-13", [
    "balanceAlerts",
    "piReliability",
    "authorizationPolish",
    "pluginSafety",
    "runtimeUpdate",
  ]),
  release("2.2.2", "2026-08-01", [
    "pluginCenter",
    "safeSkillManagement",
    "dpccModelCatalog",
    "accountReliability",
  ]),
  release("2.2.1", "2026-07-28", [
    "terminalShellSelection",
    "windowsWindowLifecycle",
    "windowStatePersistence",
  ]),
  release("2.2.0", "2026-07-27", [
    "subscriptionUsage",
    "authorizationPolish",
    "releaseVerification",
  ]),
  release("2.1.8", "2026-07-27", [
    "packagedLogo",
    "welcomeReplay",
  ]),
  release("2.1.7", "2026-07-27", [
    "browserAuthorization",
    "sessionReliability",
    "upstreamCredentials",
    "crossPlatform",
    "performance",
    "runtimeUpdate",
  ]),
  release("2.1.6", "2026-07-23", [
    "windowsStore",
    "windowsTray",
    "nativeNotifications",
    "gatewayReliability",
    "agentCompletion",
    "supportChannels",
    "runtimeUpdate",
  ]),
  release("2.1.5", "2026-07-12", [
    "requestTracking",
    "sessionRecovery",
    "modelControls",
    "startupLayout",
    "settingsPolish",
  ]),
  release("2.1.4", "2026-07-11", ["modelSync", "upstreamSwitch", "sparkEffort", "runtimeUpdate"]),
  release("2.1.3", "2026-07-07", ["panelMenus", "interactionRegression"]),
];

export function normalizeReleaseVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

export function isCurrentRelease(releaseVersion: string, currentVersion: string): boolean {
  return normalizeReleaseVersion(releaseVersion) === normalizeReleaseVersion(currentVersion);
}

export function releaseTranslationKey(version: string): string {
  return `v${normalizeReleaseVersion(version).replaceAll(".", "_")}`;
}
