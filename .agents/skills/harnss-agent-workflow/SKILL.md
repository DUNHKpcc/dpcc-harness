---
name: harnss-agent-workflow
description: Select PccAgent development checks, retrieve project lessons and diagnose failed reviews.
---

# PccAgent development

Read [the project instructions](../../../CLAUDE.md). Use the relevant source and tests.
For read-only research, skip initialization and verification commands that write files.

## During development

- Prompt hooks suggest up to three relevant lessons. Search manually with
  `pnpm lessons:search -- --file path` or `pnpm lessons:search -- "question"`.
- Run `pnpm test:affected` or a targeted test while iterating. The contract map lives in
  `shared/contracts/code-review-map.json`. Keep it current when changing source or test paths.
- For Pi, consult installed sources matching `scripts/pi-runtime-versions.json`.
  `pnpm workflow:pi-reference -- query "question"` locates pinned references.
  The offline self-test enforces the configured Recall@5 threshold. Upstream verification is optional.
- Diagnose missing dependencies with `pnpm workflow:doctor`. Optional semantic tools and
  delegation need no per-call log. Start a Serena HTTP process only for explicit HTTP debugging.
  Use `pnpm workflow:handoff` when an unfinished task actually needs a handoff.

## Before completion

Update the [lesson](../../../lessons/README.md) for substantive work and run `pnpm verify`.
Use `pnpm verify:full` for the complete non-packaging suite, and `pnpm test:ui` for all desktop scenarios.
Report failures and skipped checks. Review logs are local and cannot establish the state of a different commit.
Direct pushes to master use a local pre-push check and a post-push CI check. Release instructions live in
[the release skill](../release/SKILL.md).
