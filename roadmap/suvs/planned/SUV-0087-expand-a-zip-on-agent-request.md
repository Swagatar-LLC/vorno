---
id: SUV-0087
title: Expand a ZIP on agent request
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-12
updated: 2026-12-12
related: []
blocked-by: []
---

# SUV-0087 — Expand a ZIP on agent request

## Goal

Give the agent an `expand_zip` session tool that stages a ZIP through the confined helper (SUV-0086) beneath the session's project folder, behind a workspace setting that is off by default.

## Scope

- Server-side intake service: the staging parent is `<session working directory>/.vorno/zip-staging/`, chosen by the server from the session's binding, never from tool input. No working directory refuses with a message.
- The tool accepts one path; the server allows only regular files inside the session's attachments folder or its working directory (realpath checked) and refuses anything else.
- Workspace setting `defaults.zipStaging`: `enabled` (default `false`) and the five caps with SUV-0085 defaults; values above the ceilings are refused.
- Helper runtime: the running Bun (the server runs on Bun in both distributions); helper file from `CRAFT_RESOURCES_BASE/resources/zip-helper/` or `CRAFT_ZIP_HELPER`. Until SUV-0089 packages it, builds have no helper and the tool refuses as unavailable.
- The tool is advertised to Claude and Pi sessions only while the setting is on; staging resolving outside the project folder (for example through a link) is refused.
- Tool result: staging path and each member's original path, archive ancestry, stored path, size and SHA-256; refusals return the typed message. Report the configured limit, not the remaining budget.
- `getFileType` gains `archive` for `.zip`.
- No attachment-initiated route, packaging or release in this slice.

## Acceptance

- [ ] With the setting off, the tool refuses and nothing is created.
- [ ] With it on, a three-file ZIP in the attachments folder stages under the project folder with a verified manifest; a path outside both allowed roots is refused.
- [ ] Refusals name the file and limit, leave no stage, keep the original.
- [ ] `.zip` classifies as `archive` and existing consumers still render it.
- [ ] Native helper tests still pass on macOS and Linux CI; independent review of the exact head.

## Status log

- 2026-12-12 — created in `planned/`.
