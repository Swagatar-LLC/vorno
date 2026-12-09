---
id: SUV-0080
title: Warn when a project has no folder of its own
status: planned
plan: PLAN-059
direction: DIR-05
owner: jh
created: 2026-12-09
updated: 2026-12-09
related:
  - SUV-0078-add-a-project-owned-skills-tier.md
blocked-by: []
---

# SUV-0080 — Warn when a project has no folder of its own

## Goal

The project view warns when a project has no `workingDirectory`, or shares its
resolved path with another active project, so folder-keyed skills and context
files can't silently leak between projects or go missing.

## Scope

- **Check** (`packages/shared/src/projects/`): a pure function over a
  workspace's projects returning, per project, `no-folder` or
  `shared-folder` (with the other project ids). Paths compared after
  resolution (trailing separators, `~`, symlinks); archived projects ignored.
- **Surface**: the result travels with the existing project read path and the
  project detail header shows a warning naming the other project(s). Strings
  go through `t()` with keys in every locale file.
- **Advisory only**: saving, running and binding sessions are never blocked.
- Out: nested folders (one project's folder inside another's) — different
  folders, different `.agents/skills`, no leak; enforcement; any check outside
  Vorno.

## Acceptance

- [ ] Unit tests cover no folder, identical folders, folders equal only after resolution, and an archived duplicate (ignored).
- [ ] The check is proven by mutation: deleting the comparison makes a test fail (PLAN-031 rule, inherited via PLAN-039).
- [ ] The project detail view shows the warning for both cases and nothing for a project with a unique folder.
- [ ] `bun run lint:i18n:parity` and `lint:i18n:coverage` pass with the new keys.
- [ ] No project save, run or session-binding path is changed (diff shows read-path and UI only).

## Status log

- `2026-12-09` — created in `planned/`
