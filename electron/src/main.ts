import { execSync } from "child_process";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  session,
  systemPreferences,
  Tray,
  webContents,
} from "electron";
import { existsSync, writeFileSync } from "node:fs";
import path from "path";
import http from "http";

// Packaged .app bundles launched from Finder get a minimal PATH (/usr/bin:/bin).
// Inherit the user's shell PATH so child processes (SDK's `node`, git, etc.) resolve.
if (process.platform !== "win32") {
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const shellPath = execSync(`${shell} -ilc 'echo -n "$PATH"'`, {
      encoding: "utf8",
      timeout: 5000,
    });
    if (shellPath) process.env.PATH = shellPath;
  } catch {
    // Fall through — keep whatever PATH we already have
  }
}
import { log, closeLogStream } from "./lib/logger";
import { reportError } from "./lib/error-utils";
import { migrateFromOpenAcpUi } from "./lib/migration";
import { glassEnabled, applyGlass, setGlassTint } from "./lib/glass";
import { getAppSettings, setAppSettings } from "./lib/app-settings";
import { initAutoUpdater, getIsInstallingUpdate } from "./lib/updater";
import { initPreReleaseCheck } from "./lib/prerelease-check";
import { safeSend } from "./lib/safe-send";
import { reclaimMacDockFocus } from "./lib/macos-dock-focus";
import { killProcessTree } from "./lib/process-tree";
import { openExternalUrl } from "./lib/open-external";
import { formatTraySessionLabel } from "./lib/tray-menu";
import { buildMacMenuBarTemplate, buildMacTrayTemplateBitmap } from "./lib/mac-menu-bar";
import {
  buildQuitWarningCopy,
  hasInterruptibleWork,
  type InterruptibleWorkSummary,
} from "./lib/quit-protection";
import {
  canOpenAppDevTools,
  shouldDisableApplicationMenu,
  shouldEnableRemoteDevTools,
  shouldEnableRendererDevTools,
  shouldRegisterDevToolsShortcuts,
} from "./lib/devtools-policy";
import { terminals } from "./ipc/terminal";
import type { AccountOverview } from "@shared/types/account";
import type { SessionMeta } from "@shared/lib/session-persistence";
import {
  isPackageSmokeCheckRequested,
  runPackageSmokeCheck,
} from "./lib/package-smoke-check";
import {
  buildAcpRecoveryRendererUrl,
  readAcpRecoveryE2EConfig,
  registerAcpRecoveryIpc,
} from "./lib/e2e/acp-recovery-harness";
import { readUiE2EConfig } from "./lib/e2e/ui-test-mode";
import { getPiRuntimeStatus } from "./lib/pi-runtime-status";

const diagnosticBuild = __PCC_DIAGNOSTIC_BUILD__;
const useBuiltRenderer = process.env.PCC_USE_BUILT_RENDERER === "1";
const packageSmokeCheck = isPackageSmokeCheckRequested();
const acpRecoveryE2E = app.isPackaged ? null : readAcpRecoveryE2EConfig();
const uiE2E = readUiE2EConfig(app.isPackaged);

if (packageSmokeCheck && process.env.PCC_PACKAGE_SMOKE_USER_DATA) {
  app.setPath("userData", process.env.PCC_PACKAGE_SMOKE_USER_DATA);
}
if (acpRecoveryE2E?.userDataPath) {
  app.setPath("userData", acpRecoveryE2E.userDataPath);
}
if (uiE2E) {
  app.setPath("userData", uiE2E.userDataPath);
}

// IPC module registrations
import * as spacesIpc from "./ipc/spaces";
import * as projectsIpc from "./ipc/projects";
import * as sessionsIpc from "./ipc/sessions";
import * as foldersIpc from "./ipc/folders";
import * as ccImportIpc from "./ipc/cc-import";
import * as ccConfigIpc from "./ipc/cc-config";
import * as filesIpc from "./ipc/files";
import * as titleGenIpc from "./ipc/title-gen";
import * as terminalIpc from "./ipc/terminal";
import * as gitIpc from "./ipc/git";
import * as agentRegistryIpc from "./ipc/agent-registry";
import * as pccRemoteIpc from "./ipc/pcc-remote";
import * as acpSessionsIpc from "./ipc/acp-sessions";
import * as mcpIpc from "./ipc/mcp";
import * as pluginsIpc from "./ipc/plugins";
import * as settingsIpc from "./ipc/settings";
import * as accountIpc from "./ipc/account";
import * as accountAuthIpc from "./ipc/account-auth";
import * as jiraIpc from "./ipc/jira";
import * as wechatIpc from "./ipc/wechat";
import * as notificationsIpc from "./ipc/notifications";

// --- Performance: Chromium/V8 flags (must be set before app.whenReady()) ---
// --- Single-instance lock ---
// Keep the ready callback gated as well as requesting quit. On Windows, a fast
// relaunch can otherwise race app.quit() and briefly initialize its own window
// and loopback services before the process exits.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  log("SINGLE_INSTANCE", `Secondary instance exiting (argumentCount=${Math.max(process.argv.length - 1, 0)})`);
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    log("SINGLE_INSTANCE", `Second instance requested activation (argumentCount=${Math.max(argv.length - 1, 0)})`);
    setImmediate(() => showMainWindow("second-instance"));
  });
  if (process.platform === "darwin") {
    app.on("activate", () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
        return;
      }
      showMainWindow("dock-activate");
    });
  }
}

app.commandLine.appendSwitch("enable-gpu-rasterization"); // force GPU raster for all content
app.commandLine.appendSwitch("enable-zero-copy"); // avoid CPU→GPU memory copies for tiles
app.commandLine.appendSwitch("ignore-gpu-blocklist"); // use GPU even on blocklisted hardware
app.commandLine.appendSwitch("enable-features", "CanvasOopRasterization"); // off-main-thread canvas

// --- Liquid Glass command-line switches ---
if (shouldEnableRemoteDevTools({ isPackaged: app.isPackaged, glassEnabled, diagnosticBuild })) {
  app.commandLine.appendSwitch("remote-debugging-port", "9222");
  app.commandLine.appendSwitch("remote-allow-origins", "*");
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let quitConfirmed = false;
let quitConfirmationPromise: Promise<boolean> | null = null;
let persistenceFlushComplete = false;
let persistenceFlushInProgress = false;
let persistenceFlushRequestId = 0;
let rendererWindowActivationReady = false;
let pendingWindowShowReason: WindowActivationReason | null = null;
let pendingTraySession: { projectId: string; sessionId: string } | null = null;
let pendingNotificationSessionId: string | null = null;
let pendingMenuBarAction: MenuBarMainAction | null = null;
let windowStateSaveTimer: ReturnType<typeof setTimeout> | null = null;
let macMenuBarRecentSessions: SessionMeta[] = [];
let macMenuBarOverviewCache: { authorizationKey: string; overview: AccountOverview } | null = null;
let macMenuBarRefreshPromise: Promise<void> | null = null;
let macMenuBarRefreshAuthorizationKey: string | null = null;
let macMenuBarOpenMenu: Menu | null = null;
let macMenuBarReopenBlockedUntil = 0;
const MAC_MENU_BAR_REOPEN_GUARD_MS = 200;

import type {
  ThemeOption,
  MacBackgroundEffect as SharedMacBackgroundEffect,
  WindowBounds,
} from "@shared/types/settings";

/** In main process, "off" is never applied — it resolves to vibrancy or liquid-glass before use. */
type MacBackgroundEffect = Exclude<SharedMacBackgroundEffect, "off">;
type MenuBarMainAction = "new-chat" | "open-settings";
type WindowActivationReason =
  | "account-authorization"
  | "dock-activate"
  | "notification"
  | "second-instance"
  | "menu-bar"
  | "tray-double-click"
  | "tray-session";

let pendingMacBackgroundEffect: MacBackgroundEffect = "liquid-glass";
const DEFAULT_WINDOW_BOUNDS = { width: 1200, height: 800 };
const MIN_WINDOW_WIDTH = 600;
const MIN_WINDOW_HEIGHT = 600;
const WINDOW_STATE_SAVE_DELAY_MS = 250;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

function restoreWindowBounds(
  savedBounds: WindowBounds | null,
): WindowBounds | null {
  if (!savedBounds) return null;
  const workArea = screen.getDisplayMatching(savedBounds).workArea;
  const width = clamp(
    savedBounds.width,
    Math.min(MIN_WINDOW_WIDTH, workArea.width),
    workArea.width,
  );
  const height = clamp(
    savedBounds.height,
    Math.min(MIN_WINDOW_HEIGHT, workArea.height),
    workArea.height,
  );
  return {
    x: clamp(savedBounds.x, workArea.x, workArea.x + workArea.width - width),
    y: clamp(savedBounds.y, workArea.y, workArea.y + workArea.height - height),
    width,
    height,
  };
}

function persistMainWindowState(): void {
  const win = getMainWindow();
  if (packageSmokeCheck || acpRecoveryE2E || !win || win.isDestroyed()) return;
  try {
    setAppSettings({
      windowBounds: win.getNormalBounds(),
      windowMaximized: win.isMaximized(),
    });
  } catch (err) {
    reportError("WINDOW_STATE_SAVE_ERR", err);
  }
}

function scheduleWindowStateSave(): void {
  if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer);
  windowStateSaveTimer = setTimeout(() => {
    windowStateSaveTimer = null;
    persistMainWindowState();
  }, WINDOW_STATE_SAVE_DELAY_MS);
}

function flushWindowStateSave(): void {
  if (windowStateSaveTimer) {
    clearTimeout(windowStateSaveTimer);
    windowStateSaveTimer = null;
  }
  persistMainWindowState();
}

function normalizeThemeSource(value: unknown): ThemeOption {
  return value === "light" || value === "dark" || value === "system"
    ? value
    : "light";
}

function normalizeMacBackgroundEffect(value: unknown): MacBackgroundEffect {
  return value === "vibrancy" ? "vibrancy" : "liquid-glass";
}

function getMacBackgroundEffectSupport(): { liquidGlass: boolean; vibrancy: boolean } {
  // Transparency effects (Liquid Glass *and* its vibrancy fallback) require the
  // native glass infrastructure, which only loads on macOS Tahoe+. Without it the
  // app renders opaque, so report both as unsupported — a plain opaque window
  // looks far better than the hazy gray vibrancy produces on pre-Tahoe macOS.
  return {
    liquidGlass: glassEnabled,
    vibrancy: glassEnabled,
  };
}

function requestRendererPersistenceFlush(timeoutMs = 2500): Promise<void> {
  const win = mainWindow;
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
    return Promise.resolve();
  }
  const requestId = ++persistenceFlushRequestId;
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ipcMain.removeListener("app:persistence-flushed", onFlushed);
      resolve();
    };
    const onFlushed = (
      event: Electron.IpcMainEvent,
      acknowledgedRequestId: unknown,
      succeeded: unknown,
    ) => {
      if (
        event.sender.id === win.webContents.id
        && acknowledgedRequestId === requestId
        && succeeded === true
      ) {
        finish();
      }
    };
    const timer = setTimeout(() => {
      log("PERSISTENCE", "Renderer flush timed out during app quit");
      finish();
    }, timeoutMs);
    ipcMain.on("app:persistence-flushed", onFlushed);
    safeSend(getMainWindow, "app:before-close", requestId);
  });
}

function getInterruptibleWorkSummary(): InterruptibleWorkSummary {
  return {
    agentTasks:
      acpSessionsIpc.getActiveTurnCount(),
    terminals: [...terminals.values()].filter((terminal) => !terminal.exited).length,
  };
}

function shouldConfirmQuit(): boolean {
  if (acpRecoveryE2E || uiE2E) return false;
  return !quitConfirmed
    && !getIsInstallingUpdate()
    && hasInterruptibleWork(getInterruptibleWorkSummary());
}

function confirmQuitIfNeeded(): Promise<boolean> {
  if (!shouldConfirmQuit()) return Promise.resolve(true);
  if (quitConfirmationPromise) return quitConfirmationPromise;

  const summary = getInterruptibleWorkSummary();
  const copy = buildQuitWarningCopy(app.getLocale(), summary);
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: copy.title,
    message: copy.message,
    detail: copy.detail,
    buttons: [copy.confirmLabel, copy.cancelLabel],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  quitConfirmationPromise = (owner
    ? dialog.showMessageBox(owner, options)
    : dialog.showMessageBox(options))
    .then((result) => result.response === 0)
    .finally(() => {
      quitConfirmationPromise = null;
    });
  return quitConfirmationPromise;
}

function requestQuitAfterConfirmation(): void {
  void confirmQuitIfNeeded()
    .then((confirmed) => {
      if (!confirmed) return;
      quitConfirmed = true;
      isQuitting = true;
      app.quit();
    })
    .catch((err) => {
      reportError("QUIT_CONFIRMATION_ERR", err);
    });
}

async function prepareForUpdateInstall(): Promise<boolean> {
  const confirmed = await confirmQuitIfNeeded();
  if (!confirmed) return false;
  flushWindowStateSave();
  await requestRendererPersistenceFlush();
  return true;
}

function resolveMacBackgroundEffect(effect: MacBackgroundEffect): MacBackgroundEffect {
  const support = getMacBackgroundEffectSupport();
  if (effect === "liquid-glass" && !support.liquidGlass) {
    return "vibrancy";
  }
  return effect;
}

function applyMacBackgroundEffect(effect: MacBackgroundEffect): void {
  if (process.platform !== "darwin" || !mainWindow || mainWindow.isDestroyed()) return;

  // No Liquid Glass support → stay fully opaque. Never apply vibrancy here: on
  // pre-Tahoe macOS it renders as a muddy gray haze that looks worse than a plain
  // opaque window. The window was also created without `transparent`, so there is
  // nothing for a vibrancy material to show through anyway.
  if (!glassEnabled) {
    mainWindow.setVibrancy(null);
    return;
  }

  const resolved = resolveMacBackgroundEffect(effect);
  pendingMacBackgroundEffect = resolved;

  if (resolved === "vibrancy") {
    // "sidebar" = Apple's NSVisualEffectMaterial tuned for Finder/Mail sidebars.
    // Looks clean over any wallpaper, unlike "under-window" which blurs the
    // desktop straight through and turns muddy gray on dark wallpapers.
    mainWindow.setVibrancy("sidebar", { animationDuration: 120 });
    return;
  }

  mainWindow.setVibrancy(null);
  if (!glassEnabled || mainWindow.webContents.isLoadingMainFrame()) return;

  const glassId = applyGlass(mainWindow.getNativeWindowHandle());
  if (glassId === -1) {
    log("GLASS", "addView returned -1 — native addon failed, glass will not be visible");
  } else {
    log("GLASS", `Liquid glass applied, viewId=${glassId}`);
  }
}

function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

function getTrayIconPath(): string | null {
  const candidates = [
    path.join(process.resourcesPath, "icon.ico"),
    path.join(process.resourcesPath, "app.ico"),
    path.join(__dirname, "../../build/icon.ico"),
    path.join(__dirname, "../../build/icon.png"),
  ];

  return candidates.find(existsSync) ?? null;
}

function getMacTrayIcon(): Electron.NativeImage {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, "pcc-agent-tray-source.png"),
      ]
    : [
        path.join(__dirname, "../../build/appx/Square44x44Logo.targetsize-256_altform-lightunplated.png"),
      ];
  const iconPath = candidates.find(existsSync);
  if (!iconPath) return nativeImage.createEmpty();
  const source = nativeImage.createFromPath(iconPath);
  const size = source.getSize();
  const templateBitmap = buildMacTrayTemplateBitmap(
    source.toBitmap(),
    size.width,
    size.height,
    32,
    32,
  );
  if (!templateBitmap) {
    source.setTemplateImage(true);
    return source;
  }
  const image = nativeImage.createFromBitmap(templateBitmap, {
    width: 32,
    height: 32,
    scaleFactor: 2,
  });
  image.setTemplateImage(true);
  return image;
}

function queueMenuBarMainAction(action: MenuBarMainAction): void {
  pendingMenuBarAction = action;
  showMainWindow("menu-bar");
  queueMicrotask(flushPendingWindowActivations);
}

function getMacMenuBarAuthorizationKey(
  auth: ReturnType<typeof accountAuthIpc.getSnapshot>,
): string | null {
  const connected = auth.status === "connected" || auth.status === "expiring";
  if (!connected) return null;
  return JSON.stringify([
    auth.issuer,
    auth.expiresAt,
    auth.account?.displayName ?? "",
    auth.account?.maskedEmail ?? "",
  ]);
}

function refreshMacMenuBarData(): Promise<void> {
  const auth = accountAuthIpc.getSnapshot();
  const authorizationKey = getMacMenuBarAuthorizationKey(auth);
  if (
    macMenuBarRefreshPromise
    && macMenuBarRefreshAuthorizationKey === authorizationKey
  ) return macMenuBarRefreshPromise;

  const refreshPromise = Promise.all([
    sessionsIpc.listRecentSessions(3),
    authorizationKey ? accountIpc.getOverview() : Promise.resolve(null),
  ]).then(([recentSessions, overview]) => {
    if (macMenuBarRefreshPromise !== refreshPromise) return;
    macMenuBarRecentSessions = recentSessions;
    if (getMacMenuBarAuthorizationKey(accountAuthIpc.getSnapshot()) !== authorizationKey) return;
    macMenuBarOverviewCache = authorizationKey && overview
      ? { authorizationKey, overview }
      : null;
  }).catch((error) => {
    reportError("MAC_MENU_BAR_REFRESH", error);
  }).finally(() => {
    if (macMenuBarRefreshPromise !== refreshPromise) return;
    macMenuBarRefreshPromise = null;
    macMenuBarRefreshAuthorizationKey = null;
  });
  macMenuBarRefreshPromise = refreshPromise;
  macMenuBarRefreshAuthorizationKey = authorizationKey;
  return refreshPromise;
}

function toggleMacMenuBarMenu(): void {
  const activeTray = tray;
  if (!activeTray || activeTray.isDestroyed()) return;

  if (macMenuBarOpenMenu) {
    const openMenu = macMenuBarOpenMenu;
    macMenuBarOpenMenu = null;
    macMenuBarReopenBlockedUntil = Date.now() + MAC_MENU_BAR_REOPEN_GUARD_MS;
    openMenu.closePopup();
    return;
  }
  // macOS may emit menu-will-close immediately before delivering the tray click
  // that dismissed it. Ignore that same physical click instead of reopening and
  // producing a visible close/open flash.
  if (Date.now() < macMenuBarReopenBlockedUntil) return;

  const loginItemSupported = app.isPackaged;
  const locale = (app.getPreferredSystemLanguages?.() ?? [])[0]
    || app.getSystemLocale()
    || app.getLocale()
    || "en";
  const systemMajor = Number.parseInt(process.getSystemVersion(), 10);
  const auth = accountAuthIpc.getSnapshot();
  const authorizationKey = getMacMenuBarAuthorizationKey(auth);
  const overview = authorizationKey === macMenuBarOverviewCache?.authorizationKey
    ? macMenuBarOverviewCache.overview
    : null;
  const menu = Menu.buildFromTemplate(buildMacMenuBarTemplate({
    auth,
    overview,
    recentSessions: macMenuBarRecentSessions,
    activeAgentCount: acpSessionsIpc.getActiveTurnCount(),
    activeTerminalCount: Array.from(terminals.values()).filter((terminal) => !terminal.exited).length,
    openAtLogin: loginItemSupported ? app.getLoginItemSettings().openAtLogin : false,
    loginItemSupported,
    locale,
    supportsHeaders: Number.isFinite(systemMajor) && systemMajor >= 14,
  }, {
    newChat: () => setImmediate(() => queueMenuBarMainAction("new-chat")),
    openSettings: () => setImmediate(() => queueMenuBarMainAction("open-settings")),
    openSession: (projectId, sessionId) => setImmediate(() => openSessionFromTray(projectId, sessionId)),
    recharge: () => {
      void openExternalUrl("https://api.dpccgaming.xyz/wallet", {
        logLabel: "MAC_MENU_BAR_RECHARGE_BLOCKED",
      });
    },
    setOpenAtLogin: (openAtLogin) => {
      if (!app.isPackaged) return;
      app.setLoginItemSettings({ openAtLogin });
    },
    showApp: () => setImmediate(() => showMainWindow("menu-bar")),
    quit: () => app.quit(),
  }));
  macMenuBarOpenMenu = menu;
  menu.once("menu-will-close", () => {
    if (macMenuBarOpenMenu !== menu) return;
    macMenuBarOpenMenu = null;
    macMenuBarReopenBlockedUntil = Date.now() + MAC_MENU_BAR_REOPEN_GUARD_MS;
  });
  activeTray.popUpContextMenu(menu);
  void refreshMacMenuBarData();
}

function showMainWindow(reason: WindowActivationReason): void {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) {
    pendingWindowShowReason = reason;
    log("WINDOW_ACTIVATE", `${reason}: queued because the main window is not ready`);
    return;
  }

  const wasMinimized = win.isMinimized();
  const wasVisible = win.isVisible();
  log(
    "WINDOW_ACTIVATE",
    `${reason}: restoring window (visible=${wasVisible}, minimized=${wasMinimized})`,
  );
  if (wasMinimized) win.restore();
  const reclaimWindowsForeground = (
    process.platform === "win32" && reason === "account-authorization"
  );
  const wasAlwaysOnTop = reclaimWindowsForeground && win.isAlwaysOnTop();
  if (!win.isVisible() || reclaimWindowsForeground) win.show();
  if (reclaimWindowsForeground) {
    win.setAlwaysOnTop(true);
    win.moveTop();
  }
  win.focus();
  if (reclaimWindowsForeground) {
    setTimeout(() => {
      if (win.isDestroyed()) return;
      if (!wasAlwaysOnTop) win.setAlwaysOnTop(false);
      win.moveTop();
      win.focus();
      log("WINDOW_ACTIVATE", `${reason}: Windows foreground reclaim completed`);
    }, 100);
  }
  if (reason === "account-authorization") {
    reclaimMacDockFocus(getMainWindow, reason);
  }
  pendingWindowShowReason = null;
  log("WINDOW_ACTIVATE", `${reason}: restore/focus completed`);
}

function flushPendingWindowActivations(): void {
  if (!rendererWindowActivationReady) {
    log("WINDOW_ACTIVATE", "Renderer not ready; navigation request remains queued");
    return;
  }
  const win = getMainWindow();
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
    rendererWindowActivationReady = false;
    log("WINDOW_ACTIVATE", "Renderer unavailable; navigation request remains queued");
    return;
  }

  if (pendingTraySession) {
    const target = pendingTraySession;
    pendingTraySession = null;
    log("WINDOW_ACTIVATE", `Dispatching tray session ${target.sessionId}`);
    safeSend(getMainWindow, "tray:open-session", target);
  }
  if (pendingNotificationSessionId) {
    const sessionId = pendingNotificationSessionId;
    pendingNotificationSessionId = null;
    log("WINDOW_ACTIVATE", `Dispatching notification session ${sessionId}`);
    safeSend(getMainWindow, "notifications:activated", { sessionId });
  }
  if (pendingMenuBarAction) {
    const action = pendingMenuBarAction;
    pendingMenuBarAction = null;
    log("WINDOW_ACTIVATE", `Dispatching menu bar action ${action}`);
    safeSend(getMainWindow, `menu-bar:${action}`);
  }
}

function openSessionFromTray(projectId: string, sessionId: string): void {
  pendingTraySession = { projectId, sessionId };
  showMainWindow("tray-session");
  queueMicrotask(flushPendingWindowActivations);
}

function activateNotification(sessionId?: string): void {
  showMainWindow("notification");
  if (!sessionId) return;
  pendingNotificationSessionId = sessionId;
  queueMicrotask(flushPendingWindowActivations);
}

async function showTrayContextMenu(): Promise<void> {
  const activeTray = tray;
  if (!activeTray || activeTray.isDestroyed()) return;

  const recentSessions = await sessionsIpc.listRecentSessions(3);
  if (tray !== activeTray || activeTray.isDestroyed()) return;

  const recentItems: Electron.MenuItemConstructorOptions[] = recentSessions.length > 0
    ? recentSessions.map((session) => ({
        label: formatTraySessionLabel(session),
        click: () => {
          setImmediate(() => openSessionFromTray(session.projectId, session.id));
        },
      }))
    : [{ label: "暂无最近对话", enabled: false }];

  activeTray.popUpContextMenu(Menu.buildFromTemplate([
    { label: "最近对话", enabled: false },
    ...recentItems,
    { type: "separator" },
    {
      label: "显示 / 恢复",
      click: () => {
        setImmediate(() => showMainWindow("tray-double-click"));
      },
    },
    { type: "separator" },
    {
      label: "退出",
      click: () => {
        app.quit();
      },
    },
  ]));
}

ipcMain.on("app:window-activation-ready", (event) => {
  if (event.sender.id !== getMainWindow()?.webContents.id) return;
  rendererWindowActivationReady = true;
  log("WINDOW_ACTIVATE", "Renderer listeners ready");
  queueMicrotask(flushPendingWindowActivations);
});

function isMainRendererPermissionRequest(webContents: Electron.WebContents | null): boolean {
  return !!webContents && webContents.id === mainWindow?.webContents.id;
}

function createWindow(): void {
  rendererWindowActivationReady = false;
  const appSettings = getAppSettings();
  const startHiddenAtLogin = process.platform === "darwin"
    && app.isPackaged
    && app.getLoginItemSettings().wasOpenedAtLogin;
  const restoredBounds = restoreWindowBounds(appSettings.windowBounds);
  const initialMacBackgroundEffect: MacBackgroundEffect = resolveMacBackgroundEffect(pendingMacBackgroundEffect);
  if (process.platform === "darwin") {
    pendingMacBackgroundEffect = initialMacBackgroundEffect;
  }

  const windowOptions: Electron.BrowserWindowConstructorOptions = {
    show: false,
    ...(restoredBounds ?? DEFAULT_WINDOW_BOUNDS),
    // Start with the universal floor so a persisted compact window is restored
    // exactly. The renderer raises this after loading based on the actual open
    // sidebar, panels, tools and split panes.
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    // Packaged builds get the icon from the .app bundle / electron-builder config
    ...(!app.isPackaged && { icon: path.join(__dirname, "../../build/icon.png") }),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      devTools: shouldEnableRendererDevTools({ isPackaged: app.isPackaged, glassEnabled, diagnosticBuild }),
      v8CacheOptions: "bypassHeatCheckAndEagerCompile", // cache compiled JS on first run — eliminates cold-start jank
      // Pass the real OS UI language to the renderer so the "system" i18n option
      // strictly follows the OS, not Chromium's navigator.language. Preferred
      // system languages reflect the user's chosen UI language list; fall back to
      // the OS locale, then Chromium's locale. Read once at window creation —
      // changing the OS language requires an app restart to take effect.
      additionalArguments: [
        `--system-locale=${(app.getPreferredSystemLanguages?.() ?? [])[0] || app.getSystemLocale() || app.getLocale() || "en"}`,
      ],
    },
  };

  if (process.platform === "darwin") {
    windowOptions.titleBarStyle = "hidden";
    windowOptions.trafficLightPosition = { x: 19, y: 19 };
    if (glassEnabled) {
      // Liquid Glass (macOS Tahoe+): a transparent window so the native glass /
      // vibrancy material can show through the web content.
      windowOptions.transparent = true;
      windowOptions.backgroundColor = "#00000000";
      // Keep the material vivid even when the window loses focus — the default
      // "followWindow" greys it out into a flat hazy gray on blur.
      windowOptions.visualEffectState = "active";
      // Seed the vibrancy material at construction so the first paint already has
      // the native blur (avoids a flash before applyMacBackgroundEffect runs).
      if (initialMacBackgroundEffect === "vibrancy") {
        windowOptions.vibrancy = "sidebar";
      }
    } else {
      // No Liquid Glass (pre-Tahoe, or the native addon failed to load) → render
      // a normal opaque window. A transparent window + vibrancy on these systems
      // only produces a muddy gray haze and lets the wallpaper bleed through.
      windowOptions.backgroundColor = nativeTheme.shouldUseDarkColors ? "#141414" : "#ffffff";
    }
  } else if (process.platform === "win32") {
    // Windows: native Electron backgroundMaterial handles DWM mica/acrylic.
    // WebContents is automatically transparent (no transparent: true needed),
    // and the native title bar stays intact.
    windowOptions.autoHideMenuBar = true;
    windowOptions.backgroundMaterial = "mica";
  } else {
    // macOS without glass / Linux
    windowOptions.titleBarStyle = "hiddenInset";
    windowOptions.trafficLightPosition = { x: 19, y: 19 };
    windowOptions.backgroundColor = "#141414";
  }

  mainWindow = new BrowserWindow(windowOptions);
  const createdWindow = mainWindow;
  if (appSettings.alwaysOnTop) mainWindow.setAlwaysOnTop(true);
  if (appSettings.windowMaximized) mainWindow.maximize();
  if (process.platform === "darwin") applyMacBackgroundEffect(initialMacBackgroundEffect);

  mainWindow.on("move", scheduleWindowStateSave);
  mainWindow.on("resize", scheduleWindowStateSave);
  mainWindow.on("maximize", scheduleWindowStateSave);
  mainWindow.on("unmaximize", scheduleWindowStateSave);

  mainWindow.once("ready-to-show", () => {
    if (packageSmokeCheck) return;
    if (pendingWindowShowReason) {
      showMainWindow(pendingWindowShowReason);
      return;
    }
    if (startHiddenAtLogin) {
      log("WINDOW_STATE", "macOS login item launch; keeping the main window hidden");
      return;
    }
    mainWindow?.show();
  });

  if (process.platform === "win32") {
    mainWindow.on("minimize", () => {
      log("WINDOW_STATE", "Main window minimized; keeping native taskbar presence");
    });

    mainWindow.on("close", (event) => {
      if (isQuitting) return;
      event.preventDefault();
      flushWindowStateSave();
      log("WINDOW_STATE", "Main window close requested; hiding to tray");
      mainWindow?.hide();
    });
  } else if (process.platform === "darwin") {
    mainWindow.on("close", (event) => {
      if (isQuitting) return;
      event.preventDefault();
      flushWindowStateSave();
      log("WINDOW_STATE", "macOS window close requested; keeping the app active in Dock");
      createdWindow.hide();
    });
  } else {
    mainWindow.on("close", (event) => {
      if (acpRecoveryE2E || uiE2E) return;
      if (shouldConfirmQuit()) {
        event.preventDefault();
        requestQuitAfterConfirmation();
        return;
      }
      if (persistenceFlushComplete) return;
      event.preventDefault();
      if (persistenceFlushInProgress) return;
      flushWindowStateSave();
      persistenceFlushInProgress = true;
      const closingWindow = mainWindow;
      void requestRendererPersistenceFlush().finally(() => {
        persistenceFlushComplete = true;
        persistenceFlushInProgress = false;
        if (closingWindow && !closingWindow.isDestroyed()) {
          closingWindow.close();
        }
      });
    });
  }

  if (process.platform === "darwin") {
    mainWindow.on("focus", () => {
      applyMacBackgroundEffect(pendingMacBackgroundEffect);
    });
  }

  mainWindow.on("unresponsive", () => {
    log("WINDOW_STATE", "Main window became unresponsive");
  });
  mainWindow.on("responsive", () => {
    log("WINDOW_STATE", "Main window became responsive");
  });
  mainWindow.on("closed", () => {
    if (mainWindow === createdWindow) {
      mainWindow = null;
      rendererWindowActivationReady = false;
    }
  });
  mainWindow.webContents.on("did-start-loading", () => {
    rendererWindowActivationReady = false;
    log("WINDOW_ACTIVATE", "Renderer navigation started; activation delivery paused");
  });

  // A renderer crash abandons every session/terminal handle it owned. Without
  // this, ACP child processes and node-pty shells keep running and holding
  // RAM/CPU until the whole app quits. Tear them down so the reloaded renderer
  // starts clean and revives persisted ACP sessions.
  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    rendererWindowActivationReady = false;
    reportError(
      "RENDER_PROCESS_GONE",
      new Error(`Renderer process gone: ${details.reason}`),
      { reason: details.reason, exitCode: details.exitCode },
    );
    teardownSessionsAndTerminals(`render-process-gone:${details.reason}`);
  });

  // electron-context-menu is ESM-only (and pulls in ESM-only electron-dl), so it
  // must be loaded via dynamic import rather than a synchronous require.
  if (!packageSmokeCheck && !acpRecoveryE2E) {
    void import("electron-context-menu").then(({ default: contextMenu }) => {
      if (!mainWindow) return;
      contextMenu({
        window: mainWindow,
        showSearchWithGoogle: false,
        showLookUpSelection: false,
        showInspectElement: false,
      });
    });
  }

  const isDev = !app.isPackaged && !useBuiltRenderer && !packageSmokeCheck && !acpRecoveryE2E;
  if (acpRecoveryE2E) {
    mainWindow.loadURL(buildAcpRecoveryRendererUrl(acpRecoveryE2E));
  } else if (isDev) {
    mainWindow.loadURL(process.env.PCC_DEV_SERVER_URL || "http://localhost:5173");
  } else {
    mainWindow.loadFile(path.join(__dirname, "../../dist/index.html"));
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalUrl(url, { logLabel: "MAIN_WINDOW_OPEN_EXTERNAL_BLOCKED" });
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (url === mainWindow?.webContents.getURL()) return;
    event.preventDefault();
    void openExternalUrl(url, { logLabel: "MAIN_WINDOW_OPEN_EXTERNAL_BLOCKED" });
  });

  if (process.platform === "darwin") {
    mainWindow.webContents.once("did-finish-load", () => {
      applyMacBackgroundEffect(pendingMacBackgroundEffect);
    });
  }
}

// Renderer uses this to decide whether the transparency toggle is available.
ipcMain.handle("app:getGlassSupported", () => {
  // On macOS, transparency effects require the Liquid Glass infrastructure (Tahoe+).
  // Pre-Tahoe Macs render opaque, so report unsupported there — this is the master
  // switch that keeps the renderer from applying any glass/vibrancy styling.
  if (process.platform === "darwin") return glassEnabled;
  return process.platform === "win32";
});

ipcMain.handle("app:get-mac-background-effect-support", () => {
  return getMacBackgroundEffectSupport();
});

ipcMain.on("app:set-theme-source", (_event, themeSource: unknown) => {
  nativeTheme.themeSource = normalizeThemeSource(themeSource);
});

ipcMain.handle("app:get-always-on-top", () => {
  return mainWindow?.isAlwaysOnTop() ?? false;
});

ipcMain.handle("app:set-always-on-top", (_event, value: unknown) => {
  if (!mainWindow || mainWindow.isDestroyed() || typeof value !== "boolean") {
    return { ok: false, error: "Main window is unavailable or value is invalid" };
  }

  const previousValue = mainWindow.isAlwaysOnTop();
  try {
    mainWindow.setAlwaysOnTop(value);
    setAppSettings({ alwaysOnTop: value });
    return { ok: true, alwaysOnTop: value };
  } catch (err) {
    mainWindow.setAlwaysOnTop(previousValue);
    return { ok: false, error: reportError("WINDOW_ALWAYS_ON_TOP", err) };
  }
});

ipcMain.on("app:set-mac-background-effect", (_event, effect: unknown) => {
  const normalized = normalizeMacBackgroundEffect(effect);
  pendingMacBackgroundEffect = normalized;
  applyMacBackgroundEffect(normalized);
});

ipcMain.handle("app:relaunch", async () => {
  try {
    const confirmed = await confirmQuitIfNeeded();
    if (!confirmed) return { ok: false, error: "Restart cancelled." };
    quitConfirmed = true;
    isQuitting = true;
    app.relaunch();
    app.quit();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: reportError("APP_RELAUNCH", err) };
  }
});

ipcMain.handle("clipboard:write-text", (_event, text: string) => {
  try {
    clipboard.writeText(text);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: reportError("CLIPBOARD_WRITE", err) };
  }
});

ipcMain.handle("browser:set-color-scheme", async (_event, payload: { targetWebContentsId: number; colorScheme: "light" | "dark" }) => {
  try {
    const targetId = payload?.targetWebContentsId;
    const colorScheme = payload?.colorScheme;

    if (!Number.isInteger(targetId)) {
      return { ok: false, error: "Invalid target webContents id" };
    }
    if (colorScheme !== "light" && colorScheme !== "dark") {
      return { ok: false, error: "Invalid browser color scheme" };
    }

    const target = webContents.fromId(targetId);
    if (!target || target.isDestroyed()) {
      return { ok: false, error: "Browser target is unavailable" };
    }

    if (!target.debugger.isAttached()) {
      target.debugger.attach("1.3");
    }

    await target.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: colorScheme }],
    });

    return { ok: true };
  } catch (err) {
    return { ok: false, error: reportError("BROWSER_COLOR_SCHEME", err) };
  }
});

// Dynamic minimum window width — renderer calculates based on which panels are open.
// Also expands the window if it's currently smaller than the new minimum (e.g. Tasks
// panel appeared while at min size), so content never overflows off-screen.
ipcMain.on("app:set-min-width", (_event, minWidth: number) => {
  if (mainWindow && Number.isFinite(minWidth) && minWidth >= 600) {
    const clamped = Math.min(Math.round(minWidth), 4000);
    const [, minH] = mainWindow.getMinimumSize();
    mainWindow.setMinimumSize(clamped, minH);
    // Grow the window if it's currently smaller than the new minimum
    const [currentW, currentH] = mainWindow.getSize();
    if (currentW < clamped) {
      mainWindow.setSize(clamped, currentH);
    }
  }
});

// Native glass tint — re-creates glass view with updated tintColor.
// The C++ addon auto-cleans previous views in a single dispatch_sync block.
const GLASS_TINT_RE = /^#[0-9a-fA-F]{8}$/;
ipcMain.on("glass:set-tint-color", (_event, tintColor: string | null) => {
  if (!glassEnabled) return;
  if (tintColor !== null && (typeof tintColor !== "string" || !GLASS_TINT_RE.test(tintColor))) {
    log("GLASS", `Ignoring invalid tintColor: ${String(tintColor)}`);
    return;
  }
  const viewId = setGlassTint(tintColor);
  if (viewId >= 0) {
    log("GLASS", `setTintColor=${tintColor}, viewId=${viewId}`);
  }
});

// Glass appearance — force light/dark/system on the native layer so the
// glass effect follows the app's theme setting, not just the OS preference.
ipcMain.on("glass:set-theme", (_event, theme: string) => {
  if (theme === "light" || theme === "dark" || theme === "system") {
    nativeTheme.themeSource = theme;
  }
});

// --- Register all IPC modules ---
spacesIpc.register();
projectsIpc.register(getMainWindow);
sessionsIpc.register();
foldersIpc.register();
ccImportIpc.register();
ccConfigIpc.register();
filesIpc.register(getMainWindow);
titleGenIpc.register();
terminalIpc.register(getMainWindow);
gitIpc.register();
agentRegistryIpc.register();
pccRemoteIpc.register(getMainWindow);
acpSessionsIpc.register(getMainWindow);
if (acpRecoveryE2E) {
  registerAcpRecoveryIpc(
    acpRecoveryE2E,
    getMainWindow,
    acpSessionsIpc.getAcpRecoveryRuntimeSnapshot,
    acpSessionsIpc.terminateAcpRecoveryRuntime,
    acpSessionsIpc.stopAll,
  );
}
mcpIpc.register();
pluginsIpc.register();
settingsIpc.register(getMainWindow);
accountIpc.register();
accountAuthIpc.register(
  getMainWindow,
  () => showMainWindow("account-authorization"),
);
jiraIpc.register();
wechatIpc.register(getMainWindow);
notificationsIpc.register(getMainWindow, activateNotification);

// --- DevTools in separate window via remote debugging ---
let devToolsWindow: BrowserWindow | null = null;

function openDevToolsWindow(): void {
  if (!canOpenAppDevTools(app.isPackaged, diagnosticBuild)) return;

  if (!glassEnabled) {
    mainWindow?.webContents.openDevTools({ mode: "detach" });
    return;
  }

  if (devToolsWindow && !devToolsWindow.isDestroyed()) {
    devToolsWindow.focus();
    return;
  }

  http.get("http://127.0.0.1:9222/json", (res) => {
    let body = "";
    res.on("data", (chunk: Buffer) => { body += chunk; });
    res.on("end", () => {
      try {
        const targets = JSON.parse(body) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        const page = targets.find((t) => t.type === "page");
        if (!page) {
          log("DEVTOOLS", "No debuggable page target found");
          return;
        }

        const wsUrl = page.webSocketDebuggerUrl;
        if (!wsUrl) {
          log("DEVTOOLS", "No webSocketDebuggerUrl in target");
          return;
        }

        const wsParam = encodeURIComponent(wsUrl.replace("ws://", ""));
        const fullUrl = `devtools://devtools/bundled/inspector.html?ws=${wsParam}`;

        devToolsWindow = new BrowserWindow({
          width: 1000,
          height: 700,
          title: "PccAgent DevTools",
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
          },
        });

        devToolsWindow.loadURL(fullUrl);
        devToolsWindow.on("closed", () => {
          devToolsWindow = null;
        });

        log("DEVTOOLS", `Opened DevTools window: ${fullUrl}`);
      } catch (err) {
        reportError("DEVTOOLS_ERR", err, { context: "parse-targets" });
      }
    });
  }).on("error", (err) => {
    reportError("DEVTOOLS_ERR", err, { context: "remote-debugging" });
  });
}

// --- App lifecycle ---
// --- Speech dictation IPC ---
ipcMain.handle("speech:start-native-dictation", () => {
  if (process.platform === "darwin") {
    // Sends the macOS Cocoa selector to start native dictation in the focused text field
    Menu.sendActionToFirstResponder("startDictation:");
    return { ok: true };
  }
  return { ok: false, reason: "not-supported" };
});

ipcMain.handle("speech:get-platform", () => process.platform);

ipcMain.handle("speech:request-mic-permission", async () => {
  if (process.platform === "darwin") {
    const status = systemPreferences.getMediaAccessStatus("microphone");
    if (status === "granted") return { granted: true };
    const granted = await systemPreferences.askForMediaAccess("microphone");
    return { granted };
  }
  // Windows/Linux don't require Electron-level mic permission — getUserMedia handles it
  return { granted: true };
});

function initializeApp(): void {
  // Migrate data from old "OpenACP UI" app directory before anything reads it
  migrateFromOpenAcpUi();
  accountAuthIpc.initialize();
  if (process.platform === "darwin") {
    pendingMacBackgroundEffect = resolveMacBackgroundEffect(
      normalizeMacBackgroundEffect(getAppSettings().macBackgroundEffect),
    );
  }
  if (process.platform !== "darwin" && shouldDisableApplicationMenu(app.isPackaged)) {
    Menu.setApplicationMenu(null);
  }

  createWindow();

  if (acpRecoveryE2E) {
    // The recovery harness must not start tray, updater, WeChat, or bridge
    // side effects. The renderer exercises the production preload and ACP IPC.
    setAppSettings({ piCliConfigSource: "local" });
    return;
  }

  if (uiE2E) {
    // Playwright drives the real React renderer and production preload/IPC, but
    // external services would make the isolated UI run nondeterministic.
    initPreReleaseCheck(getMainWindow);
    return;
  }

  if (packageSmokeCheck) {
    if (!mainWindow) {
      throw new Error("Package smoke check could not create the main window");
    }
    void Promise.all([runPackageSmokeCheck(mainWindow), getPiRuntimeStatus()])
      .then(([result, piRuntime]) => {
        if (!piRuntime.offlineReady) {
          throw new Error("Bundled Pi runtime is not offline-ready in the packaged application.");
        }
        const payload = { ok: true, ...result, piRuntime };
        if (process.env.PCC_PACKAGE_SMOKE_RESULT) {
          writeFileSync(process.env.PCC_PACKAGE_SMOKE_RESULT, JSON.stringify(payload));
        }
        console.log(`PACKAGE_SMOKE_CHECK_OK ${JSON.stringify(payload)}`);
        app.exit(0);
      })
      .catch((error) => {
        const message = error instanceof Error ? error.stack ?? error.message : String(error);
        const payload = { ok: false, error: message };
        if (process.env.PCC_PACKAGE_SMOKE_RESULT) {
          writeFileSync(process.env.PCC_PACKAGE_SMOKE_RESULT, JSON.stringify(payload));
        }
        console.error(`PACKAGE_SMOKE_CHECK_FAILED ${message}`);
        app.exit(1);
      });
    return;
  }

  if (process.platform === "win32") {
    const trayIconPath = getTrayIconPath();
    tray = new Tray(trayIconPath ? trayIconPath : nativeImage.createEmpty());
    tray.setToolTip("PccAgent");
    tray.on("right-click", () => {
      void showTrayContextMenu();
    });
    tray.on("double-click", () => {
      setImmediate(() => showMainWindow("tray-double-click"));
    });
  } else if (process.platform === "darwin") {
    tray = new Tray(getMacTrayIcon());
    tray.setToolTip("PccAgent");
    tray.on("click", () => {
      toggleMacMenuBarMenu();
    });
    tray.on("right-click", () => {
      toggleMacMenuBarMenu();
    });
    void refreshMacMenuBarData();
  }

  initAutoUpdater(getMainWindow, diagnosticBuild, prepareForUpdateInstall);
  initPreReleaseCheck(getMainWindow);

  // Auto-start the WeChat bridge if the user enabled it and is already logged in.
  try {
    wechatIpc.autoStart();
  } catch (err) {
    reportError("WECHAT_AUTOSTART", err);
  }

  // Allow microphone access for Whisper voice dictation (getUserMedia in renderer)
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback) => {
      // Only grant privileged permissions to the app's main renderer, not webviews.
      if (isMainRendererPermissionRequest(webContents) && (permission === "media" || permission === "notifications")) {
        callback(true);
        return;
      }
      callback(false);
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission) => {
      if (isMainRendererPermissionRequest(webContents) && (permission === "media" || permission === "notifications")) {
        return true;
      }
      return false;
    },
  );

  // Set dock icon in dev mode — packaged builds get it from the .app bundle
  if (!app.isPackaged && process.platform === "darwin" && app.dock) {
    app.dock.setIcon(path.join(__dirname, "../../build/icon.png"));
  }

  if (shouldRegisterDevToolsShortcuts(app.isPackaged, diagnosticBuild)) {
    const shortcuts = ["CommandOrControl+Alt+I", "F12", "CommandOrControl+Shift+J"];
    for (const shortcut of shortcuts) {
      const ok = globalShortcut.register(shortcut, () => {
        log("DEVTOOLS", `Shortcut ${shortcut} triggered`);
        openDevToolsWindow();
      });
      log("DEVTOOLS", `Register ${shortcut}: ${ok ? "OK" : "FAILED"}`);
    }
  }
}

if (hasSingleInstanceLock) {
  void app.whenReady().then(initializeApp);
}

// Kill all renderer-owned processes (ACP sessions + node-pty
// terminals). Idempotent and safe to call repeatedly — used by window-all-closed,
// renderer-crash, and OS signal paths. Does NOT touch the WeChat bridge, which
// runs independently of the renderer.
function teardownSessionsAndTerminals(reason: string): void {
  log("CLEANUP", `Teardown sessions/terminals (${reason})`);
  try { acpSessionsIpc.stopAll(); } catch (err) { reportError("CLEANUP", err, { context: "acp-stopAll", reason }); }
  try { void pccRemoteIpc.disposeAllDesktops(); } catch (err) { reportError("CLEANUP", err, { context: "pcc-remote-desktops", reason }); }
  try { filesIpc.disposeAllProjectWatchers(); } catch (err) { reportError("CLEANUP", err, { context: "file-watchers", reason }); }

  for (const [terminalId, term] of terminals) {
    if (term.exited) continue;
    log("CLEANUP", `Killing terminal ${terminalId.slice(0, 8)}`);
    killProcessTree(term.pty);
  }
  terminals.clear();
}

// Hard termination (Ctrl+C in dev, OS shutdown/SIGTERM) bypasses
// window-all-closed, which would otherwise orphan child processes/terminals.
// Kill them, then quit cleanly through the normal lifecycle.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    teardownSessionsAndTerminals(signal);
    app.quit();
  });
}

app.on("before-quit", (event) => {
  if (acpRecoveryE2E || uiE2E) {
    isQuitting = true;
    return;
  }
  if (shouldConfirmQuit()) {
    event.preventDefault();
    requestQuitAfterConfirmation();
    return;
  }
  isQuitting = true;
  flushWindowStateSave();
  if (
    persistenceFlushComplete
    || persistenceFlushInProgress
    || !mainWindow
    || mainWindow.isDestroyed()
  ) {
    if (persistenceFlushInProgress) event.preventDefault();
    return;
  }

  event.preventDefault();
  persistenceFlushInProgress = true;
  void requestRendererPersistenceFlush().finally(() => {
    persistenceFlushComplete = true;
    persistenceFlushInProgress = false;
    app.quit();
  });
});

app.on("will-quit", () => {
  teardownSessionsAndTerminals("will-quit");
  wechatIpc.stopBridge();
  globalShortcut.unregisterAll();
  isQuitting = true;
  notificationsIpc.dispose();
  accountAuthIpc.dispose();
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
  }
  closeLogStream();
});

app.on("window-all-closed", () => {
  // Native macOS apps stay resident after their last window closes and create or
  // restore a window from the Dock's activate event. A real quit still cleans up
  // through will-quit; updater-driven destruction is allowed to continue below.
  if (process.platform === "darwin" && !isQuitting && !getIsInstallingUpdate()) {
    return;
  }
  teardownSessionsAndTerminals("window-all-closed");
  wechatIpc.stopBridge();

  // When quitAndInstall() is running, Squirrel.Mac needs to control the quit lifecycle.
  // Calling app.quit() here would kill the process before the update is applied on macOS.
  if (!getIsInstallingUpdate()) {
    app.quit();
  }
});
