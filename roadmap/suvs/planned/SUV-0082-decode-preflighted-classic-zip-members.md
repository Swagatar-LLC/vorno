---
id: SUV-0082
title: Decode preflighted classic ZIP members
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-09
updated: 2026-12-09
related: []
blocked-by:
  - SUV-0081
---

# SUV-0082 — Decode preflighted classic ZIP members

## Goal

Decode one preflighted regular member into a private sink under measured limits.

## Scope

- Internal member decoder and focused tests in `packages/server-core/src/services/`. No production caller, launcher, staging writes, recursion, settings, or RPC.
- Strict streaming verification measures compressed consumption and expanded bytes before deflated output is delivered. `fflate` decodes the same private input; verify size and CRC and return SHA-256. The sink is synchronous and must discard provisional output on failure.
- Qualify the eventual packaged helper runtime independently. This slice pins the already-locked `fflate` as a test dependency; production packaging is separate.

## Acceptance

- [ ] Stored and deflated members produce their exact bytes and digest.
- [ ] Measured byte and ratio budgets refuse excess delivery; the sink cannot change the decoder's input.
- [ ] Focused tests pass with a disposable home and config directory.

## Status log

- 2026-12-09 — created in `planned/`.
