---
id: SUV-0089
title: Package and verify the ZIP helper in real distributions
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-12
updated: 2026-12-13
related: [SUV-0084]
blocked-by: [SUV-0088]
---

# SUV-0089 — Package and verify the ZIP helper in real distributions

## Goal

Build the helper into the Electron `extraResources` and the standalone server bundle (`scripts/build-server.ts`), alone in its directory, and verify both routes against the actual packaged artifacts.

## Acceptance

- [ ] Desktop (macOS) and standalone server (Linux) artifacts contain the helper and run both routes end to end with the confinement probe passing. Partly done: the unsigned desktop `.app` (macOS arm64) and the standalone server (macOS arm64, Linux arm64 in a container as non-root) contain the helper and pass `scripts/zip-packaged-smoke` (stage, refusal, escape probe). The attached-ZIP route (SUV-0088) is not merged, so only the `expand_zip` intake path is exercised.
- [x] Desktop server binds loopback by default; remote stays opt-in. `apps/electron/src/main/index.ts:764-771` binds `127.0.0.1` unless the Server settings page enables server mode (`DEFAULT_SERVER_CONFIG.enabled = false`, `packages/shared/src/config/server-config.ts:41-44`); the standalone server defaults to `127.0.0.1` (`packages/server-core/src/bootstrap/headless-start.ts:379`). The built standalone server started via `bin/craft-server` listened on `127.0.0.1` only (lsof). The packaged desktop app was not launched.
- [ ] Artifact digests recorded for the beta. Local unsigned build digests are below; the signed beta artifacts are not built yet.

## Status log

- 2026-12-12 — created in `planned/`.
- 2026-12-13 — packaging landed on `jh/2026-12-12_zip-package`: `scripts/build-zip-helper.ts` builds the helper alone into `resources/zip-helper/` for the desktop (`electron:build:resources`, `build:zip-helper`, electron-builder `files`, validate-assets) and the standalone server (`build-server.ts`, launcher and Dockerfile export `CRAFT_RESOURCES_BASE`); release.yml verifies the helper and bundled Bun are in `Vorno.app`. Fixed a desktop main-bundle break: `supervisor.ts` imported `confine.ts`, which pulls the Bun-only `linux-confine.ts` (`bun:ffi`) into the esbuild bundle; the exit code moved to `exit-codes.ts`. Local evidence (unsigned, arm64; Bun 1.3.9): helper `zip-helper.js` sha256 `a8ab5f68bc0cfe419aedbd5988a3cbf7f3f4018e35d0abb81d7f005f00779b0d` in all three; darwin-arm64 Bun (desktop and server) `cec3f87f0e17c12a294c75216bc7a08088e13b0be46623f65d5802ac56276bb1`; linux-arm64 Bun `c23b89efaa0bd3c01eaa253182a95d8d793da76b5c19b99904dc107965bca9b4`. All three runs passed every check (macOS probe: reads, writes outside, spawn, signal and UDP EPERM, TCP refused with no connection accepted; Linux probe additionally EACCES on reopening the input and setsid refused).
