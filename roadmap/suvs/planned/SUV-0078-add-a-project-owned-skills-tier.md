---
id: SUV-0078
title: Add a project-owned skills tier
status: planned
plan: PLAN-059
direction: DIR-05
owner: jh
created: 2026-12-09
updated: 2026-12-09
related:
  - SUV-0079-let-prompt-automations-run-in-a-project.md (gains this tier when both land; ships independently)
blocked-by: []
---

# SUV-0078 — Add a project-owned skills tier

## Goal

Skills in `{workspace}/projects/{slug}/skills/` resolve for every session bound
to that project, above workspace skills and below the working folder's own
`.agents/skills`, through one resolver that every session-bound lookup uses.

## Scope

- **Loader** (`packages/shared/src/skills/storage.ts`): a
  `getProjectSkillsPath(workspaceRoot, projectSlug)` helper; `loadAllSkills` /
  `loadSkillBySlug` take `{ projectId?, workingDirectory? }` and apply the
  PLAN-059 precedence (global < workspace < project-owned < working folder);
  the cache key covers all three inputs; a new `SkillSource` value for the tier
  (`'project'` already means the folder tier, so it is not reused).
- **Agent paths**: `BaseAgent.extractSkillPaths` passes
  `config.session.projectId`; `resolveSkillPlugin`
  (`agent/core/pre-tool-use.ts`) checks the new tier in the same order, so the
  Skill tool and mentions agree.
- **Session-bound host lookups** (`packages/server-core/src/sessions/SessionManager.ts`):
  suggestions, auto-handoff mention resolution and the Skill tool icon lookup
  pass the session's project and folder. The skills list RPC
  (`handlers/rpc/skills.ts`) accepts an optional project.
- **Watcher** (`config/watcher.ts`): changes under `projects/*/skills/`
  invalidate the cache and re-broadcast, like workspace skills.
- **Prompt**: the skill-location list in `prompts/system.ts` names the new tier.
- **Compatibility**: a fork-delta row in `roadmap/upstream/compatibility.md`.
- Out: automations (SUV-0079), the `create_task` check (SUV-0079, it needs the
  invoking session), any UI beyond the list accepting the new source value.

## Acceptance

- [ ] `bun test packages/shared` passes with cases for tier order across all four tiers and for two projects defining the same slug resolving to different files.
- [ ] Cache isolation: loading for project A then project B in one process returns B's skill, not A's cached one.
- [ ] `resolveSkillPlugin` and `extractSkillPaths` resolve a project-owned skill to the same `SKILL.md` (one test drives both).
- [ ] A session with no `projectId` resolves exactly as before (existing skill tests unchanged and green).
- [ ] Editing a file under `projects/<slug>/skills/` triggers the skills-changed broadcast (watcher test).
- [ ] `compatibility.md` has the fork-delta row; `prompts/system.ts` lists the tier.

## Status log

- `2026-12-09` — created in `planned/`
