# Pending release notes

This file collects entries for the next Vorno release. Versioned files belong to the release workflow.

## Features

## Improvements

## Bug fixes

- Browser windows no longer appear on screen and take keyboard focus while an agent browses in the background. A window a page opens (an image viewer, for example) now follows the window that opened it: hidden when that window is hidden. The agent's `focus` command only chooses which window its commands act on, and `open --foreground` shows a window without taking keyboard focus. A sign-in window that needs you is still shown, also without taking focus.

## Breaking changes
