---
id: SUV-0077
title: Retire memory-provider workers on every agent teardown
status: in-progress
plan: PLAN-051
direction: DIR-05
owner: jh
created: 2026-11-30
updated: 2026-11-30
related: [SUV-0076, ADR-0031]
blocked-by: []
---

# SUV-0077 — Retire memory-provider workers on every agent teardown

## Goal

Every path that abandons an agent disposes its memory provider exactly once, so
the owned worker process exits and is reaped (issue #195).

## Scope

- Root cause first: a deterministic red test of create/dispose accumulation
  before any fix. PLAN-051's file references are a hypothesis to verify, not the
  finding.
- One idempotent, awaitable cleanup contract across Base, Claude and Pi agents,
  and the session-manager abandonment paths (auth retry, shutdown) that skip it.
- Bounded real-process verification with isolated fixtures.
- Out: provider cardinality, pooling, thresholds, settings, the ADR-0031 seam.

## Acceptance

- [ ] Expected worker ownership and cardinality are stated in the PR.
- [ ] The deterministic test is recorded red before the fix and green after.
- [ ] Repeated real create/use/dispose cycles return the owned worker set to
      baseline; evidence lists counts, PIDs, PPIDs, age and RSS only.
- [ ] Full quit of an isolated production-mode Electron run leaves no owned
      worker alive.
- [ ] Relevant suites and `bun run validate:ci` pass; no threshold is raised.
- [ ] A learning is recorded in `vorno-internal`.

## Status log

- `2026-11-30` — created in `planned/`
- 2026-11-30 — moved from planned to in-progress: fix on branch jh/2026-11-30_issue-195-memory-workers (factory card I2)
