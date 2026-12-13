# Pending release notes

This file collects entries for the next Vorno release. Versioned files belong to the release workflow.

## Features

- **Expand ZIP files in a sandbox (off by default)** — With `defaults.zipStaging.enabled` turned on for a workspace, the agent gets an `expand_zip` tool that expands a ZIP from the session's attachments or project folder into a new folder under `.vorno/zip-staging/` in the project, inside an operating-system sandbox (Seatbelt on macOS, Landlock and seccomp on Linux 6.2+; not available on Windows). It reports each file's original path, size and SHA-256, opens nested ZIPs one level deep, and refuses the whole ZIP, naming the file and the limit, when it is empty, encrypted, unsafe or over a size, count, ratio or depth limit. The original is never changed. With the setting on, a ZIP attached to a message is also expanded before the agent's turn starts, and the agent gets the staging folder and file list, or the reason it was kept as one file. ZIP attachments are now labelled as ZIP files instead of being treated as text. Builds start shipping the helper in a later release; until then the tool reports that it is unavailable. (PLAN-060)

## Improvements

## Bug fixes

- **Background browser work stays in the background** — Browser windows no longer appear on screen and take keyboard focus while an agent browses in the background. A window a page opens (an image viewer, for example) now follows the window that opened it: hidden when that window is hidden. The agent's `focus` command only chooses which window its commands act on, and `open --foreground` shows a window without taking keyboard focus. A sign-in window or verification check that needs you is still shown, also without taking focus. (CBR-372, `3a2b06e4`)

## Breaking changes
