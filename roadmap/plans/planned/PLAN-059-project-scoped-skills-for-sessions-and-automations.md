---
id: PLAN-059
title: Project-scoped skills — a project's skills reach every session and automation that runs in it
status: planned
direction: DIR-05
owner: jh
created: 2026-12-09
updated: 2026-12-09
related:
  - PLAN-039-workflow-definitions-reusable-parameterized-tasks.md (one definition run in many projects needs each project's skills to resolve; its W1 "run-local scope" finding is why the tier is keyed on the project, not the folder)
  - https://github.com/Swagatar-LLC/vorno/issues/249 (automations cannot use project-level skills)
related-suvs:
  - SUV-0078-add-a-project-owned-skills-tier.md
  - SUV-0079-let-prompt-automations-run-in-a-project.md
  - SUV-0080-warn-when-a-project-has-no-folder-of-its-own.md
blocked-by: []
---

# PLAN-059 — Project-scoped skills: a project's skills reach every session and automation that runs in it

## Goal

A workspace can hold several projects whose skills share slugs but differ in
content, and every session, task and automation that works in a project
resolves that project's version, never a sibling's.

## Why

Skills load from three tiers today, the higher winning on a slug collision
(`loadAllSkills`, `packages/shared/src/skills/storage.ts`):

| Tier | Path | Keyed on |
|---|---|---|
| global | `~/.agents/skills/` | the machine |
| workspace | `{workspace}/skills/` | the workspace |
| project | `{workingDirectory}/.agents/skills/` | the session's **folder** |

Three gaps follow:

1. **The "project" tier is keyed on a folder, not on the Vorno project.** Two
   projects sharing a folder see each other's skills; a session started
   elsewhere sees none of its project's. PLAN-039's W1 evidence adds a sharper
   case: it calls for a run-local scope where a per-run working directory lives,
   and a run in its own folder would lose a folder-keyed tier entirely.
2. **Paths that run outside an interactive session resolve global + workspace
   only.** Prompt automations create their session with no project and resolve
   `@mentions` without a project root; the `create_task` reference check,
   auto-handoff mention resolution, the Skill icon lookup and the
   skills-changed broadcast do the same. Tracked publicly as #249.
3. **Nothing tells anyone when a project has no folder of its own,** which is
   the precondition the folder-keyed tier silently depends on.

Shared slugs across projects are the point, not an accident: a task, workflow
definition or automation that says `[skill:some-skill]` is portable across
projects only if each project resolves its own `some-skill`. Visibility is what
makes that reliable — the model never sees a sibling project's version, so it
cannot pick it.

## Scope

- **SUV-0078** — a project-owned tier at `{workspace}/projects/{slug}/skills/`,
  resolved for every session bound to the project (by `projectId`), and every
  session-bound skill lookup routed through one resolver.
- **SUV-0079** — prompt automations may name a project; the created session is
  bound to it and its mentions resolve exactly as an interactive session in
  that project would (#249).
- **SUV-0080** — an advisory warning when a project has no `workingDirectory`
  or shares one with another active project.

Each SUV ships on its own. SUV-0079 is useful before SUV-0078 (it already
reaches the folder-keyed tier) and gains the project-owned tier when SUV-0078
lands.

## Non-goals

- **No distribution.** How skills arrive in a project folder — copied by hand,
  published by an external tool, synced from a repo — is outside Vorno.
  Cross-workspace sharing is DIR-02 territory (PLAN-039 non-goal) and bundling
  is OCI/ORAS + Sigstore at DIR-04 C4 (ADR-0017 §2, §5). Vorno only resolves
  what is on disk.
- **No project-scoped sources.** Tools stay workspace-scoped; a project skill
  reaches the right tool through its existing `requiredSources`. Revisit only
  with evidence that workspace-scoped sources are insufficient.
- **No automatic skill listing to the model.** Skills are still invoked by
  mention. Whether a session should see an index of its resolvable skills is
  an open question below, not scope.
- **No enforcement of one folder per project.** SUV-0080 warns; it never blocks
  saving or running a project.
- No ADR. The tier is an additive on-disk folder inside the upstream project
  layout (v0.11.0), plus one optional enum value on the skill list; deleting the
  folder and reverting the change restores today's behaviour. The fork delta is
  recorded in `roadmap/upstream/compatibility.md` instead.

## Approach

**Precedence** (lowest → highest), decided here so the SUVs don't each decide it:

```
global  <  workspace  <  project-owned (new)  <  working folder .agents/skills
```

The project-owned tier beats the workspace so a project can override a
workspace default under the same slug. The working folder's own
`.agents/skills` stays highest: a repository's checked-in skills are the most
specific statement about the code in front of the agent.

**One resolver.** Every lookup that has a session goes through one function
taking `{ workspaceRoot, projectId?, workingDirectory? }`; the cache key covers
all three. Call sites stop passing a bare workspace root wherever a session
exists. This is the same threading #249 needs, which is why the two live in one
plan.

**Honour or refuse.** An automation `projectId` that names no project, or an
archived one, makes that matcher a load issue (**Not running**), never a
session silently created outside the project. A field the system accepts but
cannot honour is a defect (PLAN-039 inherited constraint, from PLAN-032).

## Open questions

- Should a session see a compact index of the skills it can resolve (name +
  description), so the agent can pick a project skill nobody mentioned? Gather
  evidence after SUV-0078; it changes prompt-cache behaviour and is not free.
- Does the `SkillSource` value for the new tier need a user-facing label
  distinct from the folder-keyed "project" tier? SUV-0078 picks the value; the
  label is a renderer question.

## Acceptance

- [ ] Two projects in one workspace each define a skill under the same slug; a session in each resolves its own, through mentions and the Skill tool.
- [ ] A prompt automation that names a project runs in that project and resolves its skills; one naming an unknown project is reported Not running.
- [ ] The `create_task` check, auto-handoff and skills list resolve with the session's project.
- [ ] A project without a folder, or sharing one, shows a warning; nothing is blocked.
- [ ] `roadmap/upstream/compatibility.md` records the fork delta in `skills/storage.ts`.
- [ ] Tests added for tier order, cache isolation between projects, and automation project binding.

## Status log

- `2026-12-09` — created in `planned/`; SUV-0078, SUV-0079 and SUV-0080 cut. Aligned against PLAN-039 before drafting.
