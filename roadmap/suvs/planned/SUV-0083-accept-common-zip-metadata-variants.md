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

## Incremental Finder evidence

- [zstream `compressed-OSX-Finder/archive.zip`](https://github.com/ananthakumaran/zstream/tree/65fe2b8641ff8b45557ddfe52be3e061796503bd/test/fixture/compressed-OSX-Finder), Git blob `7c73227795e2ac70730ef4cf2910790ac5bc2ba6`, SHA-256 `1a6c2c5105db3d4637775d31c686994bd7a458cd63e1c8ea826325aef41c6cf9`. Upstream identifies the producer as OS X Finder; OS/producer version is unknown. Fixture bytes were used from scratch, not vendored.
- Preflight preserved `dir/`, `dir/fileInsideDir.txt`, and `file.txt`. Both files decoded byte-for-byte against the pinned upstream `inflated/` references. SHA-256: `084c799cd551dd1d8d5c5f9a5d593b2e931f5e36122ee5c793c1d08a19839cc0` and `cedb237d2be3f882aea94755c6c75c649fdb84bdbec82e363a0a1b6a53719644`, respectively.
- This verifies the fixture, not all Finder versions or the full SUV. Legacy Info-ZIP Unix extra field `0x5855` is accepted once per header with exactly 12 bytes locally and 8 centrally. Timestamps and ownership are ignored; file attribute and extraction boundary checks are unchanged.
