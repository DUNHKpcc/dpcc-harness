import { contextBridge, ipcRenderer, IpcRendererEvent, webUtils } from "electron";
import type {
  AppNotificationActivation,
  AppNotificationBridge,
  AppNotificationPayload,
  AppNotificationShowResult,
} from "@shared/types/notifications";
import { readStoredThemeSource } from "@shared/lib/theme-storage";

interface PreloadDocument {
  documentElement: {
    classList: {
      add: (token: string) => void;
    };
  };
}

interface PreloadStorage {
  getItem: (key: string) => string | null;
}

interface PreloadGlobals {
  document?: PreloadDocument;
  localStorage?: PreloadStorage;
}

import type { ThemeOption as ThemeSource, MacBackgroundEffect } from "@shared/types/settings";
import type { ACPStartCancellationReason } from "@shared/types/acp";

/**
 * The OS UI language, injected by the main process via webPreferences
 * additionalArguments (e.g. "--system-locale=zh-CN"). Lets the renderer's
 * "system" i18n option strictly follow the OS instead of navigator.language.
 */
function readSystemLocale(): string {
  const arg = process.argv.find((a) => a.startsWith("--system-locale="));
  return arg ? arg.slice("--system-locale=".length) : "";
}
const systemLocale = readSystemLocale();

// Early setup wrapped in try/catch so contextBridge.exposeInMainWorld always runs
// even if DOM isn't ready or something else fails above it.
try {
  const globals = globalThis as typeof globalThis & PreloadGlobals;
  const root = globals.document?.documentElement;
  const themeSource = readStoredThemeSource(globals.localStorage);

  // Apply platform + glass classes as early as possible (before React mounts).
  // On Windows, glass support does not mean the user has transparency enabled.
  root?.classList.add(`platform-${process.platform}`);
  ipcRenderer.send("app:set-theme-source", themeSource);
  const transparencyEnabled = (globals.localStorage?.getItem("pcc-agent-transparency") ?? null) !== "false";
  // Transparency effects require Liquid Glass, which only exists on macOS Tahoe+
  // (product version ≥ 26). Pre-Tahoe Macs render opaque — adding the glass class
  // there flashes a translucent gray sidebar before React removes it again.
  let darwinSupportsGlass = false;
  if (process.platform === "darwin") {
    try {
      const ver = process.getSystemVersion?.() ?? "";
      const major = parseInt(ver.split(".")[0], 10);
      darwinSupportsGlass = major >= 26;
    } catch { /* assume unsupported — the orchestrator corrects this after IPC */ }
  }
  const canUseTransparentWindow = darwinSupportsGlass || process.platform === "win32";
  if (canUseTransparentWindow && transparencyEnabled) {
    root?.classList.add("glass-enabled");
  }

  // Push the canonical stored theme to main process before React mounts so the
  // native glass layer and renderer use the same appearance from the first frame.
  ipcRenderer.send("glass:set-theme", themeSource);
} catch (e) {
  console.error("[preload] early setup failed:", e);
}

contextBridge.exposeInMainWorld("claude", {
  systemLocale,
  getGlassSupported: () => ipcRenderer.invoke("app:getGlassSupported"),
  getMacBackgroundEffectSupport: () => ipcRenderer.invoke("app:get-mac-background-effect-support"),
  setThemeSource: (themeSource: ThemeSource) => ipcRenderer.send("app:set-theme-source", themeSource),
  setMacBackgroundEffect: (effect: MacBackgroundEffect) => ipcRenderer.send("app:set-mac-background-effect", effect),
  relaunchApp: () => ipcRenderer.invoke("app:relaunch"),
  setMinWidth: (width: number) => ipcRenderer.send("app:set-min-width", width),
  getAlwaysOnTop: () => ipcRenderer.invoke("app:get-always-on-top"),
  setAlwaysOnTop: (value: boolean) => ipcRenderer.invoke("app:set-always-on-top", value),
  onBeforeClose: (callback: () => Promise<void> | void) => {
    const listener = (_event: IpcRendererEvent, requestId: number) => {
      void Promise.resolve()
        .then(callback)
        .then(
          () => ipcRenderer.send("app:persistence-flushed", requestId, true),
          () => ipcRenderer.send("app:persistence-flushed", requestId, false),
        );
    };
    ipcRenderer.on("app:before-close", listener);
    return () => ipcRenderer.removeListener("app:before-close", listener);
  },
  glass: {
    setTintColor: (tintColor: string | null) =>
      ipcRenderer.send("glass:set-tint-color", tintColor),
    setTheme: (theme: string) =>
      ipcRenderer.send("glass:set-theme", theme),
  },
  onUpstreamRequest: (callback: (data: unknown) => void) => {
    const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
    ipcRenderer.on("usage:upstream-request", listener);
    return () => ipcRenderer.removeListener("usage:upstream-request", listener);
  },
  readFile: (filePath: string) => ipcRenderer.invoke("file:read", filePath),
  previewFile: (filePath: string) => ipcRenderer.invoke("file:preview", filePath),
  calculateFileSize: (filePath: string) => ipcRenderer.invoke("file:calculate-size", filePath),
  // Synchronously resolve the absolute disk path of a File object (e.g. one
  // obtained from a drag-and-drop DataTransfer.files entry). Electron 32+
  // removed File.path; webUtils.getPathForFile is the supported replacement
  // and runs in the preload context so no IPC round-trip is needed.
  getDroppedFilePath: (file: File) => webUtils.getPathForFile(file),
  renameFile: (oldPath: string, newPath: string) => ipcRenderer.invoke("file:rename", { oldPath, newPath }),
  trashItem: (filePath: string) => ipcRenderer.invoke("file:trash", filePath),
  newFile: (filePath: string) => ipcRenderer.invoke("file:new-file", filePath),
  newFolder: (folderPath: string) => ipcRenderer.invoke("file:new-folder", folderPath),
  writeClipboardText: (text: string) => ipcRenderer.invoke("clipboard:write-text", text),
  setBrowserColorScheme: (targetWebContentsId: number, colorScheme: "light" | "dark") =>
    ipcRenderer.invoke("browser:set-color-scheme", { targetWebContentsId, colorScheme }),
  openInEditor: (filePath: string, line?: number, editor?: string) => ipcRenderer.invoke("file:open-in-editor", { filePath, line, editor }),
  openExternal: (url: string) => ipcRenderer.invoke("shell:open-external", url),
  showItemInFolder: (filePath: string) => ipcRenderer.invoke("shell:show-item-in-folder", filePath),
  generateTitle: (message: string, cwd?: string, engine?: string, sessionId?: string) =>
    ipcRenderer.invoke("session:generate-title", { message, cwd, engine, sessionId }),
  onTrayOpenSession: (
    callback: (target: { projectId: string; sessionId: string }) => void,
  ) => {
    const listener = (
      _event: IpcRendererEvent,
      target: { projectId: string; sessionId: string },
    ) => callback(target);
    ipcRenderer.on("tray:open-session", listener);
    return () => ipcRenderer.removeListener("tray:open-session", listener);
  },
  windowActivationReady: () => {
    ipcRenderer.send("app:window-activation-ready");
  },
  menuBar: {
    onNewChatRequested: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on("menu-bar:new-chat", listener);
      return () => ipcRenderer.removeListener("menu-bar:new-chat", listener);
    },
    onOpenSettingsRequested: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on("menu-bar:open-settings", listener);
      return () => ipcRenderer.removeListener("menu-bar:open-settings", listener);
    },
  },
  notifications: {
    show: (payload: AppNotificationPayload) =>
      ipcRenderer.invoke("notifications:show", payload) as Promise<AppNotificationShowResult>,
    dismiss: (id: string) =>
      ipcRenderer.invoke("notifications:dismiss", id),
    dismissSession: (sessionId, kinds) =>
      ipcRenderer.invoke("notifications:dismiss-session", { sessionId, kinds }),
    onActivated: (callback: (activation: AppNotificationActivation) => void) => {
      const listener = (
        _event: IpcRendererEvent,
        activation: AppNotificationActivation,
      ) => callback(activation);
      ipcRenderer.on("notifications:activated", listener);
      return () => ipcRenderer.removeListener("notifications:activated", listener);
    },
  } satisfies AppNotificationBridge,
  projects: {
    list: () => ipcRenderer.invoke("projects:list"),
    create: (spaceId?: string) => ipcRenderer.invoke("projects:create", spaceId),
    createDev: (name: string, spaceId?: string) => ipcRenderer.invoke("projects:create-dev", name, spaceId),
    delete: (projectId: string) => ipcRenderer.invoke("projects:delete", projectId),
    rename: (projectId: string, name: string) => ipcRenderer.invoke("projects:rename", projectId, name),
    updateSpace: (projectId: string, spaceId: string) => ipcRenderer.invoke("projects:update-space", projectId, spaceId),
    updateIcon: (projectId: string, icon: string | null, iconType: "emoji" | "lucide" | null) => ipcRenderer.invoke("projects:update-icon", projectId, icon, iconType),
    reorder: (projectId: string, targetProjectId: string) => ipcRenderer.invoke("projects:reorder", projectId, targetProjectId),
  },
  sessions: {
    save: (data: unknown, options?: { restoreDeleted?: boolean }) =>
      ipcRenderer.invoke("sessions:save", data, options),
    load: (projectId: string, sessionId: string) => ipcRenderer.invoke("sessions:load", projectId, sessionId),
    list: (projectId: string) => ipcRenderer.invoke("sessions:list", projectId),
    delete: (projectId: string, sessionId: string) => ipcRenderer.invoke("sessions:delete", projectId, sessionId),
    search: (projectIds: string[], query: string) => ipcRenderer.invoke("sessions:search", { projectIds, query }),
    updateMeta: (projectId: string, sessionId: string, patch: { pinned?: boolean; folderId?: string | null; branch?: string }) =>
      ipcRenderer.invoke("sessions:update-meta", { projectId, sessionId, patch }),
  },
  folders: {
    list: (projectId: string) => ipcRenderer.invoke("folders:list", projectId),
    create: (projectId: string, name: string) => ipcRenderer.invoke("folders:create", { projectId, name }),
    delete: (projectId: string, folderId: string) => ipcRenderer.invoke("folders:delete", { projectId, folderId }),
    rename: (projectId: string, folderId: string, name: string) => ipcRenderer.invoke("folders:rename", { projectId, folderId, name }),
    pin: (projectId: string, folderId: string, pinned: boolean) => ipcRenderer.invoke("folders:pin", { projectId, folderId, pinned }),
  },
  spaces: {
    list: () => ipcRenderer.invoke("spaces:list"),
    save: (spaces: unknown) => ipcRenderer.invoke("spaces:save", spaces),
  },
  ccSessions: {
    list: (projectPath: string) => ipcRenderer.invoke("cc-sessions:list", projectPath),
    import: (projectPath: string, ccSessionId: string) => ipcRenderer.invoke("cc-sessions:import", projectPath, ccSessionId),
  },
  ccConfig: {
    effective: () => ipcRenderer.invoke("cc-config:effective"),
    models: () => ipcRenderer.invoke("cc-config:models"),
    probeModels: (input: { baseUrl: string; token: string }) => ipcRenderer.invoke("cc-config:probe-models", input),
  },
  files: {
    list: (cwd: string) => ipcRenderer.invoke("files:list", cwd),
    listAll: (cwd: string) => ipcRenderer.invoke("files:list-all", cwd),
    watch: (cwd: string) => ipcRenderer.invoke("files:watch", cwd),
    unwatch: (cwd: string) => ipcRenderer.invoke("files:unwatch", cwd),
    calculateDeepSize: (cwd: string, paths: string[]) => ipcRenderer.invoke("files:calculate-deep-size", { cwd, paths }),
    readMultiple: (cwd: string, paths: string[], deepPaths?: Set<string>) => ipcRenderer.invoke("files:read-multiple", { cwd, paths, deepPaths: deepPaths ? Array.from(deepPaths) : undefined }),
    onChanged: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("files:changed", listener);
      return () => ipcRenderer.removeListener("files:changed", listener);
    },
  },
  git: {
    discoverRepos: (projectPath: string) => ipcRenderer.invoke("git:discover-repos", projectPath),
    status: (cwd: string) => ipcRenderer.invoke("git:status", cwd),
    stage: (cwd: string, files: string[]) => ipcRenderer.invoke("git:stage", { cwd, files }),
    unstage: (cwd: string, files: string[]) => ipcRenderer.invoke("git:unstage", { cwd, files }),
    stageAll: (cwd: string) => ipcRenderer.invoke("git:stage-all", cwd),
    unstageAll: (cwd: string) => ipcRenderer.invoke("git:unstage-all", cwd),
    discard: (cwd: string, files: string[]) => ipcRenderer.invoke("git:discard", { cwd, files }),
    commit: (cwd: string, message: string) => ipcRenderer.invoke("git:commit", { cwd, message }),
    branches: (cwd: string) => ipcRenderer.invoke("git:branches", cwd),
    checkout: (cwd: string, branch: string) => ipcRenderer.invoke("git:checkout", { cwd, branch }),
    createBranch: (cwd: string, name: string) => ipcRenderer.invoke("git:create-branch", { cwd, name }),
    createWorktree: (cwd: string, path: string, branch: string, fromRef?: string) => ipcRenderer.invoke("git:create-worktree", { cwd, path, branch, fromRef }),
    removeWorktree: (cwd: string, path: string, force?: boolean) => ipcRenderer.invoke("git:remove-worktree", { cwd, path, force }),
    pruneWorktrees: (cwd: string) => ipcRenderer.invoke("git:prune-worktrees", cwd),
    push: (cwd: string) => ipcRenderer.invoke("git:push", cwd),
    pull: (cwd: string) => ipcRenderer.invoke("git:pull", cwd),
    fetch: (cwd: string) => ipcRenderer.invoke("git:fetch", cwd),
    diffFile: (cwd: string, file: string, staged: boolean) => ipcRenderer.invoke("git:diff-file", { cwd, file, staged }),
    diffStat: (cwd: string) => ipcRenderer.invoke("git:diff-stat", cwd) as Promise<{ additions: number; deletions: number }>,
    log: (cwd: string, count?: number) => ipcRenderer.invoke("git:log", { cwd, count }),
    generateCommitMessage: (cwd: string, engine?: string, sessionId?: string) =>
      ipcRenderer.invoke("git:generate-commit-message", { cwd, engine, sessionId }),
  },
  terminal: {
    create: (options: { cwd?: string; cols?: number; rows?: number; spaceId?: string }) => ipcRenderer.invoke("terminal:create", options),
    shellOptions: () => ipcRenderer.invoke("terminal:shell-options"),
    validateShellPath: (shellPath: string) => ipcRenderer.invoke("terminal:validate-shell-path", shellPath),
    selectShell: () => ipcRenderer.invoke("terminal:select-shell"),
    list: () => ipcRenderer.invoke("terminal:list"),
    snapshot: (terminalId: string) => ipcRenderer.invoke("terminal:snapshot", terminalId),
    write: (terminalId: string, data: string) => ipcRenderer.invoke("terminal:write", { terminalId, data }),
    resize: (terminalId: string, cols: number, rows: number) => ipcRenderer.invoke("terminal:resize", { terminalId, cols, rows }),
    destroy: (terminalId: string) => ipcRenderer.invoke("terminal:destroy", terminalId),
    destroySpace: (spaceId: string) => ipcRenderer.invoke("terminal:destroy-space", spaceId),
    onData: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("terminal:data", listener);
      return () => ipcRenderer.removeListener("terminal:data", listener);
    },
    onExit: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("terminal:exit", listener);
      return () => ipcRenderer.removeListener("terminal:exit", listener);
    },
  },
  acp: {
    log: (label: string, data: unknown) => ipcRenderer.send("acp:log", label, data),
    start: (options: { agentId: string; cwd: string; mcpServers?: unknown[]; initialConfigOptions?: unknown[] }) => ipcRenderer.invoke("acp:start", options),
    authenticate: (sessionId: string, methodId: string) =>
      ipcRenderer.invoke("acp:authenticate", { sessionId, methodId }),
    prompt: (sessionId: string, text: string, images?: unknown[]) =>
      ipcRenderer.invoke("acp:prompt", { sessionId, text, images }),
    stop: (sessionId: string) => ipcRenderer.invoke("acp:stop", sessionId),
    reloadSession: (sessionId: string, mcpServers?: unknown[], cwd?: string) =>
      ipcRenderer.invoke("acp:reload-session", { sessionId, mcpServers, cwd }),
    reviveSession: (options: { agentId: string; cwd: string; sessionId?: string; agentSessionId?: string; mcpServers?: unknown[]; initialConfigOptions?: unknown[] }) =>
      ipcRenderer.invoke("acp:revive-session", options),
    cancel: (sessionId: string) => ipcRenderer.invoke("acp:cancel", sessionId),
    abortPendingStart: (reason?: ACPStartCancellationReason) =>
      ipcRenderer.invoke("acp:abort-pending-start", reason),
    respondPermission: (sessionId: string, requestId: string, optionId: string) =>
      ipcRenderer.invoke("acp:permission_response", { sessionId, requestId, optionId }),
    setConfig: (sessionId: string, configId: string, value: string) =>
      ipcRenderer.invoke("acp:set-config", { sessionId, configId, value }),
    attachRenderer: (sessionId: string) =>
      ipcRenderer.invoke("acp:attach-renderer", sessionId),
    getConfigOptions: (sessionId: string) =>
      ipcRenderer.invoke("acp:get-config-options", sessionId),
    getAvailableCommands: (sessionId: string) =>
      ipcRenderer.invoke("acp:get-available-commands", sessionId),
    onEvent: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("acp:event", listener);
      return () => ipcRenderer.removeListener("acp:event", listener);
    },
    onPermissionRequest: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("acp:permission_request", listener);
      return () => ipcRenderer.removeListener("acp:permission_request", listener);
    },
    onTurnComplete: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("acp:turn_complete", listener);
      return () => ipcRenderer.removeListener("acp:turn_complete", listener);
    },
    onTurnTransportError: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("acp:turn_transport_error", listener);
      return () => ipcRenderer.removeListener("acp:turn_transport_error", listener);
    },
    onExit: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("acp:exit", listener);
      return () => ipcRenderer.removeListener("acp:exit", listener);
    },
  },
  mcp: {
    list: () => ipcRenderer.invoke("mcp:list"),
    add: (server: unknown) => ipcRenderer.invoke("mcp:add", server),
    remove: (name: string) => ipcRenderer.invoke("mcp:remove", name),
    authenticate: (serverName: string, serverUrl: string) => ipcRenderer.invoke("mcp:authenticate", { serverName, serverUrl }),
    authStatus: (serverName: string) => ipcRenderer.invoke("mcp:auth-status", serverName),
    probe: (servers: unknown[]) => ipcRenderer.invoke("mcp:probe", servers),
  },
  plugins: {
    skills: {
      search: (query: string) => ipcRenderer.invoke("plugins:skills:search", query),
      listInstalled: () => ipcRenderer.invoke("plugins:skills:list-installed"),
      install: (request: unknown) => ipcRenderer.invoke("plugins:skills:install", request),
      remove: (id: string) => ipcRenderer.invoke("plugins:skills:remove", id),
    },
    piPackages: {
      search: (query: unknown) => ipcRenderer.invoke("plugins:pi-packages:search", query),
      listInstalled: () => ipcRenderer.invoke("plugins:pi-packages:list-installed"),
      install: (request: unknown) => ipcRenderer.invoke("plugins:pi-packages:install", request),
      setEnabled: (id: string, enabled: boolean) =>
        ipcRenderer.invoke("plugins:pi-packages:set-enabled", id, enabled),
      remove: (id: string) => ipcRenderer.invoke("plugins:pi-packages:remove", id),
    },
    mcp: {
      list: (query: string) => ipcRenderer.invoke("plugins:mcp:list", query),
      listInstalled: () => ipcRenderer.invoke("plugins:mcp:list-installed"),
      install: (request: unknown) => ipcRenderer.invoke("plugins:mcp:install", request),
    },
  },
  agents: {
    list: () => ipcRenderer.invoke("agents:list"),
    save: (agent: unknown) => ipcRenderer.invoke("agents:save", agent),
    delete: (id: string) => ipcRenderer.invoke("agents:delete", id),
    updateCachedConfig: (agentId: string, configOptions: unknown[]) =>
      ipcRenderer.invoke("agents:update-cached-config", agentId, configOptions),
    updateCachedSlashCommands: (agentId: string, commands: unknown[]) =>
      ipcRenderer.invoke("agents:update-cached-commands", agentId, commands),
    checkBinaries: (agents: Array<{ id: string; binary: Record<string, { cmd: string; args?: string[] }> }>) =>
      ipcRenderer.invoke("agents:check-binaries", agents),
    getPlatformKeys: () => ipcRenderer.invoke("agents:get-platform-keys"),
    getPiRuntimeStatus: () => ipcRenderer.invoke("agents:get-pi-runtime-status"),
    refreshPiModelCache: () => ipcRenderer.invoke("agents:refresh-pi-model-cache"),
    listPiDraftCommands: (cwd: string) =>
      ipcRenderer.invoke("agents:list-pi-draft-commands", cwd),
  },
  settings: {
    get: () => ipcRenderer.invoke("settings:get"),
    set: (patch: Record<string, unknown>) => ipcRenderer.invoke("settings:set", patch),
    onChanged: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("settings:changed", listener);
      return () => ipcRenderer.removeListener("settings:changed", listener);
    },
  },
  wechat: {
    getState: () => ipcRenderer.invoke("wechat:get-state"),
    setConfig: (patch: Record<string, unknown>) => ipcRenderer.invoke("wechat:set-config", patch),
    login: () => ipcRenderer.invoke("wechat:login"),
    cancelLogin: () => ipcRenderer.invoke("wechat:cancel-login"),
    logout: () => ipcRenderer.invoke("wechat:logout"),
    start: () => ipcRenderer.invoke("wechat:start"),
    stop: () => ipcRenderer.invoke("wechat:stop"),
    reconnect: () => ipcRenderer.invoke("wechat:reconnect"),
    send: (args: { sessionId: string; text: string }) => ipcRenderer.invoke("wechat:send", args),
    cancel: (args: { sessionId: string }) => ipcRenderer.invoke("wechat:cancel", args),
    onEvent: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("wechat:event", listener);
      return () => ipcRenderer.removeListener("wechat:event", listener);
    },
  },
  account: {
    getConfig: () => ipcRenderer.invoke("account:config"),
    getStatus: () => ipcRenderer.invoke("account:status"),
    getBalance: () => ipcRenderer.invoke("account:balance"),
    getOverview: () => ipcRenderer.invoke("account:overview"),
    getModels: () => ipcRenderer.invoke("account:models"),
    getCachedUsageStats: () => ipcRenderer.invoke("account:usageStatsCached"),
    getUsageStats: (force?: boolean) => ipcRenderer.invoke("account:usageStats", force),
  },
  accountAuth: {
    getStatus: () => ipcRenderer.invoke("account-auth:get-status"),
    beginAuthorization: () => ipcRenderer.invoke("account-auth:begin"),
    cancelAuthorization: () => ipcRenderer.invoke("account-auth:cancel"),
    reauthorize: () => ipcRenderer.invoke("account-auth:reauthorize"),
    continueAsGuest: () => ipcRenderer.invoke("account-auth:continue-as-guest"),
    logoutAndRevoke: () => ipcRenderer.invoke("account-auth:logout-and-revoke"),
    clearLocalAuthorization: () => ipcRenderer.invoke("account-auth:clear-local"),
    onChanged: (callback: (data: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on("account-auth:changed", listener);
      return () => ipcRenderer.removeListener("account-auth:changed", listener);
    },
  },
  jira: {
    getConfig: (projectId: string) => ipcRenderer.invoke("jira:get-config", projectId),
    saveConfig: (projectId: string, config: unknown) =>
      ipcRenderer.invoke("jira:save-config", { projectId, config }),
    deleteConfig: (projectId: string) => ipcRenderer.invoke("jira:delete-config", projectId),
    authenticate: (instanceUrl: string, method: "oauth" | "apitoken", apiToken?: string, email?: string) =>
      ipcRenderer.invoke("jira:authenticate", { instanceUrl, method, apiToken, email }),
    authStatus: (instanceUrl: string) => ipcRenderer.invoke("jira:auth-status", instanceUrl),
    logout: (instanceUrl: string) => ipcRenderer.invoke("jira:logout", instanceUrl),
    getProjects: (instanceUrl: string) => ipcRenderer.invoke("jira:get-projects", instanceUrl),
    getBoards: (params: { instanceUrl: string; projectKey?: string }) =>
      ipcRenderer.invoke("jira:get-boards", params),
    getBoardConfiguration: (params: { instanceUrl: string; boardId: string }) =>
      ipcRenderer.invoke("jira:get-board-configuration", params),
    getSprints: (params: { instanceUrl: string; boardId: string }) =>
      ipcRenderer.invoke("jira:get-sprints", params),
    getIssues: (params: { instanceUrl: string; boardId: string; sprintId?: string; maxResults?: number }) =>
      ipcRenderer.invoke("jira:get-issues", params),
    getComments: (params: { instanceUrl: string; issueKey: string }) =>
      ipcRenderer.invoke("jira:get-comments", params),
    getTransitions: (params: { instanceUrl: string; issueKey: string }) =>
      ipcRenderer.invoke("jira:get-transitions", params),
    transitionIssue: (params: { instanceUrl: string; issueKey: string; transitionId: string }) =>
      ipcRenderer.invoke("jira:transition-issue", params),
  },
  speech: {
    startNativeDictation: () => ipcRenderer.invoke("speech:start-native-dictation"),
    getPlatform: () => ipcRenderer.invoke("speech:get-platform"),
    requestMicPermission: () => ipcRenderer.invoke("speech:request-mic-permission"),
  },
  updater: {
    onUpdateAvailable: (cb: (info: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, info: unknown) => cb(info);
      ipcRenderer.on("updater:update-available", listener);
      return () => ipcRenderer.removeListener("updater:update-available", listener);
    },
    onDownloadProgress: (cb: (progress: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, progress: unknown) => cb(progress);
      ipcRenderer.on("updater:download-progress", listener);
      return () => ipcRenderer.removeListener("updater:download-progress", listener);
    },
    onUpdateDownloaded: (cb: (info: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, info: unknown) => cb(info);
      ipcRenderer.on("updater:update-downloaded", listener);
      return () => ipcRenderer.removeListener("updater:update-downloaded", listener);
    },
    onInstallError: (cb: (error: { code?: string; message: string }) => void) => {
      const listener = (_event: IpcRendererEvent, error: { code?: string; message: string }) => cb(error);
      ipcRenderer.on("updater:install-error", listener);
      return () => ipcRenderer.removeListener("updater:install-error", listener);
    },
    download: () => ipcRenderer.invoke("updater:download"),
    install: () => ipcRenderer.invoke("updater:install") as Promise<{ ok: boolean; cancelled?: boolean }>,
    check: () => ipcRenderer.invoke("updater:check"),
    currentVersion: () => ipcRenderer.invoke("updater:current-version") as Promise<string>,
    isPreRelease: () => ipcRenderer.invoke("updater:is-prerelease") as Promise<{
      isPreRelease: boolean;
      version: string;
      releaseUrl: string | null;
    }>,
    onPreReleaseStatus: (cb: (info: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, info: unknown) => cb(info);
      ipcRenderer.on("updater:prerelease-status", listener);
      return () => ipcRenderer.removeListener("updater:prerelease-status", listener);
    },
  },
  pccRemote: {
    getStatus: () => ipcRenderer.invoke("pcc-remote:get-status"),
    getPerformance: (profileId: string) => ipcRenderer.invoke("pcc-remote:performance", profileId),
    getClaudeAccount: (profileId: string, options?: unknown) =>
      ipcRenderer.invoke("pcc-remote:claude-account", profileId, options),
    saveSettings: (settings: unknown) => ipcRenderer.invoke("pcc-remote:save-settings", settings),
    doctor: (request: unknown) => ipcRenderer.invoke("pcc-remote:doctor", request),
    provision: (request: unknown) => ipcRenderer.invoke("pcc-remote:provision", request),
    onProvisionProgress: (cb: (event: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => cb(data);
      ipcRenderer.on("pcc-remote:provision-progress", listener);
      return () => ipcRenderer.removeListener("pcc-remote:provision-progress", listener);
    },
    listSshHosts: () => ipcRenderer.invoke("pcc-remote:list-ssh-hosts"),
    pickBinary: () => ipcRenderer.invoke("pcc-remote:pick-binary"),
    probeDesktop: (profileId: string) => ipcRenderer.invoke("pcc-remote:desktop-probe", profileId),
    startDesktop: (request: unknown) => ipcRenderer.invoke("pcc-remote:desktop-start", request),
    stopDesktop: (sessionId: string) => ipcRenderer.invoke("pcc-remote:desktop-stop", sessionId),
    provisionDesktop: (request: unknown) => ipcRenderer.invoke("pcc-remote:desktop-provision", request),
    launchDesktopApp: (request: unknown) => ipcRenderer.invoke("pcc-remote:desktop-launch-app", request),
    openNativeRdp: (request: unknown) => ipcRenderer.invoke("pcc-remote:desktop-open-native-rdp", request),
    onDesktopStatus: (cb: (event: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => cb(data);
      ipcRenderer.on("pcc-remote:desktop-status", listener);
      return () => ipcRenderer.removeListener("pcc-remote:desktop-status", listener);
    },
    onDesktopProvisionProgress: (cb: (event: unknown) => void) => {
      const listener = (_event: IpcRendererEvent, data: unknown) => cb(data);
      ipcRenderer.on("pcc-remote:desktop-provision-progress", listener);
      return () => ipcRenderer.removeListener("pcc-remote:desktop-provision-progress", listener);
    },
  },
});

// This bridge is exposed only for the explicit two-process recovery test. It is
// absent from normal renderer globals, and main refuses this mode when packaged.
const isAcpRecoveryTest = process.env.HARNSS_E2E_MODE === "acp-recovery"
  || process.argv.some((value) => value === "--test-mode=acp-recovery");
if (isAcpRecoveryTest) {
  contextBridge.exposeInMainWorld("__harnssE2e", {
    getConfig: () => ipcRenderer.invoke("harnss:e2e:get-config"),
    writeResult: (result: unknown) => ipcRenderer.invoke("harnss:e2e:write-result", result),
    runtimeSnapshot: () => ipcRenderer.invoke("harnss:e2e:runtime-snapshot"),
    terminateRuntime: (internalId: string) => ipcRenderer.invoke("harnss:e2e:terminate-runtime", internalId),
    normalizeSession: (session: unknown) => ipcRenderer.invoke("harnss:e2e:normalize-session", session),
    shutdown: (exitCode?: number) => ipcRenderer.invoke("harnss:e2e:shutdown", exitCode ?? 0),
  });
}
