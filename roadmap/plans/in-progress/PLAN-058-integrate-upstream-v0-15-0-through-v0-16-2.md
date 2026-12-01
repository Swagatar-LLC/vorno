---
id: PLAN-058
title: Integrate upstream v0.15.0 through v0.16.2
status: in-progress
direction: DIR-05
owner: jh
created: 2026-11-30
updated: 2026-11-30
related: [ADR-0001, ADR-0010, ADR-0028, ADR-0031, ADR-0033, ADR-0034, PLAN-052, PLAN-054]
related-suvs:
  - SUV-0076-merge-upstream-v0-16-2-with-new-capabilities-disabled.md
blocked-by: []
---

# PLAN-058 — Integrate upstream v0.15.0 through v0.16.2

## Goal

`origin/main` carries upstream `4ab1ab644175946a6c763878b545b7a274762d8d`
(v0.16.2) as an ancestor, with Vorno behavior and contracts preserved and every
newly introduced capability off until it gets its own decision.

## Scope

- Full intake of the pinned v0.16.2 ancestry from last-integrated v0.14.1
  (`332533f3`). The target is the pin, not whatever `upstream/main` becomes.
- Hunk-wise resolution of the conflict set recorded in
  [`upstream-conflicts/v0.16.2-conflicts.txt`](../../../upstream-conflicts/v0.16.2-conflicts.txt)
  (103 paths; re-probed 2026-11-30 against `b450294c`, same set), plus review of
  clean merges on the surfaces named in
  [`v0.16.2-migration-plan.md`](../../../upstream-conflicts/v0.16.2-migration-plan.md).
- Preserve: branding, independent version (ADR-0010), config root, protocol
  contracts and fork channels, `delete env.CLAUDECODE`, subagent nesting and
  background-shell invariants, the memory seam and Headroom, durable steers and
  turn settlement, REST session naming/project/pins, pinned type packages.
- Host-side refusal of the new Claude Artifact publication RPC until the Pages
  gates compose with it; native Crafty access and PR auto actions stay disabled.

## Non-goals

- Enabling Claude Artifact publication, Crafty, or PR auto-fix/auto-merge. Each
  needs its own SUV and, where it expands capability, Jeff's decision.
- Adopting upstream version stamps or versioned release notes.
- PLAN-054 lifecycle work, unless the integration proves a hard dependency.
- Private tracking write-back (`vorno-internal` HEAD/delta); that follows the
  merge to `main`.

## Approach

One integration writer owns the merge index and the shared hotspots
(`SessionManager.ts`, agent backends, protocol, `bun.lock`). Read-only
specialists (credentials/SDK/security, lifecycle/API,
browser/permissions/automations, UI/Pages/packaging) hand it resolution briefs
first. Verification and review run on the exact pushed head by sessions that
did not write the code. No blanket ours/theirs resolution. The PR is merged with
a merge commit, never squashed.

## Acceptance

- [ ] SUV-0076 is review-ready with required CI green on the reviewed head.
- [ ] `git merge-base --is-ancestor 4ab1ab64 <head>` holds on the PR head.
- [ ] Disabled-by-default posture for new capabilities is enforced host-side and
      covered by tests.
- [ ] `roadmap/upstream/compatibility.md` records any contract touched.

## Status log

- `2026-11-30` — created in `planned/`. Jeff authorized shipping the migration
  recommended by PR #242's planning assessment; scoping decided by Wren.
- `2026-11-30` — moved from planned to in-progress: integration writer M1 (t_9d42c513) started the merge.
