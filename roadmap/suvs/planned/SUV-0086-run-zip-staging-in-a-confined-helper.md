---
id: SUV-0086
title: Run ZIP staging in a confined helper process
status: planned
plan: PLAN-060
direction: DIR-04
owner: jh
created: 2026-12-11
updated: 2026-12-11
related: []
blocked-by: []
---

# SUV-0086 — Run ZIP staging in a confined helper process

## Goal

Run SUV-0085 staging in a short-lived Bun process the operating system confines, supervised by the server, and prove the confinement natively on macOS and Linux.

## Scope

- Helper (`zip-helper/main.ts`), built to one self-contained file that must sit alone in its directory. It runs on the Bun Vorno already ships; no new runtime.
- macOS: Seatbelt profile, deny by default. Read the Bun binary, the helper file and the input; list `/` and the helper's own directory (Bun needs both at startup); read `hw.*` sysctls (Bun's CPU detection; per-name rules do not work); read and write only inside the stage. No fork, exec of anything but Bun, or network.
- Linux: the helper opens the input and stage, then applies Landlock (filesystem: create, write, read and remove regular files beneath the stage only; TCP bind/connect at ABI 4+; abstract sockets and signals at ABI 6+) and a seccomp filter that refuses `socket` and `io_uring_setup`. If either fails it refuses before reading input. No bwrap or user namespaces needed.
- Supervisor: one private stage beneath a trusted parent; `/bin/sh` sets `ulimit -f` (member cap) and `ulimit -t`; cleared environment; wall-clock kill of the process group; reply size cap. It re-measures every staged file's size and SHA-256 before publishing and removes the stage on any other outcome. Other platforms are refused with a message for the person.
- Typed refusal (`refusal.ts`): code, limit name and value, archive name, and advice.
- No product caller, settings, archive type or packaging in this slice.

## Acceptance

- [ ] Three-file ZIP stages through the confined helper with a re-verified manifest.
- [ ] Depth, member-size and timeout refusals remove the stage and leave the input unchanged.
- [ ] A probe under the same confinement cannot read beside its input or system files, write outside its stage, spawn, connect over TCP (positive control proves the listener is reachable) or send UDP, on macOS and on Linux (CI).
- [ ] Without a backend the ZIP is not expanded and the message says why.
- [ ] Independent review of the exact head.

## Status log

- 2026-12-11 — created in `planned/`.
