# palmux

A self-hostable, GPU-accelerated web terminal. Open a browser tab, get a real shell on
the host running the server. No multiplexer required — and when you do run `tmux`, the mobile layer is built to make it genuinely usable.

<a href="docs/media/palmux-1.2.0.mp4"><img src="docs/media/palmux-1.2.0-poster.jpg" alt="palmux 1.2.0 tour: three panes with btop, git and a diff review with a comment" width="100%"></a>


https://github.com/user-attachments/assets/a4a1cf45-205c-413e-bc26-0e6b648fce5f
<p align="center"><a href="docs/media/palmux-1.2.0.mp4"><b>▶ Watch the 45-second tour of 1.2.0</b></a></p>

## What it is

- **Client** — a React app hosting [`@xterm/xterm`](https://github.com/xtermjs/xterm.js) 6 directly,
  rendered with the WebGL addon. xterm.js provides VT parsing,
  scrollback, mouse reporting, text selection, search, and clickable links natively.
- **Server** — a TypeScript [Fastify](https://fastify.dev) app that serves the built client,
  upgrades `/ws` with [`ws`](https://github.com/websockets/ws), and bridges each socket to a
  PTY. Run directly with `tsx`.
- **PTY host** — one small Rust binary that owns the shells, so they keep running while the server
  restarts or updates. Without it palmux runs the shells itself through
  [`node-pty`](https://github.com/microsoft/node-pty), and a restart ends them.
- **Mobile** — the headline feature. A Termux-style extra-keys bar (sticky `CTRL`/`ALT`/`SHIFT`,
  arrows, tmux prefix combos) plus touch gestures (pinch-zoom, tap-to-focus-pane, swipe-scroll,
  long-press select + copy) make even `tmux` practical from a phone.

It is coupled to no cloud and no host: anywhere Node 22 and a shell run, palmux runs.

## Screenshots

<table>
  <tr>
    <td colspan="2">
      <img src="docs/screenshots/source-control.png" alt="Source Control tree in the dock beside a split diff review with a line comment" width="100%">
      <p><b>Review your changes, then stage exactly what you read.</b><br>
      <sub>Add a git project and its Staged and Changes files open as one continuous diff, coloured by the editor's own grammars. Step through changes with the keyboard, comment on a range of lines, and tap Reviewed to stage the version on screen — with Undo.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/editor-groups.png" alt="A tab dragged over the bottom half of a pane, previewing a split" width="100%">
      <p><b>Panes like VS Code's editor groups.</b><br>
      <sub>Drag a tab to the edge of a pane to split it, into rows and columns as deep as you like. Every pane has its own tab strip, sashes resize them, and the layout survives a reload.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/detached-windows.png" alt="The main palmux window and a detached window holding an editor and a shell" width="100%">
      <p><b>Real detached windows.</b><br>
      <sub>Open in new window moves a tab into a window of its own, with the same panes and strips. Drag tabs between windows; close one and its tabs come back.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/mobile-terminal.png" alt="palmux on a phone with the extra-keys bar and CTRL armed" width="49%">
      <img src="docs/screenshots/mobile-drawer.png" alt="palmux on a phone with the tab drawer open" width="49%">
      <p><b>Built for a phone first.</b><br>
      <sub>A Termux-style extra-keys bar with sticky CTRL/ALT/SHIFT, native text selection, pinch-to-zoom and swipe-to-scroll into tmux. Swipe the bar to open the drawer with every tab, group and panel.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/mobile-scm.png" alt="Source Control file tree in the phone drawer" width="49%">
      <img src="docs/screenshots/mobile-review.png" alt="A compact diff review on a phone with its review bar" width="49%">
      <p><b>Code review from the phone.</b><br>
      <sub>The same Source Control view lives in the drawer, and a review gets compact rows and a bar of its own: previous and next file, and Reviewed under your thumb.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/dictation.png" alt="Dictation panel with a record button and a history of transcriptions" width="55%">
      <p><b>Voice dictation into the shell.</b><br>
      <sub>Speak, and the cleaned-up text is typed at the prompt. Bring your own provider — Gemini, any OpenAI-compatible API such as OpenRouter, or Anthropic for the clean-up — with separate models for the audio and the clean-up pass. Every clip is kept, so a failed transcription can be retried.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/settings-and-editor.png" alt="Settings panel beside a Monaco editor" width="100%">
      <p><b>Full editing, and configuration that reaches past the browser.</b><br>
      <sub>Monaco with syntax highlighting for 20+ languages, coloured from the terminal's palette; saves are atomic. Themes (import any Gogh scheme), fonts, a separate code size, Kitty, SIXEL and iTerm2 inline images, rebindable keys, and an installable PWA. The theme can also drive your shell prompt and tmux bar.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/new-tab-types.png" alt="New tab chooser listing terminal, editor, URL, markdown and tmux sessions" width="100%">
      <p><b>More than terminals in a tab.</b><br>
      <sub>Open a shell, attach straight into an existing tmux session, start a scratch editor, frame a URL or a dev server running on the host, keep bookmarks, and see which ports are listening.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/explorer-markdown.png" alt="File explorer beside a rendered markdown document" width="100%">
      <p><b>A file explorer like VS Code's.</b><br>
      <sub>Pin folders as roots, open files as tabs, and read markdown rendered with task lists, collapsible blocks and syntax-highlighted code. Download a file, or a whole folder as a zip, from the tree.</sub></p>
    </td>
  </tr>
</table>

## Requirements

- **Node 22+** (Node 24 works)
- **Yarn 4** (the repo pins `yarn@4.13.0` via `packageManager`)
- A shell (`$SHELL`, falling back to a login shell)
- **`tmux`** — optional companion; the mobile layer is built for it
- **Rust** — optional, for the PTY host (Linux x86-64): [`rustup`](https://rustup.rs), then
  `rustup target add x86_64-unknown-linux-musl`. `native/rust-toolchain.toml` pins the version

## Quick start

```sh
yarn install
yarn build          # builds shared + client (Vite) + typechecks server
yarn build:native   # optional, needs Rust: builds the PTY host
yarn start          # starts the server on :44040
```

Without `yarn build:native` everything works, with one difference: stopping or restarting the server
ends its shells. See [Restarts and your shells](#restarts-and-your-shells).

On first start the server generates a token, prints it, and tells you where to
authenticate:

```
palmux listening on http://localhost:44040
config: /home/you/.config/palmux
auth: token required — authenticate at http://localhost:44040/auth
token: <64-hex-character token>
```

Open `http://localhost:44040/auth`, paste the token, and you're in. The token is
persisted at `~/.config/palmux/secret`, so subsequent starts print the same one.

### Configuration — one place for everything

**`~/.config/palmux/config.json`** (created with defaults on first run) is the single source of
truth. Precedence: **CLI flags > `PALMUX_*` env vars > config.json > defaults**. Inspect the fully
resolved result with `yarn start --print-config`.

```json
{
  "host": "0.0.0.0",
  "port": 44040,
  "auth": true,
  "shell": null,
  "cwd": null,
  "fontDirs": ["~/.fonts"],
  "allowedIps": [],
  "allowedOrigins": [],
  "scrollbackBytes": 524288,
  "restoreSessions": true,
  "cookieDays": 365,
  "maxUploadBytes": "50MB",
  "maxDownloadBytes": "1GB",
  "idleTimeoutMs": 0,
  "webApps": [],
  "markdownRoots": [],
  "publicUrl": "",
  "dictation": { "apiKey": "", "provider": "gemini", "model-audio": "gemini-3.5-flash", "model-text": "gemini-3.7-flash" }
}
```

| field             | meaning                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `host`, `port`    | bind address / listening port                                                                                                                                                                                |
| `auth`            | token-cookie auth (`false` only on trusted networks)                                                                                                                                                         |
| `shell`, `cwd`    | shell to spawn (default `$SHELL`) and starting directory (default home)                                                                                                                                      |
| `fontDirs`        | directories scanned recursively for servable fonts                                                                                                                                                           |
| `allowedIps`      | exact IPs or CIDR ranges — `"192.168.1.5"`, `"10.0.0.0/24"`, `"fd00::/8"`. Applies to **every** request and WebSocket upgrade, `/auth` included. Empty = allow all                                           |
| `allowedOrigins`  | allowed `Origin` values for WebSocket upgrades — `"term.example.com"`, `"https://term.example.com"`, `"*.example.com"` (subdomain wildcard), `"host:44040"` (port-exact). Empty = allow all                  |
| `scrollbackBytes` | per-session output ring buffer replayed on reconnect                                                                                                                                                         |
| `cookieDays`      | session-cookie lifetime                                                                                                                                                                                      |
| `maxUploadBytes`  | max size of a pasted/dropped/picked upload (default 50 MB). Accepts bytes or `"<n><KB\|MB\|GB>"`. **0 means no limit**; the body is buffered in memory, so a large cap really costs RSS. Enforced server-side (413) and pre-checked client-side                                                                                           |
| `webApps`         | apps offered on the new-tab page — `[{ "name": "SilverBullet", "url": "https://sb.local", "icon": "📓" }]`. `icon` is optional. Opening one creates a pre-named web tab                                      |
| `markdownRoots`   | directories the **markdown viewer** can browse (`~` expanded). Listing is confined to these; opening a file by absolute path is not (same trust as the shell). Empty = browsing off, direct paths still work |
| `restoreSessions` | rebuild a terminal whose shell ended with a restart or a reboot — cwd + the foreground command, with its scrollback. `false` disables it entirely                                                                             |
| `maxDownloadBytes`| cap on `GET /download` (default 1 GB, streamed). Accepts bytes or `"<n><KB\|MB\|GB>"`. **0 means no limit**                                                                                             |
| `idleTimeoutMs`   | evict a session with no attached client after this long. `0` (default) never evicts                                                                                                                    |
| `notify`          | push notifications through [ntfy](https://ntfy.sh) when an agent waits or finishes and nobody is looking at its terminal: `{ "ntfy": { "url", "topic", "token" } }`. Off until `url` and `topic` are set |
| `publicUrl`       | the address you open palmux at, such as `https://term.example.com`. A tapped notification opens the terminal there |
| `selfUpdate`      | opt-in self-update (`enabled: false` by default, and inert with no `repo`). Off means the server never reaches the network on its own                                                                    |
| `dictation`       | voice dictation, **inert until `apiKey` is set**. `provider` picks the API (`gemini` default · `openai` for any OpenAI-compatible endpoint incl. OpenRouter · `anthropic` text-only), `provider-audio`/`provider-text` override per pass, `base-url` points `openai` at another host. `model-audio` transcribes, `model-text` cleans up — separate because a model can serve text while rejecting audio |
| `env`             | not a config field — a **file**: `~/.config/palmux/env` (created on first run, gitignored). `KEY=VALUE` per line, loaded into the process at boot in every run mode (systemd included). Reference a key from `config.json` as `"apiKey": "$OPEN_ROUTER_API_KEY"` — the value never lands in the file |

Invalid entries are reported and ignored at boot — a typo can't brick the server. Restart the
service after editing (`yarn service:update` or `systemctl --user restart palmux`).

#### Examples

Each example is a fragment: merge it into your `config.json`, and every field you leave out keeps
its default. The file is plain JSON, so it cannot hold comments — the notes sit above each block.

<details>
<summary><b>Only reachable from my own network</b></summary>

Accept connections from this machine and the home LAN, and refuse everything else — `/auth`
included, so a stranger cannot even see the token form.

```json
{
  "allowedIps": ["127.0.0.1", "::1", "192.168.0.0/16"]
}
```

</details>

<details>
<summary><b>Behind a reverse proxy on a public domain</b></summary>

Bind to loopback so only the proxy can reach palmux, and allow the public origin for the WebSocket
upgrade. Without `allowedOrigins`, the upgrade only accepts the same origin, and a proxy that
rewrites `Host` breaks every terminal.

```json
{
  "host": "127.0.0.1",
  "port": 44040,
  "allowedOrigins": ["https://term.example.com"]
}
```

</details>

<details>
<summary><b>Dictation with Gemini</b></summary>

Put the key in `~/.config/palmux/env`, not in `config.json`. palmux loads that file at every boot,
under systemd too, and the `$` prefix tells it to read the value from there:

```sh
# ~/.config/palmux/env
GEMINI_API_KEY=AIza...
```

```json
{
  "dictation": {
    "apiKey": "$GEMINI_API_KEY",
    "provider": "gemini",
    "model-audio": "gemini-3.5-flash",
    "model-text": "gemini-3.7-flash"
  }
}
```

</details>

<details>
<summary><b>Dictation through OpenRouter</b></summary>

The `openai` provider speaks to any OpenAI-compatible endpoint; `base-url` points it at
OpenRouter. Speech-to-text models such as `qwen/qwen3-asr-0.6b` are detected and sent to
`/audio/transcriptions` automatically. The text pass can be any OpenRouter chat model — this is
also how you use a vendor palmux has no provider for.

```sh
# ~/.config/palmux/env
OPEN_ROUTER_API_KEY=sk-or-v1-...
```

```json
{
  "dictation": {
    "apiKey": "$OPEN_ROUTER_API_KEY",
    "provider": "openai",
    "base-url": "https://openrouter.ai/api/v1",
    "model-audio": "qwen/qwen3-asr-0.6b",
    "model-text": "google/gemini-2.5-flash"
  }
}
```

Use the global endpoint for speech-to-text: `eu.openrouter.ai` answers `No endpoints found
supporting your data region` for these models. Both passes share one `apiKey`, so mixing vendors
means going through one gateway like this rather than setting `provider-audio` and
`provider-text` to two different vendors.

</details>

<details>
<summary><b>Web apps and markdown roots on the new-tab page</b></summary>

`webApps` adds one-click entries to the new-tab chooser. `markdownRoots` lets the markdown viewer
browse those folders; opening a file by absolute path works without it.

```json
{
  "webApps": [
    { "name": "SilverBullet", "url": "https://sb.local", "icon": "📓" },
    { "name": "Grafana", "url": "https://grafana.local" }
  ],
  "markdownRoots": ["~/notes", "~/projects"]
}
```

</details>

<details>
<summary><b>A push on your phone when an agent needs you</b></summary>

Subscribe to the topic in the ntfy app. The token is a secret, so put it in `~/.config/palmux/env`:

```sh
# ~/.config/palmux/env
PALMUX_NTFY_TOKEN=tk_...
```

```json
{
  "notify": { "ntfy": { "url": "https://ntfy.example.com", "topic": "palmux" } },
  "publicUrl": "https://term.example.com"
}
```

A notification holds the tab's title and the agent's message. One terminal sends at most one every
30 seconds, and none while you are looking at it.

</details>

<details>
<summary><b>Large file transfers</b></summary>

Both limits take bytes or `"<n><KB|MB|GB>"`, and `0` removes the limit. An upload is held in
memory on its way to disk, so a 2 GB cap means one request can use 2 GB of RAM.

```json
{
  "maxUploadBytes": "2GB",
  "maxDownloadBytes": 0
}
```

</details>

## Running it for real: two modes

palmux is built for two kinds of host, and they install differently. Pick by one
question: **does this machine have a working `systemctl --user`?**

| | **service** | **process** |
|---|---|---|
| host | anything with systemd | containers, chroots, Google Cloud Workstations — anywhere without `systemctl` |
| supervised by | systemd user unit | `scripts/run.sh` (restart loop, crash → relaunch after 2 s) |
| starts at boot via | `systemctl --user enable` + linger | your own boot hook |
| logs to | the journal (`yarn service:status`) | `$PALMUX_LOG`, default `<repo>/palmux.log` |

You do not have to choose by hand at run time. `scripts/start.sh` detects which
case it is in and does the right thing, so the same command works on both.

### Mode 1 — service (systemd)

```sh
yarn install
yarn service:install     # build + generate the unit for THIS checkout/node + enable at boot
```

Then manage it with:

```sh
yarn service:status      # health + recent logs
yarn service:update      # rebuild client + restart the service
yarn service:uninstall   # stop, disable, remove
```

The unit is regenerated from the current repo path and node binary on every install — after
moving the repo or switching node versions, just re-run `yarn service:install`.

**`KillMode=process` is deliberate and load-bearing.** A `tmux` server started from
inside a palmux shell daemonizes but stays in this unit's cgroup, so the systemd
default (`control-group`) killed every tmux session on the machine on each
restart. The PTY host, and so your shells, survive a restart for the same reason. Do not "tidy" it away.

### Mode 2 — process (no systemd)

```sh
yarn install
yarn build               # scripts/start.sh refuses to launch without a client bundle
```

Then point your boot hook at `scripts/start.sh`:

```bash
#!/usr/bin/env bash
# ── palmux auto-start (self-hosted web terminal) ──────────────────────────────
# All the logic — systemd vs supervised, node discovery, the already-serving
# guard — lives in scripts/start.sh, so this stays a dumb, idempotent one-liner.
( cd "$HOME/palmux" && ./scripts/start.sh >/dev/null 2>&1 & )
```

Idempotent on purpose: call it blindly at boot, or twice, and nothing doubles up.
It exits quietly if something is already serving on the port.

Underneath, `start.sh` hands off to `scripts/run.sh`, which runs the server in a
restart loop (crash → relaunch after 2 s) and logs to `$PALMUX_LOG` (default
`<repo>/palmux.log`). It needs only **Node ≥ 22** at run time, and refuses to
start — with a clear log line rather than silently — if the client bundle is
missing. With a prebuilt `bin/` (see below) there is no build step at all: just
Node on the target.

If `node` is not on `PATH` at boot (nvm, a container that skips profile files),
export it first — or point straight at the binary:

```bash
export PATH="$HOME/.nvm/versions/node/vXX/bin:$PATH"
# export PALMUX_NODE=/usr/local/bin/node
# export PALMUX_CONFIG_DIR=/data/palmux    # if $HOME is ephemeral — keeps the auth token
```

> **Ephemeral filesystems:** if the box wipes `$HOME` on each boot, set
> `PALMUX_CONFIG_DIR` to a persisted volume, or the token and your config
> regenerate every restart.

### Restarts and your shells

With the PTY host built, the shells belong to it and not to the server. `systemctl --user restart
palmux`, `./scripts/restart.sh`, `yarn service:update` and a crash leave them running, and the windows
reconnect to them.

- **The first start of 2.0.0 is a cold one.** A 1.4 server owns its shells itself, so they end with it:
  terminals come back in their folder with their command typed again, and a shell that was not in
  `tmux` loses what it was running. Later restarts keep the shells.
- **Without the host, or after a reboot, every restart is a cold one.** The log says
  `pty-host binary not found, PTYs run in-process (shells end with the server)`, or `pty-host did not start`
  with the path of its log.
- **To stop everything**, run `./scripts/stop.sh --all`. Plain `stop.sh` leaves the shells running for
  the next start.
- **To go back to 1.4**, run `./scripts/stop.sh --all` first: 1.4 does not know the host, and its
  shells would run on unseen.
- `PALMUX_PTY_HOST=off` runs the shells in the server even when the host is built. It is ignored while
  a host still holds shells.

### The scripts

They live in `scripts/` and work from any directory:

| | |
|---|---|
| `./scripts/start.sh` | idempotent start — systemd if it owns palmux, else the supervised runtime |
| `./scripts/stop.sh` | its mirror: systemd where it applies, else the supervised process group. The shells stay with the PTY host; `--all` ends them too |
| `./scripts/restart.sh` | stop + start, or `systemctl restart` |
| `./scripts/dev.sh` | both dev servers in the foreground (`:44040` + `:5173`), Ctrl+C stops both |

### Prebuilt runtime (`bin/`) — no build on the target

`yarn bundle` compiles a **self-contained runtime** into `bin/` that runs with only Node (≥ 22) —
no yarn, no `node_modules`, no toolchain on the target:

```
bin/
├── palmux.mjs            single ESM server bundle (fastify/ws/fontkit/… inlined)
├── palmux-cli.mjs, palmux-mcp.mjs   the `palmux` command and its MCP server
├── palmux-cli-commands.txt   the words that start the command instead of the server
├── palmux-pty-host      the PTY host (only when Rust and its musl target are installed)
├── build/Release/pty.node   the node-pty native addon (platform-specific!)
├── client/              the built web client
└── palmux               launcher: `./bin/palmux` starts the server, `./bin/palmux open <file>` is the command
```

Build it on a machine of the **same OS/arch** as the target (the `.node` is native — an x64 bundle
won't run on arm64), then copy it over:

```sh
yarn install && yarn bundle
rsync -a --delete bin/ target:palmux/bin/     # git ignores bin/
```

The target needs only Node: run `./bin/palmux` there. For another architecture, run `yarn bundle` on a
machine of that architecture.

### CLI flags & environment

Verbatim from `yarn start --help`:

```
Usage: palmux [options]

Options:
  -p, --port <n>     Port to listen on (default 44040, env PALMUX_PORT)
      --host <addr>  Bind address (default 0.0.0.0, env PALMUX_HOST)
      --no-auth      Disable token auth (trusted networks only; env PALMUX_NO_AUTH=1)
      --new-token    Rotate the session token and exit
      --print-config Print the resolved configuration and exit
  -v, --version      Print the build version and exit
  -h, --help         Show this help
```

Every `PALMUX_*` variable overrides its `config.json` counterpart and is itself
overridden by a CLI flag. The two `PALMUX_PTY_HOST` variables have no counterpart there.

| Variable                       | Default            | Purpose                                                     |
| ------------------------------ | ------------------ | ----------------------------------------------------------- |
| `PALMUX_PORT`                  | `44040`            | Listening port                                              |
| `PALMUX_HOST`                  | `0.0.0.0`          | Bind address                                                |
| `PALMUX_CONFIG_DIR`            | `~/.config/palmux` | Where the secret, settings, and extra-keys config live      |
| `PALMUX_NO_AUTH`               | unset              | Set to `1` to disable auth (same as `--no-auth`)            |
| `PALMUX_FONT_DIRS`             | `~/.fonts`         | Colon-separated directories scanned for servable fonts      |
| `PALMUX_MAX_UPLOAD_BYTES`      | `50MB`             | Upload cap; bytes or `<n><KB\|MB\|GB>`, `0` = no limit      |
| `PALMUX_MAX_DOWNLOAD_BYTES`    | `1GB`              | Download cap, same grammar                                  |
| `PALMUX_IDLE_TIMEOUT_MS`       | `0`                | Evict a session idle this long; `0` never evicts            |
| `PALMUX_NTFY_URL`              | unset              | ntfy server; with a topic, turns notifications on           |
| `PALMUX_NTFY_TOPIC`            | unset              | ntfy topic                                                  |
| `PALMUX_NTFY_TOKEN`            | unset              | ntfy access token; keep it in `~/.config/palmux/env`        |
| `PALMUX_PUBLIC_URL`            | unset              | The address a notification opens                            |
| `PALMUX_PTY_HOST`              | unset              | `off` runs the shells in the server process                 |
| `PALMUX_PTY_HOST_BIN`          | found by itself    | Path of the PTY host binary                                 |
| `PALMUX_DICTATION_API_KEY`     | unset              | Gemini key — dictation stays inert without it               |
| `PALMUX_DICTATION_MODEL_AUDIO` | `gemini-3.5-flash` | Model for the transcription pass                            |
| `PALMUX_DICTATION_MODEL_TEXT`  | `gemini-3.7-flash` | Model for the clean-up pass                                 |

Two more are read by the launcher rather than the server: `PALMUX_NODE` (use this
node binary instead of discovering one) and `PALMUX_LOG` (where `scripts/run.sh`
writes, default `<repo>/palmux.log`).

- **`--no-auth`** skips the token entirely. Use it only when binding to `localhost` for
  local development — there is no other access control.
- **`--new-token`** rotates the secret, invalidating every existing browser session, then exits.
- **`--print-config`** resolves flags, env and `config.json` and prints the result — the fastest
  way to find out why a setting is not taking effect.
- **`--version`** prints `<package version>+<git sha>` (a bundle prints the bare version;
  `./bin/palmux version` prints the command's). Quote it in bug reports; it is the only
  thing that says which build you are actually running.

```sh
yarn start --no-auth            # localhost dev, no token
yarn start --new-token          # rotate the token and exit
PALMUX_PORT=9000 yarn start # listen on :9000
```

## Development

Both dev servers in one terminal, Ctrl+C stops both:

```sh
./scripts/dev.sh
```

It refuses to start if `:44040` is already taken — the installed service and
dev's `tsx watch` bind the same port, and the failure is otherwise silent. Free
it with `./scripts/stop.sh` first. To run the halves separately:

```sh
yarn dev:server   # server on :44040 (tsx watch, restarts on change)
yarn dev:client   # Vite on :5173 with HMR
```

Open `http://localhost:5173`. Vite proxies `/ws`, `/auth`, `/logout`, and `/ping`
through to the backend (default :44040, override with `PALMUX_PORT`). Authenticate
once at `http://localhost:5173/auth` with the token the server printed, or start the
server with `--no-auth`.

```sh
yarn test        # vitest across all packages
yarn typecheck   # tsc --noEmit across all packages
yarn lint        # oxlint
yarn test:native # cargo test, for the PTY host
```

There is no CI in this repository; those are the gates.

## Mobile usage

Toggle **mobile mode** in Settings (it also auto-detects on touch devices). Mobile mode
turns on the on-screen affordances:

- **Extra-keys bar** — a Termux-style toolbar above the soft keyboard. `CTRL`, `ALT`, and
  `SHIFT` are sticky modifiers: **tap** to arm one-shot (green — applies to the next key only),
  **long-press** to lock (orange — applies to every key until tapped off, e.g. lock `CTRL` and
  arrow through a long history). The bar also carries `ESC`, `TAB`, arrows, and a configurable
  tmux **prefix** combo. The layout follows the Termux extra-keys schema and is server-synced.
- **Pinch-zoom** — pinch to change font size live.
- **Tap to focus a pane** — a tap is translated into a mouse click, so tapping inside a
  `tmux` split focuses that pane.
- **Hardware keyboard** — `Ctrl+Shift+C` and `Ctrl+Shift+V` copy and paste, `Ctrl+V` pastes when
  **Ctrl+V pastes** is on in Settings, and `Ctrl+W` reaches the shell.
- **Dictation** — a recording started in the Dictation view goes on when you leave the view; its message
  over the terminal has Stop.
- **Swipe-scroll** — drag to scroll the viewport; when an app has mouse tracking on, swipes
  become wheel events.
- **Long-press to select + Copy** — long-press starts a selection; a **Copy** action writes
  it to the clipboard (with an `execCommand` fallback where the Clipboard API is unavailable).
- **File upload** — paste an image (Ctrl+Shift+V), drag **any** file onto the terminal, or use
  the ⬆ button (side rail on desktop, drawer footer on mobile). The file is saved to a temp path
  on the server and that absolute path is typed into the shell — hand it straight to a CLI (e.g.
  Claude Code) or press Enter. If another terminal is there when the upload ends, a message shows the
  path and nothing is typed. The same message comes when the connection is down. A clipboard paste, dictated words and a
  key held on the extra-keys bar too go only to the terminal you started them in.
  Capped by `maxUploadBytes` (50 MB default).
- **File download** — the ⬇ button (side rail on desktop, drawer footer on mobile) pulls files
  OFF the server: give it an absolute path for a single file, a glob (`/home/user/notes/*.md`),
  or a directory (a leading `~/` is the server's `$HOME`) — globs and directories arrive as one `.zip` (built in-process, no extra
  tools). Also works as a plain URL: `GET /download?path=<path-or-glob>` (cookie-gated like
  everything else — same trust boundary as the shell itself, which can already read any file).
  Caps: 500 files / 256 MB per zip.
- **`palmux download` from the shell**: see [The palmux CLI](#the-palmux-cli).

### Install as an app (PWA)

palmux is installable: it ships a web-app manifest and icons, and opens standalone
(no browser chrome) once installed — Chrome/Edge show an **Install** entry in the menu,
Android offers **Add to Home screen**, iOS Safari **Share → Add to Home Screen**.

Two things to know:

- Browsers only offer the standalone install from a **secure context** — HTTPS or
  `localhost`. Over plain LAN HTTP you get a regular shortcut that opens in the browser
  instead. Put palmux behind HTTPS (reverse proxy, Tailscale, etc.) for the full app feel.
- The manifest and icons are served **without** the auth cookie by design (browsers fetch
  them credential-less during install); everything else stays behind the token, and the
  `allowedIps` rules still apply to them.

There is deliberately no service worker: a terminal is useless offline, and stale-cache
bugs against an authed WebSocket app are worse than a network-fresh load.

## The palmux CLI

`scripts/palmux` drives the palmux window your shell is shown in. Put it on your PATH once, from
the checkout: `ln -s "$PWD/scripts/palmux" ~/.local/bin/palmux`. `yarn build:cli` is optional and makes it
start faster; after a source change it falls back to the sources until you build again.

| Command | What it does |
|---|---|
| `palmux download <path>...` | The window downloads each path. A folder or a quoted glob (`'*.mp4'`) arrives as one zip. |
| `palmux open <file>[:line[:col]]...` | The window opens each file as a pinned editor tab and shows the last one. A file already open is selected. A `:line` or `:line:col` suffix puts the cursor there. |
| `palmux open --wait <file>...` | The same, then waits until you close every tab it opened. |
| `palmux web <port \| url>` | The window shows a port on the palmux machine (`5173`) or any http(s) url in a web tab. A web tab already on that url is selected. |
| `palmux git` | The window adds the git work tree your shell is in to Source Control (from any folder inside it), makes it the active project and opens Source Control. |
| `palmux comments` | Prints the work tree's review comments to standard output, as the markdown Copy comments produces. |
| `palmux status` | Prints this checkout's version, the server's version and address, and which palmux terminal and window your shell is in. |
| `palmux notify <working\|waiting\|done\|none> [--message <text>]` | Puts a mark on the terminal's tab, or takes it back with `none`. |
| `palmux hooks install` | Lets Claude Code report by itself. `palmux hooks print` shows what it would add. |
| `palmux skill` | Prints how an agent uses palmux. |
| `palmux mcp` | The MCP server for agents, on standard input and output. |

- **Paths** are read the way the shell reads them: relative paths from the current directory,
  `~/` is your home. `~user` is not expanded.
- **Run window commands inside a palmux terminal.** tmux in one is fine: the CLI asks tmux for the
  tty of the client showing your session. The window that receives the command is the one the
  terminal is attached to.
- **`file:line` is the form compilers, linters and agents print**, so you can paste it. The suffix is
  read as a position only when the name as typed is not a file: a file really named `notes:12`
  opens as itself. A markdown file opened at a line opens in Edit, not Read, unless its tab is hidden and
  holds an edit markdown cannot hold.
- **`palmux open --wait` makes palmux your git editor**: `git config --global core.editor
  'palmux open --wait'` (or `GIT_EDITOR` / `EDITOR`). Save with Ctrl+S, then close the tab. Closing
  a tab with unsaved text still asks first, and an empty or discarded commit message aborts the
  commit, as with any editor. The wait survives a window reload, a move to a detached window and a
  server restart of up to a minute, because it watches the server's tab list, not a window.
- **`palmux web 5173`** shows `http://localhost:5173` through the loopback proxy, so a dev server on
  the palmux machine opens from a phone too. A host with no scheme gets `http://`.
- **`palmux status`** works outside a palmux terminal too, and says when the server runs another
  build than the checkout (restart it to pick the checkout up).
- **`palmux comments` needs no palmux terminal and no open window**, so an agent such as Claude
  Code can run it as a subprocess and read the comments. It never changes what is staged.
- **`palmux open` refuses** a missing file, a folder, a file that is not a regular file and one over
  the editor's size limit, before the window sees anything. A file open in another palmux window
  is reported and left there. A PDF, image, audio or video file opens in a viewer instead of the
  editor, so the size limit does not apply to it.
- **Exit statuses:** 0 when everything worked, 1 when anything failed (a refused path, no palmux
  terminal, no window answered within 3 seconds, the server unreachable), 2 for a usage error.
  `palmux`, `palmux help`, `-h` and `--help` print the usage, and so does `-h` or `--help` after a
  command (`palmux open --help`). Any other option is an error (exit 2).
- **`palmux -v`**, `--version` and `palmux version` print the checkout's version and commit
  (`palmux 1.2.0+cf7d3b6`) without contacting the server.
- **A path that starts with `-`** goes after `--`: `palmux open -- -notes.md`.
- A server started before a command existed answers that it predates it: restart the server.

## Agents

palmux shows what a coding agent in a terminal is doing. The tab, the sidebar and the phone's drawer
carry a mark: yellow for **waiting**, green for **done**, the accent colour for a bell. Looking at the
terminal clears it.

```sh
palmux hooks install     # Claude Code: once per machine
```

It adds one command to six events in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR`), keeps the rest
of the file and saves a copy as `settings.json.palmux-bak`. Claude Code sessions you start afterwards report. For any
other program, run `palmux notify waiting` or `palmux notify done`; a bell and the usual terminal
notification sequences (OSC 9, OSC 777) count too.

**Chat view.** `Ctrl+Alt+A`, or **Show as chat** in the tab menu, shows a terminal that runs Claude Code
as a conversation with a field to write in. What you send is typed into the same session, so you can
go back to the terminal at any time. palmux calls no model API. Sending needs the hooks; without them
a session can only be read. Text you have not sent stays with its conversation, also after `/clear`.
After a palmux restart you can send again once Claude Code has reported its next event.

**Let an agent use palmux.** Either of these teaches it the commands above:

```sh
claude mcp add palmux -- palmux mcp      # tools: open_file, open_web, download, add_git_project,
                                         #        review_comments, status, notify
palmux skill                             # the same as text, for an agent with a shell
```

You can also give an agent the address `http://localhost:44040/palmux-skill-and-mcp.txt`. It needs no
login and says nothing about your machine.

## Images in the terminal

palmux renders **Kitty graphics**, **SIXEL** and **iTerm2 inline images** — real pixels on the GPU canvas, not
unicode blocks. On by default; *Settings → Terminal → Inline images* turns it off.

```bash
chafa -f kitty photo.png    # Kitty graphics, outside tmux
chafa -f kitty --passthrough tmux photo.png    # Kitty graphics, inside tmux
timg -ps photo.png          # sixel
chafa -f sixel photo.png    # sixel
imgcat photo.png            # iTerm2 protocol
```

**Pass the format flag.** palmux announces itself as sixel-capable the standard way (its DA1
reply is `CSI ?62;4;9;22c`, and it answers XTSMGRAPHICS), but `timg` 1.5.2 and `chafa` 1.14
don't ask — they pick a protocol from a built-in table of terminal *names*. timg's own man page
recommends `alias timg='timg -ps'`.

**Kitty graphics inside tmux** need one line in `~/.tmux.conf`, because tmux drops the sequences
otherwise:

```tmux
set -g allow-passthrough on
```

The program has to wrap them for tmux too. chafa does that by itself only when `TERM` starts with
`screen`, so give it `--passthrough tmux` as above.

**SIXEL inside tmux works** without it. tmux uses the DA1 answer, but it asks **once, when a client
attaches**. A tmux client that attached before you upgraded palmux still thinks the terminal has
no sixel and draws a `SIXEL IMAGE (81x23)` box of `+` characters instead of the picture. Fix:

```bash
tmux detach          # then re-attach — the new client re-queries
```

To skip the negotiation entirely, state it in `~/.tmux.conf`:

```tmux
set -as terminal-features ",xterm-256color:sixel"
```

**yazi needs no configuration.** It probes the terminal properly (kitty query, XTVERSION,
`CSI 16t`, `OSC 11`, then `CSI 0 c`) and picks the adapter from the answers — `yazi --debug`
reports `Adapter.matches: Sixel` both inside and outside tmux, and previews render at the
image's native resolution.

**lazygit cannot show images in its panels, by construction.** Its TUI rasterises everything
into a cell grid and drops the DCS sixel escape (verified: text printed around the image
survives, the escape never reaches the terminal). The only way to real pixels is to suspend the
TUI — a custom command with `output: terminal`:

```yaml
customCommands:
  - key: "<c-v>"
    context: "files"
    description: "View image at full resolution"
    command: 'palmux-view-image "{{.SelectedFile.Name}}"'
    output: terminal
```

Known limits:

- **`timg -pi` (iTerm2) draws nothing.** The renderer requires a `size=` field in the
  `OSC 1337;File=` header; timg omits it. `imgcat` sends it and works. Use `-ps` with timg.
- **A Kitty image must be sent, not named.** A program that asks palmux to read a file on the host
  (`t=f`) is refused.
- **Kitty image numbers** (the `I` key) are not supported. Programs that use image ids work.
- **An image shown in several places inside tmux** can show the first place's size in all of them. A placeholder cell
  names its placement only when it is also underlined.
- **Animation and video are a bad idea.** Every frame crosses the WebSocket as raw pixel data.
- Memory is capped per pane — on mobile at 2.4 megapixels per image and at most 30 MB in all, on
  desktop at 4096×4096 and 128 MB per store. Images beyond the cap are dropped; evicted ones leave a placeholder.

## Customizing the extra-keys toolbar

The toolbar is configured by **`~/.config/palmux/extra-keys.json`** (created with a default
on first run). The server loads it and **hot-reloads on save** — edit, save, and the toolbar
updates live (no page refresh). It follows the [Termux extra-keys schema](https://wiki.termux.com/wiki/Touch_Keyboard).

A key is either a **bare string** (a key name or a single character) or an **object**:

| field     | meaning                                                                                                                                                                                       |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`     | key name (`ESC`, `TAB`, `UP`, `HOME`, `PGUP`, `F1`…) or a single character to send                                                                                                            |
| `display` | label override (cosmetic; decoupled from what is sent)                                                                                                                                        |
| `icon`    | a built-in SVG drawn instead of the label: `switch`, `folder`, `newline`, `mic`, `keyboard`. Also works on a `popup` (its corner hint). An unknown name falls back to `display`               |
| `macro`   | a space-separated key sequence sent as one chord (e.g. `"CTRL A CTRL K"`). Modifier tokens apply to the next key                                                                              |
| `popup`   | a key (string or object) sent on **long-press** of this key — shown small in the corner                                                                                                       |
| `action`  | a named UI action run on **long-press** instead of a popup (takes precedence). `"keyboard"` raises/dismisses the soft keyboard, `"dictate"` starts/stops dictation. A tap still sends the key |

`CTRL` / `ALT` / `SHIFT` are sticky modifiers — **tap** to arm for the next key, **long-press** to
lock on until tapped off. Example:

```json
{
  "enabled": true,
  "layout": [
    [
      { "key": "ESC", "action": "keyboard" },
      "/",
      { "key": "-", "popup": "_" },
      "HOME",
      "UP",
      "END",
      "PGUP"
    ],
    ["TAB", "CTRL", "ALT", { "macro": "CTRL B C", "display": "win+" }, "DOWN", "RIGHT", "PGDN"]
  ]
}
```

By default **ESC carries `"action": "keyboard"`**, so long-pressing ESC toggles the soft keyboard —
a reliable way to raise it on mobile without tapping the terminal (a ⌨ hint shows in the key's corner).

A bare Termux-style array-of-arrays (no `{ enabled, layout }` wrapper) is also accepted.

## Architecture

Yarn 4 workspaces monorepo (`node-modules` linker):

```
packages/
├── shared/   wire protocol as plain-TS discriminated unions (no codegen)
├── server/   Fastify static host + ws upgrade + PTY host client (node-pty without it), token-cookie auth, config persistence
└── client/   React + Vite + @xterm/xterm 6 (webgl/fit/search/web-links/clipboard/unicode11)
native/
└── pty-host/ the PTY host, a Rust binary that owns the shells
```

### Workspaces

palmux lives at one address, `/`. Each browser window remembers which tab it shows, so two windows can
show two tabs, and `/new` opens a new terminal. Each terminal is its own persistent shell on the
server: close the browser tab, come back later, and the shell is intact with its recent scrollback
replayed. With the PTY host the shells also survive a server restart (see
[Restarts and your shells](#restarts-and-your-shells)).

#### Chrome-style tabs & tab kinds

Each pane has a browser-style tab strip. Click a tab to switch, click its ✕ to close (terminals
confirm first — you land on the closed tab's **left strip neighbor**, else the right one, and
the New-tab page appears as real content when nothing is left), `+` opens the **new-tab
chooser** in the side panel, beside the terminal. Any tab can be **renamed** (double-click, or
right-click → Rename; long-press a drawer row on mobile) and given one of **15 theme-aware
colors** (right-click menu / mobile sheet) — the same color name renders in whatever theme is
active. Names and colors are persisted server-side and synced to every device.

The selected **color theme skins the whole app** — tabs, panels, drawer, and controls all
follow the terminal palette, not just the xterm canvas — and the built-ins include **light themes**
(Catppuccin Latte, GitHub Light, Solarized Light) with matching `color-scheme`. Pick it in Settings;
it applies before first paint (no flash) and live on change.

A tab has a **kind**:

- **terminal** — a PTY shell, exactly as before.
- **web** — an embedded page (iframe): any URL, a configured app, or a same-origin HTML artifact.
  Third-party sites that send `X-Frame-Options`/`frame-ancestors` can't be framed (a hard browser
  limit) — the pane's ⧉ button opens them in a real browser tab instead. HTML dropped into
  `~/.config/palmux/artifacts/` is served at `/artifacts/<name>` (cookie-gated, traversal-safe) and,
  being same-origin, always embeds.
- **dashboard** — a configurable grid of links; also the new-tab page. Deployment apps come from
  `config.json` `webApps`; per-user quick links live in synced settings and are editable in place.
- **editor** — the Monaco editor (VS Code's editor: multi-cursor, find/replace, its keybindings)
  bound to a note under `~/.config/palmux/notes/<id>.md`. Loads lazily (nothing downloads until you
  open one), saves on Ctrl+S and on idle. `GET`/`PUT /pane-file?tab=<id>` back it.

Non-terminal tabs and every tab's name/color persist to `~/.config/palmux/tabs.json`, so they
survive a server restart.

On the desktop a **sidebar** down the left edge lists every tab under its group, whatever pane it is
in, and counts the terminals that wait or have finished. `Ctrl+Alt+B` shows and hides it.

#### Files: Markdown, HTML and going to a file

- **A `.md` file's Read view is an editor.** Type into the formatted text; the parts you do not touch
  keep their exact source, and Edit shows the same buffer as source. A file that formatted editing would
  change opens as source and says so. If markdown cannot hold an edit you made, a line under the header says so, and
  going to Edit asks before it drops that edit. `mermaid` blocks are drawn as diagrams.
- **A `.html` file has a Read view** that runs its own scripts and styles and loads nothing from the
  network.
- **`Ctrl+Alt+P`** goes to a file of the active Source Control project by name.
- **A web tab** has a phone button that shows the page 390px wide.

#### Rearrange tabs (drag to reorder)

Drag a tab along the strip to move it, Chrome-style — an accent bar marks the insertion point.
Display order is **decoupled from tab id**;
the order is a separate property, **server-authoritative** (shared live across every connected
device) and persisted via `tabs.json`'s array order, so it survives restarts. New tabs always
append at the end — a recycled low id never teleports into the middle of the strip. Dropping a
tab of another pane on a strip moves it into that pane.

#### Group tabs (Chrome-like)

Right-click a tab → **New group from this tab** (or **Add to _group_**) to cluster related tabs
behind a colored **chip**. Grouped tabs are always kept **contiguous** in the strip — the server
pulls members together and keeps them together through any reorder. A group has its **own name and
color, independent of each tab's**: a member shows _both_ — its own color as a bar on its left edge
and the group's as a frame around the whole group. The group model is **server-authoritative** and shared
across every connected device; it persists across restarts (per-tab `groupId` in `tabs.json` plus a
`groups.json` sidecar, both additive so an older build still loads).

Grow a group by dragging a tab onto the **middle** of a member (a group-colored ring previews the
join); a group of one is valid and grows the same way. Drag a member **fully out** of the cluster to
leave it. Drag the **chip** to move the whole block at once. **Rename / recolor / Ungroup / Close
all** live on the chip's right-click menu (Ungroup keeps every tab and its own color; Close all is a
single confirmation that names the terminal kill count and warns about unsaved editor tabs).

**Collapse** a group by clicking its chip — the members fold away and the chip shows a count; click
again to expand. Collapse is **per device** (it isn't on the wire). If you were viewing a member it
first hops to the nearest tab outside the group; if the group _is_ the whole strip it refuses with a
toast. Landing on a collapsed member by any route (back/forward, a split re-tile, closing the tab you
were on) **auto-expands** the group. On mobile the same groups appear as tappable headers in the
sessions drawer.

#### Panes (desktop)

Drag a tab to the edge of a pane to open a new pane there, or onto a pane's middle or its strip to move
it. Right-click a tab → **Split right / Split down** does the same from the menu. Every pane has its own
tab strip and `+`, closes with its last tab, and its borders drag to resize. A tab is in exactly one
pane. The layout is remembered per window; the mobile layer always shows a single tab.

#### Open in a new window

Right-click a tab → **Open in new window** to move it into a window of its own, with panes and strips like
the main one. Tabs drag between windows. Close the window and its tabs come back to the main one, still
running.

### Wire protocol

A single WebSocket carries two kinds of frames:

- **Binary frames** are **raw PTY bytes** — client keystrokes server-bound, terminal output
  client-bound. No framing, no protocol overhead.
- **Text frames** are JSON control messages defined in `packages/shared`:
  - **Server → client:** `ready`, `settings`, `extraKeys`, `sessions`, `snapshot`, `fonts`, `exit`, …
  - **Client → server:** `resize`, `settings`, `extraKeys`, `kill`, `createTab`, `viewing`, …
  - `packages/shared/src/protocol.ts` has the full list.

The WebSocket upgrade carries the workspace id (`/ws?session=2`); the server keeps one PTY per
id in a registry and replays a 512 KB output ring buffer to (re)connecting clients. The same
registry backs **`POST /upload?session=<id>&filename=<name>`** (auth-gated like everything else):
it streams the body to a temp file with a hard size cap and returns `{ path }` for the client to
inject into the PTY.

The server treats `settings` and `extraKeys` as **opaque JSON it persists and rebroadcasts** —
the client owns the schema. Settings and the extra-keys layout therefore roam across browsers
and devices without the server needing to understand them.

## Authentication

A single **shared token** gates access:

- The token is a 64-character hex string (32 random bytes) stored at
  `~/.config/palmux/secret`. It is generated on first start and never leaves the server.
- Visiting `/auth` gives you a token form; submitting it (a POST, so the token never reaches a URL
  or an access log) sets a session cookie; the cookie is the credential for all
  subsequent requests, including the `/ws` upgrade.
- `--new-token` rotates the secret and invalidates every existing session.
- `--no-auth` disables the check entirely (localhost only).

There is no proxy-header trust, SSO, or per-user identity — anyone with the token (or any
client reaching a `--no-auth` server) gets a shell on the host. Bind to `localhost` or put it
behind your own authenticating reverse proxy / tunnel for anything beyond local use.

## What you get

- **A real shell**, one PTY per tab, surviving browser reloads and reconnects on a
  512 KB replay ring.
- **Tabs, groups and panes** — Chrome-like strip with drag-reorder, colours, a
  sidebar, and desktop panes. Non-terminal tabs too: a file explorer, a Monaco editor, a
  markdown viewer, and framed web pages.
- **A mobile layer that is the point** — Termux-style extra-keys bar with sticky
  modifiers, pinch-zoom, swipe-scroll into `tmux`, native text selection, and a
  soft-keyboard path built around Android IME composition.
- **Preview tabs** — a file or diff you open from the Explorer or Source Control
  lands in an italic preview tab that the next one replaces, so browsing leaves one
  tab. Double-click it, edit or save it, or choose Keep open to keep it.
- **One file's diff per click** — a Source Control row opens that file's diff and
  Reviewed moves on to the next file in the same tab; the Open review button on a
  group header shows the whole group as one continuous diff.
- **Alt+Z** toggles word wrap in the editor and the diff review.
- **Agents you can follow** — a mark on the tab when one waits or finishes, a push to
  your phone, and a chat view of a Claude Code session.
- **Inline images** — Kitty graphics, SIXEL and iTerm2 IIP, drawn over the WebGL canvas.
- **Themes that leave the browser** — pick one and palmux regenerates your shell
  prompt, `tmux` bar and `git-delta` colours from the same palette.
- **Survives a restart** — with the PTY host the shells keep running. After a reboot, or
  without it, terminals come back in their working directory with the foreground
  command typed back in.

## License

[MIT](./LICENSE) for palmux's own code. Three bundled parts keep their
upstream terms:

- **Terminal images** — the source of `@xterm/addon-image` with Orca's Kitty placeholder patch,
  both MIT. Origin and licences at `packages/client/src/terminal/vendor/addon-image/VENDOR.md`.

- **File icons** — the [Material Icon Theme](https://github.com/PKief/vscode-material-icon-theme),
  MIT. Licence at `packages/client/public/file-icons/LICENSE.txt`.
- **Fonts** — JetBrains Mono (Nerd Fonts patched) and Noto Color Emoji, both
  SIL Open Font License 1.1. Licence and attribution at
  `packages/client/public/webfonts/LICENSE.txt`.
