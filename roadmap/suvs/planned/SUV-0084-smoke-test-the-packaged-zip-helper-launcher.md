---
id: SUV-0084
title: Smoke test the packaged ZIP helper launcher
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-09
updated: 2026-12-09
related: [SUV-0083]
blocked-by: []
---

# SUV-0084 — Smoke test the packaged ZIP helper launcher

## Goal

Prove that a dedicated macOS arm64 launcher can run a synthetic helper from both local package layouts without touching a live Vorno profile.

## Scope

- Translate the single-threaded scratch proof into a dedicated native launch path safe for threaded hosts; do not port Python `preexec_fn` or reuse broad script-sandbox grants. Use a reviewed, already available provisional runtime (scratch baseline: Node v26.8.1, not a distribution selection) and a self-contained synthetic fixture; no ZIP decoder or SUV-0083 compatibility dependency.
- Stage deterministic launcher/runtime/fixture resources in the macOS Electron `extraResources` layout and the Darwin arm64 standalone `packages/server` bundle assembled by `scripts/build-server.ts`. Exercise the same launcher contract from copied or extracted offline candidates, not from the checkout or through an application route. The server bundle is only a packaging target, not proof of server intake.
- No attachment/RPC/agent wiring, ZIP extraction or enablement, Linux or Windows support, runtime installation, live profiles, credentials, production signing/notarization, publishing, or commits. No malicious fixtures or vulnerability reproduction. Full resource caps, cancellation/crash recovery and product confinement qualification remain separate gates.

## Acceptance

- [ ] Record review of runtime provenance, version, SHA-256 and architecture before use. Both artifact layouts have the expected relative resource locations, permissions and hashes; resolve trusted absolute paths from each artifact root with no shell, PATH, checkout, downloads or unsandboxed fallback.
- [ ] On an approved native Darwin arm64 runner with isolated HOME, CRAFT_CONFIG_DIR and TMPDIR, both copied/extracted candidates read one synthetic input and produce only the expected private stage bytes and bounded result; compare independent digests. Record exact candidate, artifact/runtime/fixture hashes, commands, exit statuses and stage inventory.
- [ ] Use a dedicated native profile allowing only trusted runtime reads, read-only fixture input and private stage writes; deny ambient files, network and descendants. Launch with scrubbed environment, null stdin, closed inherited descriptors, bounded diagnostics, a monotonic deadline and inherited OS file-size limit. Use benign controls to show deadline/file-size behavior, child reap and failure cleanup; never expose a partial result, and quarantine if writer exit cannot be confirmed.
- [ ] Missing backend refuses before child spawn or stage creation; missing/mismatched package resources refuse without fallback. Independent review verifies the exact candidate and calls out what this smoke does not establish. Missing native/package evidence blocks acceptance.

## Status log

- `2026-12-09` — created in `planned/`; design only. Scratch native proof is partial prerequisite evidence, not packaged acceptance.
