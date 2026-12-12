import { once } from "node:events";
import { WebSocketServer } from "ws";
import { test, expect } from "./fixtures/electron-app";
import { configureRenderer, seedProjectAndSession } from "./helpers/app-state";

test.beforeEach(async ({ page, electronApp }) => {
  await page.setViewportSize({ width: 2500, height: 920 });
  await configureRenderer(page);
  await seedProjectAndSession(page);
  await page.evaluate(async () => {
    for (const id of ["alpha", "beta"]) {
      await window.claude.agents.save({
        id: "pcc-remote:" + id, name: "Desktop " + id, engine: "acp", binary: "fixture-cc-remote",
      });
    }
  });
  await electronApp.evaluate(({ ipcMain }) => {
    for (const suffix of ["desktop-start", "desktop-probe", "desktop-stop", "performance"]) {
      ipcMain.removeHandler("pcc-remote:" + suffix);
    }
    ipcMain.handle("pcc-remote:performance", () => ({ ok: false, error: "profile_unavailable" }));
    ipcMain.handle("pcc-remote:desktop-probe", (_, profileId) => ({
      ok: true,
      probe: {
        os: "linux", hostname: "host-" + profileId, recommendedProtocol: "vnc",
        linux: {
          existingVncPorts: [5902], existingDisplays: [":0", ":2"], vncDisplays: { 5902: ":2" },
          hasXvfb: true, hasX11vnc: true, hasXauth: true, windowManagers: [],
        },
      },
    }));
    ipcMain.handle("pcc-remote:desktop-stop", (_, id) => {
      ipcMain.emit("test:stop-" + id);
      return { ok: true };
    });
    ipcMain.handle("pcc-remote:desktop-start", (_, { profileId }) => new Promise((resolve) => {
      ipcMain.once("test:finish-start", (wsUrl) => resolve({
        ok: true,
        session: {
          sessionId: "session-" + profileId, profileId, os: "linux", protocol: "vnc",
          mode: "existing-vnc", wsUrl, remotePort: 5902, remoteDisplay: ":2",
        },
      }));
    }));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-sidebar-top-actions="true"]').getByRole("button", { name: "New Chat", exact: true }).click();
  await page.locator('button[aria-haspopup="menu"]:has([data-pi-logo="official-badge"])').click();
  await page.getByRole("menuitem", { name: "Desktop alpha" }).click();
  await page.getByRole("button", { name: /Open desktop/ }).click();
  await expect(page.getByText("host-alpha", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Connect to Existing VNC" }).click();
  await expect.poll(() => electronApp.evaluate(({ ipcMain }) => ipcMain.listenerCount("test:finish-start"))).toBe(1);
});

for (const action of ["close", "switch"]) {
  test("disposes a delayed desktop after " + action, async ({ page, electronApp }) => {
    if (action === "close") {
      await page.getByRole("button", { name: "Remote Desktop", exact: true }).click();
    } else {
      await page.getByRole("button", { name: "Desktop beta" }).click();
      await expect(page.getByText("host-beta", { exact: true })).toBeVisible();
    }
    await expect(page.getByText("host-alpha", { exact: true })).toHaveCount(0);
    await electronApp.evaluate(({ ipcMain }) => new Promise<void>((resolve) => {
      ipcMain.once("test:stop-session-alpha", () => resolve());
      ipcMain.emit("test:finish-start", "ws://127.0.0.1:1");
    }));
    if (action === "close") {
      await page.getByRole("button", { name: "Remote Desktop", exact: true }).click();
      await expect(page.getByText("host-alpha", { exact: true })).toBeVisible();
    } else {
      await expect(page.getByRole("button", { name: "Connect to Existing VNC" })).toBeVisible();
    }
  });
}

test("noVNC resumes the same authentication challenge only on submit", async ({ page, electronApp }) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    let connections = 0;
    let replies = 0;
    server.on("connection", (socket) => {
      connections++;
      socket.send(Buffer.from("RFB 003.008\n"));
      let step = 0;
      socket.on("message", () => {
        step++;
        if (step === 1) socket.send(Buffer.from([1, 2]));
        else if (step === 2) socket.send(Buffer.alloc(16));
        else replies++;
      });
    });
    await electronApp.evaluate(({ ipcMain }, port) => {
      ipcMain.emit("test:finish-start", "ws://127.0.0.1:" + port);
    }, address.port);
    const input = page.getByPlaceholder("Enter VNC password");
    await input.pressSequentially("fixture", { delay: 30 });
    expect(connections).toBe(1);
    expect(replies).toBe(0);
    await input.press("Enter");
    await expect.poll(() => replies).toBe(1);
    expect(connections).toBe(1);
    await expect(input).toHaveCount(0);
  } finally {
    for (const client of server.clients) client.terminate();
    server.close();
  }
});

test("desktop card mirrors only the connected host and focuses without reconnecting", async ({ page, electronApp }) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    let connections = 0;
    server.on("connection", (socket) => {
      connections++;
      socket.send(Buffer.from("RFB 003.008\n"));
      let step = 0;
      socket.on("message", () => {
        step++;
        if (step === 1) socket.send(Buffer.from([1, 1]));
        if (step === 2) socket.send(Buffer.alloc(4));
        if (step === 3) {
          // RFB ServerInit: 16 × 9, 32-bit true color and an empty name.
          socket.send(Buffer.from([
            0, 16, 0, 9, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0, 0, 0, 0, 0,
          ]));
        }
      });
    });
    await electronApp.evaluate(({ ipcMain }, port) => {
      ipcMain.emit("test:finish-start", "ws://127.0.0.1:" + port);
    }, address.port);
    const card = page.locator('[data-slot="pcc-remote-desktop-card"]');
    const preview = card.locator("canvas");
    await expect(preview).toBeVisible();
    const desktop = page.locator('[data-slot="remote-desktop-panel"] canvas');
    for (const red of [51, 204]) {
      await desktop.evaluate((source: HTMLCanvasElement, channel) => {
        const ctx = source.getContext("2d");
        if (!ctx) throw new Error("Missing desktop surface");
        ctx.fillStyle = "rgb(" + channel + ", 0, 0)";
        ctx.fillRect(0, 0, source.width, source.height);
      }, red);
      await expect.poll(() => preview.evaluate((target: HTMLCanvasElement) =>
        target.getContext("2d")?.getImageData(96, 54, 1, 1).data[0])).toBe(red);
    }
    await card.click();
    await expect(desktop).toBeFocused();
    expect(connections).toBe(1);
    await page.getByRole("button", { name: "Desktop beta" }).click();
    await expect(page.getByText("host-beta", { exact: true })).toBeVisible();
    await expect(card).toBeVisible();
    await expect(preview).toHaveCount(0);
  } finally {
    for (const client of server.clients) client.terminate();
    server.close();
  }
});
