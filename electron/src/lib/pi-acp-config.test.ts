import fs from "fs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledAgent } from "@shared/types/registry";
import type { PiUpstream } from "./upstream-resolver";

const {
  dataDirRef,
  mockBundledPiEnvironment,
  mockFetchUpstreamModels,
  mockGetPiPackageLaunchResources,
  mockGetAppSetting,
  mockResolveBundledPiRuntime,
  mockResolvePiUpstream,
} = vi.hoisted(() => ({
  dataDirRef: { current: "" },
  mockBundledPiEnvironment: vi.fn(),
  mockFetchUpstreamModels: vi.fn(),
  mockGetAppSetting: vi.fn(),
  mockGetPiPackageLaunchResources: vi.fn(),
  mockResolveBundledPiRuntime: vi.fn(),
  mockResolvePiUpstream: vi.fn(),
}));

const BUNDLED_HOST = "/embedded/PccAgent";
const BUNDLED_PI_COMMAND = "/embedded/resources/pi-runtime/bin/pi";
const BUNDLED_PI_ENTRY = "/embedded/app.asar/node_modules/pi/dist/cli.js";
const BUNDLED_PI_ACP_ENTRY = "/embedded/app.asar/node_modules/pi-acp/dist/index.js";
const BUNDLED_PI_MCP_ENTRY = "/embedded/app.asar/node_modules/pi-mcp-adapter/index.ts";
const BUNDLED_PI_MCP_BRIDGE = "/embedded/resources/pi-runtime/extensions/pcc-mcp.ts";
const BUNDLED_PI_CONTEXT_BRIDGE = "/embedded/resources/pi-runtime/extensions/pcc-context-usage.ts";
const BUNDLED_PI_PACKAGE_BOOTSTRAP = "/embedded/resources/pi-runtime/bin/pcc-pi-package-launch.cjs";

vi.mock("./data-dir", () => ({
  getDataDir: () => dataDirRef.current,
}));

vi.mock("./upstream-models", () => ({
  fetchUpstreamModels: mockFetchUpstreamModels,
}));

vi.mock("./upstream-resolver", () => ({
  PI_DPCC_CLAUDE_PROVIDER_ID: "pcc-agent-dpcc-claude",
  PI_DPCC_CODEX_PROVIDER_ID: "pcc-agent-dpcc-codex",
  PI_GATEWAY_PROVIDER_ID: "pcc-agent-gateway",
  resolvePiUpstream: mockResolvePiUpstream,
}));

vi.mock("./bundled-pi-runtime", () => ({
  resolveBundledPiRuntime: mockResolveBundledPiRuntime,
  bundledPiEnvironment: mockBundledPiEnvironment,
}));

vi.mock("./pi-package-store", () => ({
  getPiPackageLaunchResources: mockGetPiPackageLaunchResources,
}));

vi.mock("./app-settings", () => ({
  getAppSetting: mockGetAppSetting,
}));

async function loadModule() {
  vi.resetModules();
  return import("./pi-acp-config");
}

function dpccUpstream(): PiUpstream {
  return {
    tier: "default",
    providers: [
      {
        id: "pcc-agent-dpcc-claude",
        name: "DPCC API (Claude)",
        baseUrl: "https://api.dpcc.example",
        apiKey: "sk-dpcc-claude",
        api: "anthropic-messages",
        authHeader: true,
        models: [],
      },
      {
        id: "pcc-agent-dpcc-codex",
        name: "DPCC API (Codex)",
        baseUrl: "https://api.dpcc.example/v1",
        apiKey: "sk-dpcc-codex",
        api: "openai-completions",
        models: [],
      },
    ],
    model: "",
  };
}

function executable(name: string): string {
  const filePath = path.join(dataDirRef.current, name);
  fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return filePath;
}

function piAgent(adapterPath: string, piPath: string): InstalledAgent {
  return {
    id: "pi-acp",
    name: "Pi",
    engine: "acp",
    binary: adapterPath,
    args: ["--test-arg"],
    env: {
      PI_ACP_PI_COMMAND: piPath,
      OPENAI_API_KEY: "sk-local-openai",
      ANTHROPIC_AUTH_TOKEN: "sk-local-anthropic",
      AWS_PROFILE: "local-profile",
      QWEN_TOKEN_PLAN_API_KEY: "sk-local-qwen",
      PCC_AGENT_PI_MCP_EXTENSION: "/tmp/ambient-extension.ts",
      PCC_AGENT_PI_MCP_CONFIG: "/tmp/ambient-mcp.json",
      PCC_AGENT_PI_MCP_ADAPTER: "/tmp/ambient-adapter.ts",
      PCC_AGENT_PI_CONTEXT_EXTENSION: "/tmp/ambient-context.ts",
      PCC_AGENT_PI_GLOBAL_SKILLS: "/tmp/ambient-skills",
      PCC_AGENT_PI_PACKAGE_BOOTSTRAP: "/tmp/ambient-package-launch.cjs",
      PCC_AGENT_PI_PACKAGE_CONFIG: "/tmp/ambient-package-config.json",
      KEEP_ME: "yes",
    },
    registryId: "pi-acp",
    cachedConfigOptions: [{
      id: "model",
      name: "Model",
      type: "select",
      currentValue: "pcc-agent-dpcc-codex/shared-model",
      options: [],
    }],
  };
}

describe("Pi ACP config", () => {
  let homeDirSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dataDirRef.current = fs.mkdtempSync(path.join(os.tmpdir(), "pcc-agent-pi-"));
    homeDirSpy = vi.spyOn(os, "homedir").mockReturnValue(path.join(dataDirRef.current, "home"));
    mockFetchUpstreamModels.mockReset();
    mockGetPiPackageLaunchResources.mockReset();
    mockGetAppSetting.mockReset();
    mockResolvePiUpstream.mockReset();
    mockResolveBundledPiRuntime.mockReset();
    mockBundledPiEnvironment.mockReset();
    mockGetPiPackageLaunchResources.mockReturnValue({
      extensions: [],
      skills: [],
      prompts: [],
      themes: [],
    });
    mockGetAppSetting.mockImplementation((key: string) => {
      if (key === "terminalShell") return "auto";
      if (key === "terminalCustomShellPath") return "";
      return undefined;
    });
    mockResolveBundledPiRuntime.mockReturnValue({
      source: "bundled",
      isPackaged: true,
      hostPath: BUNDLED_HOST,
      hostAvailable: true,
      piCommandPath: BUNDLED_PI_COMMAND,
      piCommandAvailable: true,
      piMcpBridgePath: BUNDLED_PI_MCP_BRIDGE,
      piMcpBridgeAvailable: true,
      piContextExtensionPath: BUNDLED_PI_CONTEXT_BRIDGE,
      piContextExtensionAvailable: true,
      piPackageBootstrapPath: BUNDLED_PI_PACKAGE_BOOTSTRAP,
      piPackageBootstrapAvailable: true,
      pi: {
        packageName: "@earendil-works/pi-coding-agent",
        expectedVersion: "0.84.1",
        actualVersion: "0.84.1",
        packageRoot: "/embedded/app.asar/node_modules/pi",
        entryPath: BUNDLED_PI_ENTRY,
        available: true,
        code: null,
      },
      piAcp: {
        packageName: "pi-acp",
        expectedVersion: "0.0.33",
        actualVersion: "0.0.33",
        packageRoot: "/embedded/app.asar/node_modules/pi-acp",
        entryPath: BUNDLED_PI_ACP_ENTRY,
        available: true,
        code: null,
      },
      piMcpAdapter: {
        packageName: "pi-mcp-adapter",
        expectedVersion: "2.31.0",
        actualVersion: "2.31.0",
        packageRoot: "/embedded/app.asar/node_modules/pi-mcp-adapter",
        entryPath: BUNDLED_PI_MCP_ENTRY,
        available: true,
        code: null,
      },
      offlineReady: true,
    });
    mockBundledPiEnvironment.mockImplementation((_runtime, piCommand = BUNDLED_PI_COMMAND) => ({
      ELECTRON_RUN_AS_NODE: "1",
      PCC_AGENT_PI_RUNTIME_HOST: BUNDLED_HOST,
      PCC_AGENT_PI_ENTRY: BUNDLED_PI_ENTRY,
      PI_ACP_PI_COMMAND: piCommand,
      PCC_AGENT_PI_CONTEXT_EXTENSION: BUNDLED_PI_CONTEXT_BRIDGE,
      PCC_AGENT_PI_PACKAGE_BOOTSTRAP: BUNDLED_PI_PACKAGE_BOOTSTRAP,
      PCC_AGENT_PI_PACKAGE_CONFIG: "",
    }));
    mockResolvePiUpstream.mockReturnValue(dpccUpstream());
    mockFetchUpstreamModels.mockImplementation(async (_baseUrl: string, token: string) => ({
      models: token.endsWith("claude")
        ? ["shared-model", "claude-model"]
        : ["shared-model", "codex-model"],
      error: null,
    }));
  });

  afterEach(() => {
    homeDirSpy.mockRestore();
    fs.rmSync(dataDirRef.current, { recursive: true, force: true });
  });

  it("recognizes only the registry-backed official Pi ACP agent", async () => {
    const { isOfficialPiAcpAgent } = await loadModule();

    expect(isOfficialPiAcpAgent({
      id: "pi-acp",
      engine: "acp",
      builtIn: true,
      registryId: "pi-acp",
    })).toBe(true);
    expect(isOfficialPiAcpAgent({
      id: "system-pi",
      engine: "acp",
      builtIn: false,
      registryId: "pi-acp",
    })).toBe(false);
    expect(isOfficialPiAcpAgent({
      id: "pi-acp",
      engine: "claude",
      builtIn: true,
      registryId: "pi-acp",
    })).toBe(false);
  });

  it("lists both DPCC catalogs with provider-qualified model ids", async () => {
    const { listPiUpstreamModels } = await loadModule();

    await expect(listPiUpstreamModels(dpccUpstream())).resolves.toEqual({
      models: [
        "pcc-agent-dpcc-claude/shared-model",
        "pcc-agent-dpcc-claude/claude-model",
        "pcc-agent-dpcc-codex/shared-model",
        "pcc-agent-dpcc-codex/codex-model",
      ],
      error: null,
    });
    expect(mockFetchUpstreamModels).toHaveBeenCalledTimes(2);
    expect(mockFetchUpstreamModels).toHaveBeenCalledWith(
      "https://api.dpcc.example",
      "sk-dpcc-claude",
    );
    expect(mockFetchUpstreamModels).toHaveBeenCalledWith(
      "https://api.dpcc.example/v1",
      "sk-dpcc-codex",
    );
  });

  it("fails closed when either DPCC key catalog is unavailable", async () => {
    mockFetchUpstreamModels.mockImplementation(async (_baseUrl: string, token: string) =>
      token.endsWith("codex")
        ? { models: [], error: "401 Unauthorized" }
        : { models: ["claude-model"], error: null });
    const { listPiUpstreamModels } = await loadModule();

    await expect(listPiUpstreamModels(dpccUpstream())).resolves.toEqual({
      models: [],
      error: "401 Unauthorized",
    });
  });

  it("refuses DPCC launch when either required key is missing", async () => {
    const upstream = dpccUpstream();
    upstream.providers[1].apiKey = "";
    mockResolvePiUpstream.mockReturnValue(upstream);
    const adapterPath = executable("pi-acp");
    const piPath = executable("pi");
    const { preparePiAcpLaunch } = await loadModule();

    await expect(preparePiAcpLaunch(piAgent(adapterPath, piPath))).rejects.toMatchObject({
      code: "pi_config_incomplete",
      message: "Pi DPCC configuration is incomplete.",
    });
    expect(mockFetchUpstreamModels).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dataDirRef.current, "pi-agent"))).toBe(false);
  });

  it("propagates a stable bundled runtime failure before reading agent paths", async () => {
    mockResolveBundledPiRuntime.mockImplementation(() => {
      throw Object.assign(new Error("Bundled Pi is missing."), {
        code: "pi_bundled_package_missing",
      });
    });
    const { preparePiAcpLaunch } = await loadModule();

    await expect(preparePiAcpLaunch(piAgent("system-pi-acp", "system-pi"))).rejects.toMatchObject({
      code: "pi_bundled_package_missing",
    });
  });

  it("writes an isolated managed config without persisting either DPCC key", async () => {
    const adapterPath = executable("pi-acp");
    const piPath = executable("pi");
    const { preparePiAcpLaunch } = await loadModule();

    const launch = await preparePiAcpLaunch(piAgent(adapterPath, piPath));

    expect(launch).toMatchObject({
      binary: BUNDLED_HOST,
      args: [BUNDLED_PI_ACP_ENTRY],
      replaceEnvironment: true,
      runtimeSource: "bundled",
      adapterVersion: "0.0.33",
      piVersion: "0.84.1",
      mcpAdapterVersion: "2.31.0",
    });
    expect(launch.env).toMatchObject({
      PCC_AGENT_PI_DPCC_CLAUDE_KEY: "sk-dpcc-claude",
      PCC_AGENT_PI_DPCC_CODEX_KEY: "sk-dpcc-codex",
      PI_ACP_PI_COMMAND: BUNDLED_PI_COMMAND,
      ELECTRON_RUN_AS_NODE: "1",
      PCC_AGENT_PI_RUNTIME_HOST: BUNDLED_HOST,
      PCC_AGENT_PI_ENTRY: BUNDLED_PI_ENTRY,
      KEEP_ME: "yes",
      PCC_AGENT_PI_MCP_EXTENSION: "",
      PCC_AGENT_PI_MCP_CONFIG: "",
      PCC_AGENT_PI_MCP_ADAPTER: "",
      PCC_AGENT_PI_CONTEXT_EXTENSION: BUNDLED_PI_CONTEXT_BRIDGE,
      PCC_AGENT_PI_GLOBAL_SKILLS: "",
      PCC_AGENT_PI_PACKAGE_BOOTSTRAP: BUNDLED_PI_PACKAGE_BOOTSTRAP,
      PCC_AGENT_PI_PACKAGE_CONFIG: "",
    });
    expect(launch.env?.OPENAI_API_KEY).toBeUndefined();
    expect(launch.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(launch.env?.AWS_PROFILE).toBeUndefined();
    expect(launch.env?.QWEN_TOKEN_PLAN_API_KEY).toBeUndefined();

    const agentDir = launch.env?.PI_CODING_AGENT_DIR;
    expect(agentDir).toContain(path.join(dataDirRef.current, "pi-agent"));
    const modelsText = fs.readFileSync(path.join(agentDir!, "models.json"), "utf-8");
    const modelsConfig = JSON.parse(modelsText) as {
      providers: Record<string, { models: Array<{ reasoning?: boolean; input?: string[] }> }>;
    };
    const settings = JSON.parse(fs.readFileSync(path.join(agentDir!, "settings.json"), "utf-8")) as {
      defaultProvider: string;
      defaultModel: string;
      sessionDir: string;
    };
    expect(modelsText).toContain("$PCC_AGENT_PI_DPCC_CLAUDE_KEY");
    expect(modelsText).toContain("$PCC_AGENT_PI_DPCC_CODEX_KEY");
    expect(modelsText).not.toContain("sk-dpcc-claude");
    expect(modelsText).not.toContain("sk-dpcc-codex");
    expect(modelsConfig.providers["pcc-agent-dpcc-claude"].models[0]).toMatchObject({
      reasoning: true,
      input: ["text", "image"],
    });
    expect(modelsConfig.providers["pcc-agent-dpcc-codex"].models[0]).toMatchObject({
      reasoning: true,
      input: ["text", "image"],
    });
    expect(settings).toMatchObject({
      defaultProvider: "pcc-agent-dpcc-codex",
      defaultModel: "shared-model",
      sessionDir: path.join(dataDirRef.current, "pi-sessions"),
    });
    expect(fs.existsSync(path.join(agentDir!, "auth.json"))).toBe(false);
  });

  it("uses the last cached Pi catalog when the upstream is temporarily unavailable", async () => {
    mockFetchUpstreamModels.mockResolvedValue({
      models: [],
      error: "503 Service Unavailable",
      errorCode: "upstream_service_unavailable",
      httpStatus: 503,
    });
    const adapterPath = executable("pi-acp");
    const piPath = executable("pi");
    const agent = piAgent(adapterPath, piPath);
    agent.cachedConfigOptions = [{
      id: "model",
      name: "Model",
      type: "select",
      currentValue: "pcc-agent-dpcc-claude/cached-claude",
      options: [
        { value: "pcc-agent-dpcc-claude/cached-claude", name: "Cached Claude" },
        { value: "pcc-agent-dpcc-codex/cached-codex", name: "Cached Codex" },
      ],
    }];
    const { preparePiAcpLaunch } = await loadModule();

    const launch = await preparePiAcpLaunch(agent);
    expect(launch.env?.PI_CODING_AGENT_DIR).toContain(path.join(dataDirRef.current, "pi-agent"));
    expect(mockFetchUpstreamModels).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(path.join(launch.env!.PI_CODING_AGENT_DIR!, "models.json"), "utf-8"))
      .toContain("cached-claude");
  });

  it("passes the General terminal shell path into managed Pi settings and PATH", async () => {
    const adapterPath = executable("pi-acp");
    const piPath = executable("pi");
    const shellPath = executable("bash");
    mockGetAppSetting.mockImplementation((key: string) => {
      if (key === "terminalShell") return "custom";
      if (key === "terminalCustomShellPath") return shellPath;
      return undefined;
    });

    const { preparePiAcpLaunch } = await loadModule();
    const launch = await preparePiAcpLaunch(piAgent(adapterPath, piPath));
    const agentDir = launch.env?.PI_CODING_AGENT_DIR;
    const settings = JSON.parse(fs.readFileSync(path.join(agentDir!, "settings.json"), "utf-8")) as {
      shellPath?: string;
    };

    expect(settings.shellPath).toBe(shellPath);
    expect(launch.env?.PATH).toContain(path.dirname(shellPath));
  });

  it("resolves Git Bash for Windows when General settings is set to auto", async () => {
    const shellPath = "C:\\Users\\dev\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
    mockGetAppSetting.mockImplementation((key: string) => {
      if (key === "terminalShell") return "auto";
      if (key === "terminalCustomShellPath") return "";
      return undefined;
    });
    const { resolvePiShellPath } = await loadModule();
    const runtime = {
      env: {
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
        ProgramFiles: "C:\\Program Files",
      },
      fileExists: (candidate: string) => candidate === shellPath,
      fileIsExecutable: (candidate: string) => candidate === shellPath,
      findExecutable: () => null,
    };

    expect(resolvePiShellPath("win32", runtime)).toBe(shellPath);
  });

  it("preserves the direct bundled host command for isolated Windows launches", async () => {
    mockBundledPiEnvironment.mockReturnValueOnce({
      ELECTRON_RUN_AS_NODE: "1",
      PCC_AGENT_PI_RUNTIME_HOST: BUNDLED_HOST,
      PCC_AGENT_PI_ENTRY: BUNDLED_PI_ENTRY,
      PI_ACP_PI_COMMAND: BUNDLED_HOST,
      PI_ACP_PI_COMMAND_ARGS: JSON.stringify([BUNDLED_PI_PACKAGE_BOOTSTRAP]),
      PCC_AGENT_PI_CONTEXT_EXTENSION: BUNDLED_PI_CONTEXT_BRIDGE,
      PCC_AGENT_PI_PACKAGE_BOOTSTRAP: BUNDLED_PI_PACKAGE_BOOTSTRAP,
      PCC_AGENT_PI_PACKAGE_CONFIG: "",
    });
    const launch = await (await loadModule()).preparePiAcpLaunch(piAgent("ignored-pi-acp", "ignored-pi"));

    expect(launch.env).toMatchObject({
      PI_ACP_PI_COMMAND: BUNDLED_HOST,
      PI_ACP_PI_COMMAND_ARGS: JSON.stringify([BUNDLED_PI_PACKAGE_BOOTSTRAP]),
    });
  });

  it("writes documented per-model thinking capabilities into the managed Pi catalog", async () => {
    mockFetchUpstreamModels.mockImplementation(async (_baseUrl: string, token: string) => ({
      models: token.endsWith("claude")
        ? [
          "claude-opus-4-7",
          "claude-sonnet-5-5",
          "claude-opus-5",
          "claude-opus-5-5",
          "claude-fable-5",
          "claude-fable-5-1",
          "claude-haiku-5-5",
          "claude-haiku-4-5-20251001",
          "glm-5.2",
          "kimi-k2.6",
        ]
        : ["gpt-5.6-sol", "gpt-6.1-sol", "gpt-image-2"],
      error: null,
    }));
    const adapterPath = executable("pi-acp");
    const piPath = executable("pi");
    const { preparePiAcpLaunch } = await loadModule();

    const launch = await preparePiAcpLaunch(piAgent(adapterPath, piPath));
    const agentDir = launch.env?.PI_CODING_AGENT_DIR;
    const modelsConfig = JSON.parse(
      fs.readFileSync(path.join(agentDir!, "models.json"), "utf-8"),
    ) as {
      providers: Record<string, {
        models: Array<{
          id: string;
          reasoning?: boolean;
          thinkingLevelMap?: Record<string, string | null>;
          compat?: Record<string, boolean>;
        }>;
      }>;
    };
    const claudeModels = new Map(
      modelsConfig.providers["pcc-agent-dpcc-claude"].models.map((model) => [model.id, model]),
    );
    const codexModels = new Map(
      modelsConfig.providers["pcc-agent-dpcc-codex"].models.map((model) => [model.id, model]),
    );

    for (const adaptiveModelId of [
      "claude-opus-4-7",
      "claude-sonnet-5-5",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-haiku-5-5",
    ]) {
      expect(claudeModels.get(adaptiveModelId)).toMatchObject({
        reasoning: true,
        thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: "max" },
        compat: { forceAdaptiveThinking: true },
      });
    }
    expect(claudeModels.get("claude-haiku-4-5-20251001")).toMatchObject({
      reasoning: true,
      thinkingLevelMap: { xhigh: null, max: null },
    });
    expect(claudeModels.get("claude-haiku-4-5-20251001")?.compat).toBeUndefined();
    expect(claudeModels.get("glm-5.2")).toMatchObject({
      reasoning: true,
      thinkingLevelMap: { low: null, medium: null, xhigh: "max", max: null },
      compat: { forceAdaptiveThinking: true },
    });
    expect(claudeModels.get("kimi-k2.6")).toMatchObject({
      reasoning: true,
      thinkingLevelMap: { low: null, medium: null, xhigh: null, max: null },
    });
    expect(claudeModels.get("kimi-k2.6")?.compat).toBeUndefined();
    for (const gptModelId of ["gpt-5.6-sol", "gpt-6.1-sol"]) {
      expect(codexModels.get(gptModelId)).toMatchObject({
        reasoning: true,
        thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: "max" },
        compat: { supportsReasoningEffort: true },
      });
    }
    expect(codexModels.get("gpt-image-2")).toMatchObject({
      reasoning: false,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: null,
        max: null,
      },
    });
    expect(codexModels.get("gpt-image-2")?.compat).toBeUndefined();
  });

  it("writes documented capacities, prefers explicit upstream limits and refreshes the config fingerprint", async () => {
    const { preparePiAcpLaunch } = await loadModule();
    mockResolvePiUpstream.mockReturnValue(dpccUpstream());
    const models = ["gpt-6.1-sol", "claude-sonnet-4-6", "claude-haiku-4-5", "gemini-3.8-flash", "deepseek-v4-flash", "grok-4.7", "unknown-model"];
    mockFetchUpstreamModels.mockResolvedValue({ models, error: null });
    const first = await preparePiAcpLaunch(piAgent("ignored-pi-acp", "ignored-pi"));
    const readModels = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf-8"))
      .providers["pcc-agent-dpcc-codex"].models as Array<{ id: string; contextWindow?: number }>;
    expect(readModels(first.env!.PI_CODING_AGENT_DIR!)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "gpt-6.1-sol", contextWindow: 1_050_000 }),
      expect.objectContaining({ id: "claude-sonnet-4-6", contextWindow: 1_000_000 }),
      expect.objectContaining({ id: "claude-haiku-4-5", contextWindow: 200_000 }),
      expect.objectContaining({ id: "gemini-3.8-flash", contextWindow: 1_048_576 }),
      expect.objectContaining({ id: "deepseek-v4-flash", contextWindow: 1_000_000 }),
      expect.objectContaining({ id: "grok-4.7", contextWindow: 500_000 }),
    ]));
    expect(readModels(first.env!.PI_CODING_AGENT_DIR!).find((model) => model.id === "unknown-model")?.contextWindow).toBeUndefined();
    mockFetchUpstreamModels.mockResolvedValue({ models, error: null, contextWindows: { "gpt-6.1-sol": 256_000, "unknown-model": 64_000 } });
    const second = await preparePiAcpLaunch(piAgent("ignored-pi-acp", "ignored-pi"));
    expect(second.env!.PI_CODING_AGENT_DIR).not.toBe(first.env!.PI_CODING_AGENT_DIR);
    expect(readModels(second.env!.PI_CODING_AGENT_DIR!)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "gpt-6.1-sol", contextWindow: 256_000 }),
      expect.objectContaining({ id: "unknown-model", contextWindow: 64_000 }),
    ]));
  });

  it("does not apply DPCC context fallbacks to a custom Pi gateway", async () => {
    const { preparePiAcpLaunch } = await loadModule();
    mockResolvePiUpstream.mockReturnValue({ tier: "gateway", model: "gpt-6.1-sol", providers: [{
      id: "pcc-agent-gateway", name: "Custom", baseUrl: "https://custom.example/v1",
      apiKey: "fixture-key", api: "openai-completions", models: ["gpt-6.1-sol"],
    }] });
    const launch = await preparePiAcpLaunch(piAgent("ignored-pi-acp", "ignored-pi"));
    const config = JSON.parse(fs.readFileSync(path.join(launch.env!.PI_CODING_AGENT_DIR!, "models.json"), "utf-8"));
    expect(config.providers["pcc-agent-gateway"].models[0].contextWindow).toBeUndefined();
  });

  it("the real bundled Pi loads and switches the generated context capacities offline", async () => {
    const { preparePiAcpLaunch } = await loadModule();
    mockResolvePiUpstream.mockReturnValue(dpccUpstream());
    mockFetchUpstreamModels.mockResolvedValue({ models: ["gpt-6.1-sol", "claude-haiku-4-5"], error: null });
    const launch = await preparePiAcpLaunch(piAgent("ignored-pi-acp", "ignored-pi"));
    const require = createRequire(path.join(process.cwd(), "package.json"));
    const electron = String(require("electron"));
    const host = process.platform === "darwin"
      ? path.join(path.dirname(electron), "../Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper")
      : electron;
    const entry = path.resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
    const child = spawn(host, [entry, "--mode", "rpc", "--offline", "--no-extensions", "--no-skills",
      "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-tools",
      "--provider", "pcc-agent-dpcc-codex", "--model", "gpt-6.1-sol"], {
      cwd: dataDirRef.current,
      env: {
        PATH: process.env.PATH, HOME: dataDirRef.current, USERPROFILE: dataDirRef.current,
        ELECTRON_RUN_AS_NODE: "1", PI_OFFLINE: "1", PI_TELEMETRY: "0",
        PI_CODING_AGENT_DIR: launch.env!.PI_CODING_AGENT_DIR!,
        PCC_AGENT_PI_DPCC_CLAUDE_KEY: "offline-fixture-key", PCC_AGENT_PI_DPCC_CODEX_KEY: "offline-fixture-key",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = createInterface({ input: child.stdout });
    const responses = new Map<string, (response: { success: boolean; data: { model?: { contextWindow: number }; contextWindow?: number } }) => void>();
    lines.on("line", (line) => {
      try { const response = JSON.parse(line); if (response.id) responses.get(response.id)?.(response); } catch { /* Ignore non-protocol diagnostics. */ }
    });
    const exit = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const request = (id: string, type: string, extra: Record<string, string> = {}) => new Promise<{ success: boolean; data: { model?: { contextWindow: number }; contextWindow?: number } }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Pi RPC timeout: ${type}`)), 15_000);
      responses.set(id, (response) => { clearTimeout(timeout); responses.delete(id); resolve(response); });
      child.stdin.write(`${JSON.stringify({ id, type, ...extra })}\n`);
    });
    try {
      const state = await request("state", "get_state");
      expect(state.success).toBe(true);
      expect(state.data.model?.contextWindow).toBe(1_050_000);
      const switched = await request("switch", "set_model", { provider: "pcc-agent-dpcc-codex", modelId: "claude-haiku-4-5" });
      expect(switched.success).toBe(true);
      expect(switched.data.contextWindow).toBe(200_000);
    } finally {
      lines.close();
      child.kill("SIGTERM");
      await exit;
    }
  }, 30_000);

  it("leaves the user's Pi config and provider environment alone in local mode", async () => {
    mockResolvePiUpstream.mockReturnValue({ tier: "local", providers: [], model: "" });
    const adapterPath = executable("pi-acp");
    const piPath = executable("pi");
    const shellPath = executable("bash");
    mockGetAppSetting.mockImplementation((key: string) => {
      if (key === "terminalShell") return "custom";
      if (key === "terminalCustomShellPath") return shellPath;
      return undefined;
    });
    const { preparePiAcpLaunch } = await loadModule();

    const launch = await preparePiAcpLaunch(piAgent(adapterPath, piPath));

    expect(launch.replaceEnvironment).toBeUndefined();
    expect(launch).toMatchObject({
      binary: BUNDLED_HOST,
      args: [BUNDLED_PI_ACP_ENTRY],
      runtimeSource: "bundled",
    });
    expect(launch.env).toMatchObject({
      PI_ACP_PI_COMMAND: BUNDLED_PI_COMMAND,
      ELECTRON_RUN_AS_NODE: "1",
      OPENAI_API_KEY: "sk-local-openai",
      ANTHROPIC_AUTH_TOKEN: "sk-local-anthropic",
      AWS_PROFILE: "local-profile",
      QWEN_TOKEN_PLAN_API_KEY: "sk-local-qwen",
      KEEP_ME: "yes",
      PCC_AGENT_PI_MCP_EXTENSION: "",
      PCC_AGENT_PI_MCP_CONFIG: "",
      PCC_AGENT_PI_MCP_ADAPTER: "",
      PCC_AGENT_PI_CONTEXT_EXTENSION: BUNDLED_PI_CONTEXT_BRIDGE,
      PCC_AGENT_PI_GLOBAL_SKILLS: "",
      PCC_AGENT_PI_PACKAGE_BOOTSTRAP: BUNDLED_PI_PACKAGE_BOOTSTRAP,
      PCC_AGENT_PI_PACKAGE_CONFIG: "",
    });
    expect(launch.env?.PATH).toBe(
      [path.dirname(shellPath), process.env.PATH].filter(Boolean).join(path.delimiter),
    );
    expect(fs.existsSync(path.join(dataDirRef.current, "pi-agent"))).toBe(false);
    expect(mockFetchUpstreamModels).not.toHaveBeenCalled();
  });

  it("injects an isolated Pi MCP adapter config and removes it when the ACP process exits", async () => {
    mockResolvePiUpstream.mockReturnValue({ tier: "local", providers: [], model: "" });
    const workspace = path.join(dataDirRef.current, "workspace");
    fs.mkdirSync(workspace);
    const { preparePiAcpLaunch } = await loadModule();

    const launch = await preparePiAcpLaunch(piAgent("ignored-pi-acp", "ignored-pi"), {
      cwd: workspace,
      mcpServers: [
        {
          name: "local-tools",
          command: "node",
          args: ["server.mjs"],
          env: [{ name: "LOCAL_TOKEN", value: "stdio-secret" }],
        },
        {
          name: "remote-tools",
          url: "https://mcp.example.test/mcp",
          headers: [{ name: "Authorization", value: "Bearer remote-secret" }],
        },
      ],
    });

    expect(launch.env).toMatchObject({
      PCC_AGENT_PI_MCP_EXTENSION: BUNDLED_PI_MCP_BRIDGE,
      PCC_AGENT_PI_MCP_ADAPTER: BUNDLED_PI_MCP_ENTRY,
    });
    const configPath = launch.env?.PCC_AGENT_PI_MCP_CONFIG;
    expect(configPath).toContain(path.join(dataDirRef.current, "pi-mcp"));
    const config = JSON.parse(fs.readFileSync(configPath!, "utf8"));
    expect(config).toEqual({
      settings: {
        sampling: false,
        elicitation: false,
        notifyOnStartupConnect: false,
      },
      mcpServers: {
        "local-tools": {
          command: "node",
          args: ["server.mjs"],
          env: { LOCAL_TOKEN: "stdio-secret" },
        },
        "remote-tools": {
          url: "https://mcp.example.test/mcp",
          headers: { Authorization: "Bearer remote-secret" },
        },
      },
    });
    if (process.platform !== "win32") {
      expect(fs.statSync(configPath!).mode & 0o077).toBe(0);
    }

    launch.cleanup?.();
    expect(fs.existsSync(configPath!)).toBe(false);
  });

  it("injects managed Pi package resources through a disposable launch config", async () => {
    mockResolvePiUpstream.mockReturnValue({ tier: "local", providers: [], model: "" });
    mockGetPiPackageLaunchResources.mockReturnValue({
      extensions: ["/managed/pi-package/extensions/fixture.ts"],
      skills: ["/managed/pi-package/skills/fixture/SKILL.md"],
      prompts: ["/managed/pi-package/prompts/fixture.md"],
      themes: ["/managed/pi-package/themes/fixture.json"],
    });
    const { preparePiAcpLaunch } = await loadModule();

    const launch = await preparePiAcpLaunch(piAgent("ignored-pi-acp", "ignored-pi"));

    expect(launch.env).toMatchObject({
      PCC_AGENT_PI_PACKAGE_BOOTSTRAP: BUNDLED_PI_PACKAGE_BOOTSTRAP,
    });
    const configPath = launch.env?.PCC_AGENT_PI_PACKAGE_CONFIG;
    expect(configPath).toContain(path.join(dataDirRef.current, "pi-package-launch"));
    expect(JSON.parse(fs.readFileSync(configPath!, "utf8"))).toEqual({
      version: 1,
      resources: {
        extensions: ["/managed/pi-package/extensions/fixture.ts"],
        skills: ["/managed/pi-package/skills/fixture/SKILL.md"],
        prompts: ["/managed/pi-package/prompts/fixture.md"],
        themes: ["/managed/pi-package/themes/fixture.json"],
      },
    });
    if (process.platform !== "win32") {
      expect(fs.statSync(configPath!).mode & 0o077).toBe(0);
    }

    launch.cleanup?.();
    expect(fs.existsSync(configPath!)).toBe(false);
  });

  it("passes managed global and project Skill roots without approving project resources", async () => {
    mockResolvePiUpstream.mockReturnValue({ tier: "local", providers: [], model: "" });
    const workspace = path.join(dataDirRef.current, "workspace");
    const globalSkillsPath = path.join(os.homedir(), ".agents", "skills");
    const projectSkillsPath = path.join(workspace, ".agents", "skills");
    fs.mkdirSync(path.join(globalSkillsPath, "fixture-skill"), { recursive: true });
    fs.mkdirSync(path.join(projectSkillsPath, "project-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(globalSkillsPath, "fixture-skill", "SKILL.md"),
      "---\nname: fixture-skill\ndescription: fixture\n---\n",
    );
    const { preparePiAcpLaunch } = await loadModule();

    const launch = await preparePiAcpLaunch(piAgent("ignored-pi-acp", "ignored-pi"), {
      cwd: workspace,
    });

    expect(launch.env?.PCC_AGENT_PI_GLOBAL_SKILLS).toBe(globalSkillsPath);
    expect(launch.env?.PCC_AGENT_PI_PROJECT_SKILLS).toBe(projectSkillsPath);
    expect(launch.args).toEqual([BUNDLED_PI_ACP_ENTRY]);
    expect(launch.args).not.toContain("--approve");
  });

  it("injects only the Pi gateway key for a third-party source", async () => {
    mockResolvePiUpstream.mockReturnValue({
      tier: "gateway",
      providers: [{
        id: "pcc-agent-gateway",
        name: "Pi Gateway",
        baseUrl: "https://gateway.example/v1",
        apiKey: "sk-pi-gateway",
        api: "openai-completions",
        models: ["gateway-model"],
      }],
      model: "pcc-agent-gateway/gateway-model",
    });
    const adapterPath = executable("pi-acp");
    const piPath = executable("pi");
    const { preparePiAcpLaunch } = await loadModule();

    const launch = await preparePiAcpLaunch(piAgent(adapterPath, piPath));

    expect(launch.env).toMatchObject({
      PCC_AGENT_PI_GATEWAY_KEY: "sk-pi-gateway",
    });
    expect(launch.env?.PCC_AGENT_PI_DPCC_CLAUDE_KEY).toBeUndefined();
    expect(launch.env?.PCC_AGENT_PI_DPCC_CODEX_KEY).toBeUndefined();
    expect(mockFetchUpstreamModels).not.toHaveBeenCalled();
  });
});
