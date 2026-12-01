# Pending release notes

This file collects entries for the next Vorno release. Versioned files belong to the release workflow.

## Features

- **A new look** — The app moves to one design language: a navigator canvas with a joined paper card, rows on a shared layout grid, a single composer, and theme colors solved for contrast on every surface. Vorno's own controls (Workbench and Artifacts navigation, Headroom, context thresholds, fast mode, project badges) are kept in the new layout. (from upstream v0.15.0)
- **New Claude models** — Claude Sonnet 5.5, Haiku 5.5 and Fable 5.2 are available, with 1M-token context. (from upstream v0.15.9)
- **Background tasks you can follow and stop** — The chips for background subagents, commands and workflows show what each task is doing, and each can be stopped on its own. Stopping a reply no longer stops the background work it started. (from upstream v0.15.1)
- **Coding mode** — A per-session mode for lean coding work: a much shorter system prompt, a choice between an existing folder and a new git worktree, and pull request status in the chat header. Read-only PR tools (`pr_status`, `pr_bind`, `pr_unbind`) are available to the agent. Automatic merge and automatic review fixes are not enabled in Vorno. (from upstream v0.15.4)
- **MCP resources and prompts** — Agents can list and read the resources and prompts an MCP server publishes, not only its tools. MCP servers that only accept a loopback redirect can be signed in to, and sign-in can request specific OAuth scopes. (from upstream v0.15.7)
- **Chat starters, compaction window and subagent model** — Settings → AI gets custom new-chat starters, a threshold for when Claude compacts the conversation, and a model for subagents. (from upstream v0.15.2)
- **Switch Claude accounts in a chat** — With more than one Claude subscription signed in, an idle chat can move to another account. Each Claude connection now uses its own account and credentials. (from upstream v0.16.1)
- **Sub-sessions in the session list** — Sessions started from another session sit under it, and moving a chat to another project moves the chats under it. (from upstream v0.16.1)
- **HEIC images, default zoom and more providers** — iPhone HEIC/HEIF images decode; Settings → Appearance has a default zoom; Cloudflare AI Gateway and OpenCode Go presets are available. (from upstream v0.15.5)

## Improvements

- **Claude Agent SDK 0.3.321 and Pi SDK 1.6.1** — The latest Claude Code runtime and Pi agent. Vorno's subprocess settings are unchanged: subagents still run blocking by default with a nesting depth of 5, and background shells still work. (from upstream v0.16.1)
- **Browser control on hidden windows** — Clicks, keys and screenshots reach the agent's browser while its window is hidden; fewer false security-check detections; shorter browser output. Passwords the agent types into password fields are replaced with a placeholder in the stored transcript (the model's own conversation still contains them). Sign-in popups stay with the session that opened them. (from upstream v0.15.1)
- **Project memory appends** — Agents add to a project's shared notes with an append-only tool instead of rewriting the file. (from upstream v0.15.1)
- **Sends to one session are ordered** — Messages that reach a session at nearly the same moment start one turn after the other, a message sent as a Pi turn starts is not lost, and a turn that fails to start no longer leaves the session busy. Vorno's durable queued messages and shutdown safety are kept. (from upstream v0.16.0)
- **Explore and Ask know every Claude Code tool** — Explore runs only tools it has a rule for. Ask now prompts before `SendMessage`, `Workflow`, `OfferChromeSetup` and isolated `Agent`/`Task` calls, and a test fails when a Claude Code update adds a tool nobody has classified. (from upstream v0.15.8)
- **One broken automation no longer stops the rest** — An invalid automation is reported on the Automations screen and the valid ones keep running. (from upstream v0.15.9)

## Bug fixes

- **Automation prompts can't read the app's secrets** — Prompt and session actions expand only the event's own variables, in a single pass, so a webhook body containing `$SOME_SECRET` stays literal. (from upstream v0.15.9)
- **A custom endpoint's API key only goes to that endpoint** — Pi web search and utility calls on a custom endpoint no longer send its key to the provider's default origin, and Claude credentials are no longer passed to Pi sessions. (from upstream v0.16.1)
- **Pi image handling runs only bundled code** — Image resizing in Pi sessions uses the helper shipped with the app, never a script found in the project folder. (from upstream v0.16.0)
- **Session costs counted once** — Claude session costs no longer compound across turns, and a branch no longer inherits its parent's cost. (from upstream v0.15.2)
- **REST-routed chats end with their own turn** — A chat streamed through the local API ends when another message starts a new turn, so it never carries the next turn's events. The ended chat does not report usage in that case.

## Breaking changes
