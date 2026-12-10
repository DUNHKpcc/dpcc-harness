# Harnss

Open-source desktop client for the Agent Client Protocol. PccAgent supports bundled Pi, PCC Remote over SSH, and custom ACP agents. Imported Claude/Codex sessions are managed as historical records.

> For full directory trees, IPC catalogs, hook inventories, and subsystem details, see [docs/architecture-reference.md](docs/architecture-reference.md).

## Communication

Always reply to the user in Chinese (Simplified). Keep code, identifiers, API names, file paths, and established English technical terms (e.g. Electron, IPC, gateway) in their original form — do not translate them. Code comments follow the surrounding file's existing style.

## Agent Runtime Policy

- Use shared ACP contracts for capabilities common to live agents. Scope runtime-specific behavior to the corresponding integration. Gate Pi-specific behavior by the complete protected built-in identity (`id`, `engine`, `builtIn`, `registryId`).
- Treat historical Claude/Codex sessions strictly as read-only legacy records (read, search, export, rename, pin, delete). They must never start, resume, authenticate, receive prompts, or supply live configuration.
- The protected built-in Pi must use the pinned bundled offline runtime (`electron/src/lib/bundled-pi-runtime.ts`, `pi-acp-config.ts`). Never resolve system `pi`, `pi-acp`, `node`, or `npx`, and never download a runtime on first use. On macOS, launch Node workloads through the headless `LSUIElement` Electron Helper.
- Preserve lazy Pi lifecycle semantics: drafts and dormant sessions render cached config immediately, slash commands preload without starting Pi, and the child process starts or revives only on the first real prompt. Live ACP results then replace stale cache values.
- For Pi, managed Skills live under project/global `.agents/skills` and pass via explicit `--skill` (never `--approve`). MCP changes restart built-in Pi with a fresh per-launch `0600` isolated adapter config.
- Use the official Pi logo for Pi identity surfaces.
- Runtime changes require focused unit tests and integration coverage for the affected runtime, including real bundled ACP/Pi child coverage for Pi and zero-local-HTTP / sanitized-SSH-env assertions for PCC Remote (`pcc-remote-*.test.ts`). Changes to startup, revival, persistence, MCP, or process ownership also require Electron recovery E2E coverage.

### PCC Remote Hard Compliance Gates (Claude Anti-Ban Baseline)

Every PCC Remote change (`electron/src/lib/pcc-remote-*.ts`, `electron/src/ipc/pcc-remote.ts`, `shared/contracts/pcc-remote-schema.ts`, `vendor/cc-remote`) is fail-closed against these non-negotiable gates:

| Gate | Hard Requirement | Forbidden |
| --- | --- | --- |
| **Real process forwarding** | Drive only the real remote `claude` process over SSH (`cc-remote` ACP bridge + standard local/remote MCP boundaries). | OAuth reverse proxy, API/subscription relay, account pools, credential redistribution/sharing, jailbreak/quota-evasion hooks, client/UA/fingerprint spoofing. |
| **100% server-side local compute** | Run all account checks, OAuth usage probes, daily activity aggregation (`~/.claude/projects/*.jsonl`), and host performance sampling strictly on the remote host over SSH. | Computing remote telemetry locally or pulling raw remote history files to the desktop client. |
| **Zero local outbound requests** | Local Electron main/renderer code must make zero direct HTTP/HTTPS calls to Claude/Anthropic endpoints (`pcc-remote-account.ts` must never import HTTP clients or call `fetch()`). | Direct desktop requests that split egress IP, TLS/TCP fingerprint, or timezone from the remote host. |
| **Zero conversation & secret leakage** | Return only minimal redacted summaries (aggregated counts, non-secret status, executable basenames). Keep OAuth tokens, API keys, and raw transcripts strictly on the remote host. | Forwarding OAuth `accessToken`/`refreshToken`, raw chat content, full remote configs/logs, or persisting secrets in renderer `localStorage`. |
| **Zero local environment leakage** | Spawn SSH with a strict allowlist env (`buildSanitizedSshEnv`) and non-interactive flags (`BatchMode=yes`, `ControlMaster=no`, `-T`, never `shell: true`). | Forwarding local `LANG`/`LC_*`, `TERM_PROGRAM`, Electron/app env vars, or local API keys to the remote host. |
| **Bounded backoff & human-owned auth** | Enforce cache TTL and 429 cooldown backoff on remote probes; keep signup, billing, and OAuth login strictly user-driven on the remote host's consistent environment. | Unbounded polling, automated login/OAuth proxying, or node/account rotation to bypass limits. |

## Delegation Rule

Do not use the `spark_executor` / Codex Spark subagent for this repository. When delegation is useful and `project_coder_medium` is available, use it only for bounded, low-risk, independently verifiable tasks (code search, focused repro, isolated small code edits with explicit file ownership, focused tests, log/diff analysis, docs). The primary agent retains architecture, security, payment, cross-system, final-review, and ambiguous/broad work.

## Deterministic Constraints & Verification Gates

Architectural rules are enforced mechanically rather than by prose alone. Never bypass these gates:

- **Compiler process isolation (`pnpm typecheck`)**:
  - `tsconfig.shared.json` (`pnpm typecheck:shared`): `shared/` is pure ES2023 (`types: []`, zero Node/Electron/DOM/React).
  - `tsconfig.renderer.json` (`pnpm typecheck:renderer`): `src/` production code is DOM-only (explicit renderer types, zero `@types/node`).
  - `electron/tsconfig.json` (`pnpm typecheck:electron`): `electron/src/` is Node/Electron-only (zero DOM/React).
- **Static guardrails (`.semgrep.yml` + `pnpm semgrep:test`)**: fail-closed rules with built-in repair messages enforce cross-process import boundaries, ban system-PATH `pi`/`pi-acp`/`npx` spawns, block credentials in renderer `localStorage`, forbid `as any` / `: any` / `@ts-ignore` / silent empty `catch {}`, and ban `content-visibility: auto`.
- **Shared Zod & IPC parity contracts (`shared/contracts/`)**:
  - `shared/contracts/acp-schemas.ts` and `shared/contracts/pcc-remote-schema.ts` define Zod v4 contracts tied at compile time to `shared/types/acp.ts`, `shared/types/pcc-remote.ts`, and DPCC model context window bounds.
  - `shared/contracts/__tests__/ipc-contract-parity.test.ts` verifies 100% parity between `electron/src/preload.ts` (`ipcRenderer.invoke`/`send` + all nested `window.claude` APIs), `electron/src/` (`ipcMain.handle`/`on`), and `src/types/window.d.ts`.
- **Single exit-code verification**:
  - `pnpm verify:fast` (`pnpm workflow:review -- --fast`): iteration gate (doctor, workflow + Semgrep self-tests, Pi reference & benchmark, unit/contract tests, all 4 tsconfigs, Semgrep scan, diff check).
  - `pnpm verify` (`pnpm workflow:review -- --full`): full pre-completion gate (adds build, docs check, test-map check, real bundled Pi integration, Electron recovery E2E, isolated Pi runtime doctor). Never packages locally; Linux packaging and packaged smoke run in `.github/workflows/quality.yml`.

## Agent Development Workflow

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
  pnpm bundle:pcc-remote    # stage platform cc-remote binary into build/pcc-remote/
  pnpm docs:check           # verify release doc manifest and relative markdown links
  pnpm test-map:check       # verify contract-to-test traceability map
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
- Pi ACP reliability contract: `docs/superpowers/specs/2026-08-27-pi-acp-reliability-repair-implementation.md`
- Bundled version manifest: `scripts/pi-runtime-versions.json`
- ACP SDK / spec: `docs/typescript-sdk-main/`, `docs/agent-client-protocol-main/`

## Release & Commit Conventions

- **Conventional commits**: `feat:`, `fix:`, `chore:` — lowercase imperative subject under ~72 chars, no trailing period.
- **Commit layering**: one concern per commit (types/shared utils before consumers; keep i18n, assets, refactors, and build/guard changes cleanly separated). Never commit local artifacts (`.codex/`, scratch files, etc.).
- **Release format**: bump `package.json` version -> commit `chore: bump version to X.Y.Z` -> tag `vX.Y.Z` -> `gh release create` with user-facing notes (never leak internal library/implementation names; see `.claude/skills/release/references/release-notes-template.md`).
