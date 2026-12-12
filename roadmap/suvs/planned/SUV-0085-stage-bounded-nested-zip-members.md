---
id: SUV-0085
title: Stage bounded nested ZIP members
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-11
updated: 2026-12-11
related: []
blocked-by: []
---

# SUV-0085 — Stage bounded nested ZIP members

## Goal

Compose preflight and decoding to stage nested ZIP members and return a verified leaf manifest.

## Scope

- Stage from a bounded input under a trusted private parent using generated names and exclusive writes. Preserve original paths and archive ancestry as manifest data.
- Share member and output budgets across nested archives, cap depth at two, and remove partial staging on refusal. Return leaf size and SHA-256 only after successful staging.
- No product caller, settings, packaging, OS confinement, or crash recovery in this slice.

## Acceptance

- [ ] Synthetic three-file and depth-two archives yield exact leaf bytes, generated names and manifest digests.
- [ ] Depth and resource refusals remove staging and preserve original bytes.
- [ ] Focused tests and independent review verify the exact candidate in an isolated profile.

## Status log

- 2026-12-11 — created in `planned/`.
