# Proposal

## Why

palmux puts a real shell, mostly tmux, in any browser and makes it usable on a phone. It knows nothing about the coding agents that now run in most of those shells. The owner learns that an agent is waiting only by opening its tab, and reads the agent's work as raw terminal text. A comparison with Orca (orca.dev, 2026-12-14) showed which of Orca's ideas fit palmux. The owner chose them in comments on that page. They are recorded in `openspec/brainstorms/2026-12-14-palmux-v2-orca-import.md`, which is the source for this change.

## What Changes

How it works today, and its limits:
- **Agents.** An agent such as Claude Code runs as a plain CLI inside a tmux pane inside a palmux terminal. palmux cannot tell it is an agent, and nothing tells the owner when it waits for an answer or finishes.
- **Images.** Inline images (SIXEL, iTerm2) draw in a bare shell. The owner reports they do not work inside tmux. Kitty graphics are not supported at all: the installed `@xterm/addon-image` 0.9.0 has no Kitty handler.
- **Shells across restarts.**
  - tmux sessions already survive a palmux restart, because the unit is `KillMode=process`.
  - A non-tmux shell survives only through the fd handoff, which refuses to run under systemd. Under systemd it is a cold restore: the command is retyped and the scrollback replayed, but the process is new.
  - A crash of the server process loses every non-tmux shell, with or without systemd.
- **Chrome.** It is roomy: 28px controls on the desktop, a strip per pane, a right dock. There is no vertical list of sessions on the desktop.
- **Markdown.** Read-only in the viewer, plain text in Monaco. Mermaid blocks render as code.
- **Agents meeting palmux.** An agent that opens palmux has no way to learn how to drive it, beyond reading `palmux --help`.

What is new:
- **Agent chat view.** A terminal tab can be shown as a chat: the Claude Code session running in it (inside tmux or not), read from Claude Code's own transcript file. Typing in the composer goes into the real CLI. Only Claude Code is supported in v2.0.0; the reader sits behind a small interface so a second agent can be added later.
- **Needs-you alerts.** A terminal is marked as waiting, done or bell when Claude Code's hooks run `palmux agent-hook`, when a program runs `palmux notify`, when it rings the bell, or when it prints an OSC 9 / 777 notification. The mark shows on the tab pill, the sidebar and the drawer. It is pushed to the phone through ntfy, unless a window is showing that tab. Web Push is a follow-up.
- **Terminal images that work inside tmux.**
  - The xterm.js stack moves in lockstep to 6.1 and addon-image 0.10 (betas until stable), which add a Kitty handler.
  - palmux adds Kitty Unicode-placeholder placements, the mode built to survive tmux.
  - SIXEL inside tmux: 2 of 4 live tmux clients never learned the `sixel` feature. Both possible causes are fixed: the server answers every query, attached or not, and the browser never answers, so a reply can no longer be dropped during a replay.
- **Compact desktop chrome.** The desktop control height drops from 28px to 24px, and everything sized from it follows. The phone keeps 36px touch targets.
- **Collapsible left sidebar (desktop).** A vertical list of this window's tabs and groups, with attention marks, reusing the drawer's session list. Toggled from the rail and with Ctrl+Alt+B.
- **PTY host process.**
  - Every PTY lives in `palmux-pty-host`, a small static Rust binary the server starts as a detached process and reconnects to over a Unix socket. Without the binary, PTYs run in the server as in 1.4, and palmux says so.
  - A server restart or crash leaves every shell running, tmux or not. It is a plain process, so it works under systemd (thanks to `KillMode=process`), under `run.sh`, and in a container with no service manager.
  - **BREAKING:** the fd handoff (SIGUSR1) is removed; the PTY host replaces it. Cold restore stays for when the PTY host itself dies or the machine reboots.
- **Rich markdown editing.** The Read view of a `.md` file tab becomes an editable WYSIWYG editor (TipTap). Edit stays Monaco on the source. Untouched blocks keep their exact source text on save.
- **Agent integration.**
  - The login page, and the app's HTML, carry a link marked "agent-only instructions" to `/palmux-skill-and-mcp.txt` (served without auth, holds no secret): a full skill for using palmux.
  - `/llms.txt` points to the same document.
  - `palmux skill` prints the skill.
  - `palmux mcp` runs an MCP server over stdio whose tools call the existing `/cli` route.
- **Native clients (specified only, built in a later change).** A Tauri 2 app for Linux, macOS, Windows and Android. It holds a home address and an external address and uses whichever answers, as Home Assistant does. It ships the client bundle inside the app, so its origin is secure and dictation works on the home http address.
- **Quick wins:**
  - Mermaid diagrams in the markdown viewer and the rich editor.
  - `.html` files open rendered in a sandboxed, CSP-locked frame in the file tab.
  - A phone-width toggle in web panes.
  - Ghostty theme import, wiring the parser that already exists into `theme-import.ts`.
  - A file mode of the command palette (Quick Open, Ctrl+Alt+P).

Follow-ups, listed here so they are not lost. None is built in this change:
- Web Push as a second alert channel.
- A QR-code device pairing flow with per-device tokens for browsers.
- A newline key (ESC CR) on the extra-keys bar for agent CLIs.
- Headless-xterm snapshots instead of the raw replay ring.
- Chat for Codex.

Who it affects: the owner, the only user, on every device. The PTY host changes how palmux starts and restarts, and the deploy notes change with it.

## Capabilities

### New Capabilities
- `agent-chat-view`: show a Claude Code session that runs in a terminal (directly or inside tmux) as a chat read from its transcript, and send composer input into that terminal.
- `agent-attention`: per-terminal attention state (waiting, done, bell): its sources (`palmux notify`, BEL, OSC 9/777), how it is shown, cleared, and pushed through ntfy.
- `terminal-images`: inline images (Kitty graphics including Unicode placeholders, SIXEL, iTerm2) inside and outside tmux, with memory limits.
- `workspace-sidebar`: the collapsible desktop left sidebar listing this window's tabs, groups and attention state.
- `pty-host`: the detached process that owns every PTY and its replay ring, outlives the server, and lets a new server reattach; no service manager required.
- `markdown-rich-editor`: WYSIWYG editing of `.md` files with block-level source preservation, autosave and the existing ETag conflict rules, plus Mermaid.
- `agent-integration`: the agent-only instructions document, `/llms.txt`, `palmux skill` and `palmux mcp`.
- `native-clients`: the planned desktop and Android apps, with home/external endpoint selection and secure-context dictation on the home network.

### Modified Capabilities
- `session-handoff`: a restart reattaches to the PTY host; the fd handoff requirements are removed; cold restore remains the fallback.
- `self-update`: an update restart exits for the supervisor and relies on the PTY host instead of the handoff.
- `sidebar-dock`: the rail gains the Sidebar toggle below the app menu.
- `ui-primitives`: the desktop control height becomes 24px.
- `markdown-viewer`: Mermaid blocks render as diagrams.
- `web-panes`: a web pane can render at phone width.
- `user-theme-files`: theme import accepts a Ghostty theme.
- `file-browser`: Read on a markdown file is editable; an `.html` file opens rendered, sandboxed.
- `command-palette`: a file mode finds and opens files in the active project folder.

## Scope

In scope: everything under "What is new". For `native-clients` this change writes the spec, the design and the tasks only, and its tasks phase is marked "do not implement in v2.0.0".

Out of scope, by owner decision (brief, 2026-12-14):
- "Send to terminal" for review comments.
- Git worktree per task.
- Agent usage and rate-limit tracking.

Non-goals:
- palmux does not become an agent orchestrator.
- palmux never calls a model API for an agent or replaces an agent's client. The chat view reads the local transcript and types into the official CLI.
- No iOS app (owner).
- No relay service; reaching palmux from outside stays the owner's own tunnel.
- Chat for agents other than Claude Code in v2.0.0.

## Risks

- **Claude Code's transcript JSONL is not a public contract** and can change in any release. The reader ignores record types it does not know, and the terminal view is always one toggle away.
- **Anthropic's subscription terms.** This was the owner's worry. The chat view sends nothing to Anthropic and drives only the official CLI through its terminal, as a person does. No code path may call a model API.
- **The PTY host is one process holding every shell.** If it crashes, all non-tmux shells go, as a server crash does today. Its protocol carries a version, and an incompatible pair falls back to cold restore instead of corrupting sessions.
- **A second toolchain (Rust) for one binary.** Without the binary, palmux still starts, with in-process PTYs. The release workflow is not changed by this change, so release installs need the owner's decision.
- **xterm 6.1 and addon-image 0.10 are betas.** They are pinned exactly, and both move together through the root `resolutions`.
- **24px controls touch every stylesheet.** The scale guard tests and a screenshot pass at 1440 and 390 limit the damage.

## Success measures

- A Claude Code session in tmux that waits for permission produces an ntfy notification on the owner's phone within 5 s, with no palmux tab open.
- Killing the palmux server process (`kill -9` of the server PID) leaves a non-tmux shell running `sleep 1000` alive. Reattaching shows the same PID and its scrollback.
- `chafa -f kitty`, `chafa -f sixel` and `timg -ps` draw an image inside a tmux pane in palmux.
- A Claude Code session started in tmux can be read and answered from the chat view on a phone.
- Told "use this palmux: <url>", an agent finds `/palmux-skill-and-mcp.txt` from the login page alone.

## Impact

- **Rust (new):** `native/pty-host/` (tokio, rustix, vte, serde), built with `yarn build:native` into a static musl binary. It is the only Rust in palmux. design.md D13 measures a full Rust rewrite (0.03 % CPU, 151 MB) and declines it, with the conditions that would reopen it.
- **Server:**
  - new: `pty-host-protocol.ts`, `pty-host-client.ts`, `agent-sessions.ts` (agent transcripts; dictation's `transcripts.ts` is unrelated), `attention.ts`, `notify-ntfy.ts`, `agent-docs.ts`, `agent-routes.ts`, `tmux-clients.ts`, `claude-hooks.ts`, `palmux-mcp.ts`, `pty-host-local.ts`;
  - changed: `pty.ts`, `pty-transport.ts`, `server.ts`, `index.ts`, `cli-api.ts`, `scripts/stop.sh`, `palmux-cli.ts`, `theme-import.ts`;
  - removed: `handoff.ts` and the adopt path of `pty-transport.ts`.
- **Client:**
  - new: `agent/` (chat view), `session/WorkspaceSidebar.tsx`, `terminal/vendor/addon-image/` (vendored, with Orca's patch), `panes/RichMarkdownEditor.tsx`, `panes/mermaid.ts`;
  - changed: `App.tsx`, the scale tokens in `index.css`, `FilePane.tsx`, `WebPane.tsx`, `command-palette/CommandPalette.tsx`, `session/DockPanel.tsx`, `session/SessionTabs.tsx`, `session/SessionDrawer.tsx`.
- **Dependencies:**
  - new: `@tiptap/*` 3.35.2, `mermaid` 12.4.1 (lazy), `@modelcontextprotocol/sdk` 1.32.2, `zod` 4.6.7, `sixel` 0.16.0, `xterm-wasm-parts` 0.4.1; `esbuild` 0.25.12 declared as a root dev dependency (already installed through Vite).
  - bumped in lockstep: `@xterm/xterm` 6.1.0-beta.340 and every other `@xterm/addon-*` to the matching beta; `@xterm/addon-image` is vendored instead and leaves `package.json`.
- **Config:** new keys `notify.ntfy` (`url`, `topic`, optional `token`) and `publicUrl`.
- **Depends on:** the completed `palmux-cli-commands` change being archived first, so the CLI's requirements exist as a living spec.
- **Points where the zoom-out review was overruled, with reasons:**
  - The review wanted this split into separate changes. The owner asked for one change, so it stays one, and each tasks phase ships on its own.
  - It wanted `native-clients` moved to a brief. The owner asked for the spec now.
  - It questioned MCP and Kitty. The owner asked for both explicitly.
