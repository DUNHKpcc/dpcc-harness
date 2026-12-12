import { test, expect } from "./fixtures/electron-app";
import { configureRenderer, seedProjectAndSession } from "./helpers/app-state";
import {
  FILE_BROWSER_LIST_MIN_WIDTH,
  FILE_BROWSER_PANEL_MIN_WIDTH,
  FILE_BROWSER_PREVIEW_MIN_WIDTH,
} from "../../src/lib/layout/constants";

test("shows the dormant Pi model state on a fresh profile", async ({ page }) => {
  await configureRenderer(page);

  const piCache = await page.evaluate(async () => {
    const agents = await window.claude.agents.list();
    const pi = agents.find((agent) => agent.id === "pi-acp");
    return {
      configCount: pi?.cachedConfigOptions?.length ?? 0,
      commandNames: pi?.cachedSlashCommands?.map((command) => command.name) ?? [],
    };
  });
  expect(piCache.configCount).toBe(0);
  expect(piCache.commandNames).toContain("compact");

  await page.locator('[data-sidebar-top-actions="true"]')
    .getByRole("button", { name: "New Chat", exact: true })
    .click();
  await page.locator('[data-slot="model-thinking-trigger"]').click();

  await expect(page.locator('[data-slot="model-options-dormant"]'))
    .toHaveText("Model options load after your first message");
  await expect(page.locator('[data-slot="model-options-unavailable"]')).toHaveCount(0);
});

test("keeps PCC Remote performance beside the chat and pauses when hidden", async ({ page, electronApp }) => {
  const wide = { width: 1440, height: 850 };
  const narrow = { width: 1080, height: 760 };
  await page.setViewportSize(wide);
  await configureRenderer(page);
  const project = await seedProjectAndSession(page);
  await page.evaluate(async (projectId) => {
    await window.claude.agents.save({
      id: "pcc-remote:performance-fixture",
      name: "PCC Remote Fixture",
      engine: "acp",
      binary: "fixture-cc-remote",
    });
    const original = await window.claude.sessions.load(projectId, "playwright-session");
    if (!original) throw new Error("Missing fixture session");
    await window.claude.sessions.save({
      ...original,
      id: "performance-remote-session",
      title: "Remote Performance Session",
      agentId: "pcc-remote:performance-fixture",
    });
  }, project.id);
  await electronApp.evaluate(({ ipcMain }) => {
    const fixtures = {
      "pcc-remote:claude-account": { ok: true, snapshot: { customGatewayHost: "origin-api.dpccgaming.xyz" } },
      "account-auth:get-status": { status: "connected", account: { displayName: "Fixture User" } },
      "account:config": { hasAccessToken: true, hasToken: false, cacheKey: "remote-fixture" },
      "account:status": { name: "Fixture", logoUrl: "", quotaPerUnit: 500000 },
      "account:overview": {
        balance: { remainingUsd: 42.75, usedUsd: 57.25, totalUsd: 100, unlimited: false },
        subscription: { error: "not_configured" },
      },
      "account:usageStatsCached": {
        totalTokens: 1500, peakDayTokens: 1500, currentStreak: 1,
        days: [{ date: new Date().toISOString().slice(0, 10), tokens: 1500, count: 1 }],
      },
    };
    for (const [channel, value] of Object.entries(fixtures)) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, () => value);
    }
    let calls = 0;
    ipcMain.removeHandler("pcc-remote:performance");
    ipcMain.handle("pcc-remote:performance", (_event, profileId: string) => {
      if (profileId !== "performance-fixture") throw new Error("Unexpected PCC Remote profile");
      calls += 1;
      return {
        ok: true,
        snapshot: {
          sampledAt: Date.now(), platform: "Linux", architecture: "x86_64",
          processor: "Fixture CPU", logicalCores: 8, cpuPercent: 24 + calls,
          memory: { usedBytes: 4 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
          storage: { usedBytes: 100 * 1024 ** 3, totalBytes: 200 * 1024 ** 3 },
          processes: [{ pid: 42, name: "claude", cpuPercent: 23, memoryBytes: 96 * 1024 ** 2 }],
        },
      };
    });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.clock.install();
  await page.locator('[data-sidebar-top-actions="true"]').getByRole("button", { name: "New Chat", exact: true }).click();
  const panel = page.getByRole("region", { name: "Remote performance" });
  await expect(panel).toHaveCount(0);
  await page.locator('button[aria-haspopup="menu"]:has([data-pi-logo="official-badge"])').click();
  await page.getByRole("menuitem", { name: "PCC Remote Fixture" }).click();

  await expect(panel).toContainText("Fixture CPU");
  await expect(panel).toContainText("8 logical cores");
  await expect(panel).toContainText("claude 42");
  const rail = page.locator('[data-slot="pcc-remote-rail"]');
  const desktop = rail.locator(':scope > [data-slot="pcc-remote-desktop-card"]');
  const account = rail.locator(':scope > [data-slot="pcc-remote-dpcc-account"]');
  await expect(account).toContainText("$42.75");
  await expect(desktop).toBeVisible();
  await expect(desktop.locator("canvas")).toHaveCount(0);
  const cards = await rail.locator(":scope > *").evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().toJSON()));
  expect(cards).toHaveLength(3);
  expect(cards[0].bottom).toBeLessThan(cards[1].top);
  expect(cards[1].bottom).toBeLessThan(cards[2].top);
  const cpu = panel.getByRole("progressbar", { name: "CPU" });
  const chat = page.locator('[data-slot="main-chat-content"]');
  const composer = chat.locator("[data-chat-composer]");
  await expect(cpu).toHaveAttribute("value", "25");
  const panelBounds = await panel.boundingBox();
  expect(panelBounds).not.toBeNull();
  for (const area of [chat, composer]) {
    const bounds = await area.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x + bounds!.width).toBeLessThan(panelBounds!.x);
  }
  await page.setViewportSize({ width: wide.width, height: 540 });
  await account.scrollIntoViewIfNeeded();
  await expect(account).toBeInViewport({ ratio: 0.99 });
  expect(await rail.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await page.setViewportSize(wide);
  await page.clock.fastForward(30_000);
  await expect(cpu).toHaveAttribute("value", "26");

  await page.setViewportSize(narrow);
  await expect(panel).toHaveCount(0);
  await expect(rail).toHaveCount(0);
  await expect(chat).toHaveCSS("margin-inline-end", "0px");
  await page.clock.fastForward(60_000);
  await page.getByRole("button", { name: "Toggle Panels" }).click();
  const performanceItem = page.getByRole("menuitem", { name: "Remote performance" });
  await expect(performanceItem).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.setViewportSize(wide);
  await expect(cpu).toHaveAttribute("value", "27");

  await panel.getByRole("button", { name: "Collapse into panel switcher" }).click();
  await expect(panel).toHaveCount(0);
  await page.setViewportSize(narrow);
  await page.clock.fastForward(60_000);
  await page.setViewportSize(wide);
  await page.getByRole("button", { name: "Toggle Panels" }).click();
  await expect(panel).toHaveCount(0);
  await performanceItem.click();
  await expect(cpu).toHaveAttribute("value", "28");

  // Reopening a saved session must resolve its own host, including while dormant.
  const remoteSession = page.getByRole("button", { name: "Remote Performance Session", exact: true });
  const piSession = page.getByRole("button", { name: "Playwright Session", exact: true });
  await remoteSession.click();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Collapse into panel switcher" }).click();
  await piSession.click();
  await page.getByRole("button", { name: "Toggle Panels" }).click();
  await expect(performanceItem).toHaveCount(0);
  await page.keyboard.press("Escape");
  await remoteSession.click();
  await expect(panel).toHaveCount(0);
  await page.getByRole("button", { name: "Toggle Panels" }).click();
  await expect(performanceItem).toBeEnabled();
  await performanceItem.click();
  await expect(panel).toContainText("Fixture CPU");

  await piSession.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open in Split View" }).click();
  const splitChats = page.locator('[data-slot="chat-scroll-container"]');
  await expect(splitChats).toHaveCount(2);
  const splitRemoteEntry = page.getByRole("button", { name: "Remote performance", exact: true });
  await expect(splitRemoteEntry).toBeVisible();
  await expect(splitRemoteEntry).toBeDisabled();
  await expect(panel).toHaveCount(0);
  await page.setViewportSize({ width: 2700, height: 850 });
  await expect(splitRemoteEntry).toBeEnabled();
  await expect(desktop).toBeVisible();
  await expect(panel).toContainText("Fixture CPU");
  await page.setViewportSize(wide);
  await expect(splitRemoteEntry).toBeDisabled();
  await remoteSession.click();
  await expect(panel).toContainText("Fixture CPU");
});

test("restores the sidebar from the ACP Agents workspace", async ({ page }) => {
  await configureRenderer(page);

  await page.locator('[data-sidebar-acp-agents-entry="true"]').click();
  const workspace = page.locator('[data-sidebar-workspace="acp-agents"]');
  await expect(workspace).toBeVisible();

  await page.locator('[data-sidebar-toggle="true"]').click();
  const restoreButton = page.locator('[data-sidebar-restore="true"]');
  await expect(restoreButton).toBeVisible();
  await expect(workspace.locator('[data-sidebar-workspace-header="true"]')).toContainText("ACP Agents");
  await restoreButton.click();

  await expect(page.locator('[data-sidebar-acp-agents-entry="true"]')).toBeVisible();
  await expect(restoreButton).toHaveCount(0);
  await expect(workspace).toBeVisible();
});

test("restores the sidebar from the Plugins workspace", async ({ page }) => {
  await configureRenderer(page);

  await page.locator('[data-sidebar-plugin-entry="true"]').click();
  const workspace = page.locator('[data-sidebar-workspace="plugins"]');
  await expect(workspace).toBeVisible();

  await page.locator('[data-sidebar-toggle="true"]').click();
  const restoreButton = page.locator('[data-sidebar-restore="true"]');
  await expect(restoreButton).toBeVisible();
  await expect(workspace.locator('[data-sidebar-workspace-header="true"]')).toContainText("Plugins");
  await restoreButton.click();

  await expect(page.locator('[data-sidebar-plugin-entry="true"]')).toBeVisible();
  await expect(restoreButton).toHaveCount(0);
  await expect(workspace).toBeVisible();
});

test("refreshes a dormant Pi model catalog after account authorization without starting Pi", async ({ electronApp, page }) => {
  const oldModel = "pcc-agent-dpcc-claude/model-old";
  const newModel = "pcc-agent-dpcc-claude/model-new";
  const initialConfig = [{
    id: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: oldModel,
    options: [{ value: oldModel, name: `${oldModel} (DPCC API (Claude))` }],
  }, {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select" as const,
    currentValue: "high",
    options: [
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  }];

  await configureRenderer(page);
  await page.evaluate(async (configOptions) => {
    await window.claude.agents.updateCachedConfig("pi-acp", configOptions);
  }, initialConfig);
  await electronApp.evaluate(({ ipcMain }) => {
    const counters = { refreshCalls: 0, startCalls: 0 };
    (globalThis as typeof globalThis & {
      __harnssPiModelRefreshCounters?: typeof counters;
    }).__harnssPiModelRefreshCounters = counters;

    ipcMain.removeHandler("agents:refresh-pi-model-cache");
    ipcMain.handle("agents:refresh-pi-model-cache", () => {
      counters.refreshCalls += 1;
      return { ok: true, modelCount: 2, updated: false };
    });
    ipcMain.removeHandler("acp:start");
    ipcMain.handle("acp:start", () => {
      counters.startCalls += 1;
      throw new Error("Dormant model refresh must not start Pi");
    });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#root").waitFor();

  await page.locator('[data-sidebar-top-actions="true"]')
    .getByRole("button", { name: "New Chat", exact: true })
    .click();
  const modelTrigger = page.locator('[data-slot="model-thinking-trigger"]');
  await expect(modelTrigger).toContainText("model-old");
  await expect(modelTrigger).toContainText(/high/i);
  await modelTrigger.click();
  await expect(page.locator('[data-slot="model-option-list"]')
    .getByText("model-old", { exact: true })).toBeVisible();
  await expect(page.getByText("model-new", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.evaluate(async (refreshedConfig) => {
    await window.claude.agents.updateCachedConfig("pi-acp", refreshedConfig);
  }, [{
    ...initialConfig[0],
    currentValue: newModel,
    options: [
      { value: oldModel, name: `${oldModel} (DPCC API (Claude))` },
      { value: newModel, name: `${newModel} (DPCC API (Claude))` },
    ],
  }, {
    ...initialConfig[1],
    currentValue: "medium",
  }]);
  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send("account-auth:changed", {
      status: "connected",
      issuer: "https://account.example.test",
      clientId: "pcc-agent-desktop",
      deviceName: "Playwright",
      account: null,
      expiresAt: Date.now() + 60_000,
      scopes: [],
      legacyManual: false,
    });
  });

  await expect.poll(() => electronApp.evaluate(() => (
    globalThis as typeof globalThis & {
      __harnssPiModelRefreshCounters?: { refreshCalls: number; startCalls: number };
    }
  ).__harnssPiModelRefreshCounters)).toEqual({ refreshCalls: 1, startCalls: 0 });
  await expect(modelTrigger).toContainText("model-old");
  await expect(modelTrigger).toContainText(/high/i);
  await modelTrigger.click();
  await expect(page.locator('[data-slot="model-option-list"]')
    .getByText("model-new", { exact: true })).toBeVisible();
  expect(await electronApp.evaluate(() => (
    globalThis as typeof globalThis & {
      __harnssPiModelRefreshCounters?: { refreshCalls: number; startCalls: number };
    }
  ).__harnssPiModelRefreshCounters?.startCalls)).toBe(0);
});

test("opens and renames a persisted session through the sidebar", async ({ page }) => {
  await configureRenderer(page);
  const project = await seedProjectAndSession(page);

  await expect(page.getByText(project.name, { exact: true })).toBeVisible();
  const sessionButton = page.getByRole("button", { name: "Playwright Session", exact: true });
  await sessionButton.click();
  await expect(page.getByText("Inspect the workspace fixture", { exact: true })).toBeVisible();
  await expect(page.getByText("The workspace fixture is ready.", { exact: true })).toBeVisible();

  await sessionButton.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const renameInput = page.locator('[data-session-item-id="playwright-session"] input');
  await renameInput.fill("Renamed by Playwright");
  await renameInput.press("Enter");
  await expect(page.getByRole("button", { name: "Renamed by Playwright", exact: true })).toBeVisible();

  await expect.poll(async () => page.evaluate(async ({ projectId }) => {
    const bridge = (window as typeof window & {
      claude: { sessions: { load: (projectId: string, sessionId: string) => Promise<{ title?: string } | null> } };
    }).claude;
    return (await bridge.sessions.load(projectId, "playwright-session"))?.title;
  }, { projectId: project.id })).toBe("Renamed by Playwright");
});

test("renders ACP prompt failures as one neutral truncated line", async ({ page }) => {
  await configureRenderer(page);
  const now = Date.now();
  const error = "ACP prompt error: Error handling request { jsonrpc: '2.0', id: 12, method: 'session/prompt', params: { sessionId: '01a055a7-c08f-7ab8-a978-e69515084134', prompt: [ [Object] ] } } { code: -32603, message: 'Internal error', data: { details: 'pi compact failed: Nothing to compact (session too small)' } }";
  await seedProjectAndSession(page, {
    messages: [
      { id: "playwright-user", role: "user", content: "Compact the context.", timestamp: now },
      { id: "playwright-acp-error", role: "system", content: error, isError: true, timestamp: now + 1 },
    ],
  });

  await page.getByRole("button", { name: "Playwright Session", exact: true }).click();
  const systemError = page.locator('[data-message-id="playwright-acp-error"] [data-system-error-presentation="compact"]');
  const content = systemError.locator("[data-system-message-content]");

  await expect(systemError).toBeVisible();
  await expect(systemError).toHaveClass(/text-muted-foreground/);
  await expect(content).toHaveAttribute("title", error);
  await expect(content).toHaveCSS("white-space", "nowrap");
  await expect(content.evaluate((element) => element.scrollWidth > element.clientWidth)).resolves.toBe(true);
});

test("opens cached Pi context details without starting a dormant Pi session", async ({ electronApp, page }) => {
  await configureRenderer(page);
  await electronApp.evaluate(({ ipcMain }) => {
    const counters = { startCalls: 0, reviveCalls: 0 };
    (globalThis as typeof globalThis & {
      __harnssPiContextCacheCounters?: typeof counters;
    }).__harnssPiContextCacheCounters = counters;

    ipcMain.removeHandler("acp:start");
    ipcMain.handle("acp:start", () => {
      counters.startCalls += 1;
      throw new Error("Opening cached context must not start Pi");
    });
    ipcMain.removeHandler("acp:revive-session");
    ipcMain.handle("acp:revive-session", () => {
      counters.reviveCalls += 1;
      throw new Error("Opening cached context must not revive Pi");
    });
  });
  const capturedAt = Date.now();
  const contextTimeline = Array.from({ length: 48 }, (_, index) => ({
    id: `context-entry-${index}`,
    kind: index === 0
      ? "user" as const
      : index === 1
        ? "tool" as const
        : index === 2
          ? "custom" as const
          : "assistant" as const,
    label: index === 1 ? "Tool: read" : index === 2 ? "model_change" : null,
    timestamp: capturedAt - 1_000 + index * 10,
    tokenEstimate: 48 + index,
    characterCount: 192 + index,
    excerpt: index === 0
      ? "Inspect the current context details."
      : index === 1
        ? null
        : `Timeline fixture entry ${index}.`,
    excerptTruncated: false,
  }));
  await seedProjectAndSession(page, {
    piContextSnapshots: [
      {
        version: 1,
        id: "pi-context-before-compact",
        capturedAt: capturedAt - 1_000,
        phase: "settled",
        source: "pi-extension",
        model: "pcc-agent/gpt-5.6",
        usedTokens: 48_000,
        contextWindow: 128_000,
        percent: 37.5,
        breakdown: {
          systemPromptTokens: 4_000,
          toolTokens: 3_000,
          conversationTokens: 41_000,
          reservedOutputTokens: 8_000,
          freeTokens: 72_000,
        },
        details: {
          systemPrompt: {
            characterCount: 16_000,
            tokenEstimate: 4_000,
          },
          tools: [
            {
              name: "read",
              description: "Read a tracked project file.",
              tokenEstimate: 96,
            },
          ],
          totalTools: 1,
          omittedTools: 0,
          timeline: contextTimeline,
          totalEntries: contextTimeline.length,
          omittedEntries: 0,
        },
      },
      {
        version: 1,
        id: "pi-context-after-compact",
        capturedAt,
        phase: "compacted",
        source: "pi-extension",
        model: "pcc-agent/gpt-5.6",
        usedTokens: null,
        contextWindow: 128_000,
        percent: null,
        breakdown: {
          systemPromptTokens: 4_000,
          toolTokens: 3_000,
          conversationTokens: 0,
          reservedOutputTokens: 8_000,
          freeTokens: 128_000,
        },
        compaction: {
          reason: "manual",
          tokensBefore: 120_000,
          summary: "Kept the active implementation decisions and next steps.",
        },
      },
    ],
  });

  await page.getByRole("button", { name: "Playwright Session", exact: true }).click();
  const contextEntry = page.locator("[data-context-gauge]");
  await expect(contextEntry).toBeVisible();
  const [entryBox, composerBox] = await Promise.all([
    contextEntry.boundingBox(),
    page.locator("[data-chat-composer]").boundingBox(),
  ]);
  expect(entryBox).not.toBeNull();
  expect(composerBox).not.toBeNull();
  expect((composerBox!.x + composerBox!.width) - (entryBox!.x + entryBox!.width)).toBeLessThanOrEqual(64);
  await contextEntry.click();

  const inspector = page.locator("[data-context-inspector]");
  await expect(inspector).toBeVisible();
  await expect(inspector.locator("[data-context-inspector-header]")).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await expect(page.locator("[data-chat-composer]")).toHaveCount(0);
  await expect(inspector.locator("[data-context-cache-status]")).toHaveText("Cached");
  await expect(inspector.locator("[data-context-snapshot-index]")).toHaveText("Snapshot 2 of 2");
  await expect(inspector).toContainText("Kept the active implementation decisions and next steps.");
  await expect(inspector.getByRole("button", { name: "Compact context" })).toHaveCount(0);

  await inspector.getByRole("tab", { name: "Details", exact: true }).click();
  await expect(inspector.locator("[data-context-detail-system]")).toContainText("4.0k");
  await expect(inspector.locator("[data-context-detail-tools]")).toContainText("Read a tracked project file.");

  await inspector.getByRole("tab", { name: "Timeline", exact: true }).click();
  await expect(inspector.locator("[data-context-timeline-axis]")).toBeVisible();
  await expect(inspector.locator('[data-context-timeline-track="user"]')).toBeVisible();
  await expect(inspector.locator('[data-context-timeline-track="assistant"]')).toBeVisible();
  await expect(inspector.locator('[data-context-timeline-track="tool"]')).toBeVisible();
  await expect(inspector.locator('[data-context-timeline-track="system"]')).toBeVisible();
  const userMarker = inspector.locator('[data-context-timeline-marker][data-context-timeline-category="user"]');
  await userMarker.click();
  await expect(userMarker).toHaveAttribute("aria-pressed", "true");
  await expect(inspector.locator("[data-context-timeline-detail]")).toHaveAttribute(
    "data-context-timeline-entry-id",
    "context-entry-0",
  );
  await expect(inspector.locator("[data-context-timeline-detail]")).toContainText("Inspect the current context details.");
  const toolMarker = inspector.locator('[data-context-timeline-marker][data-context-timeline-category="tool"]');
  await expect(toolMarker).toHaveAttribute("aria-label", /Tool: read/);
  await toolMarker.click();
  await expect(inspector.locator("[data-context-timeline-detail]")).toHaveAttribute(
    "data-context-timeline-entry-id",
    "context-entry-1",
  );
  await expect(inspector.locator("[data-context-timeline-detail]")).toContainText("Tool: read");

  const assistantGroup = inspector
    .locator('[data-context-timeline-marker][data-context-timeline-category="assistant"][data-context-timeline-grouped="true"]')
    .first();
  await expect(assistantGroup).toHaveAttribute("data-context-timeline-group-count", "2");
  const assistantGroupBox = await assistantGroup.boundingBox();
  expect(assistantGroupBox).not.toBeNull();
  expect(assistantGroupBox!.width).toBeGreaterThanOrEqual(28);
  expect(assistantGroupBox!.height).toBeGreaterThanOrEqual(28);
  await assistantGroup.click();
  const timelineGroup = inspector.locator("[data-context-timeline-group]");
  await expect(timelineGroup).toHaveAttribute("data-context-timeline-group-count", "2");
  await expect(timelineGroup.locator("[data-context-timeline-group-entry]")).toHaveCount(2);
  await timelineGroup.locator('[data-context-timeline-group-entry-id="context-entry-3"]').click();
  await expect(inspector.locator("[data-context-timeline-detail]")).toHaveAttribute(
    "data-context-timeline-entry-id",
    "context-entry-3",
  );
  await expect(inspector.locator("[data-context-timeline-detail]")).toContainText("Timeline fixture entry 3.");

  await inspector.locator("[data-context-previous]").click();
  await expect(inspector.locator("[data-context-snapshot-index]")).toHaveText("Snapshot 1 of 2");
  await expect(inspector.locator("[data-context-next]")).toBeEnabled();
  await inspector.getByRole("tab", { name: "Overview", exact: true }).click();
  const usageBar = inspector.locator("[data-context-usage-bar]");
  await expect(usageBar).toHaveAttribute("aria-valuenow", "48000");
  await expect(usageBar.locator("[data-context-usage-used]")).toHaveAttribute("style", /width: 37.5%/);
  await expect(usageBar.locator("[data-context-usage-remaining]")).toHaveAttribute("style", /width: 62.5%/);
  await expect(inspector.locator("[data-context-usage-labels]")).toContainText("Used 48.0k");
  await expect(inspector.locator("[data-context-usage-labels]")).toContainText("Remaining 80.0k");

  await inspector.locator("[data-context-next]").click();
  await expect(inspector.locator("[data-context-snapshot-index]")).toHaveText("Snapshot 2 of 2");
  await expect(usageBar).toHaveAttribute("data-context-usage-unavailable", "true");
  await expect(usageBar).not.toHaveAttribute("aria-valuenow");
  await expect.poll(() => electronApp.evaluate(() => (
    globalThis as typeof globalThis & {
      __harnssPiContextCacheCounters?: { startCalls: number; reviveCalls: number };
    }
  ).__harnssPiContextCacheCounters)).toEqual({ startCalls: 0, reviveCalls: 0 });

  await inspector.locator("[data-context-inspector-close]").click();
  await expect(inspector).toHaveCount(0);
  await expect(page.locator("[data-chat-composer]")).toBeVisible();
});

test("shows the cache-empty state for a dormant Pi session", async ({ page }) => {
  await configureRenderer(page);
  await seedProjectAndSession(page);

  await page.getByRole("button", { name: "Playwright Session", exact: true }).click();
  const contextEntry = page.locator("[data-context-gauge]");
  await expect(contextEntry).toBeVisible();
  await contextEntry.click();

  const inspector = page.locator("[data-context-inspector]");
  await expect(inspector).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await expect(page.locator("[data-chat-composer]")).toHaveCount(0);
  await expect(inspector.locator("[data-context-cache-status]")).toHaveText("Cached");
  await expect(inspector.locator("[data-context-inspector-empty]")).toContainText("No context snapshots yet");
  await expect(inspector).toContainText("Pi has not saved a context snapshot for this session.");
});

test("shows compact model names and brand icons across model surfaces", async ({ electronApp, page }) => {
  const qualifiedModel = "pcc-agent-dpcc-codex/gpt-5.3-codex-spark";
  await configureRenderer(page);
  await page.evaluate(async (model) => {
    await window.claude.agents.updateCachedConfig("pi-acp", [{
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: model, name: `${model} (DPCC API (Codex))` },
        { value: "xai/grok-4.6", name: "Grok 4.6" },
        { value: "anthropic/claude-haiku-4-5", name: "Claude Haiku 4.5" },
      ],
    }]);
  }, qualifiedModel);
  await electronApp.evaluate(({ ipcMain }) => {
    const model = "pcc-agent-dpcc-codex/gpt-5.3-codex-spark";
    const emptyEngine = {
      source: "default" as const,
      providerName: null,
      baseUrl: null,
      maskedToken: null,
      model: null,
    };
    const emptyModels = { source: "default" as const, models: [], error: null };
    ipcMain.removeHandler("cc-config:effective");
    ipcMain.handle("cc-config:effective", () => ({
      claude: { ...emptyEngine },
      codex: { ...emptyEngine },
      pi: { ...emptyEngine, model },
    }));
    ipcMain.removeHandler("cc-config:models");
    ipcMain.handle("cc-config:models", () => ({
      claude: { ...emptyModels },
      codex: { ...emptyModels },
      pi: {
        source: "default",
        models: [model, "xai/grok-4.6", "anthropic/claude-haiku-4-5"],
        error: null,
      },
    }));
  });
  const project = await seedProjectAndSession(page, { model: qualifiedModel });

  await page.getByRole("button", { name: "Playwright Session", exact: true }).click();
  const modelTrigger = page.locator('[data-slot="model-thinking-trigger"]');
  const triggerIcon = modelTrigger.locator('[data-slot="model-icon"][data-model-brand="openai"]');
  await expect(triggerIcon).toBeVisible();
  await expect.poll(() => triggerIcon.evaluate((element) => getComputedStyle(element).maskImage))
    .not.toBe("none");
  await modelTrigger.click();
  const modelOptions = page.locator('[data-slot="model-option-list"]');
  for (const brand of ["openai", "grok", "claude"]) {
    const icon = modelOptions.locator(`[data-slot="model-icon"][data-model-brand="${brand}"]`);
    await expect(icon).toBeVisible();
    await expect.poll(() => icon.evaluate((element) => getComputedStyle(element).maskImage))
      .not.toBe("none");
  }
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Session Details", exact: true }).click();

  const details = page.locator('[data-slot="session-details-popover"]');
  await expect(details.getByText("gpt-5.3-codex-spark", { exact: true })).toBeVisible();
  await expect(details.locator('[data-slot="model-icon"][data-model-brand="openai"]')).toBeVisible();
  await expect(page.getByText(qualifiedModel, { exact: true })).toHaveCount(0);
  await expect.poll(async () => page.evaluate(async ({ projectId }) => {
    const persisted = await window.claude.sessions.load(projectId, "playwright-session");
    return persisted?.model;
  }, { projectId: project.id })).toBe(qualifiedModel);

  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send("menu-bar:open-settings");
  });
  await page.locator('[data-settings-section="current-config"]').click();
  const configModels = page.locator('[data-slot="current-config-model-list"]');
  await expect(configModels.getByText("gpt-5.3-codex-spark", { exact: true })).toBeVisible();
  for (const brand of ["openai", "grok", "claude"]) {
    await expect(configModels.locator(`[data-slot="model-icon"][data-model-brand="${brand}"]`))
      .toBeVisible();
  }
});

test("previews project files, resizes the list, and restores its width", async ({ electronApp, page }) => {
  await configureRenderer(page);
  await seedProjectAndSession(page);
  await page.getByRole("button", { name: "Playwright Session", exact: true }).click();

  await page.getByRole("button", { name: "Toggle Panels" }).click();
  await page.getByRole("menuitem", { name: "Project Files" }).click();

  const layout = page.locator('[data-file-browser-layout="project-files"]');
  const preview = layout.locator("[data-file-browser-preview]");
  const list = layout.locator("[data-file-browser-list]");
  await expect(layout).toBeVisible();
  await expect(preview).toBeVisible();
  await expect(list).toBeVisible();

  await page.getByPlaceholder("Search files…").fill("workspace.ts");
  await page.getByText("workspace.ts", { exact: true }).click();
  await expect(preview.getByText("workspace.ts", { exact: true })).toBeVisible();
  await expect(preview.locator(".monaco-editor")).toBeVisible();
  await expect(preview.locator(".view-lines")).toContainText("export const ready = true;");
  expect(await layout.evaluate((element) => element.getBoundingClientRect().width))
    .toBeGreaterThanOrEqual(FILE_BROWSER_PANEL_MIN_WIDTH - 2);
  expect(await preview.evaluate((element) => element.getBoundingClientRect().width))
    .toBeGreaterThanOrEqual(FILE_BROWSER_PREVIEW_MIN_WIDTH - 1);
  expect(await list.evaluate((element) => element.getBoundingClientRect().width))
    .toBeGreaterThanOrEqual(FILE_BROWSER_LIST_MIN_WIDTH - 1);
  const initialWidths = await layout.evaluate((element) => ({
    layout: element.getBoundingClientRect().width,
    preview: element.querySelector<HTMLElement>("[data-file-browser-preview]")?.getBoundingClientRect().width ?? 0,
    list: element.querySelector<HTMLElement>("[data-file-browser-list]")?.getBoundingClientRect().width ?? 0,
    handle: element.querySelector<HTMLElement>("[data-file-browser-resize-handle]")?.getBoundingClientRect().width ?? 0,
  }));
  expect(initialWidths.preview + initialWidths.list + initialWidths.handle)
    .toBeLessThanOrEqual(initialWidths.layout + 1);

  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setSize(1600, 900);
  });
  await expect.poll(async () => page.evaluate(() => window.innerWidth)).toBeGreaterThanOrEqual(1500);
  await expect.poll(async () => page.locator(".chat-island").evaluate((element) =>
    element.getBoundingClientRect().width)).toBeGreaterThan(650);
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));

  const layoutWidthBefore = await layout.evaluate((element) => element.getBoundingClientRect().width);
  const outerHandle = page.locator("[data-main-tool-area-resize-handle]");
  const outerBox = await outerHandle.boundingBox();
  if (!outerBox) throw new Error("Main tool area resize handle is not visible.");
  await page.mouse.move(outerBox.x + outerBox.width / 2, outerBox.y + outerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(outerBox.x - 180, outerBox.y + outerBox.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => layout.evaluate((element) => element.getBoundingClientRect().width))
    .toBeGreaterThan(layoutWidthBefore + 140);

  const before = await list.evaluate((element) => element.getBoundingClientRect().width);
  const handle = page.locator("[data-file-browser-resize-handle]");
  const box = await handle.boundingBox();
  if (!box) throw new Error("File browser resize handle is not visible.");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 90, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();

  const resized = await list.evaluate((element) => element.getBoundingClientRect().width);
  expect(resized).toBeGreaterThan(before);
  expect(await preview.evaluate((element) => element.getBoundingClientRect().width))
    .toBeGreaterThanOrEqual(FILE_BROWSER_PREVIEW_MIN_WIDTH - 1);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#root").waitFor();
  await page.getByRole("button", { name: "Playwright Session", exact: true }).click();
  await expect(layout).toBeVisible();
  await expect.poll(async () => list.evaluate((element) => element.getBoundingClientRect().width))
    .toBeCloseTo(resized, 0);

  await page.getByRole("button", { name: "Toggle Panels" }).click();
  await page.getByRole("menuitem", { name: "Project Files" }).click();
  await expect(layout).toBeHidden();

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#root").waitFor();
  await page.getByRole("button", { name: "Playwright Session", exact: true }).click();
  await expect(layout).toBeHidden();
  await page.getByRole("button", { name: "Toggle Panels" }).click();
  await page.getByRole("menuitem", { name: "Project Files" }).click();
  await expect(layout).toBeVisible();
  await expect.poll(async () => list.evaluate((element) => element.getBoundingClientRect().width))
    .toBeCloseTo(resized, 0);
});

test("keeps PCC Remote context usage separate from Pi in chat and split view", async ({ page }) => {
  await page.setViewportSize({ width: 1150, height: 800 });
  await configureRenderer(page);
  const project = await seedProjectAndSession(page, {
    contextUsage: { contextWindow: 128000, inputTokens: 32000, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0 },
  });
  await page.evaluate(async (projectId) => {
    const agentId = "pcc-remote:context-fixture";
    await window.claude.agents.save({
      id: agentId, name: "Remote Context Fixture", engine: "acp", binary: "fixture-cc-remote",
    });
    const original = await window.claude.sessions.load(projectId, "playwright-session");
    if (!original) throw new Error("Missing fixture session");
    await window.claude.sessions.save({
      ...original, id: "remote-context", agentId, title: "Remote context session",
      contextUsage: { contextWindow: 200000, inputTokens: 80000, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0 },
    });
  }, project.id);
  await page.reload({ waitUntil: "domcontentloaded" });
  const pi = page.getByRole("button", { name: "Playwright Session", exact: true });
  const remote = page.getByRole("button", { name: "Remote context session", exact: true });
  const gauge = page.locator("[data-context-gauge]");
  const inspector = page.locator("[data-context-inspector]");
  await page.locator('[data-sidebar-top-actions="true"]').getByRole("button", { name: "New Chat", exact: true }).click();
  await page.locator('button[aria-haspopup="menu"]:has([data-pi-logo="official-badge"])').click();
  await page.getByRole("menuitem", { name: "Remote Context Fixture" }).click();
  await gauge.click();
  await expect(inspector).toContainText("PCC Remote");
  await expect(inspector).toContainText("No context usage reported yet");
  await expect(inspector.locator("[data-context-cache-status]")).toHaveCount(0);
  await pi.click();
  await gauge.click();
  await expect(inspector).toContainText("Pi context snapshots");
  await expect(inspector).toContainText("32.0k");
  await remote.click();
  await gauge.click();
  await expect(inspector).toContainText("PCC Remote");
  await expect(inspector).not.toContainText(/\bPi\b/);
  await expect(inspector).toContainText("40.0%");
  await expect(inspector).toContainText("80.0k");
  await expect(inspector).toContainText("120.0k");
  await expect(inspector.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "200000");
  await expect(inspector.getByRole("tab")).toHaveCount(0);
  await expect(inspector.getByRole("button", { name: "Compact context" })).toHaveCount(0);
  await inspector.locator("[data-context-inspector-close]").click();
  await gauge.hover();
  await expect(page.getByRole("tooltip")).toContainText("PCC Remote");
  await expect(page.getByRole("tooltip")).not.toContainText("Cache read");
  await page.setViewportSize({ width: 1840, height: 850 });
  await pi.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open in Split View" }).click();
  await expect(gauge).toHaveCount(2);
  await page.locator('[data-context-gauge="pcc-remote"]').click();
  await expect(inspector).toContainText("PCC Remote");
  await expect(inspector).toContainText("40.0%");
  await expect(page.locator('[data-context-gauge="pi"]')).toBeVisible();
});
