---
id: SUV-0088
title: Expand an attached ZIP
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-12
updated: 2026-12-13
related: []
blocked-by: [SUV-0087]
---

# SUV-0088 — Expand an attached ZIP

## Goal

When the setting is on and a `.zip` is attached, stage it through the same intake service and give the agent the manifest or the refusal with the stored original.

## Acceptance

- [x] Attaching a ZIP stores the original unchanged and adds the manifest or typed refusal to what the agent receives.
- [x] The current single-message upload cap stays visible in the refusal for oversize uploads.
- [x] Setting off: behaviour is unchanged from today.

## Status log

- 2026-12-12 — created in `planned/`.
- 2026-12-13 — implemented in draft PR: `services/zip-helper/attachment-intake.ts`, called from `SessionManager` before `agent.chat()` (both backends) and delivered as turn context. Oversize uploads are still stopped client-side by `checkAttachmentSizes`, whose toast names the single-message cap; the cap is unchanged. Tests pass on macOS and Linux (oven/bun, non-root). Status stays `planned/` until merged.
