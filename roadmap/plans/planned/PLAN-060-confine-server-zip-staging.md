---
id: PLAN-060
title: Confine server ZIP staging
status: planned
direction: DIR-04
owner: jh
created: 2026-12-09
updated: 2026-12-09
related: []
related-suvs:
  - SUV-0081-preflight-classic-zip-metadata-before-decoding.md
  - SUV-0082-decode-preflighted-classic-zip-members.md
  - SUV-0083-accept-common-zip-metadata-variants.md
  - SUV-0084-smoke-test-the-packaged-zip-helper-launcher.md
  - SUV-0085-stage-bounded-nested-zip-members.md
  - SUV-0086-run-zip-staging-in-a-confined-helper.md
  - SUV-0087-expand-a-zip-on-agent-request.md
  - SUV-0088-expand-an-attached-zip.md
  - SUV-0089-package-and-verify-the-zip-helper.md
blocked-by: []
---

# PLAN-060 — Confine server ZIP staging

## Goal

Let Vorno stage attached record packets beneath the authorized project root without giving the ZIP decoder access to the rest of the server.

## Scope

- Server-side expansion on attachment and on agent request, using the server’s authorized session/project binding, not a caller-supplied filesystem root. Classify ZIP attachments as archives, not text.
- Short-lived Vorno-owned helper with no ambient credentials, no network, read access confined to this input (plus trusted runtime files) and write access confined to one new empty staging directory. Fail closed if confinement is unavailable. Backstop with a wall-clock or CPU limit and an OS file-size limit.
- Validate central and local metadata before decoding with streaming `fflate`. Reject unsupported ZIP variants rather than guessing. Keep password-protected ZIPs and other archive kinds as one file, reported unreadable.
- Validate member paths (no absolute paths, `..`, drive letters or NUL), refuse links and special files, generate safe stored paths independent of original filenames, and create files exclusively. Refuse an archive without files.
- Settings default to 200 MB per member, 5 GiB expanded total, 10,000 members, 100:1 expansion ratio, and depth 2 (outer ZIP is depth 1). Enforce measured output bytes during streaming, including nested ZIPs against shared budgets. Abort on breach.
- Return staging path and each member’s original path, stored path, measured size and SHA-256. On refusal name the file and violated limit, discard all partial staging and retain the original attachment.

## Non-goals

Extraction by downstream clients, mounting archives, extracting non-ZIP formats, Windows sandbox backend, increasing WebSocket upload limits, or sandboxing agent Bash.

## Approach

The server authorizes the attachment and project binding, creates private staging under that project, and runs a narrowly confined helper. Keep untrusted ZIP parsing inside the helper. Treat declared sizes and CRCs as claims, not proof; verify decoded integrity and enforce caps on measured bytes before writing. Publish only a complete result, and clean up failures/timeouts. Existing script-sandbox profiles permit broad reads and are not safe defaults for this helper. `fflate` 0.8.2 does not surface encryption or file attributes; benign ZIP64 decode is not general ZIP64 support.

The initial classic-ZIP preflight is an internal slice, not the product's compatibility contract. Before beta, accept normal macOS Finder, Windows Explorer, Info-ZIP and Python seekable and streaming archives as produced. Include Store/Deflate, common extras and comments, classic and ZIP64 data descriptors, ZIP64 size/offset records within service caps, and documented filename decoding. Ignore safe producer metadata without applying it. Keep encrypted, split and unverified inputs intact with an actionable refusal. Check distinct safe stored paths and exact bytes, names and digests through both packaged entry points; an extras-free re-export is not a substitute for this gate.

## Acceptance

- [ ] Three-file ZIP produces three staged files with a verified manifest.
- [ ] Each path, link, empty archive and budget rejection identifies the file and limit and leaves no staging directory. Ratio enforcement stops streaming without buffering full expanded output.
- [ ] Open depth 2; refuse depth 3 atomically. Encrypted and non-ZIP archives remain unopened and are reported unreadable.
- [ ] Native macOS and Linux tests prove no sibling reads, out-of-stage writes or network; missing backend refuses with a user-visible message.
- [ ] Verify both authorized entry points, archive classification, original attachment retention and settings defaults.

## Status log

- `2026-12-09` — created in `planned/`; local metadata-only slice, not shipped.
- `2026-12-12` — SUV-0085 (#257) and SUV-0086 (#258) merged: staging and native confinement on macOS and Linux. Product routes, packaging and beta remain.
- `2026-12-13` — SUV-0088 in review (draft PR): attached ZIPs staged server-side before the turn when the setting is on. SUV-0089 packaging remains.
