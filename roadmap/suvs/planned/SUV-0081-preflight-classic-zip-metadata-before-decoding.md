---
id: SUV-0081
title: Preflight classic ZIP metadata before decoding
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-09
updated: 2026-12-09
related: []
blocked-by: []
---

# SUV-0081 — Preflight classic ZIP metadata before decoding

## Goal

Give the future confined helper a read-only way to validate classic ZIP member metadata before decoding.

## Scope

- `packages/server-core/src/services/zip-preflight.ts` and its tests; no runtime invocation, extraction, project authorization or platform sandbox changes in this slice.
- Accept a strict stored/deflate subset; reject ZIP64, multi-disk archives, data descriptors, extra fields, archive comments, unsupported flags/host attributes and ambiguous names. Entry comments are ignored. Revisit compatibility against real packets before release.

## Acceptance

- [ ] Ordinary classic ZIP returns original names and validated payload ranges in physical order.
- [ ] Malformed/disagreeing records, encryption, links, unsafe names and excessive member count are refused before decoding.
- [ ] Focused Bun tests pass; no filesystem writes or runtime invocation in preflight.

## Status log

- `2026-12-09` — created in `planned/`.
