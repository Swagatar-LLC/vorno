---
id: SUV-0089
title: Package and verify the ZIP helper in real distributions
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-12
updated: 2026-12-12
related: [SUV-0084]
blocked-by: [SUV-0088]
---

# SUV-0089 — Package and verify the ZIP helper in real distributions

## Goal

Build the helper into the Electron `extraResources` and the standalone server bundle (`scripts/build-server.ts`), alone in its directory, and verify both routes against the actual packaged artifacts.

## Acceptance

- [ ] Desktop (macOS) and standalone server (Linux) artifacts contain the helper and run both routes end to end with the confinement probe passing.
- [ ] Desktop server binds loopback by default; remote stays opt-in.
- [ ] Artifact digests recorded for the beta.

## Status log

- 2026-12-12 — created in `planned/`.
