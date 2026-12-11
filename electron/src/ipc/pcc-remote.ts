import { BrowserWindow, dialog, ipcMain, shell } from "electron";
import {
  getPccRemoteStatus,
  listSshConfigHosts,
  runPccRemoteDoctor,
  savePccRemoteSettings,
  syncPccRemoteAgents,
} from "../lib/pcc-remote-config";
import { runPccRemoteProvision } from "../lib/pcc-remote-provision";
import { getPccRemotePerformance } from "../lib/pcc-remote-performance";
import { getPccRemoteClaudeAccount } from "../lib/pcc-remote-account";
import {
  launchPccRemoteDesktopApp,
  openPccRemoteNativeRdp,
  probePccRemoteDesktop,
  provisionPccRemoteDesktop,
  startPccRemoteDesktop,
  stopAllPccRemoteDesktops,
  stopPccRemoteDesktop,
} from "../lib/pcc-remote-desktop";
import { safeSend } from "../lib/safe-send";
import { reportError } from "../lib/error-utils";

export function disposeAllDesktops(): Promise<void> {
  return stopAllPccRemoteDesktops();
}

export function register(getMainWindow: () => BrowserWindow | null): void {
  // Re-sync enabled PCC Remote profiles on startup so moved/upgraded packaged
  // binaries stay linked to the current app resources path.
  void syncPccRemoteAgents().catch((err) => {
    reportError("PCC_REMOTE_STARTUP_SYNC", err);
  });

  ipcMain.handle("pcc-remote:get-status", async () => {
    return getPccRemoteStatus();
  });

  ipcMain.handle("pcc-remote:performance", (_event, profileId: unknown) => {
    return getPccRemotePerformance(profileId);
  });

  ipcMain.handle("pcc-remote:claude-account", (_event, profileId: unknown, options: unknown) => {
    return getPccRemoteClaudeAccount(profileId, options);
  });

  ipcMain.handle("pcc-remote:save-settings", async (_event, settings: unknown) => {
    return savePccRemoteSettings(settings);
  });

  ipcMain.handle("pcc-remote:doctor", async (_event, request: unknown) => {
    return runPccRemoteDoctor(request);
  });

  ipcMain.handle("pcc-remote:provision", async (_event, request: unknown) => {
    return runPccRemoteProvision(request, {
      onProgress: (progress) => {
        safeSend(getMainWindow, "pcc-remote:provision-progress", progress);
      },
    });
  });

  ipcMain.handle("pcc-remote:list-ssh-hosts", () => {
    return listSshConfigHosts();
  });

  ipcMain.handle("pcc-remote:pick-binary", async () => {
    const win = getMainWindow();
    const dialogOptions: Electron.OpenDialogOptions = {
      title: "Select PCC Remote Executable",
      properties: ["openFile"],
      ...(process.platform === "win32"
        ? { filters: [{ name: "Executable", extensions: ["exe", "cmd"] }] }
        : {}),
    };
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }
    return { canceled: false, path: result.filePaths[0] };
  });

  ipcMain.handle("pcc-remote:desktop-probe", async (_event, profileId: unknown) => {
    return probePccRemoteDesktop(profileId);
  });

  ipcMain.handle("pcc-remote:desktop-start", async (_event, request: unknown) => {
    return startPccRemoteDesktop(request, {
      onStatus: (status) => {
        safeSend(getMainWindow, "pcc-remote:desktop-status", status);
      },
    });
  });

  ipcMain.handle("pcc-remote:desktop-stop", async (_event, sessionId: unknown) => {
    return stopPccRemoteDesktop(sessionId);
  });

  ipcMain.handle("pcc-remote:desktop-provision", async (_event, request: unknown) => {
    return provisionPccRemoteDesktop(request, {
      onProgress: (progress) => {
        safeSend(getMainWindow, "pcc-remote:desktop-provision-progress", progress);
      },
    });
  });

  ipcMain.handle("pcc-remote:desktop-launch-app", async (_event, request: unknown) => {
    return launchPccRemoteDesktopApp(request);
  });

  ipcMain.handle("pcc-remote:desktop-open-native-rdp", async (_event, request: unknown) => {
    return openPccRemoteNativeRdp(request, {
      openPath: (filePath) => shell.openPath(filePath),
      onStatus: (status) => {
        safeSend(getMainWindow, "pcc-remote:desktop-status", status);
      },
    });
  });
}
