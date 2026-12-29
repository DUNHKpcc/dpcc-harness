# PccAgent

Electron + React desktop client for bundled Pi, PCC Remote over SSH and custom ACP agents.
Reply in Simplified Chinese. Preserve identifiers, existing code style and unrelated work.

## Development

- Start with the relevant code, tests and [project lessons](lessons/README.md). Hooks surface matches.
  Without hooks, use `pnpm lessons:search -- "topic"` or `pnpm lessons:search -- --file path`.
- Choose tools and implementation to fit the task. For subsystem details read the
  [architecture reference](docs/architecture-reference.md) on demand.
- Preserve Electron main, renderer and shared type boundaries. Validate IPC at the boundary,
  keep preload/main/types in sync and use safeSend for asynchronous window events.
- Every ACP prompt has one turnId and exactly one terminal event. Distinguish completed,
  cancelled, failed and transport errors. Resolve live capabilities via shared ACP contracts.
- Historical Claude/Codex sessions must never resume, authenticate, receive prompts or configure live agents.
- Built-in Pi requires its full protected identity, pinned offline runtime and lazy start on the first
  real prompt. Never fall back to system binaries or downloads. Shipped source wins over newer docs.
- For runtime, PCC Remote or chat rendering changes, read the applicable
  [module contracts](docs/architecture-reference.md#runtime-and-rendering-contracts).
  Keep PCC Remote account activity on the remote host, SSH environments allowlisted,
  credentials and raw transcripts private, and login user-controlled. No local provider requests.

## Completion

- Iterate with focused tests or `pnpm test:affected`. For each substantive task, add or update a
  related lesson with the problem, reusable decision and verification. Reuse an existing lesson when possible.
- Run `pnpm verify` before completion. Report what ran, any failures and unverified behavior.
  Keep fixtures isolated from user data. Verify visible changes in the app. Distinguish simulated
  SSH, real Pi children, real hosts and published builds.
- Use focused Conventional Commits. Keep local artifacts out of Git. Maintainers push directly to
  master when authorized. Follow the [release skill](.agents/skills/release/SKILL.md) only for releases.
