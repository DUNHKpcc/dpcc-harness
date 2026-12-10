# Harnss Architecture Reference

On-demand subsystem, IPC, hook, and utility catalog extracted from `CLAUDE.md` so primary agent instructions remain concise and untruncated.

## Project Structure

```
shared/
├── contracts/         # Schemas, review map, docs manifest, and parity tests
│   ├── acp-schemas.ts          # Zod v4 schemas for ACP updates, outcomes, and capacities
│   ├── pcc-remote-schema.ts    # Zod v4 schemas for PCC Remote profiles, hosts, doctor, and provisioning
│   ├── code-review-map.json    # Contract-to-test traceability map
│   ├── desktop-auth-v2.schema.json
│   └── docs-assets.json
├── types/             # Types shared between electron and renderer processes
│   ├── engine.ts        # EngineId, AppPermissionBehavior, SlashCommand, RespondPermissionFn
│   ├── acp.ts           # ACP session update & canonical outcome types
│   ├── pcc-remote.ts    # PCC Remote profile, telemetry, quota, and activity types
│   ├── registry.ts      # Agent registry types
│   ├── git.ts           # Git operation types (GitFileStatus, GitBranch, GitRepoInfo, etc.)
│   ├── jira.ts          # Jira integration types
│   ├── account.ts / account-auth.ts
│   ├── plugins.ts / wechat.ts / notifications.ts / file-preview.ts
│   └── settings.ts      # AppSettings type definition
└── lib/               # Runtime-agnostic utilities (zero Electron/Node/React imports)
    ├── acp-helpers.ts / acp-turn.ts / acp-config-cache.ts / acp-start.ts
    ├── session-runtime.ts / session-persistence.ts / session-recovery.ts / session-title.ts
    ├── model-context-windows.ts / model-effort-capabilities.ts / gateway-models.ts
    ├── error-utils.ts / mcp-config.ts / theme-storage.ts / upstream-routing.ts

electron/
├── dist/              # tsup build output (gitignored)
└── src/
    ├── ipc/           # IPC handlers (acp-sessions, pcc-remote, projects, sessions, settings,
    │                  #   terminal, git, jira, mcp, spaces, files, folders, cc-import, title-gen,
    │                  #   agent-registry, account, account-auth, plugins, wechat)
    └── lib/           # Main-process utilities (bundled-pi-runtime, pi-acp-config,
                       #   pi-command-catalog, pi-runtime-status, pcc-remote-config,
                       #   pcc-remote-provision, pcc-remote-account, pcc-remote-performance,
                       #   agent-registry, account-credential-store, account-auth-flow,
                       #   json-file-store, app-settings, safe-send, updater, glass, git-exec,
                       #   jira-*, mcp-*, wechat/*, e2e/*)

src/
├── components/
│   ├── git/           # GitPanel (9 decomposed components)
│   ├── browser/       # BrowserPanel (BrowserNavBar, BrowserUrlBar, WebviewInstance)
│   ├── input-bar/     # InputBar (CommandPicker, MentionPicker, EngineControls, ContextGauge, ...)
│   ├── jira/          # KanbanBoard, JiraIssueCard, JiraBoardSetup
│   ├── mcp/           # AddServerDialog, McpServerRow, McpAuthStatus
│   ├── mcp-renderers/ # jira, confluence, atlassian, context7, shared, helpers
│   ├── plugins/       # PluginCenter, PiPackagesCatalog, SkillsCatalog, McpCatalog
│   ├── tool-renderers/# Built-in tool renderers (BashContent, EditContent, TaskTool, ...)
│   ├── settings/      # Settings sub-views (incl. PccRemoteConfigPanel, PccRemoteProvisionDialog)
│   ├── sidebar/       # AppSidebar (ProjectSection, FolderSection, BranchSection, SessionItem, ...)
│   ├── split/         # SplitPaneHost, SplitChatPane, SplitHandle, SplitDropZone
│   ├── welcome/       # WelcomeWizard + step components
│   ├── workspace/     # MainTopToolArea, MainBottomToolDock, RightPanel, ToolIslandContent
│   ├── lib/           # tool-metadata, tool-formatting, ToolGlyph, chat-layout
│   ├── ui/            # ShadCN base components
│   └── *.tsx          # AppLayout, ChatView, ChatHeader, InputBar, BottomComposer, ToolCall,
│                      #   PccRemotePerformancePanel, PccRemoteAccountSection, ...
├── hooks/
│   ├── session/       # useSessionManager decomposed (11 sub-hooks)
│   ├── app-layout/    # useAppOrchestrator decomposed (6 sub-hooks)
│   └── *.ts           # useEngineBase, useACP, usePaneController, useSpaceManager,
│                      #   useRemotePerformanceSpace, ...
├── lib/               # Subdirectories: analytics, background, chat, diff, engine, git,
│                      #   layout, session, sidebar, workspace, dev-seeding + root utilities
├── stores/            # Zustand stores (settings-store.ts)
└── types/             # Renderer types + window.d.ts + re-export shims for shared/types/
```

## IPC Surface Overview

Every `ipcRenderer.invoke` / `ipcRenderer.send` channel in `electron/src/preload.ts` and every nested API path on `window.claude` in `src/types/window.d.ts` is mechanically verified by `shared/contracts/__tests__/ipc-contract-parity.test.ts`.

- **ACP Sessions (`acp:*`)**: `start`, `authenticate`, `revive-session`, `prompt`, `abort-pending-start`, `stop`, `reload-session`, `cancel`, `set-config`, `get-config-options`, `get-available-commands`, `permission_response`; events `acp:event`, `acp:turn_complete`, `acp:turn_transport_error`, `acp:permission_request`.
- **PCC Remote (`pcc-remote:*`)**: `get-status`, `performance`, `claude-account`, `save-settings`, `doctor`, `provision` (event `pcc-remote:provision-progress`), `list-ssh-hosts`, `pick-binary`.
- **Agent Registry (`agents:*`)**: `list`, `save`, `delete`, `update-cached-config`, `update-cached-commands`, `list-pi-draft-commands`, `get-platform-keys`, `check-binaries`, Pi runtime status/refresh.
- **Projects & Spaces & Folders (`projects:*`, `spaces:*`, `folders:*`)**: CRUD, reorder, icon/space assignment, worktree pinning.
- **Session Persistence (`sessions:*`) & Legacy Read-Only Import (`cc-sessions:*`)**: JSON persistence under `{userData}/openacpui-data/sessions/{projectId}/{id}.json`, search, meta updates, read-only legacy transcript import.
- **Files & Shell (`files:*`, `file:*`, `shell:*`)**: git-aware listing, watch/unwatch, deep size, batch read, preview, rename/trash/create, external editor, validated `open-external` / `show-item-in-folder`.
- **Terminal (`terminal:*`)**: space-scoped `node-pty` lifecycle (`create`, `write`, `resize`, `snapshot`, `list`, `destroy`, `destroy-space`; events `terminal:data`, `terminal:exit`).
- **App Settings (`settings:*`)**: `settings:get` / `settings:set` backed by mtime-checked `electron/src/lib/app-settings.ts`.
- **Git (`git:*`)**: discover-repos, status, log, diff, stage/unstage, discard, commit, branches, checkout, create-branch, worktrees, push/pull/fetch, ACP utility commit message generation.
- **MCP (`mcp:*`) & Plugins (`plugins:*`)**: per-project MCP server CRUD, loopback OAuth flow, connectivity probe, and Skill/Package/MCP catalog installation for bundled Pi.
- **Account & Auth (`account:*`, `account-auth:*`)**: OS secure credential storage (`account-credential-store.ts`), balance/usage/models queries, desktop auth v2 flow.
- **Jira (`jira:*`) & WeChat (`wechat:*`)**: Jira OAuth board/issue management; WeChat bridge routed through `pi-acp-adapter.ts`.

## State & Hook Architecture

- **`useAppOrchestrator`** (`hooks/app-layout/`): wires top-level UI state, session actions, contextual panels, environment checks, and space/worktree workflows.
- **`useSessionManager`** (`hooks/session/`): composes `useSessionLifecycle`, `useSessionPersistence`, `useDraftMaterialization`, `useSessionRevival`, `useMessageQueue`, `useSessionCache`, `useSessionCrud`, `useSessionPane`, `useSessionRestart`, `useSessionSettings`, `useExtraPaneLoader`.
- **`useEngineBase` + `useACP`**: shared streaming buffer (`requestAnimationFrame` ~60fps flush), `isCompacting`, canonical turn/transport cleanup.
- **`BackgroundSessionStore`** (`src/lib/background/session-store.ts`): captures and restores non-active session state across switches so live turns do not lose state.
- **`usePaneController`** (`src/hooks/usePaneController.ts`): uniform per-pane callback bundle shared by single-pane `AppLayout` and multi-pane `SplitChatPane`.
- **`ChatUiStateProvider` + `useChatPersistedState`** (`src/components/chat-ui-state.tsx`): preserves per-row collapse/UI flags across progressive hydration and `contentKey` remounts.

## Settings Storage Tiers

1. **`settings-store.ts`** (`src/stores/settings-store.ts`, Zustand + localStorage): preferred for reactive renderer UI preferences.
2. **`useSettings`** (`src/hooks/useSettings.ts`, localStorage): legacy per-project/global renderer UI preferences (`pcc-agent-*` / `harnss-*`). Never store credentials here.
3. **`AppSettings`** (`electron/src/lib/app-settings.ts`, JSON file with mtime invalidation): startup/main-process settings (`updater`, binary/runtime preferences, etc.).

## Feature Subsystems

- **Tools Panel System**: right-hand `ToolPicker` toggles dockable panels (`ToolsPanel` xterm.js + `node-pty`, `BrowserPanel` `<webview>` with `element-inspector.ts` DOM grab, `FilesPanel` derived from `UIMessage[]`, `TodoPanel`, `McpPanel`, `JiraBoardPanel`, `GitPanel`).
- **MCP Tool Rendering (`McpToolContent.tsx`)**: detects both live ACP (`Tool: Server/tool`) and legacy transcript (`mcp__Server__tool`) names; two-tier lookup (`MCP_RENDERERS` exact map + `MCP_RENDERER_PATTERNS` regex with `[/_]+`); renderers in `src/components/mcp-renderers/`.
- **Plugin Center**: new Skills install to project/global `.agents/skills` and pass explicitly via `--skill` (never `--approve`); MCP catalog installs write the project MCP store and restart built-in Pi with an isolated `0600` adapter config.
- **Voice Dictation (`useSpeechRecognition.ts`)**: OS native dictation first, lazy-loaded Whisper via `@huggingface/transformers` fallback.
- **Image Annotations**: Konva-based editor (`ImageAnnotationEditor.tsx`, `useAnnotationHistory`) + `ImageLightbox.tsx` + `FilePreviewOverlay.tsx`.
- **Glass Morphism**: macOS Tahoe+ via `electron-liquid-glass`; DevTools opened via remote debugging to avoid Electron transparent+frameless click bug #42846.
- **Bundled Pi Runtime**: `bundled-pi-runtime.ts`, `pi-acp-config.ts`, `pi-command-catalog.ts`, `pi-runtime-status.ts`, `scripts/check-pi-runtime.mjs`.
- **PCC Remote (SSH ACP Process Forwarding)**: `pcc-remote-config.ts`, `pcc-remote-provision.ts`, `pcc-remote-account.ts`, `pcc-remote-performance.ts`, `scripts/bundle-pcc-remote.mjs`, `vendor/cc-remote`. Real process forwarding over SSH (ACP + MCP + SSH); all remote account/quota/activity/performance probes execute 100% server-side over sanitized SSH env (`buildSanitizedSshEnv`) with zero local Anthropic HTTP calls, zero secret/transcript export, and cache/429 cooldown enforcement (see `CLAUDE.md` hard compliance gates).

## Error Logging Guidelines

`reportError(label, err, context?)` logs bounded, redacted structured diagnostics locally (`log()` in main, `console.error()` in renderer). It is diagnostic plumbing only; canonical ACP turn status comes from `shared/lib/acp-turn.ts`.

- **Use `reportError`**: session start/stop failures, IPC handler errors, ACP/process spawn errors, OAuth failures, updater errors, file operation errors, user-visible errors.
- **Benign catches (exempt, must include an inline comment)**: process kill cleanup (`/* already dead */`), JSON parse fallbacks, audio autoplay blocked, cache parse defaults, cancellation guards.
