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
- **PCC Remote (`pcc-remote:*`)**: `get-status`, `performance`, `claude-account`, `save-settings`, `doctor`, `provision` (event `pcc-remote:provision-progress`), `list-ssh-hosts`, `pick-binary`, `desktop-probe`, `desktop-start`, `desktop-stop`, `desktop-provision`, `desktop-launch-app`, `desktop-open-native-rdp`.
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

## Runtime and rendering contracts

### Agent runtime

- Use shared ACP contracts for capabilities common to live agents. Scope runtime-specific behavior to the corresponding integration. Gate Pi-specific behavior by the complete protected built-in identity (`id`, `engine`, `builtIn`, `registryId`).
- Treat historical Claude/Codex sessions strictly as read-only legacy records (read, search, export, rename, pin, delete). They must never start, resume, authenticate, receive prompts, or supply live configuration.
- The protected built-in Pi must use the pinned bundled offline runtime (`electron/src/lib/bundled-pi-runtime.ts`, `pi-acp-config.ts`). Never resolve system `pi`, `pi-acp`, `node`, or `npx`, and never download a runtime on first use. On macOS, launch Node workloads through the headless `LSUIElement` Electron Helper.
- Preserve lazy Pi lifecycle semantics: drafts and dormant sessions render cached config immediately, slash commands preload without starting Pi, and the child process starts or revives only on the first real prompt. Live ACP results then replace stale cache values.
- For Pi, managed Skills live under project/global `.agents/skills` and pass via explicit `--skill` (never `--approve`). MCP changes restart built-in Pi with a fresh per-launch `0600` isolated adapter config.
- Use the official Pi logo for Pi identity surfaces.
- Runtime changes require focused unit tests and integration coverage for the affected runtime, including real bundled ACP/Pi child coverage for Pi and zero-local-HTTP / sanitized-SSH-env assertions for PCC Remote (`pcc-remote-*.test.ts`). Changes to startup, revival, persistence, MCP, or process ownership also require Electron recovery E2E coverage.

### PCC Remote boundaries

Every PCC Remote change (`electron/src/lib/pcc-remote-*.ts`, `electron/src/ipc/pcc-remote.ts`, `shared/contracts/pcc-remote-schema.ts`, `vendor/cc-remote`) is fail-closed against these non-negotiable gates:

| Gate | Hard Requirement | Forbidden |
| --- | --- | --- |
| **Real process forwarding** | Drive only the real remote `claude` process over SSH (`cc-remote` ACP bridge + standard local/remote MCP boundaries). | OAuth reverse proxy, API/subscription relay, account pools, credential redistribution/sharing, jailbreak/quota-evasion hooks, client/UA/fingerprint spoofing. |
| **100% server-side local compute** | Run all account checks, OAuth usage probes, daily activity aggregation (`~/.claude/projects/*.jsonl`), and host performance sampling strictly on the remote host over SSH. | Computing remote telemetry locally or pulling raw remote history files to the desktop client. |
| **Zero local outbound requests** | Local Electron main/renderer code must make zero direct HTTP/HTTPS calls to Claude/Anthropic endpoints (`pcc-remote-account.ts` must never import HTTP clients or call `fetch()`). | Direct desktop requests that split egress IP, TLS/TCP fingerprint, or timezone from the remote host. |
| **Zero conversation & secret leakage** | Return only minimal redacted summaries (aggregated counts, non-secret status, executable basenames). Keep OAuth tokens, API keys, and raw transcripts strictly on the remote host. | Forwarding OAuth `accessToken`/`refreshToken`, raw chat content, full remote configs/logs, or persisting secrets in renderer `localStorage`. |
| **Zero local environment leakage** | Spawn SSH with a strict allowlist env (`buildSanitizedSshEnv`) and non-interactive flags (`BatchMode=yes`, `ControlMaster=no`, `-T`, never `shell: true`). | Forwarding local `LANG`/`LC_*`, `TERM_PROGRAM`, Electron/app env vars, or local API keys to the remote host. |
| **Bounded backoff & human-owned auth** | Enforce cache TTL and 429 cooldown backoff on remote probes; keep signup, billing, and OAuth login strictly user-driven on the remote host's consistent environment. | Unbounded polling, automated login/OAuth proxying, or node/account rotation to bypass limits. |

### Rendering and process invariants

- **Canonical ACP Turn Contract**: Every prompt gets a `turnId` and emits exactly one canonical terminal event (`acp:turn_complete` or `acp:turn_transport_error`). `completed`, `cancelled`, `failed`, and `transport_error` are distinct states; a resolved `connection.prompt()` alone is never proof of success.
- **Main-Process Safety**: Always send async IPC events via `safeSend(getWindow, channel, payload)`. Keep single-instance lock (`requestSingleInstanceLock`), `AppSettings` mtime cache invalidation, and deferred `safeStorage` decryption after `app.whenReady()`.
- **Chat List Performance (Progressive Hydration, NOT Virtualized)**:
  - `ChatView.tsx` intentionally uses progressive hydration (bottom 20 rows immediate, upward `requestAnimationFrame` batches of 40 in `startTransition`, single spacer `<div>` sized by `estimateRowHeight`). `@tanstack/react-virtual` in `package.json` is unused; do not reintroduce a virtualizer without interactively verifying bottom-lock, scroll-intent unlock, scroll-to-message, and session-switch.
  - **Streaming isolation**: preserve referential identity for unchanged messages, cache derived tool groups/summaries with `structureKey`, never pass the full `messages` array to row components, keep scroll/animation state in `useRef` (never `useState`), and define row components/helpers at module level.
  - **Border-box height**: when setting explicit `height` on containers, fold spacing into the height calculation instead of adding CSS `pt-*`/`pb-*`.
- **UI & Type Conventions**: Tailwind v4 (no CSS resets), ShadCN `@/components/ui/*`, logical margins (`ms-*`/`me-*`), `wrap-break-word` for user content, no false optionals (`?` only when actually absent at some call site), `reportError(label, err)` for actionable errors (benign catches require an inline comment explaining why).
- **Performance reference**: `.agents/skills/vercel-react-best-practices/` (62 React rules).
