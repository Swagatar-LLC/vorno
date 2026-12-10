---
id: SUV-0083
title: Accept common ZIP metadata variants
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-09
updated: 2026-12-09
related: []
blocked-by:
  - SUV-0082
---

# SUV-0083 — Accept common ZIP metadata variants

## Goal

Preflight ZIPs from ordinary desktop and streaming tools without forcing users to recreate them.

## Scope

- Verify metadata on a bounded snapshot. Support common extra fields and comments without restoring their metadata, validated classic and ZIP64 descriptors, and ZIP64 sizes and offsets within existing bounds.
- Document deterministic filename decoding, including flagged UTF-8, validated Unicode Path and legacy encodings that can be interpreted safely. Preserve display names and reject ambiguity.
- Keep the existing path, link, encryption and payload-boundary checks. Reconcile local/central metadata and descriptors; `fflate` still handles approved payloads. No RPC, staging policy, release, or non-ZIP changes.

## Acceptance

- [ ] Real Finder, Explorer, default Info-ZIP, Python seekable and Python streaming archives produce the expected names, exact decoded bytes and hashes. Record producer versions and fixture provenance. A proxy does not count as coverage of the native producer.
- [ ] Classic and ZIP64 descriptors, small ZIP64 archives, common extras, comments and names have coverage; unsupported or ambiguous input is refused without rewriting the original.
- [ ] Independent verification and adversarial review cover the exact candidate. Missing native producer evidence blocks acceptance.

## Status log

- 2026-12-09 — created in `planned/`.
