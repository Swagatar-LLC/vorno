---
id: SUV-0079
title: Let prompt automations run in a project
status: planned
plan: PLAN-059
direction: DIR-05
owner: jh
created: 2026-12-09
updated: 2026-12-09
related:
  - SUV-0078-add-a-project-owned-skills-tier.md (adds the project-owned tier these lookups then reach; not required to ship)
  - https://github.com/Swagatar-LLC/vorno/issues/249
blocked-by: []
---

# SUV-0079 — Let prompt automations run in a project

## Goal

A prompt automation matcher may name a `projectId`; its session is created
bound to that project, and its `@mentions` resolve against that project's
skills exactly as an interactive session in the project would.

## Scope

- **Matcher field**: optional `projectId` on the prompt matcher
  (`packages/shared/src/automations/types.ts`, `schemas.ts`), plumbed through
  `PendingPrompt` and `ExecutePromptAutomationInput` the way `telegramTopic` is.
- **Session binding**: `executePromptAutomation` passes `projectId` to
  `createSession`, which already binds the session and gives it the project's
  working directory.
- **Mentions**: `resolveAutomationMentions` resolves with the target project and
  its working directory, through the same loader call interactive sessions use.
- **Honour or refuse**: the lenient per-matcher load reports a matcher whose
  `projectId` is unknown or archived as an `AutomationLoadIssue` (Not running);
  the strict validator rejects it on write. No session is ever created outside
  the named project as a fallback.
- **`create_task` check**: the "Unknown skills" warning resolves against the
  invoking session's project and folder.
- Out: a project picker in the automation editor (the field is set in
  `automations.json`; the renderer only has to show it), `apply-context`
  profiles gaining a project, other action types.

## Acceptance

- [ ] A prompt matcher with a valid `projectId` creates a session whose `projectId` and working directory are the project's (server-core test).
- [ ] An `@mention` of a skill that exists only in the project's tiers resolves and pre-enables its `requiredSources`.
- [ ] A matcher naming an unknown or archived project loads as Not running with an issue naming the field; `validateAutomationsConfig` rejects it.
- [ ] A matcher without `projectId` behaves exactly as before (existing automation tests unchanged and green).
- [ ] `create_task` from a project session no longer warns about a skill that exists in that project.
- [ ] Issue #249 is referenced from the PR and closed by it.

## Status log

- `2026-12-09` — created in `planned/`
