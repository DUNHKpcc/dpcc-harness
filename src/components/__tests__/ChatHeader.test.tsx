import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { UPSTREAM_REQUEST_SCROLL_AREA_CLASS } from "@/components/lib/chat-header-layout";
import { ChatHeader } from "../ChatHeader";
import { WindowPinButton } from "../WindowPinButton";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ModelLabel } from "../ModelIcon";
import { ChatSection } from "../sidebar/ChatSection";
import { SidebarActionsProvider, type SidebarActions } from "../sidebar/SidebarActionsContext";
import { SidebarPluginEntry } from "../sidebar/SidebarPluginEntry";
import { TOOL_PICKER_MENU_CONTENT_CLASS } from "../ToolPickerMenu";

type ChatHeaderProps = ComponentProps<typeof ChatHeader>;

function createProps(overrides: Partial<ChatHeaderProps> = {}): ChatHeaderProps {
  return {
    islandLayout: false,
    sidebarOpen: true,
    isProcessing: false,
    model: "gpt-5.1",
    sessionId: "session-1",
    totalCost: 0,
    planMode: false,
    permissionMode: "default",
    onToggleSidebar: vi.fn(),
    ...overrides,
  };
}

describe("WindowPinButton", () => {
  it("renders the active state and accessible toggle label", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <WindowPinButton alwaysOnTop={true} onToggle={vi.fn()} />
      </TooltipProvider>,
    );

    expect(markup).toContain('aria-label="Stop keeping window on top"');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain("lucide-pin");
  });
});

describe("ChatHeader", () => {
  it("shows the aggregated upstream request count on the details trigger", () => {
    const markup = renderToStaticMarkup(
      <ChatHeader
        {...createProps({
          requestLog: [
            {
              id: "claude-result-session-1-1",
              engine: "claude",
              model: "claude-sonnet-4-5",
              status: "completed",
              startedAt: 1,
              completedAt: 2,
              requestCount: 3,
              inputTokens: 1200,
              outputTokens: 420,
              durationMs: 1500,
              costUSD: 0.0123,
            },
          ],
          upstreamRequestCount: 42,
        })}
      />,
    );

    expect(markup).toContain("aria-label=\"Session Details\"");
    expect(markup).toContain(">42</span>");
  });

  it("keeps the upstream request list constrained to one visible request", () => {
    expect(UPSTREAM_REQUEST_SCROLL_AREA_CLASS).toContain("h-[9.5rem]");
    expect(UPSTREAM_REQUEST_SCROLL_AREA_CLASS).not.toContain("max-h-72");
  });

  it("shows the remote desktop toolbar button only when PCC Remote provides onToggleRemoteDesktop", () => {
    const withoutDesktop = renderToStaticMarkup(
      <TooltipProvider>
        <ChatHeader {...createProps()} />
      </TooltipProvider>,
    );
    expect(withoutDesktop).not.toContain("lucide-monitor");

    const withDesktop = renderToStaticMarkup(
      <TooltipProvider>
        <ChatHeader
          {...createProps({
            remoteDesktopVisible: true,
            onToggleRemoteDesktop: vi.fn(),
          })}
        />
      </TooltipProvider>,
    );
    expect(withDesktop).toContain("lucide-monitor");
    expect(withDesktop).toContain('aria-pressed="true"');
  });
});

describe("ModelLabel", () => {
  it("renders the resolved brand icon and compact model name", () => {
    const markup = renderToStaticMarkup(
      <ModelLabel model="pcc-agent-dpcc-codex/gpt-5.3-codex-spark" />,
    );

    expect(markup).toContain('data-model-brand="openai"');
    expect(markup).toContain("gpt-5.3-codex-spark");
    expect(markup).not.toContain(">pcc-agent-dpcc-codex/gpt-5.3-codex-spark<");
  });
});

const sidebarActions: SidebarActions = {
  selectSession: vi.fn(),
  deleteSession: vi.fn(),
  renameSession: vi.fn(),
  pinSession: vi.fn(),
  moveSessionToFolder: vi.fn(),
  pinFolder: vi.fn(),
  renameFolder: vi.fn(),
  deleteFolder: vi.fn(),
};

describe("ChatSection", () => {
  it("renders a new chat action in the section header", () => {
    const markup = renderToStaticMarkup(
      <SidebarActionsProvider value={sidebarActions}>
        <ChatSection
          sessions={[]}
          activeSessionId={null}
          islandLayout={false}
          onCreateChat={vi.fn()}
        />
      </SidebarActionsProvider>,
    );

    expect(markup).toContain('aria-label="New Chat"');
    expect(markup).toContain("lucide-square-pen");
  });
});

describe("SidebarPluginEntry", () => {
  it("renders as a fixed workspace entry with active state", () => {
    const markup = renderToStaticMarkup(
      <SidebarPluginEntry active={true} onOpen={vi.fn()} />,
    );

    expect(markup).toContain("Plugins");
    expect(markup).toContain('aria-current="page"');
    expect(markup).not.toContain("aria-haspopup");
    expect(markup).not.toContain("MCP Servers");
    expect(markup).not.toContain("Skills");
  });
});

describe("ToolPickerMenu", () => {
  it("marks the dropdown content as no-drag so Electron can dispatch item clicks", () => {
    expect(TOOL_PICKER_MENU_CONTENT_CLASS).toContain("no-drag");
  });

  it("keeps Windows titlebar drag regions disabled so panel menu clicks remain interactive", () => {
    const css = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");

    expect(css).toContain("html.platform-win32 .drag-region");
    expect(css).toContain("-webkit-app-region: none");
  });
});

describe("ToolsPanel", () => {
  it("places terminal tabs in a horizontal bar above the terminal viewport", () => {
    const source = readFileSync(resolve(process.cwd(), "src/components/ToolsPanel.tsx"), "utf8");

    expect(source).toContain('className="flex h-9 shrink-0');
    expect(source).toContain("overflow-x-auto");
    expect(source).not.toContain('className="flex w-[38px] shrink-0 flex-col items-center py-1.5"');
  });
});
