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

## Filename and timestamp policy

- Bit 11 requires strict UTF-8. Otherwise use version 1 Unicode Path (`0x7075`) when present, or CP437 when absent. Do not guess UTF-8 or a system code page for unflagged bytes. A Unicode Path must be strict UTF-8 and its CRC-32 must match the original filename bytes; bad or repeated fields are refused, not silently ignored.
- Local and central raw names and flags must match. A Unicode Path may appear in either header; if both provide one they must agree, and it must agree with any flagged UTF-8 name. Validate both the baseline and resolved paths, preserve directory status, and apply the duplicate and file/descendant checks to resolved names without case folding or normalization. Stored paths are generated separately.
- NTFS extra field `0x000a` may appear once per header. Accept only the reserved dword and a single tag 1 with three 8-byte timestamps; do not restore any timestamp or attribute. Allow the NTFS creator ID only with zero external attributes. Compression hint bits do not change decoding; the WinZip maximum-compression hint is also allowed on stored members.

## Incremental 7-Zip and WinZip evidence

Public fixtures used from scratch, not vendored. Actual archiver versions are not recorded in the fixture sources; none is Windows Explorer evidence.

| Fixture | Archive SHA-256 | Verified names in physical order |
| --- | --- | --- |
| Go [`time-7zip.zip`](https://github.com/golang/go/blob/6e8894d5ffca9acc635e0d7298167122ed52ce55/src/archive/zip/testdata/time-7zip.zip), central-only NTFS timestamps | `12e1b7b71a0943547acca38516aef5d89d2466c79dae5279a915389b7beace4d` | `test.txt` (empty) |
| Commons Compress 1.28.0 [`utf8-7zip-test.zip`](https://github.com/apache/commons-compress/blob/rel/commons-compress-1.28.0/src/test/resources/utf8-7zip-test.zip), CP437 and flagged UTF-8 | `411daee97a8f6e5fd3b50cfac08a326ac55b5862364b7d692b44967134d4c571` | `ascii.txt`, `Ölfässer.txt`, `€_for_Dollar.txt` |
| Commons Compress 1.28.0 [`utf8-winzip-test.zip`](https://github.com/apache/commons-compress/blob/rel/commons-compress-1.28.0/src/test/resources/utf8-winzip-test.zip), NTFS timestamps and Unicode Path | `fd5aeb74f430739a93b21f107237f74f31de5a59c66729dab68281f47ed1ec61` | `€_for_Dollar.txt`, `Ölfässer.txt`, `ascii.txt` |

Decoded bytes matched Python `zipfile` references, and SHA-256 matched independent hashes of those bytes. For the WinZip Unicode override, expected names come from upstream [`UTF8ZipFilesTest`](https://github.com/apache/commons-compress/blob/rel/commons-compress-1.28.0/src/test/java/org/apache/commons/compress/archivers/zip/UTF8ZipFilesTest.java), not Python's baseline name. Native Explorer evidence and independent review remain open.
