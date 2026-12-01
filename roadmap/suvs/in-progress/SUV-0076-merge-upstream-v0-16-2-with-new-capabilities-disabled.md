---
id: SUV-0076
title: Merge upstream v0.16.2 with new capabilities disabled
status: in-progress
plan: PLAN-058
direction: DIR-05
owner: jh
created: 2026-11-30
updated: 2026-11-30
related: [SUV-0057, SUV-0077, ADR-0010, ADR-0033]
blocked-by: []
---

# SUV-0076 — Merge upstream v0.16.2 with new capabilities disabled

## Goal

Merge upstream `4ab1ab644175946a6c763878b545b7a274762d8d` into a branch off
`main` with a merge commit, preserving fork behavior and leaving every new
capability unavailable.

## Scope

- Resolve all 103 conflicted paths hunk-wise; inspect the clean merges named in
  `upstream-conflicts/v0.16.2-migration-plan.md`.
- Manifests: keep Vorno versions, take dependency bumps (Claude SDK 0.3.321,
  Pi 1.6.1), keep pinned type packages, regenerate `bun.lock` with `bun install`.
- `packages/server-core/src/handlers/rpc/pages.ts`: the
  `PUBLISH_CLAUDE_ARTIFACT` handler refuses host-side. Crafty and PR auto
  actions are gated off host-side, not hidden in the renderer.
- Delete incoming upstream versioned release notes; attribute adopted changes in
  `next.md`; audit `roadmap/upstream/compatibility.md`.
- Out: enabling any gated capability; private tracking write-back.

## Acceptance

- [ ] The pinned target is an ancestor of the PR head; no unresolved markers.
- [ ] `bun run validate:ci`, `apps/server` typecheck and tests, and the server
      and Pi bundle builds pass on macOS, with counts recorded in the PR.
- [ ] A direct RPC call to Claude Artifact publication is refused by the host,
      proven by a test; Crafty and PR auto actions are proven unavailable.
- [ ] `delete env.CLAUDECODE`, `DISABLE_GROWTHBOOK=1`, nesting depth 5 and
      background-shell support survive; the new CLI's non-interactive subagent
      launch is re-verified per the upstream-sync skill.
- [ ] Memory seam/Headroom, durable steer and turn settlement, and REST session
      title/project/pin tests pass unchanged or with justified edits.
- [ ] A production-mode Electron build runs against isolated data and shows
      Vorno branding and version.

## Status log

- `2026-11-30` — created in `planned/`
- `2026-11-30` — moved from planned to in-progress: integration writer M1 (t_9d42c513) started the merge.
