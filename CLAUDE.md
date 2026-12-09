# Harnss

Open-source desktop client for the Agent Client Protocol. Pi is the only built-in live Agent and runs through the pinned Pi/`pi-acp`/`pi-mcp-adapter` runtime shipped with PccAgent; custom ACP agents remain supported. Historical Claude/Codex sessions are readable and manageable, but their runtimes are not started or resumed.

> For full directory trees, IPC catalogs, hook inventories, and subsystem details, see [docs/architecture-reference.md](docs/architecture-reference.md).

## Communication

Always reply to the user in Chinese (Simplified). Keep code, identifiers, API names, file paths, and established English technical terms (e.g. Electron, IPC, gateway) in their original form — do not translate them. Code comments follow the surrounding file's existing style.

## Product Direction: Pi First

Pi is the long-term built-in Agent and the default target for all new agent-facing development:

- Build new live Agent capabilities on the ACP/Pi path first. Do not add, restore, or silently reuse Claude SDK, Claude Code, Codex RPC, or Codex app-server runtime branches.
- Keep custom ACP agents supported through generic ACP contracts. Gate Pi-specific behavior only by the complete protected built-in identity (`id`, `engine`, `builtIn`, `registryId`), never by display name, binary name, or partial registry match.
- Treat historical Claude/Codex sessions strictly as read-only legacy records (read, search, export, rename, pin, delete). They must never start, resume, authenticate, receive prompts, or supply live configuration.
- The protected built-in Pi must use the pinned bundled offline runtime (`electron/src/lib/bundled-pi-runtime.ts`, `pi-acp-config.ts`). Never resolve system `pi`, `pi-acp`, `node`, or `npx`, and never download a runtime on first use. On macOS, launch Node workloads through the headless `LSUIElement` Electron Helper.
- Preserve lazy Pi lifecycle semantics: drafts and dormant sessions render cached config immediately, slash commands preload without starting Pi, and the child process starts or revives only on the first real prompt. Live ACP results then replace stale cache values.
- Route new Skill and MCP installation behavior to Pi. Managed Skills live under project/global `.agents/skills` and pass via explicit `--skill` (never `--approve`). MCP changes restart built-in Pi with a fresh per-launch `0600` isolated adapter config.
- Use the official Pi logo for every Pi identity surface. Do not introduce Claude/Codex branding in active-session UI, settings, onboarding, or current product docs except where explicitly describing legacy data.
- Runtime changes require focused unit tests plus real bundled ACP/Pi child integration coverage. Changes to startup, revival, persistence, MCP, or process ownership also require Electron recovery E2E coverage.

## Delegation Rule

Do not use the `spark_executor` / Codex Spark subagent for this repository. When delegation is useful and `project_coder_medium` is available, use it only for bounded, low-risk, independently verifiable tasks (code search, focused repro, isolated small code edits with explicit file ownership, focused tests, log/diff analysis, docs). The primary agent retains architecture, security, payment, cross-system, final-review, and ambiguous/broad work.

## Deterministic Constraints & Verification Gates

Architectural rules are enforced mechanically rather than by prose alone. Never bypass these gates:

- **Compiler process isolation (`pnpm typecheck`)**:
  - `tsconfig.shared.json` (`pnpm typecheck:shared`): `shared/` is pure ES2023 (`types: []`, zero Node/Electron/DOM/React).
  - `tsconfig.renderer.json` (`pnpm typecheck:renderer`): `src/` production code is DOM-only (explicit renderer types, zero `@types/node`).
  - `electron/tsconfig.json` (`pnpm typecheck:electron`): `electron/src/` is Node/Electron-only (zero DOM/React).
- **Static guardrails (`.semgrep.yml` + `pnpm semgrep:test`)**: fail-closed rules with built-in repair messages enforce cross-process import boundaries, ban system-PATH `pi`/`pi-acp`/`npx` spawns, ban retired Claude/Codex runtime imports, block credentials in renderer `localStorage`, forbid `as any` / `: any` / `@ts-ignore` / silent empty `catch {}`, and ban `content-visibility: auto`.
- **Shared Zod & IPC parity contracts (`shared/contracts/`)**:
  - `shared/contracts/acp-schemas.ts` defines Zod v4 schemas tied at compile time (`satisfies`) to `shared/types/acp.ts` and DPCC model context window bounds.
  - `shared/contracts/__tests__/ipc-contract-parity.test.ts` verifies 100% parity between `electron/src/preload.ts` (`ipcRenderer.invoke`/`send` + all nested `window.claude` APIs), `electron/src/` (`ipcMain.handle`/`on`), and `src/types/window.d.ts`.
- **Single exit-code verification**:
  - `pnpm verify:fast` (`pnpm workflow:review -- --fast`): iteration gate (doctor, workflow + Semgrep self-tests, Pi reference & benchmark, unit/contract tests, all 4 tsconfigs, Semgrep scan, diff check).
  - `pnpm verify` (`pnpm workflow:review -- --full`): full pre-completion gate (adds build, docs check, test-map check, real bundled Pi integration, Electron recovery E2E, isolated Pi runtime doctor). Never packages locally; Linux packaging and packaged smoke run in `.github/workflows/quality.yml`.

## Pi-First Development Workflow

For non-trivial work, use the checked-in `harnss-agent-workflow` Skill and `scripts/agent-workflow/`:

- Start with `pnpm workflow:start` (creates an isolated evidence run; does not spawn duplicate HTTP Serena unless `--http-debug` is passed).
- Before Pi-facing changes, query `pnpm workflow:pi-reference -- query "<question>"`.
- Pi source precedence: (1) current Harnss code/tests/contracts, (2) exact pinned bundled package source in `scripts/agent-workflow/pi-reference.json`, (3) official Pi docs, (4) model inference. Newer online docs never override shipped-version behavior.
- `pnpm workflow:check-pi-reference` validates offline pins/integrity/routes; `pnpm workflow:benchmark-pi` must keep >= 90% Recall@5 across 30 scenarios.
- `pnpm workflow:status` reports only the current run's evidence.

## Tech Stack & Commands

- **Stack**: Electron 40 + React 19 + TypeScript 5.9 + Vite 7 + tsup + Tailwind CSS v4 + ShadCN UI + Zustand + Zod v4 + Vitest + Playwright + `@agentclientprotocol/sdk` + `node-pty` + `@xterm/xterm` + `pnpm` (`@/` -> `./src/`, `@shared/` -> `./shared/`).
- **Commands**:
  ```bash
  pnpm dev                  # Vite + tsup watch + Electron
  pnpm build                # tsup (electron) + Vite (renderer)
  pnpm typecheck            # shared + renderer + full + electron tsconfigs
  pnpm test                 # vitest (electron + src + shared) + workflow & semgrep tests
  pnpm semgrep:test         # verify positive & negative Semgrep fixtures
  pnpm verify:fast          # fast local review gate
  pnpm verify               # full local review gate (no packaging)
  pnpm test:pi-integration  # real bundled ACP/Pi child integration
  pnpm test:electron-recovery
  pnpm test:ui              # Playwright desktop E2E
  pnpm pi:runtime:check     # bundled Pi pins, entries, host, offline policy
  ```
- **Dev logs**: `logs/main-{timestamp}.log` (dev) or `{userData}/logs/main-{timestamp}.log` (packaged).
- **Dev restart gotchas**:
  1. Adding/changing `ipcMain.handle()` requires restarting Electron (`pnpm dev` or `pkill -f "Electron.app/Contents/MacOS/Electron"` + `node_modules/.bin/electron .`); renderer changes hot-reload.
  2. On cold start, if `tsup` hasn't finished writing `electron/dist/main.js` yet, run `pnpm build:electron` once or relaunch `node_modules/.bin/electron .`.

## Core Architecture Invariants

- **Canonical ACP Turn Contract**: Every prompt gets a `turnId` and emits exactly one canonical terminal event (`acp:turn_complete` or `acp:turn_transport_error`). `completed`, `cancelled`, `failed`, and `transport_error` are distinct states; a resolved `connection.prompt()` alone is never proof of success.
- **Main-Process Safety**: Always send async IPC events via `safeSend(getWindow, channel, payload)`. Keep single-instance lock (`requestSingleInstanceLock`), `AppSettings` mtime cache invalidation, and deferred `safeStorage` decryption after `app.whenReady()`.
- **Chat List Performance (Progressive Hydration, NOT Virtualized)**:
  - `ChatView.tsx` intentionally uses progressive hydration (bottom 20 rows immediate, upward `requestAnimationFrame` batches of 40 in `startTransition`, single spacer `<div>` sized by `estimateRowHeight`). `@tanstack/react-virtual` in `package.json` is unused; do not reintroduce a virtualizer without interactively verifying bottom-lock, scroll-intent unlock, scroll-to-message, and session-switch.
  - **Streaming isolation**: preserve referential identity for unchanged messages, cache derived tool groups/summaries with `structureKey`, never pass the full `messages` array to row components, keep scroll/animation state in `useRef` (never `useState`), and define row components/helpers at module level.
  - **Border-box height**: when setting explicit `height` on containers, fold spacing into the height calculation instead of adding CSS `pt-*`/`pb-*`.
- **UI & Type Conventions**: Tailwind v4 (no CSS resets), ShadCN `@/components/ui/*`, logical margins (`ms-*`/`me-*`), `wrap-break-word` for user content, no false optionals (`?` only when actually absent at some call site), `reportError(label, err)` for actionable errors (benign catches require an inline comment explaining why).
- **Performance reference**: `.agents/skills/vercel-react-best-practices/` (62 React rules).

## Reference Documentation

- Architecture & IPC catalog: [docs/architecture-reference.md](docs/architecture-reference.md)
- Pi-only runtime design: `docs/superpowers/specs/2026-08-27-pi-only-agent-runtime-design.md`
- Pi-only implementation: `docs/superpowers/specs/2026-08-27-pi-only-agent-runtime-implementation.md`
- Pi ACP reliability contract: `docs/superpowers/specs/2026-08-27-pi-acp-reliability-repair-implementation.md`
- Bundled version manifest: `scripts/pi-runtime-versions.json`
- ACP SDK / spec: `docs/typescript-sdk-main/`, `docs/agent-client-protocol-main/`

## Release & Commit Conventions

- **Conventional commits**: `feat:`, `fix:`, `chore:` — lowercase imperative subject under ~72 chars, no trailing period.
- **Commit layering**: one concern per commit (types/shared utils before consumers; keep i18n, assets, refactors, and build/guard changes cleanly separated). Never commit local artifacts (`.codex/`, scratch files, etc.).
- **Release format**: bump `package.json` version -> commit `chore: bump version to X.Y.Z` -> tag `vX.Y.Z` -> `gh release create` with user-facing notes (never leak internal library/implementation names; see `.claude/skills/release/references/release-notes-template.md`).
