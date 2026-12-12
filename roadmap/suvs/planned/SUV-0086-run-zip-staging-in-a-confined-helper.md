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
- Linux, two stages, because Landlock and `prctl` seccomp bind only the calling thread and Bun starts threads before any script runs. The launcher's main thread requires Landlock ABI 3 or newer (Linux 6.2+; the first ABI that controls `truncate`) and otherwise refuses, then applies Landlock (execute the Bun binary; read the helper's own directory, system library directories, `/proc` and `/dev/urandom`, which Bun needs at startup; create, write, read and remove regular files beneath the stage; TCP denied at ABI 4+; abstract sockets and signals scoped at ABI 6+) and a seccomp filter refusing `socket` and `io_uring_setup`, then spawns the worker from that thread with the input as stdin, so every worker thread starts confined. The worker adds a thread-synchronised seccomp filter refusing exec, process creation, ptrace and signals to other processes before reading input. Only the launcher's exit status 78 means "sandbox unavailable". No bwrap or user namespaces needed.
- Residual on Linux: `/proc` is readable (Bun startup needs it, and `/proc/self` would resolve to the launcher), so world-readable entries such as other processes' `cmdline`, `/proc/net` and `/proc/sys` are visible; Landlock still refuses ptrace-mode entries (`environ`, `mem`, `fd`). A compromised helper could copy what it reads into staged output or its reply, which reach the project folder and the agent. No network or exec is available to send it elsewhere.
- Residual everywhere: the OS backstop caps each file's size; the member count and total bytes are enforced by the helper's own measured counting, not by the OS.
- The worker refuses `setsid`/`setpgid` and dies with the launcher, and the supervisor resolves on its own timer rather than on pipe close, so the wall-clock kill and stage removal cannot be held open.
- Supervisor: one private stage beneath a trusted parent; `/bin/sh` sets `ulimit -f` (member cap) and `ulimit -t`; cleared environment; wall-clock kill of the process group; reply size cap. It re-measures every staged file's size and SHA-256 before publishing and removes the stage on any other outcome. Other platforms are refused with a message for the person.
- Typed refusal (`refusal.ts`): code, limit name and value, archive name, and advice.
- No product caller, settings, archive type or packaging in this slice.

## Acceptance

- [ ] Three-file ZIP stages through the confined helper with a re-verified manifest.
- [ ] Depth, member-size and timeout refusals remove the stage and leave the input unchanged.
- [ ] A probe under the same confinement cannot read beside its input or system files, write outside its stage, spawn, signal its parent, connect over TCP (positive control proves the listener is reachable) or send UDP, with synchronous and async (thread-pool) file calls, on macOS and on Linux (CI).
- [ ] Without a backend the ZIP is not expanded and the message says why.
- [ ] Independent review of the exact head.

## Status log

- 2026-12-11 — created in `planned/`.
- 2026-12-12 — review round 1: Linux confinement covered only one thread; moved to launcher-then-worker confinement.
- 2026-12-12 — review round 2: worker could leave the process group and hold the supervisor open; group changes refused, timer resolves independently, launcher alone reports signals.
- 2026-12-12 — Greptile findings: require Landlock ABI 3 (truncate); typed refusals for setup failures and non-object replies; shared total-byte refusals classified as that limit.
