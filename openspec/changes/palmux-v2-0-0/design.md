# Design

## Context

See proposal.md for the why, and the brief `openspec/brainstorms/2026-12-14-palmux-v2-orca-import.md` for the owner's decisions. This section holds only what shapes the approach.

- **PTYs today.** `PtySession` (`server/src/pty.ts`) owns a `PtyTransport` (`pty-transport.ts`: `spawnTransport` over node-pty, `adoptTransport` over an inherited fd), the 512 KB replay ring, the DEC mode and title tracking, and the single attachment. `exportState()` and `AdoptOptions` already serialise and rebuild everything but the fd. `handoff.ts` uses both and refuses under systemd.
- **The CLI.** `palmux-cli.ts` `callerTty` asks tmux for `#{client_tty}` when `$TMUX` is set, else reads fds 0–2. A Claude Code hook and an MCP stdio server have pipes on all three, so outside tmux they find no tty today.
- **Measured on 2026-12-14:**
  - tmux clients `/dev/pts/0` and `/dev/pts/5` lack the `sixel` feature, while `/dev/pts/8` and `/dev/pts/10` have it, so tmux draws its placeholder box in the first two. tmux learns `sixel` only from the DA1 reply.
    - `pts/0` was created 4 s after the server started (a cold restore).
    - `pts/5` was created 18 minutes later, in a terminal the owner opened by hand.
    - The cause is NOT proven. Two candidates fit: no window was attached when tmux queried, or the window dropped its reply in the `suppressInputRef` queue race that CLAUDE.md lists as unfixed (`reset()` keeps xterm's write queue, so a flag can cover the wrong bytes). D6 fixes both, and task 3.5 checks a new terminal running tmux and a tmux client attached with no window.
  - From a tmux session that no client shows, `tmux display -p '#{client_tty}'` prints the tty of a client attached to ANOTHER session (measured on a scratch server: session `b` reported session `a`'s client). So `client_tty` cannot identify the palmux terminal for a hook (D3).
  - `chafa 1.14 -f kitty --passthrough tmux` prints Kitty Unicode placeholders (U+10EEEE, bytes `f4 8e bb ae`), so an installed tool exercises the `U=1` path.
  - `@xterm/addon-image@0.10.0-beta.335` ships a Kitty handler (`src/kitty/`) but no virtual placements (no U+10EEEE handling).
  - Orca (MIT, commit `9874d9b64518f097a55284d7c1ef6326aeaba4a0`) adds them in `config/patches/xterm-src/@xterm__addon-image@0.10.0-beta.335.src.patch`: 1,566 lines over 9 source files, against that exact version. Orca's xterm patch has no image or placeholder change.
  - The npm tarball of addon-image ships its `src/`, which imports xterm-internal TYPES only (`browser/*`, `common/*`) plus `sixel@^0.16.0` and `xterm-wasm-parts@^0.4.1`.
  - Claude Code transcripts are `~/.claude/projects/<cwd with every non-alphanumeric character replaced by '-'>/<sessionId>.jsonl`. Records of type `user` and `assistant` carry `cwd`, `sessionId` and `isSidechain`, and `message.content` is a string or an array of `text`, `thinking`, `tool_use` and `tool_result` blocks. Many other record types exist (`attachment`, `queue-operation`, `custom-title`, `system` and others) and are skipped.
- **Rust:** cargo and rustc 1.100.1 are installed here. The CLI path measured `palmux status` at 0.12 s and 75 MB RSS, and `palmux --version` at 0.09 s and 68 MB.
- **Latest versions on 2026-12-14** (pinned exactly below): `@xterm/xterm` 6.1.0-beta.340; addons `fit` 0.12.0-beta.336, `webgl` 0.20.0-beta.333, `image` 0.10.0-beta.335, `clipboard` 0.3.0-beta.338, `search` 0.17.0-beta.334, `serialize` 0.15.0-beta.334, `unicode11` 0.10.0-beta.334, `web-links` 0.13.0-beta.334; `@tiptap/*` 3.35.2; `mermaid` 12.4.1; `@modelcontextprotocol/sdk` 1.32.2 with `zod` 4.6.7.

## Goals / Non-Goals

**Goals:**
- Each capability ships alone, in the phase order of tasks.md, and leaves the app working.
- Rust only where a measured property needs it: the PTY host (see D13 for every other place considered).
- Reuse what exists: the PTY transport seam and `exportState`; the `/cli` route; the drawer's tree model; the file editor's save pipeline; the markdown sanitiser; WebPane's sandbox rules; the Ghostty parser.

**Non-Goals:**
- No change to the wire protocol of terminal data or to auth for browsers. Tab persistence gains one field, a terminal's `gen` (D1).
- No general agent abstraction: one Claude Code reader behind one small interface.
- No build of the native clients in this change.

## Decisions

### D1. The PTY host is a small Rust binary; the server mirrors it in TypeScript

A separate process, `palmux-pty-host` (Rust, `native/pty-host/`), owns every PTY. It keeps each PTY's output ring, the DEC private modes palmux syncs, and the title, so the server can rebuild its state after any restart. The server keeps its own `PtySession` per PTY (the mirror) over a `hostTransport`. The host streams every PTY's output to the server, so the mirror stays current, and `snapshot()`, `attach` and the eviction rules keep working synchronously and unchanged.

**Why Rust and not a Node host:**
- The host is the one process that must not restart, because a restart of it costs every non-tmux shell. In Rust it is a single static binary of about 1,000 lines that changes rarely, and it is versioned apart from the palmux JS that changes weekly. A Node host would import `pty.ts` and node-pty, so any change there would force a host restart to take effect.
- Footprint: a Node process measured 68–75 MB RSS here (`palmux status`: 0.12 s, 75 MB). A Rust spike in `/tmp/pty-spike` (the pinned tokio, rustix and vte; `openpt`, spawning `sh` with `setsid` and `TIOCSCTTY`, reading through `AsyncFd`, `vte` scanning a title and two modes) measured 2.3 MB RSS and a 487 KB release binary on 2026-12-14.
- Output parsing is done with `vte` (Alacritty's parser), so mode and title tracking survive a sequence split across reads.
- No Node ABI coupling: node-pty is a native addon bound to one Node version.
- The Rust toolchain is installed here (cargo and rustc 1.100.1). The crates are pure Rust, so a static `x86_64-unknown-linux-musl` binary runs in any Linux container.

**Crates** (exact versions): `tokio` 1.54.2 (`rt`, `net`, `io-util`, `process`, `signal`, `time`, `macros`, `sync`; dev-dependency with `test-util` for paused-time tests), `rustix` 1.1.6 (`pty`, `termios`, `process`, `fs`), `vte` 0.15.0, `serde` 1.0.230, `serde_json` 1.0.157, `thiserror` 2.0.21, `anyhow` 1.0.105; dev: `rstest` 0.29.1, `proptest` 1.12.0. `portable-pty` was rejected: no release since 2025-02, and its blocking child-wait API needs a thread per shell.

**Host internals** (`native/pty-host/src/`):
- `main.rs` — args `--port <n> --config-dir <abs path> --scrollback-bytes <n>`; the run files; socket listen with takeover; idle exit; SIGTERM handling.
- `proto.rs` — the frames below; serde types for the control messages.
- `session.rs` — one task per session:
  - spawn: `rustix::pty::openpt`, `grantpt`, `unlockpt`, `ptsname`, then `tokio::process::Command` (shell with `-l`, env as sent, the slave as stdin/stdout/stderr) with a `pre_exec` doing `setsid` and `ioctl_tiocsctty`. The cwd is the one sent when it is a directory, else the env's `HOME`, else `/`; `spawned` reports `cwdFallback: true` in that case;
  - reads go through `tokio::io::unix::AsyncFd::register` on the non-blocking master (`AsyncFd::new` is deprecated in tokio 1.54; `register` is `unsafe`, see the rules below);
  - resize (`TIOCSWINSZ`); close (below); the exit status from `Child::wait`;
  - the byte ring: whole reads dropped from the front past `--scrollback-bytes`, the TS ring's rule.
- `scan.rs` — a `vte::Perform`: CSI `?` … `h`/`l` updates only the modes in `SYNCED_MODES` (25, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 2004, the same set as `pty.ts`); OSC 0 and 2 set the title and send `title`.

**Run files** (created by the host): `<configDir>/run/` (0700), `pty-host-<port>.token` (0600, 32 random bytes in hex from `/dev/urandom`), `pty-host-<port>.pid` (one line: `<pid> <starttime>`, the start time being field 22 of `/proc/<pid>/stat`), and the socket `pty-host-<port>.sock`. The host's command line always carries `--port <n> --config-dir <abs path>`. A stale socket is unlinked only when the pid file names a process that is not alive with that start time. `ensureConfigGitignore`'s starter list gains `run/`, and `ensureGitignoreLine('run/')` adds it to an existing install's `.gitignore`, because the token is a credential.

**Session identity.** A terminal tab record gains `gen`: 8 random hex characters minted by the window that asks for the terminal (by the server for one of an older window), persisted in `tabs.json` (an older parser ignores the field) and never reused. Every session-scoped message carries `{id, gen}`, so a session is the pair, never the bare id: ids are recycled lowest-free and `tabs.json` is written on a 150 ms debounce, so the id alone cannot tell a live shell from a different tab that took its id. `gen` is also the tab's `nonce` for the notification link (D5), so it survives a reattach and changes when the id is reused. The window that asks for a terminal mints its `gen` as it makes the tab and asks with `&new=<gen>`: the server answers the terminal that has it, else makes it under the wanted id, else under the lowest free one where a tab or a closing shell has that. Nothing is refused, so nothing has to be asked for again, and a request sent twice finds what the first one made (the first design refused a taken id with `idTaken`, and each repair of the retry made a second terminal or lost one somewhere). A request sent again for a terminal that another window shows by then gets `opened` and `detached` and evicts nobody; an ordinary reconnect is resolved by its nonce, whatever id it carries. The last 1,000 gens that ended are remembered in memory and answer `exit`. The server says which terminal it is first on every attach it takes, in `opened {id, nonce}`, before it waits for the shell; the browser takes the id from there and finds a new terminal in a list by its nonce. A MISSING nonce is a window from before 2.0: it may attach to a running terminal nobody shows, and never spawns or evicts.

**Frames.** Protocol 1 is unreleased, so the layout is defined here without a legacy variant. In `[u32 BE length][u8 kind][payload]`, `length` counts kind plus payload, excluding the length field, and is 1 byte through 8 MiB inclusive. Kind 1 is UTF-8 JSON control. Kinds 2 (live data) and 3 (ring data) both carry `[u8 idLength][id][gen][bytes]`: `id` is 1–255 bytes of strict UTF-8, `gen` is exactly eight lowercase ASCII hexadecimal bytes, and the remaining bytes are opaque. Both encoders and decoders validate lengths and identity without stripping or normalising the ID. Kind 2 carries input server → host and output host → server; kind 3 carries at most 1 MiB of raw ring bytes per frame, after `welcome` or before `spawn`, respectively. No ring travels inside JSON. Both peers route session data by the complete `{id, gen}` pair, never by id alone; live data for an unrecognised pair is discarded without touching another session.

**Control messages:**
- server → host:
  - `hello {token, protocol: 1, owner, reconnect}`: `owner` is 16 lowercase hex characters minted once per server process; `reconnect` is false on that process's first accepted connection and true on every later one (Takeover, below);
  - `spawn {id, gen, shell, cwd, env, cols, rows, restoreRingBytes, restoreCommand?}`: the host accumulates kind-3 chunks by connection and `{id, gen}`. Each valid spawn request consumes that pair's pending chunks before any spawn checks, even if refused. A byte count other than `restoreRingBytes` answers `spawnFailed`. Disconnect or takeover discards all pending chunks from the old connection.
  - `resize {id, gen, cols, rows}`;
  - `close {id, gen}`: the host marks the session closing, sends SIGHUP to its process group, and sends SIGKILL itself after 3 s if it still runs. Idempotent;
  - `forget {id, gen}`: drops an exited session from the inventory;
  - `rename {id, gen, newId}`: requests a new id for a recovered session without changing its generation (Reconcile, below);
  - `shutdown`.
- host → server:
  - `welcome {protocol, scrollbackBytes, sessions: [{id, gen, pid, cols, rows, ringBytes, trimmed, modes: [[n, bool]], title, closing, exit?: {code, signal}}]}`, then for each session its ring as kind-3 chunks followed by `ringEnd {id, gen}`, then `ready`;
  - `spawned {id, gen, pid, cwdFallback}`, `spawnFailed {id, gen, error}`, `exit {id, gen, code, signal}`, `title {id, gen, title}`, `superseded`;
  - `renamed {id, gen, newId}` confirms the re-key; `renameFailed {id, gen, newId, error}` refuses it without changing either session. `id` is the old id in both replies. The host checks and reserves the destination in the same inventory operation that validates the source pair. The source must still be live and not closing, and no session (including a closing or exited one) may hold `newId`. The refusal's `error` is `source not live` or `id in use`, respectively (check the source first).
- In `exit`, `code` is the exit status or `null` when a signal ended the shell, and `signal` is the signal's name (`SIGKILL`, or `SIG<n>` for one rustix does not name) or `null`. `hostTransport` converts it to the shape node-pty's `onExit` gives today: `{exitCode: code ?? 0, signal: signal ? os.constants.signals[signal] : undefined}` (a `SIG<n>` name converts to `n`), so the browser's `exit` message is unchanged.
- An exited session stays in the inventory, with its `exit`, until the server sends `forget` after processing it. A server that crashes between the two sees it again in the next `welcome`.
- A `spawn` for an id the host already holds answers `spawnFailed {error: 'id in use'}`.
- Every message and edge case has a fixture in `pty-host-frames.json`.

**Protocol mismatch.** A `hello` with another protocol is answered `welcome {protocol: <its own>, sessions: []}` and NO ring chunks and NO `ready`; after that the host accepts only `shutdown`. `PtyHostClient` branches on `welcome.protocol` the moment it arrives: equal enters the ring and `ready` state machine; different sends `shutdown`, waits up to 5 s for the close, and reports `incompatible` to its caller, which starts a new host (its pid file then names a dead pid, so the socket may be replaced) and restores terminals from snapshots.

**Behaviour:**
- **Takeover.** A second `hello` with the right token gets the connection; the host sends `superseded` to the first one and closes it. That notice is best effort (a full socket loses it), so the host also remembers the current `owner`: a `hello` with `reconnect: true` and another `owner` is answered `superseded` and closed without displacing anyone. A host that has no owner yet (it was just started) accepts any `hello`. A server that receives `superseded` logs `palmux: pty-host taken over by another server, exiting` and exits 1 without writing `tabs.json` or a snapshot.
- **The ring the host keeps is final.** The server prepares a restore ring once (`prepareRestoreRing(ring, scrollbackBytes)`: keeps the newest bytes, at most `scrollbackBytes` with the marker included, resynced to a line boundary, where the limit is the smaller of the server's setting and the one the host reports in `welcome`, because a running host keeps the setting it was started with; `restorableRing` moved from `session-restore.ts` lines 203–216 into `pty.ts` and renamed; alt-screen switches stripped, the `── restored ──` marker appended), sends it as kind-3 chunks before `spawn`, and builds the mirror from the same bytes.
- **`trimmed`.** The host sets it once it has dropped bytes from the front, and `welcome` carries it to `PtySessionInit.trimmed`, so a rebuilt mirror's `snapshot()` still resyncs to the first line boundary.
- **Ordering.** Each session task handles its messages one at a time, and one message, `Snapshot(reply, sink)`, copies the ring and registers `sink` as the session's output subscriber in the same step, so no PTY byte falls between the copy and the subscription. The connection task writes every session's metadata and ring first, then drains its channel, so a session's live bytes always follow its own ring.
- **Replay validation.** For a matching protocol, `welcome` must advertise unique ids and non-negative integer byte counts. For each advertised pair, the client must receive exactly `ringBytes` raw bytes and one matching `ringEnd`, including for empty rings, before accepting `ready`. An unadvertised pair, excess bytes, data after `ringEnd`, a duplicate or short `ringEnd`, or an early `ready` invalidates the handshake. Close that connection, discard the unverified inventory and retry on the same host without publishing partial mirrors or treating invalid replay as protocol mismatch.
- **Rename ordering.** `renamed` goes through the same ordered outbound stream as session output and events. It comes after all frames for the source pair and before the first frame for the destination pair. The client handles it synchronously in the frame dispatch loop: re-key the same transport and streaming decoder, then dispatch the next frame, even when both arrived in one socket read. Re-keying internally does not yet publish a tab. An expected `renameFailed` changes no transport mapping.
- **Nothing is lost between `ready` and the mirrors.** The client keeps one transport per pair from the moment `welcome` lists it. Data, titles and an exit that arrive before a listener is attached are held in order and delivered when it is, including frames in the same read as `ready`; an exit during a reconcile pass applies to the staged inventory before it is published.
- **Modes and titles split across frames.** `PtySession.scanModes` and `scanTitle` keep the unfinished tail of the last chunk (at most 256 bytes, from its last ESC), so a sequence cut between two frames still updates the mirror (a seeded mirror starts with the tail of its ring); a transport that reports titles is the only source of them: `hostTransport` forwards the host's `title` events and the mirror then ignores titles it scans, because two parsers with different length limits would publish one sequence twice.
- **UTF-8 across the ring boundary.** `hostTransport` splits a received ring into its longest complete UTF-8 prefix and a trailing incomplete sequence (0–3 bytes). The mirror is seeded with the prefix only; the suffix is fed to the session's streaming `TextDecoder`, so the first live bytes complete the character and `remember()` stores it once.
- **Backpressure slows the program, and only a dead reader is cut off.** While a connection's outbound queue holds more than 4 MiB (`OUTPUT_HIGH_WATER`), a session does not start another PTY read; it reads again once the queue is under 1 MiB (`OUTPUT_LOW_WATER`). The kernel then blocks the program that prints, as it does in any terminal, so a large `cat` never costs the other terminals their connection. If the connection takes no bytes at all for 5 s (`OUTPUT_STALL_MS`) while output is paused, or the queue passes 16 MiB, the host closes the connection and keeps reading into the rings, so a stopped server never holds a shell for longer than that; the server's reconnect rebuilds its mirrors. With no connection there is no limit. Input, exits, titles, `close` and `rename` are never paused. **Rejected:** never pausing (the first build): the live check measured that `head -c 100000000 /dev/zero | base64` in one terminal filled the queue in under a second and closed every terminal's socket with 1012.
- **A write is delivered whole or not at all.** `hostTransport.write` sends one kind-2 frame per write and refuses a write over 8 MiB − 1 KiB (`INPUT_WRITE_MAX`) before the encoder can throw, logging `input refused: <n> bytes is over the limit`. The host drops whole frames too, so a program never receives the start and the end of a paste without its middle. **Accepted limit:** one paste over that size does nothing.
- **Seeds keep the ring's granularity.** Both rings drop whole chunks, so a seed (the restore ring in the host, the replayed ring in the mirror) is stored as chunks of at most 64 KiB, never as one chunk that the next byte would evict whole.
- **Input never waits in the connection reader.** One connection carries every terminal's input, so the host's connection reader never waits for a session. Input for one session does wait behind its restore command (see "The host types the restored command"). Input queued for a session that is not reading is bounded at 8 MiB, each frame charged its length plus 64 bytes; the session queue may be an unbounded channel because every entry is charged. A frame that does not fit is dropped whole and logged once per episode (`input dropped: session <id> is not reading`), so one stuck shell never delays another terminal's input, a `close` or a `rename`. Dropping is chosen over closing the connection, which would interrupt every other terminal. One live frame is recognised by its content: one that is exactly a primary DA reply (`ESC [ ? digits-and-semicolons c`, D6) is charged to a budget of its own, 4 KiB, so held input cannot crowd it out. Known limit: that holds 315 of the server's 13-byte answers, and a program that leaves more unread loses the rest.
- **An accept error never ends a shell.** A failed `accept` (file descriptors exhausted, an aborted connection) is logged once per episode and retried after 100 ms; the PTYs keep running.
- **Lifetime.** The host exits 60 s after it has no PTY, no exited session waiting for `forget` and no connection. An unacknowledged exit keeps the host alive: without it, a shell that ended while the server was down would come back from `tabs.json`. On `shutdown` or SIGTERM it closes every session as `close` does and exits once all have ended.

**Rust engineering rules** (from the `rust-best-practices`, `rust-patterns` and `rust-testing` skills):
- **Lints.** `native/Cargo.toml` is a workspace with `[workspace.lints]`: `rust.unsafe_code = "deny"`; `clippy.all`, `clippy.unwrap_used`, `clippy.expect_used`, `clippy.redundant_clone`, `clippy.large_enum_variant` and `clippy.needless_collect` as `"deny"` (tests allow unwrap and expect through `clippy.toml`). There are exactly two exceptions, each in one function with `#[expect(unsafe_code, reason = "...")]` and a `// SAFETY:` comment:
  - `pre_exec`: the closure calls only `setsid` and `ioctl_tiocsctty`, which are async-signal-safe and allocate nothing;
  - `AsyncFd::register`: its contract is that the fd stays open and the same for the `AsyncFd`'s lifetime, which holds because the `OwnedFd` is moved into it and never exposed.

  `#![forbid(unsafe_code)]` (the `migrate-to-rust` target) therefore cannot apply; this is the documented exception.
- **Errors.** `thiserror` for each module's typed error (`FrameError`: too long, truncated, bad JSON, bad id; `SpawnError`; `AuthError`); `anyhow` only in `main.rs`; no `unwrap` or `expect` outside tests; a per-session failure becomes a protocol message and never ends the process.
- **Types at the boundary.** `SessionId` (a newtype over `String`, built only through `TryFrom`, 1–255 bytes) and `Gen` (8 lowercase hex); `ServerMsg` and `HostMsg` enums with `#[serde(tag = "type", rename_all = "camelCase")]`, matched exhaustively (no `_` arm).
- **Ownership.** Each session's state is owned by its own task; the connection task talks to it through bounded `tokio::sync::mpsc` channels. No `Arc<Mutex<_>>` is held across an `.await`.
- **Docs.** Every module starts with a `//!` comment saying what it owns; `proto.rs` has a runnable doc test that encodes a frame and decodes it back.
- **Tests:** a `test-hooks` cargo feature (off in the release build) adds `--protocol-override <n>` so the TS suite can start an incompatible host; `rstest` for the fixture cases; `proptest` for the frame decoder and for `scan`; `#[tokio::test(start_paused = true)]` for timers, never `sleep`; an A/B parity test in TS (the same script through `localPtyHost()` and the binary gives byte-identical mirror snapshots); `cargo llvm-cov` at least 85 % of lines for `proto.rs` and `scan.rs` and 70 % for the crate.
- **Not done, on purpose:** PGO, SIMD layouts and `criterion` benchmarks, because the host is I/O-bound. Throughput is measured once instead (`head -c 100000000 /dev/zero | base64` inside a terminal, MB/s through the host against in-process, recorded in `verification.md`).

**One constructor on the TS side.** `PtySession`'s two-shape constructor becomes `constructor(init: PtySessionInit)`:
- `PtySessionInit = { transport: PtyTransport; cols; rows; scrollbackBytes?; ring?: Buffer; trimmed?: boolean; modes?: [number, boolean][]; title?: string; restoreCommand?: string; answerDa1?: boolean }`, `answerDa1` defaulting to false (D6).
- `spawnSession(opts)` builds `spawnTransport(shell, ['-l'], {cols, rows, cwd, env: opts.env})` and is used by the in-process fallback.
- `exportState()` drops `fd`.

**Server boot order** (`index.ts`), so a second copy can never take terminals from a working server:
1. Build the app and the registry in the `connecting` state: data-socket attaches wait (up to 5 s) for the reconcile, and input for terminals is dropped. Hold the initial control-socket inventory and inventory broadcasts until reconciliation commits; existing views may keep their last published inventory while reconnecting. Hold new control sockets at the inventory gate for up to 5 s; close them with 1013 if still not ready. An inventory-dependent mutation from a control socket already open during reconnect also closes that socket with 1013, without applying the mutation; on a data socket (it shares the same message handler) the mutation is dropped. The gate sits in two places only: the shared message handler, before any state changes, and `broadcastSessions()`, which does nothing while the registry is not `ready` and runs once when it becomes ready, so title and window-grace timers cannot publish early (a grace timer that fires while gated is re-armed).
2. `app.listen`. A port already in use ends the process here, before it has touched the host; only a process started with `PALMUX_SUCCESSOR=1` (the unsupervised successor below) retries the bind every 200 ms for 5 s first.
3. `connectPtyHost` (below), then reconcile, then leave `connecting`.

An intentional restart releases the port first (the old process exits), so the new one passes step 2.

**Accepted limit:** the port is the lock. Two servers of one config directory on different ports share `tabs.json` and `sessions/`, as in 1.4, and two bound to different addresses of the same port share one host, where the second supersedes the first. Neither is a supported setup.

**Reconcile** (at boot and after a reconnect), before dormant records are filtered (`server.ts` around line 424), before the boot snapshot sweep, and before any id is allocated. For each host session:
- `exit` present: handled as an exit of the record with that `{id, gen}` if there is one; then `forget`.
- `closing`: no record is created or kept for it; the host ends it.
- **its record is `closing` but the session is not:** the `close` was lost. It is sent again and the pair stays reserved and unpublished; it is never recovered as a tab.
- a terminal record with the same `id` and `gen`: the session becomes that record's `pty` (a mirror from its metadata and ring, `answerDa1: true`).
- No record with that `id` and `gen`: recover the same shell and generation. If no saved tab claims its current id, keep it without a `rename`. Otherwise choose the lowest free numeric id. Before processing any entry, reserve all saved tab ids and all ids in the host inventory (live, closing or exited). Add each proposed destination to that set before sending the request and keep it reserved for the whole pass. Stage the recovered record only after the matching `renamed`. Persist and publish recovered records only when the pass finishes, and accept no input to a recovered destination until then.
- On `renameFailed`, an unexpected rename reply or no matching reply after 5 s, abandon the pass and reconnect for a fresh inventory. On disconnect or takeover the host settles any in-flight rename from the old connection before taking the next inventory: it either cancels it before re-keying, or finishes it and lists the committed id. The server discards pending mappings from the old connection and uses the next validated inventory as the source of truth, including when a committed rename lost its acknowledgement. As with invalid replay, a host that answers but fails reconciliation is not dead or incompatible: leave the registry gated and retry the same host at the reconnect cadence, without falling back while it answers.
- Every reattached session's tty is captured (`ttyOf(pid)`) before the boot hint sweep, and its restore hint is kept: `hints.clear` runs only for a fresh `spawned`.

**Spawn** (`spawnInto`):
- The server builds `env` (`buildShellEnv`, with `PALMUX_TAB_ID` and the hint dir), sends the restore ring and `spawn`, and creates the mirror at once with the same ring, `answerDa1: true` and a `hostTransport` whose `pid` is 0 until `spawned`.
- **The host types the restored command.** `spawn` carries an optional `restoreCommand`, which holds no C0 or DEL character (else `spawnFailed`) and is charged to the session's input budget; the host writes it plus `\r` to the PTY once, 400 ms after the child started, and drops it on close or exit. One owner means that no server death, reconnect or failed attempt can lose it or type it twice. Input that arrives before then is held and written behind the command, in order: in front, it would become part of that line. A DA1 reply is written at once. With no `restoreCommand` nothing waits. `PtySession`'s own `restoreCommand` timer stays for `localPtyHost()` only and holds input the same way, up to 8 MiB with 64 bytes charged per write; from the first write that does not fit, the rest is refused.
- **A capture never replaces a better snapshot.** The snapshot timer and the shutdown capture skip a record whose mirror has pid 0; one whose `spawned` arrived less than 5 s ago while a snapshot for it exists (a fresh shell with none is captured at once, as today); and one whose `captureProcess` finds no cwd, because its process is gone or unreadable. Idle eviction skips pid 0.
- **The restore snapshot is kept until something newer replaces it.** A spawn no longer forgets it: the next capture overwrites it, and the shell's exit or a close forgets it. So a host that crashes before the first capture still finds the cwd and the command.
- **Accepted limits.** A close whose record cannot be written (a full disk) still closes the tab and retries the write; a server that dies before a retry succeeds shows the tab again. A terminal that never started and has no name, colour, group, snapshot or pending command is dropped at a restart, like any bare one. (A build between 2026-12-20 and 2026-12-25 wrote a reopened tab as the `next` of a closing record; no release did, and nothing reads it.) In-process, a shell that is a script whose interpreter is missing reads as a shell that ended, as in 1.4.
- **An unreadable file is not an empty one.** A tabs, groups or snapshot file that exists but cannot be read (any error but `ENOENT`) never leads to a sweep, a write or a `forget`: for the two stores the registry stays gated and retries every second; a 1.4 terminal whose snapshot cannot be read or tagged is not started (`the tab could not be saved`).
- **A snapshot names its generation.** `SessionSnapshot` gains `gen`. A snapshot whose `gen` differs from the record's is ignored and deleted. For a record that `tabs.json` holds without a `gen` (written by 1.4): an untagged snapshot gets a new `gen` written first, then the record gets the same one; a record with no `gen` whose snapshot already has one adopts it, which is how an interrupted migration resumes. An untagged snapshot beside a record that has a `gen` is deleted.
- On `spawnFailed` the record stays as a dormant terminal (its `pty` cleared, its snapshot and ring kept), and the pane shows "Could not start the shell: <error>" with Reconnect, which tries again. The browser learns of it from a new server→client message on the data socket, `spawnFailed {error}`; like `exit` it stops the automatic reconnect, so a shell that cannot start is not retried in a loop.
- **The local fallback fails the same way.** node-pty reports a missing shell or cwd only as an exit with status 1, which would close the tab, so `localPtyHost()` checks first that the shell resolves to an executable and falls back from a missing cwd as the host does; a missing shell is `spawnFailed`.
- **An explicit command belongs to the terminal.** Only the attach that creates the terminal can carry a tmux target; on any other `&tmux=` is ignored. The server keeps the command on the record and in `tabs.json` until a shell has run, so Reconnect after `spawnFailed` or a lost connection still types it and a later attach never does. A snapshot of the same terminal wins over it. The browser forgets the target at `opened`. `tabs.json` is written at once when a terminal is made with a command and when the command goes, and a terminal with one is kept at a restart whatever else it has. Known limit: with the PTYs in-process a server that dies in the 400 ms before the command is typed loses it, and one whose disk refuses `tabs.json` as the shell starts and that dies before a write succeeds types it again.
- **A terminal closed while its shell starts.** The attach that waited gets `exit` and its socket closes, with no `ready`, list or `spawnFailed`.
- **The grid sent while an attach waits is kept.** The data socket's message listener is installed before the readiness and release waits; it remembers the last valid `resize` and applies it once the socket owns the mirror.
- `wireSession`'s tty capture and the hint clear run in `hostTransport.onPid` for a fresh spawn.

**Closing a tab.** `killTab` sends `close {id, gen}`; the escalation to SIGKILL is the host's. The in-process fallback keeps today's JS escalation (`server.ts` around line 673). The client's `kill {id, nonce?}` names the terminal it showed when the owner asked. A terminal closes only by a kill with its live nonce: a missing or another one closes nothing and answers with the list, so a window from before 2.0 closes no terminal. A tab that is no terminal has no nonce and closes by id. A close confirmed while the control connection is down is not sent: a message says so and the tab stays. One confirmed while its terminal is being made goes out once the server has named it.
- **A closing tab stays on disk until its shell is gone.** With the host, `killTab` marks the record `closing` instead of deleting it: it leaves every list, broadcast and group at once, and is persisted in `tabs.json` as `{id, kind: 'terminal', gen, closing: true}`. The id stays reserved until the old shell exits, and a new terminal gets another. With the host, the record is on disk before the close leaves the list. The record goes when the pair's `exit` arrives, when its `spawnFailed` arrives (a close sent before the shell existed), or when an inventory no longer lists the pair. A reconcile that finds a `closing` record whose session is alive and not closing sends `close` again, so neither a lost connection nor a server death brings back a tab the owner closed. A dormant record (no shell, no spawn in flight) is only removed.
- **A closing id is reserved.** Every server-side allocator skips the ids of closing records and of exited pairs whose removal is not on disk yet. A browser may ask for one of them, and its new terminal then gets another id. `localPtyHost()` reserves nothing, as today.
- **Host exits do not depend on a mirror.** The registry subscribes once per client to `onSessionExit({id, gen}, …)`, which removes the record, clears its snapshot and tty hint, flushes, forgets and releases, whether or not a mirror still exists. It acts only on the record with that `gen`, so a late exit never erases the state of the terminal that took the id. `PtySession.dispose()` (new) detaches a mirror the registry drops without an exit.
- **The removal is on disk before `forget`.** While the registry is not `ready` both stores are held (`hold()` / `resume()`): a debounced save waits, and only `flush()` or the process exit writes. The tabs and groups stores gain `flush(): boolean` (writes the pending list now, true when it landed; groups first, because a tab may name a group), and `forget` is sent only on true. A failed write keeps its data pending (today `fileStore` drops it before writing); the registry retries the flush and the `forget` every 2 s while connected, and the host lists the exit again in the next `welcome` if the server dies first.
- **A superseded server writes nothing.** Both stores gain `discard()`, which cancels the pending timer and turns their `process.on('exit')` flush into a no-op. `onSuperseded` calls it on both before `process.exit(1)`; `beginShutdown` and the shutdown capture do not run on that path.
- **A clean shutdown leaves the shells alone.** On SIGTERM, SIGINT and SIGHUP the server writes its snapshots as today, then closes the host connection without sending any `close`. Only `localPtyHost()` ends its shells with the server. The graceful end and the 3 s deadline go through one finalizer that runs once: release the git locks, flush the stores, start the successor if this is an unsupervised update (Restart path), exit.

**Connection lost while the server runs** (`onClose`, not after `superseded`):
1. `hostTransport` emits `onExit` only for an `exit` message, so the `onExit` path in `server.ts` (around lines 546–556) is not reached and every record and snapshot is kept.
2. The registry enters `reconnecting` (the same gate as `connecting`), and the snapshot timer, the hint sweep and idle eviction skip every host terminal until the reconcile has run. A capture is never written over a saved snapshot while the registry is not `ready`.
3. It reconnects to the SAME socket and token (retry every 200 ms for 3 s). A host that closed the connection on backpressure is still alive and answers.
4. Reconcile. Mirrors are rebuilt from the new rings; records whose `{id, gen}` the host no longer lists have their `pty` cleared for a cold restore on the next attach. The data sockets of every host terminal are closed with 1012 so the clients reattach.
5. If the socket does not answer, the pid file decides. **A recorded host that is still alive with its start time is never replaced:** the registry stays `reconnecting`, logs `palmux: pty-host <pid> is not answering` once and keeps retrying every second, because starting other shells beside live ones would duplicate every terminal. `connectPtyHost` applies the same rule at boot. Only when the recorded process is gone is the host dead: a new host is started (same rules as at boot), every terminal record is cleared for cold restore, and the data sockets are closed with 1012.
6. If starting fails, the registry switches to `localPtyHost()` and logs it.

**Finding and starting the binary.**
- `PALMUX_PTY_HOST=off` forces in-process PTYs, except while a live host of this config directory and port still holds shells: that host is used, and the server logs `palmux: PALMUX_PTY_HOST=off ignored, pty-host <pid> still holds <n> shells (scripts/stop.sh --all ends them)`. Starting local copies beside them would duplicate every terminal. A host that holds only unacknowledged exits is used just long enough to reconcile and `forget` them (`connectPtyHost` answers `{exited: client}`); the server then detaches and runs in-process.
- A run file that exists but cannot be read counts as a live host with an unknown pid (0): it is reported as not answering, never replaced.
- A set `PALMUX_PTY_HOST_BIN` is authoritative for the binary lookup: if it names no file, no host is started (a live host is still used, below).
- Otherwise `hostBinary()` returns the first existing file of `join(bundleDir(), 'palmux-pty-host')` (when running from a bundle; `bundleDir()` is the existing helper in `index.ts`), `<repo>/native/target/x86_64-unknown-linux-musl/release/palmux-pty-host`, `<repo>/native/target/release/palmux-pty-host`, where `<repo>` is `resolve(import.meta.dirname, '../../..')` from `packages/server/src/pty-host-client.ts`.
- **A live host always wins.** `connectPtyHost` first tries the existing socket with its token file. It looks up the binary and starts a new host only when none answers, and falls back to in-process only when none answers AND no binary is found, or the start or its 5 s connect retry fails.
- **One name, one path.** The config directory is resolved with `realpathSync` before it is used for the socket, the pid file or `--config-dir`, and the host is started with `argv0: 'palmux-pty-host'` whatever the file is called, because `palmux-env.sh` identifies it by those two.
- The server starts it with `spawn(bin, ['--port', port, '--config-dir', dir, '--scrollback-bytes', n], { detached: true, stdio: ['ignore', log, log] })` and `unref()`, logging to `<configDir>/pty-host.log`.

**No binary means in-process PTYs, said loudly.** `localPtyHost()` (`pty-host-local.ts`) implements the same `PtyHostClient` interface in-process over `spawnSession` and node-pty, so shells end with the server, as in 1.4. It is the default in `createSessionRegistry(cfg)`, so every existing test is unchanged. At runtime it is used only in the fallback cases above; the server then logs `palmux: pty-host binary not found, PTYs run in-process (shells end with the server)` and `palmux status` prints `pty-host  in-process`. node-pty stays a dependency for this path. `pty-host-client.test.ts` runs the same cases against both implementations.

**Restart path.**
- SIGUSR1 handoff and `handoff.ts` are deleted, and `adoptTransport` with them.
- Every staged self-update ends through ONE callback, `onStaged`, for the boot check and for scheduled checks alike (today `self-update.ts` around line 215 drops a scheduled check's outcome). It broadcasts `updating` and then runs the same shutdown path as SIGTERM (final snapshots, store flush, shells left to the host), so a fallback-mode server saves its terminals too. `Restart=always` in the unit and the loop in `run.sh` (which exports `PALMUX_SUPERVISED=1`) start the new server. When neither `INVOCATION_ID` nor `PALMUX_SUPERVISED` is set, the server starts a detached successor as the LAST step of that path (the finalizer above), after its stores are flushed and its listener is closed, so the successor never reads an inventory older than the final one (`spawn(process.execPath, process.argv.slice(1), {detached: true, stdio: 'inherit', env: {...process.env, PALMUX_SUCCESSOR: '1'}})`), which waits for the port in its bind retry, then exits.
- **Staging stays on the destination's filesystem.** `self-update-runtime.ts` `stage()` makes its work directory with `mkdtemp(join(parent, '.palmux-update-'))` instead of the OS temp directory, because renaming across filesystems fails with EXDEV after the live bundle has already moved to `.prev`. A failure at any step after that move renames `.prev` back before it throws, and the work directory is removed on every outcome. The rollback after a failed health check renames the rejected bundle aside whole (`.palmux-update-XXXXXX.rejected`), puts `.prev` back and only then deletes the rejected copy, so a kill in the middle never leaves a partial `bin/`. A process killed between the two renames leaves only `.prev`: `scripts/run.sh` renames it back when `bin/` is missing and `bin.prev/` exists, before it picks a runtime and before every relaunch.
- The bundled server reads its version from a build-time constant (`__PALMUX_VERSION__`, defined by `scripts/bundle.mjs`), because `version.ts` reads `../package.json`, which an unpacked release does not have; a staged update's `--version` health check otherwise reads `0.0.0`.
- Under systemd, `KillMode=process` already leaves a detached child running across `systemctl restart` (measured with tmux).

**Alternatives considered:**
- A Node host running `PtySession` itself: no second toolchain, but every `pty.ts` or node-pty change would need a host restart (which costs shells), and about 70 MB per host.
- Orca's split of a Rust fd owner plus a Node daemon with a headless xterm per PTY: two long-lived processes, and a second terminal emulator palmux does not need.
- Keeping the fd handoff beside the host: two survival paths, and handoff still cannot run under systemd.
- The ring only in the host, with an async `snapshot()` RPC: it ripples async into every attach path in `server.ts` (2,692 lines).

### D2. Terminals find themselves through tmux, then `PALMUX_TAB_ID`

`buildShellEnv` exports `PALMUX_TAB_ID=<id>` and `PALMUX_TAB_GEN=<gen>`. A shell recovered under another id (D1 Reconcile) keeps the old number in its environment, so wherever the CLI sends `tab` it also sends `gen`, and the server resolves the terminal by `gen` first; `tab` alone is used only when no `gen` was sent, and a `gen` no terminal holds is 409. The CLI's `callerTerminal(env)` returns, in order: `{tty}` from tmux (`client_tty`) when `$TMUX` is set; `{tty}` from the first of fds 0–2 that is a tty; `{tab}` from `PALMUX_TAB_ID` only when no standard stream is a tty (a hook or an MCP server, whose streams are pipes). `/cli` accepts `tab` wherever it accepts `tty`, and refuses a `tab` that is not a live terminal (409). A real tty always wins over the variable, because a program started from one terminal can inherit another terminal's id (a shell spawned by a tool, a `tmux` started inside a palmux shell); inside tmux the variable is the tmux server's stale copy. This order is the MODIFIED requirement in `specs/palmux-cli/spec.md`. The agent hook and `notify` use `callerPlace` (D3), not this.

`open`, `git`, `web` and `download` keep using `client_tty` inside tmux. Run from a tmux session no client shows, they reach another session's client: this is a pre-existing limit, out of scope here. The agent hook and `notify` do not use it (D3).

**Request shapes** added to the `/cli` union in `cli-api.ts`:
- `{cmd: 'agent-hook', place: Place, claudePid: number | null, claudeStart: number | null, payload: object}` (both non-negative integers, or both null)
- `{cmd: 'notify', place: Place, state, message?}`

`Place` is `{tmux: {socket, sessionId, pane}} | {tab, gen?} | {tty}`. Validation: `socket` is an absolute path, `sessionId` matches `/^\$\d+$/`, `pane` matches `/^%\d+$/`, and `tab`/`tty` follow the existing rules.

**Rejected:** a per-pane token file (state to clean up), and the tty alone (it fails for hooks and MCP).

### D3. Agent sessions are keyed by where they run, not by a tab

`palmux agent-hook` reads the hook JSON on stdin (`hook_event_name`, `session_id`, `transcript_path`, `cwd`, `message`, `notification_type`) and posts `{cmd: 'agent-hook', place, claudePid, claudeStart, payload}` with one 1.5 s deadline over the whole command: the tmux lookup (an asynchronous `execFile`, killed at the deadline) and the POST share it. It always exits 0. `claudePid` is found by walking `/proc/<pid>/stat` parents from the hook's own pid to the first process whose `/proc/<pid>/comm` is `claude` (null when none within 8 levels), and is sent with `claudeStart`, its start time (field 22 of `/proc/<pid>/stat`), so a recycled pid is never taken for it. `palmux notify` sends the same `place`.

- **Place.** Inside tmux it is `{tmux: {socket, sessionId, pane}}`: the socket is the path part of `$TMUX`, `pane` is `$TMUX_PANE`, and `sessionId` comes from `tmux display -p -t "$TMUX_PANE" '#{session_id}'`. Otherwise it is `{tab}` from `PALMUX_TAB_ID`, else `{tty}` from fds 0–2. `client_tty` is never used for this (see Context). `placeKey` is `tmux:<socket>:<pane>`, `tab:<id>` or `tty:<tty>`.
- **The tmux binary** is resolved through the existing resolver in `server/src/tmux.ts` (production runs under systemd's PATH), for every tmux command this change adds.
- **Registry.** `agent-sessions.ts` keeps `AgentSession = {reg, key, place, sessionId, claudePid, claudeStart, transcriptPath, cwd, firstPrompt, attn, lastEventAt}` in memory, `key` = `placeKey`, `reg` = 16 random hex minted whenever an entry is created or replaced. `reg` is the session's handle in every chat request (D4), so two panes that resumed the same transcript are two targets.
  - A validated hook event for a `key` with no entry creates it (an event arriving after a server restart, with no SessionStart since, recreates it).
  - An event for an existing entry: same `claudePid` and `claudeStart` updates it. A `/clear` or `/resume` inside one Claude changes `sessionId` in place, and only a SessionStart or a UserPromptSubmit may do that: any other event naming a different `session_id` is a late one of the previous conversation and is ignored; a different process that is alive and a descendant of the place's pane replaces the entry (a new Claude in the same pane, new `reg`); a different process that is gone is stale and ignored, so a delayed event of an old Claude never replaces its successor.
  - SessionStart sets the attention state `none`. UserPromptSubmit sets `firstPrompt` once per `sessionId`.
  - SessionEnd removes the entry only when its `session_id` equals the entry's.
  - A transcript path that does not exist yet is kept and retried on each read (Claude creates the file after SessionStart).
- **Place attention is separate from agent sessions.** `attention.ts` holds `placeAttn: Map<placeKey, Attn>` for `notify` and the output signals, so `palmux notify` from a plain tmux shell (no Claude) works; an agent session's own state lives in its entry.
- **Eviction** of agent sessions and place attention:
  - on a matching SessionEnd;
  - when `/proc/<claudePid>` is gone or has another start time (checked every 2 s for EVERY entry, tmux or not, by the liveness poll in `agent-sessions.ts`, which runs while any entry exists), or the tmux poll no longer lists the pane;
  - for the whole socket when tmux answers `no server running` or `error connecting`;
  - for a `tab:`/`tty:` key when that terminal's record is removed.

  The tmux poll stops when no tmux entry remains; the liveness poll stops when no entry remains.
- **Every tmux command for an agent session carries `-S <socket>`**. Pane ids are unique only within one tmux server.
- **The tmux poll** (`tmux-clients.ts`, every 2 s while any tmux entry exists, and on each hook event) runs, per socket:
  - `list-clients -F '#{client_tty} #{session_id}'`, with `/dev/pts/N` normalised to the registry's `pts/N`;
  - `list-panes -a -F '#{session_id} #{session_name} #{window_id} #{window_active} #{pane_id} #{pane_active} #{pane_pid}'`.

  From these it builds which terminal shows which session (`registry.terminalOnTty`), each pane's session and name (for ntfy titles, attached or not), and which pane is current: the active pane of the active window of the session. A terminal's agent sessions are those keyed to its tab or tty plus those in panes of the tmux session its tty shows now.
- **Transcript path.** Every read (registered, fallback, or a path created after SessionStart) opens it with the existing `openRegular` helper (`file-raw.ts`: one nonblocking open, `fstat` of that handle, refused unless a regular file), then reads `readlink('/proc/self/fd/<fd>')` of the same handle and requires it to end in `.jsonl` and lie under `realpath(${CLAUDE_CONFIG_DIR:-~/.claude}/projects)`. Identity (`dev:ino`), size and bytes all come from that handle. Anything else: the session has no transcript, and the chat says so.

**Fallback with no hooks** (read-only): find `claude` by `/proc/<pid>/comm`:
- outside tmux: the terminal's foreground process group leader (`foregroundPid`, existing);
- inside tmux: descendants of each `pane_pid` of the shown session.

Its transcript is the newest `.jsonl` in `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<encode(/proc/<pid>/cwd)>/`. When two `claude` processes share that directory the match is ambiguous and the chat shows none. A fallback session never sends: the composer reads "Install the hooks to send from here (`palmux hooks install`)". The tmux socket for the fallback comes from the terminal's foreground tmux client argv: `-S <path>`, else `-L <name>` → `${TMUX_TMPDIR:-/tmp}/tmux-<uid>/<name>`, else `.../default`.

The transcript path is only ever taken from the registry or this fallback, never from a request.

**Rejected:**
- the cwd guess alone: two sessions in one cwd are ambiguous;
- scraping the terminal: lossy, and the owner asked for a real chat.

### D4. The chat reads the transcript by byte offset and sends through tmux

**Routes** (`agent-routes.ts`, `registerAgentRoutes(app, {registry, agentSessions})`, called in `server.ts` beside `registerCliRoutes`):
- **Write protection.** Every route is cookie-gated. `POST` routes also require `content-type: application/json` and an `Origin` that passes `wsOriginAllowed` (`net-rules.ts`), the check the `/ws` upgrade already uses: the request's own origin, or one listed in `allowedOrigins`, which is how the documented reverse-proxy setup (README, "Behind a reverse proxy") already admits its public origin. Else 403: the cookie alone does not stop a same-site sibling page. No forwarded header is trusted.
- `GET /agent/sessions?tab=&nonce=` (`nonce` is optional; 409 `another terminal` when the tab is not that terminal any more) answers `{sessions: [{reg, id, pane, title, active, cwd, state, message, canSend}]}`. `reg` is the handle the other routes take; `id` is Claude's `sessionId`. `title` is `firstPrompt` cut to 60 characters, else `Session <first 8 of id>`. `active` is true for the current pane (D3), and with no pane. `canSend` is false for a fallback session.
- `GET /agent/transcript?tab=&reg=&session=<conversation id>&cursor=<cursor>&file=<fileId>` (409 `conversation changed`, reading nothing, when that registration holds another conversation by now) answers `{records, cursor, size, fileId, reset, more}`; `more` is true only when another request made now would advance the cursor (complete lines or an unfinished scan remain below `size`), and false when what is left is a line still being written. A cursor is `<next>` or `<next>:<scan>`, opaque to the client:
  - `fileId` is `<dev>:<ino>` of the transcript. `reset: true` (and reading from 0) when the request's `fileId` differs or `from > size`; the client then clears its rows and pending tool results.
  - One request reads at most 2 MB in all. Complete lines from `next` are parsed. An incomplete last line ends the page: the cursor stays at the start of that line.
  - A line with no newline within 2 MB is OVERSIZED: the reader looks for its newline from `scan` (or from `next`), within the same 2 MB budget. Found: it emits `{kind: 'skipped', bytes}` and the cursor moves after it. Not found: the cursor becomes `<next>:<where the scan stopped>`, so the next request continues the scan instead of re-reading the record.
  - **Reaching the live tail.** A chat opened on a long transcript requests the next page at once while `more` is true (catch-up), and otherwise polls every 1 s, so a new reply shows within 2 s of the catch-up ending. History pages are rendered as they arrive.
- `POST /agent/send {tab, reg, text}` and `POST /agent/keys {tab, reg, key: '1'|'2'|'3'|'Escape'}` answer 204. Both also carry `id`, the conversation the owner is looking at, and optionally `nonce`, the terminal: 409 `another terminal` at every step once the tab is not that one. The entry is looked up by `reg` inside the named terminal at execution time, before every step; a `reg` that was replaced is 404, and an `id` that is no longer the entry's `sessionId` is 409 `{error: 'conversation changed'}`, so a key or a message meant for one conversation never reaches the next one.
- Errors: 404 `{error: 'unknown session'}`; 409 `{error: 'another terminal'}` (above); 409 `{error: 'session gone'}` when the pane, the terminal or the Claude process is gone; 409 `{error: 'read only'}` for a fallback session. The composer keeps its text on any non-2xx.

**Record shape.** `ChatRecord` is one of:
- `{kind: 'user', uuid, text}`
- `{kind: 'assistant', uuid, text}`
- `{kind: 'tool', uuid, toolUseId, name, summary, input}`
- `{kind: 'toolResult', toolUseId, text, isError}`
- `{kind: 'skipped', bytes}`

The client attaches a `toolResult` to its tool row by `toolUseId`, across pages.

**Record mapping.** `chat-records.ts` in shared:
- a user string, or a text block: `user`;
- a `tool_result`: `toolResult` carrying `tool_use_id`;
- an assistant text block: `assistant`;
- `tool_use`: `tool {name, summary, input}`, the summary being `file_path`, else `command`, else `pattern`, else `url`, else the first string field, cut to 120 characters;
- `thinking`, `isSidechain: true` and unknown types are skipped;
- text the owner did not write is skipped too: records with `isMeta` or `isCompactSummary`, and a user text that is only a harness wrapper (`<command-name>`, `<local-command-stdout>`, `<system-reminder>`, `<task-notification>` and the like). In this project's transcripts most `user` text blocks are of these kinds;
- a message sent while Claude works is stored only as an `attachment` of type `queued_command` with `commandMode: 'prompt'`: its `prompt` is a `user` row, or a mid-turn send would never appear in the chat;
- one line can give several rows, so a row's key is its `uuid` plus its index in the line.

**Polling.** Every 1 s while visible, stopped while hidden, like `useFileWatch`.

**Send.** One promise chain per pane serialises the steps of a send.
1. **Verify the target owns the terminal's input:** the pane exists (`display -p -t <pane> '#{pane_pid} #{pane_tty}'`); `/proc/<claudePid>` exists with start time `claudeStart`; and the foreground process group of the pane's tty (field 8, `tpgid`, of `/proc/<pane_pid>/stat`, the read `session-restore.ts` already does) equals Claude's process group (field 5 of `/proc/<claudePid>/stat`). A suspended or backgrounded Claude, or a shell in the foreground, fails it. Otherwise 409 `session gone`. Uncertain (a read fails) fails closed. The same `display` also reads `#{pane_in_mode}`, `#{pane_input_off}` and `#{synchronize-panes}`: in copy mode keys go to the mode's key table, and a synchronised pane repeats them into its neighbours, so any of the three set answers 409 `{error: 'pane is in copy mode'}` or `{error: 'pane input is synchronized'}` (`'pane input is off'`) and the text stays in the composer.
2. `tmux -S <socket> load-buffer -b <buffer> -` (text on stdin), with `<buffer>` = `palmux-chat-<16 random hex>`, unique per send.
3. Verify again (step 1), then `tmux -S <socket> paste-buffer -p -d -b <buffer> -t <pane>`. On any failure after step 2, `delete-buffer -b <buffer>` runs.
4. After 150 ms, verify again; if it fails, answer 409 and send no Enter.
5. `tmux -S <socket> send-keys -t <pane> Enter`.

Each key of `/agent/keys` is preceded by the same verification. **Residual race, accepted:** a check and the write after it are two operations, so a foreground change in between (the owner presses Ctrl+Z in that instant) can still deliver one write to the shell. The window is one `execFile` of tmux, a few milliseconds.

Keys are the verification, then `send-keys -t <pane> <key>`. Without a pane (a terminal running Claude directly): the same verification against the terminal's own tty (its shell's `tpgid`), then `ESC[200~ text ESC[201~` written to the PTY, verify again, then `\r` after 150 ms; keys are written as bytes after a verification each.

**Client.**
- Drafts live in `agent/chat-drafts.ts`, a module-level store keyed by the session's `reg` and conversation `id` (not in `ChatView`), so toggling the chat view off and on, or switching tabs, keeps the text. Send, Stop and the answer keys need the nonce the pane got in `opened`; the draft can be edited without it and stays when the tab is another terminal.
- While a terminal pane shows the chat view, keyboard focus belongs to the composer: `TerminalPane` does not take a `tab-focus` request or focus its xterm while `chatOn` is true for that pane, and `ChatView` takes the request instead. The xterm stays mounted and attached, so output and terminal reports continue.

**Interface.** `AgentReader { find(tab): AgentSession[]; read(session, from, fileId): Page }` has one implementation, `claudeReader`.

**Rejected:**
- Orca's "wait until the input line shows the paste" check: it needs screen parsing of Claude's TUI; a fixed 150 ms delay is what Orca falls back to.
- The Agent SDK or stream-json: it would run a second Claude, not mirror the owner's.
- A WebSocket push: polling at 1 s meets the 2 s promise with no new socket state.

### D5. Attention lives on the server and rides `sessions`

`attention.ts` holds `placeAttn` (D3) and the terminal-level output-signal states. `Attn = {state, message?, since, acked: boolean}`.
- **Shown state.** `shownAttention(tabId)` is the most urgent unacknowledged `Attn` among the terminal's own, the place attention of its tab/tty, and its agent sessions' (D3). Order: waiting > done > bell > working > none.
- `TabMeta` gains `attention?: {state, message?}` and `nonce?: string`. `nonce` is the terminal record's `gen` (D1): persisted, kept across a server restart that reattaches the shell, new when the id is reused. `parseTabMeta` (`shared/protocol.ts`, around line 564) keeps both after validating them; `attention` is not persisted.
- A change of any state, or of the tmux client map, triggers one `sessions` broadcast.
- When a terminal's record is removed, its terminal-level attention, the place attention of its `tab:`/`tty:` key and its ntfy cooldowns are deleted.

Sources:
1. `agent-hook` events:
   - `PermissionRequest` → `waiting`, message `Permission: <tool_name>` (this hook fires when Claude asks; the Notification hook fires only after about 6 s idle);
   - `Notification` with `notification_type` `permission_prompt` or `idle_prompt` → `waiting` with `message` (a repeat of the same state is no change, so the later notification publishes nothing new);
   - `UserPromptSubmit` → `working`; `Stop` → `done`;
   - a chat send or key → `working`.
2. `palmux notify` → the named state, on its place.
3. `output-signals.ts`, a byte state machine on the server's output path, sets the terminal's own state: `bell` for BEL in the ground state; `done` for OSC 9 (not `9;4;`) and OSC 777 `notify;title;body`. It is reset with the parser on CAN, SUB and ESC.

**Viewing and interaction.**
- Control message `viewing {tabs: {id, nonce?}[], visible: boolean}`, whose nonce is the one the pane's own socket got in `opened` (the server ignores an entry whose nonce is not the live terminal's): sent by App on every change of the shown tabs (one per pane), on `visibilitychange`, `focus` and `blur`, AND on every control-socket open after the first layout reconcile, because a socket that reconnected has no state on the server. `visible` is `document.visibilityState === 'visible' && document.hasFocus()`. The server keeps it per control socket and drops it when the socket closes. `watched(id)` is true when any socket with `visible` lists `id`.
- Control message `interact {id, nonce?}`: sent by App on a keydown or pointerdown the user makes in a pane showing `id` (never for terminal-generated reports, which travel on the data socket), at most once a second per id.
- **Acknowledging** sets `acked` on every `Attn` the terminal displays: when a socket newly watches it, when a new state arrives while it is watched, and on `interact`. A new state resets `acked` to false unless the tab is watched. Looking never clears the state itself, so the chat bar still shows a `waiting` the owner has seen.

**ntfy.** `notify-ntfy.ts` handles `waiting` and `done`.
- A source's entry into `waiting` or `done` publishes when no watched terminal displays it and that source has not published in the last 30 s. The body is JSON (UTF-8 safe): `POST <url>/` with `{topic, title: <the displaying terminal's title, else 'tmux ' + session name>, message: <message or state>, tags: ['palmux'], click?: '<publicUrl>/?focus=<id>&n=<nonce>'}` (click only when a terminal displays it) and `Authorization: Bearer <token>` when set. Timeout 5 s. A failure is logged at most once a minute.
- Config: `notify: {ntfy?: {url, topic, token?}}` and `publicUrl?: string`, parsed in `app-config.ts`, env `PALMUX_NTFY_URL`, `PALMUX_NTFY_TOPIC`, `PALMUX_NTFY_TOKEN`, `PALMUX_PUBLIC_URL`. `notify.ntfy` is merged per field across defaults, file, env and CLI, as `dictation` is (`resolveAppConfig` around line 398), so a token from the env keeps the file's url and topic. `notify` joins `STRUCTURED_KEYS` in `config-file.ts` and `publicUrl` is a known key, so a Settings save keeps both. The token belongs in the ignored `env` file, never in a synced `config.json`.

**`?focus=<id>&n=<nonce>`** is a new `BootIntent` `{kind: 'focus', id, nonce}`, consumed once on the first `sessions` broadcast:
- the tab exists with that nonce and is visible to this window: it is selected;
- another window holds it (`heldElsewhere`): toast "That terminal is open in another window", boot as `/`;
- no tab has that id and nonce: toast "That terminal has closed", boot as `/`, but never on the tab that has the id now (another tab, or the New-tab page).

**Rejected:**
- OSC 7501: tmux does not forward it, and hooks give the same states.
- Web Push: a service-worker pipeline, VAPID keys and per-device subscriptions, for one user who already runs ntfy (a follow-up).
- Persisting attention: a restart makes it stale.
- Acknowledging on any input frame: a background window's automatic cursor-position report (`CSI 6 n` reply) would acknowledge a mark nobody saw.

### D6. Terminal images: vendor the image addon with Orca's patch, answer DA1 on the server

- **Lockstep bump.** Bump `@xterm/xterm` and every addon to the betas in Context, pinned exactly in `packages/client/package.json` and the root `resolutions`.
- **Vendored addon.** Copy `src/` of `@xterm/addon-image@0.10.0-beta.335` into `packages/client/src/terminal/vendor/addon-image/` and apply Orca's patch from the pinned commit.
  - Orca's repository is https://github.com/stablyai/orca. The raw patch is https://raw.githubusercontent.com/stablyai/orca/9874d9b64518f097a55284d7c1ef6326aeaba4a0/config/patches/xterm-src/@xterm__addon-image@0.10.0-beta.335.src.patch.
  - It is applied whole. Its file transmission (`_handleFile`) runs only when the `readKittyFile` option is given, and palmux never gives it, so `t=f` answers `ENOTSUP:file transmission unavailable`. `t=t` and `t=s` keep upstream's refusal.
  - Each file starts with `// @ts-nocheck` and both MIT notices (xterm.js, Orca). The directory is added to `.oxlintrc.json` `ignorePatterns`.
  - Add `sixel` 0.16.0 and `xterm-wasm-parts` 0.4.1 as client dependencies.
  - The vendored source imports values from xterm's own source (`common/Lifecycle`, `common/Event`, `common/buffer/Constants`, `common/buffer/CellData`). `@xterm/xterm@6.1.0-beta.340` ships `src/` (113 files), so Vite and Vitest get two aliases: `^common/` → `node_modules/@xterm/xterm/src/common/` and `^browser/` → `node_modules/@xterm/xterm/src/browser/`.
  - **Type-only imports.** The repo's `tsconfig.base.json` sets `verbatimModuleSyntax: true`, and esbuild (Vite's transform) then keeps an import whose names are only types, which fails at runtime when the module has no such export. The pinned addon and xterm's `src/` import interfaces as ordinary named imports. So `vite.config.ts` gains one small plugin, `vendorTs()` (`enforce: 'pre'`), that transforms every id under `src/terminal/vendor/addon-image/` or `node_modules/@xterm/xterm/src/` with `esbuild.transform(code, {loader: 'ts', format: 'esm', target: 'es2022', tsconfigRaw: {compilerOptions: {verbatimModuleSyntax: false, useDefineForClassFields: true}}})`, which drops type-only imports; Vite's own transform then sees plain JavaScript. Vitest shares the config. The proof is behavioural: the production build loads the addon and answers a Kitty query (task 3.2), not a type check.
  - `useTerminal` imports `ImageAddon` from the vendor path, with `kittySupport: true` and `showPlaceholder: false`. Every other executable import of `@xterm/addon-image` (the existing DA1 test included) moves to the vendor path.
  - Options are passed as `Partial<IImageAddonOptions>` (in the pinned source every field of `IImageAddonOptions` is required). The option names are `storageLimit` (MB), `pixelLimit`, `kittySupport` and `kittySizeLimit` (bytes); there is no `kittyStorageLimit`.
  - **Memory budget.** In the patched addon three holders are each bounded by `storageLimit` MB and can be full at once: pending Kitty decoder capacity (`KittyGraphicsHandler`), retained encoded Kitty images (`KittyImageStorage`, `getLimit()`), and decoded pixels (`ImageStorage`). `image-support.ts` sets `storageLimit` to 10 on mobile, so the three together stay within 30 MB, under the existing 32 MB mobile promise; the desktop keeps the addon default. Two more mobile limits follow from it. `kittySizeLimit` is 6,000,000 bytes: the decoder reserves `ceil(limit × 4/3)` plus 131,072 bytes before the first chunk and refuses to start above `storageLimit`, so the present 8,000,000 would refuse every Kitty image, however small. `pixelLimit` is 2,400,000 pixels (9.6 MB): the decoded store evicts and then inserts, so one image over the limit would exceed it; a phone therefore no longer draws a SIXEL image between 2.4 and 4.2 megapixels. The budget is per addon, and the mobile layer mounts one terminal pane, so it is also the phone's budget; desktop panes each have their own, as today.
- **DA1 is answered by the server only.** The browser never answers a primary device-attributes query: `useTerminal` registers `parser.registerCsiHandler({final: 'c'}, params => params.length === 0 || (params.length === 1 && params[0] === 0))` after the image addon is loaded (xterm calls the newest handler first, and a `true` stops the rest, including the addon's and xterm's own reply), and registers it whether or not the addon is loaded. The server's mirror (`answerDa1: true`) answers every `CSI c` / `CSI 0 c` in the PTY's output through its transport, attached or not, with `CSI ? 62 ; 4 ; 9 ; 22 c`, keeping a 3-byte tail across chunks. **Mixed versions.** The server's `ready` carries `answersDa1: true`, and the browser swallows a query only after it has seen the flag, so a new window on a rolled-back server still answers. A v2 server drops an input frame that is exactly a primary DA reply (`ESC [ ? digits-and-semicolons c`), so a 1.4 window that has not reloaded yet cannot add a second answer. Each query therefore has exactly one owner and one reply, written to the PTY that asked, whatever the browser is doing (a tab switch, a replay, a panel holding the keyboard, no window at all).
  - With `inlineImages` off, the answer still advertises SIXEL. tmux then passes images through and the browser, with no addon loaded, draws nothing for them (xterm ignores an unknown DCS). This replaces today's behaviour, where turning images off made tmux draw its `SIXEL IMAGE` placeholder box after a re-attach: an accepted, documented change, because a reply that follows a per-window setting has no single owner when several windows or none are attached.
  - The Rust host never answers queries, and the in-process fallback's sessions are the mirror itself, so the reply is written once.
  - Not covered: a query sent while the JS server itself is down (the host is up, nobody answers). tmux then sees no reply; the next attach after the server is back answers the next query.
- **The replay gate counts.** `TerminalPane`'s `suppressInputRef` boolean becomes the depth counter the OSC 52 guard already uses (`replayDepthRef`): increment in a `write('')` callback queued before the replay bytes, decrement in the callback after them; the report gate reads `depth > 0`. This closes the measured queue race for the remaining reports (DSR, CPR) a replay contains. Every report xterm makes itself, focus reports and the answer to an OSC 52 read included, goes to the connection whose output is being parsed; keys, pastes and mouse reports go to the tab on screen. Their blocking while a panel holds the keyboard is unchanged.

**Rejected:**
- `yarn patch` on the published `lib/`: a minified bundle cannot take a source patch.
- Waiting for upstream: no placeholder support is planned in addon-image.
- Telling the owner to re-attach tmux: it breaks again on every cold restore.
- A DA1 reply from the browser when attached and from the server when not: a query in flight during an attach or detach has two owners or none (round 2 review).

### D7. Compact desktop: `--ctl-h` becomes 24px

- `index.css` sets `--ctl-h: 24px` (36px on the phone stays). Every rule derived from it follows.
- Two consumers would fall under a 20px box and are re-based, so they keep 24px:
  - Source Control rows and headers move from `calc(var(--ctl-h) - var(--sp-1))` and `size="sm"` to `var(--ctl-h)` and the default size.
  - The rail's buttons are `var(--ctl-h)` too (they held a literal 28px).
- Tests that pin 28px are updated to 24px:
  - `ui/scale.test.ts` kit boxes;
  - `groups-css.test.ts` / `tab-strip-css.test.ts` strip height;
  - `SettingsFields.test.tsx` control heights (a settings row becomes 40px);
  - `SessionTabs.test.tsx` menu item height.
- A screenshot pass at 1440 and 390 checks nothing overlaps.

**Rejected:** a density setting (two layouts to test, for one user who asked for compact).

### D8. The sidebar reuses the drawer's tree model with HTML5 drag

- `session/WorkspaceSidebar.tsx` lists `visibleTabs` and `groups` through `drawer-tree.ts`'s nodes, `dropAt`, `accepts` and `resolveDrop`, and commits through App's `moveTabInTree` / `moveGroupInTree`.
- Drag uses its own data type `application/x-palmux-sidebar`, so the group drop overlays (which react to `TAB_DND_TYPE`) never mount.
- Rows show the pill look (`--pill-*` tokens), 24px, and the attention mark.
- The width is 240px, inside `.content-row` before `.content-area` (layout, not overlay, like the dock). It is not animated, and `resizeBusy` gives one SIGWINCH per terminal.
- State: `localStorage['palmux-sidebar']` = `'open'|'closed'`, default `'open'`.
- The toggle is `dock-rail-sidebar` (icon `sidebar`, new in `ui/icons.tsx`), with the `toggleSidebar` action on Ctrl+Alt+B. A detached window does not render it (it has no rail), and the chord does nothing there.

**Rejected:** a new tree component (a second drag model), and reusing the drawer rows (pointer gestures for touch).

### D9. Rich markdown edits the editor's own buffer

- `panes/RichMarkdownEditor.tsx` (TipTap 3: `@tiptap/react`, `starter-kit`, `markdown`, `extension-list` TaskList/TaskItem, `extension-table` TableKit, `extension-image`) replaces `MarkdownPane` as `FilePane`'s Read for `.md` and `.markdown` file tabs.
- **One buffer, bound directly.** Read and Edit share the Monaco model that the tab's own `EditorPane` owns; both views stay mounted. `EditorPane` gains `onUnwritable` (below), `goTo` (the position of `palmux open file:line`, which one `FilePane` of the file takes) and an `onApi(api: RichBufferApi | null)` prop, called once Monaco holds the text (and with `null` on unmount or a path change); `FilePane` keeps it in state and hands it to `RichMarkdownEditor`. The binding does not go through `panes/editor-registry.ts`, which serves the extra-keys bar and is keyed by tab id: the server allows two editor tabs for one path (`App.tsx` around line 1037), and a registry keyed by path would bind one rich view to the other tab's model.
- `RichBufferApi` (implemented in `EditorPane.tsx`): `model(): ITextModel`, `onModelContentChange(cb): () => void`, `hasTextFocus(): boolean`, `noteEdit(): void`, `land(): boolean` (push now; false when markdown has no text for the edit), `discardEdit(): void`, `editLost(): void`, `save(): void`, and `setView(view: {flush, discard} | null)`.
- **Every rich edit is an edit of the buffer.** Each rich transaction that changes the document calls `noteEdit()` at once, before the 300 ms debounced push. `noteEdit()` does what a Monaco keystroke does to EditorPane's state: it sets the pending flag that the dirty test ORs with its version check (until the push lands), and bumps the `generation` that a check answer and a Reload compare. So a disk check sees a dirty buffer and raises "Changed on disk" instead of replacing the text, and a Reload answered after rich typing keeps that typing and the conflict, exactly as for typing in Edit.
- **The pending push has one owner.** The rich editor registers its flush with `setView`. EditorPane calls it before every action that reads or replaces the model: a save (autosave, Ctrl+S, the hide flush), Overwrite (so the text written is the text on screen) and Reload's apply (so the push is not applied over the reloaded text: Reload drops it, as it drops Monaco edits). Ctrl+S in the rich editor calls `save()`. A pane hide and an unmount flush.
- **Versions.** The rich editor records `baseVersion = model.getVersionId()` at each load and after each of its own pushes. A model change it did not make (a disk reload of a clean buffer, an Edit-view edit, an undo) reloads the rich view, focused or not, when it has no pending push; the selection is kept as the nearest text position (the old anchor's top-level block index and offset, clamped). A pending push whose `baseVersion` is no longer the model's is dropped and the rich view reloads.
- **Watching in Read.** `FilePane` passes EditorPane a new `watching` prop, true while the tab is shown in either mode, and `useFileWatch` is gated on `watching` instead of `shown`.
- **Links and images keep what the author wrote.** The document model holds each link's `href` and each image's `src` exactly as written, so they serialise back unchanged. Only the rendering resolves them: an image node view sets the DOM `src` to the URL `markdown-render.ts` gives a relative image today (`MD_FILE_URL`, `/md-file?path=…` of the path resolved against the document's folder), and a click on a relative `.md` link calls `onOpenFile` with the resolved path, as the viewer's `data-md-path` handling does (a preview open).
- **Parity with today's Read:** `MarkdownFontStepper` and `--md-font-size` apply to `.rich-md`; a fenced code block's node view renders `<pre><code class="language-x">` and is coloured by ProseMirror inline decorations computed from Monaco's tokenizer (the same grammars and theme as `markdown-code.ts`), recomputed for the block's current text and dropped when the text changed meanwhile. `highlightCodeBlocks` replaces `innerHTML` after an await and is never used on editable content.
- **Source preservation by block identity** (`markdown-reconcile.ts`), linear:
  - At load, `marked.lexer(text)` gives top-level tokens. The non-`space` tokens' `raw` strings and the separators between them are kept, `canon0[i]` is each top-level node serialised, and each top-level node gets the attribute `srcIndex = i` (a global attribute on every top-level node type, never serialised or rendered).
  - At save, each top-level node j is emitted as `raw[srcIndex]` when it has a `srcIndex`, that index has not been emitted yet, and its serialisation equals `canon0[srcIndex]`; otherwise as its serialisation. A split or pasted copy of a block keeps the index only once. The original separator is used between two neighbours whose indexes are consecutive, `\n\n` otherwise. Deleting one of two blocks that serialise the same (`__same__` and `**same**`) removes the right one, because identity is the index, not the text.
  - Proof: parse the output back, strip `srcIndex` from both that document's JSON and the editor's, and compare; if they differ, the untouched blocks still keep their raw text and the join is proven another way (separators, then the whole document); if no text reads back as the document, NOTHING is written: the tab stays unsaved and a line of its own under the header, beside a conflict or a save error, says "markdown cannot hold this edit; undo it or edit the file as source". Writing the canonical document instead changed blocks the owner had not touched (a double space inside code in a table). The line goes with an edit that can be written, a discard or a Reload. Going to Edit with such an edit, also by `palmux open file:line`, asks first and names the file: Cancel keeps Read and the edit; OK drops it and what was typed after it, and writes what was typed before it as an ordinary buffer edit, which autosaves. That text is found newest first among the documents since the last write, of which at most 100 are held. A hidden tab does not ask: it keeps Read and the edit and drops the position.
  - **Gate.** It also refuses HTML the schema cannot hold and any block that does not read back. The file opens in Edit with the note "Formatted editing would change this file; edit it as source" when: the text is over 600 KB, it has more than 5,000 top-level blocks, the token count differs from the top-level node count, or `reconcile(load(text))` with no edit is not `text` (front matter is the common case; a `---` or `+++` on the first line, directives above it included, with a second one or a `...` anywhere below counts as front matter, also where both are rules: rounds 9 to 30 showed that no short rule tells YAML from text there). The rich view's own write is held to it too: an edit that brings such text to the top is kept, and the view is read-only from then on. The answer belongs to the text it was computed from: every model change the rich editor did not make (a disk reload, an edit in Edit) computes it again before the rich view may write, and a file that starts to fail switches to the read-only view with the buffer, unsaved text included, untouched. While the gate fails its Read shows today's `MarkdownPane` (rendered, read-only, the viewer of 1.4) over the same buffer's text, and Edit is the source editor.
- **Mermaid source editing.** In the formatted view a `language-mermaid` code block's node view shows the diagram; a click switches it to its source text (an editable code block), and focus leaving the block draws the diagram again from the edited source.
- **Mermaid** (`panes/mermaid.ts`) is a lazy `import('mermaid')` with `startOnLoad: false`, `securityLevel: 'strict'`, `theme: 'base'` and `themeVariables` from the `--t-*` tokens. Its SVG output goes through DOMPurify's svg profile. It is used by `markdown-render.ts` (viewer) and by a TipTap code-block node view for `language-mermaid`.
- The `markdown` tab kind stays read-only (its living spec is unchanged).

**Rejected:**
- A Milkdown or ProseMirror build of our own: TipTap is what Orca ships and has a markdown extension.
- A separate rich-editor buffer: two buffers on one file is the conflict the editor design exists to avoid.
- Whole-document canonical saves: they reformat every file on the first edit.
- An LCS over serialised blocks: quadratic, and it cannot tell two blocks that serialise the same apart.
- A registry lookup by path for the buffer: two tabs of one path collide.

### D10. Agent docs live in shared; the MCP server wraps the CLI; the CLI runs without tsx

- `CLI_COMMANDS` moves from `server/src/cli-api.ts` to `shared/src/cli-commands.ts` (the server re-imports it), and gains `notify` and `agent-hook`. `hooks`, `skill` and `mcp` are local commands and never join it, because the CLI reads a missing name as "the server predates it".
- **The command catalog is data.** `shared/src/cli-usage.ts` exports `CLI_USAGE`: every user-facing command (server-backed and local: `hooks`, `skill`, `mcp`, `-v`, `-h`), its argument forms and its exit statuses. `palmux --help` and `AGENT_SKILL` both render it, and a test fails when a `CLI_COMMANDS` entry or a local command has no `CLI_USAGE` entry.
- `shared/src/mcp-tools.ts` holds the tool table below. `shared/src/agent-skill.ts` exports `AGENT_SKILL: string`, built from `CLI_USAGE`, the tool table and the hook snippet.
- `server/src/agent-docs.ts` registers the two text routes: `/palmux-skill-and-mcp.txt` answers `AGENT_SKILL`, and `/llms.txt` is three lines naming that URL. Both join the auth-exempt list (`server.ts` beside `/manifest.webmanifest`). `authPageHtml` and `client/index.html` get the "Agent-only instructions" link: visible on the login page, visually hidden but present in the app's HTML.
- `palmux skill` prints `AGENT_SKILL`.
- `palmux hooks install|print` edits `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json` (backup `settings.json.palmux-bak`; an entry is recognised by its command `palmux agent-hook`). Each of SessionStart, UserPromptSubmit, PermissionRequest, Notification, Stop and SessionEnd gets one entry appended to its array: `{"hooks": [{"type": "command", "command": "palmux agent-hook", "timeout": 5}]}`.
- **One argument and result path for the CLI and MCP.** `palmux-cli.ts` exports `buildRequest(cmd, args, cwd, env)` (argument normalisation, including `serverPath` resolution of relative paths against `cwd`) and `interpretReply(cmd, reply)` (which reads the per-path `failed` array of a 200 and returns `{ok, lines, exitCode}`). `runCli` and `palmux mcp` both call them, so a relative path resolves against the MCP process's cwd and a refused path in a 200 is a tool error.
- `palmux mcp` (`palmux-mcp.ts`) uses `McpServer` + `StdioServerTransport`. Each tool calls `buildRequest`, then `request`, then `interpretReply`; `ok: false` becomes `isError` with the lines as text. `<caller>` is `tty` or `tab` from `callerTerminal` (D2).

| Tool | Input (zod) | `/cli` body |
|---|---|---|
| `open_file` | `{path: string, line?: int ≥ 1, column?: int ≥ 1}` | `{cmd:'open', <caller>, paths:[path + (line ? ':'+line + (column ? ':'+column : '') : '')]}` |
| `open_web` | `{target: string}` | `{cmd:'web', <caller>, url: target}` |
| `download` | `{paths: string[] (1..50)}` | `{cmd:'download', <caller>, paths}` |
| `add_git_project` | `{path?: string}` | `{cmd:'git', <caller>, cwd: path ?? process.cwd()}` |
| `review_comments` | `{path?: string}` | the body `palmux comments` sends, with `cwd: path ?? process.cwd()` |
| `status` | `{}` | `{cmd:'status', <caller>?}` |
| `notify` | `{state: 'working'\|'waiting'\|'done'\|'none', message?: string}` | `{cmd:'notify', place: callerPlace(env), state, message}` |

**The CLI runs without tsx.** D13 measured 0.12 s and 75 MB per `palmux` call through tsx, against 0.02 s and 52 MB for a bundle run by `node` (measured 2026-12-14: `esbuild packages/server/src/palmux-cli-main.ts --bundle --platform=node --format=esm --target=node22 --external:node-pty` with a `createRequire` banner, `node b.mjs --version`). A hook runs on every Claude Code event, so this matters.
- **The build bundles the workspace.** `@palmux/shared` exports TypeScript source with extensionless relative imports, which plain Node cannot load, so the shared package is bundled in; only `node-pty` stays external (the CLI never loads it). `--packages=external` was tried and fails to start. The version is a build-time constant: `--define:__PALMUX_VERSION__='"<package.json version>"'`, read by `version.ts` when defined (else its current `../package.json` read), because the bundled `--version` otherwise prints `0.0.0`.
- **In a checkout:** `yarn build:cli` writes `packages/server/dist/palmux-cli.mjs` (ignored). `scripts/palmux` runs it with `node` when it exists and no `.ts` file under `packages/server/src` or `packages/shared/src` is newer (`find … -newer … -print -quit` prints nothing), and falls back to tsx otherwise, so a stale build is never used.
- **Two files, not one.** `build-cli.mjs` writes `palmux-cli.mjs` and, beside it, `palmux-mcp.mjs`, which only `palmux mcp` loads: with the MCP SDK inside, `status` took 67 ms through the launcher, without it 52 ms (target 60).
- **In a bundle:** `scripts/bundle.mjs` writes `<out>/palmux-cli.mjs` with the same options, and the generated launcher `<out>/palmux` dispatches: when its first argument is a CLI command (`palmux-cli-commands.txt`, a list `bundle.mjs` writes from `CLI_USAGE` beside the launcher, one word per line: every command name plus `-v`, `version`, `-h`, `--help` and `help`; NOT `--version`, which stays the server's bare number, because the 1.4 updater runs `<bundle>/palmux --version` and would read `palmux 2.0.0` as 0.0.0 and roll back every 2.0 bundle), it runs `palmux-cli.mjs`; otherwise the server, as today. The server bundle gets the same `__PALMUX_VERSION__` define (D1 "Restart path"). The release workflow is not changed.

- `palmux-cli-commands` must be archived first, so the CLI's living spec exists. This change then carries a `palmux-cli` delta (MODIFIED "The CLI finds its terminal by tty", the D2 order).

**Rejected:** serving MCP over HTTP from the server (auth for an agent client, and no tty to resolve the caller's terminal); `rmcp` (Rust) for the MCP server, kept as a follow-up option in D13.

### D11. Quick wins

- **HTML:** `.html`/`.htm` become a READABLE kind like `.md` (`READABLE_EXT` in `FilePane.tsx`), not a viewer; `viewableKind` and `/file-raw` are unchanged and keep refusing HTML. Edit is the Monaco editor, the "Source" of the spec, and the editor size limit applies. Read is two frames, so the policy exists before any byte of the file is parsed:
  - The outer `<iframe sandbox="allow-scripts" srcdoc={wrapper}>` holds a fixed wrapper palmux writes: `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; frame-src 'none'; form-action 'none'; base-uri 'none'"></head><body style="margin:0"><iframe sandbox="allow-scripts" srcdoc="<the file text, attribute-escaped>" style="border:0;width:100%;height:100vh"></iframe></body></html>`.
  - The file's document is an `about:srcdoc` child of the wrapper, and an `iframe srcdoc` document inherits its parent's policy container (HTML Standard), so the wrapper's policy governs it from its first byte, whatever its markup does (content before `<head>`, a malformed head).
  - `frame-src 'none'` stops the file's frame from navigating itself to a URL (its embedder's policy governs it), `form-action 'none'` stops form submission, `default-src 'none'` every fetch; the sandbox (no `allow-same-origin`, `allow-top-navigation` or `allow-popups`) gives both frames an opaque origin, so palmux's `SameSite=Lax` cookie is never sent, and blocks top navigation and popups.
  - Proof is in a real browser (task 9.1): no request leaves the frame for a malformed document, content before `<head>`, `location` assignment, a form submit, `<img>`, `fetch` and a stylesheet link.
- **Phone width:** a `phone` toggle in `WebPane`'s header sets the frame's style to `width: 390px; margin: 0 auto`, stored in `localStorage['palmux-web-phone']` as an array of `<id>|<url>`, so a recycled id with another url does not inherit it.
- **Ghostty:**
  - The import field (`ThemeBrowser.tsx`, around line 187) is a single-line input, which drops line breaks, so it gains an `onPaste` handler: when `clipboardData.getData('text/plain')` holds a newline, it prevents the default and submits that text as content.
  - `importTheme` gains `content?: string` (at most 64 KiB), carried through App's `onImportTheme`, `WsClient`, and `parseClientMessage` (which today rebuilds only `source`), with `source: ''`.
  - `theme-import.ts` parses content or fetched text in this order: JSON (Windows Terminal); text matching `/^\s*palette\s*=\s*\d+\s*=/m` through `parseKeyValueTheme`; then Gogh. A Ghostty theme is saved as `<slug>.conf` with a first line `# palmux-name: <name>` (the fetched file's own name, or "Ghostty import" for pasted text).
  - `shared/src/theme-parse.ts` `parseKeyValueTheme` (around line 40) also reads `cursor-color` into `cursor`, and takes the display name from a `# palmux-name:` line when present (else the file stem, as today).
- **Quick Open:** `GET /scm/files?repo=` answers `{root, files: string[], truncated}`: `root` is the canonical repository top (`checkRepo`), `files` are repository-relative paths. It spawns `git ls-files -z --cached --others --exclude-standard` through the `scm-git.ts` environment rules but with its own reader: it keeps only complete NUL-terminated entries, stops at 50,000 entries or 32 MiB, and sets `truncated` when either limit stopped it. `CommandPalette` gets a `files` mode (Ctrl+Alt+P, action `quickOpen`) using `fuzzyMatch` on the relative paths, shows the top 50, and opens `root + '/' + file` through `openFileTab(path, {preview: true})`.
- **Dev proxy:** `packages/client/vite.config.ts` gains anchored proxy entries for `/agent/`, `/palmux-skill-and-mcp.txt` and `/llms.txt` (`/scm/files` is under the existing `/scm` entry), so `yarn dev:client` does not answer them with the SPA shell.

### D12. Native clients

Planned, not built here: the spec and the design are the change `palmux-native-clients`.

### D13. A full Rust rewrite was measured and declined; Rust goes where it pays

**What a full rewrite would buy, measured on 2026-12-14 against production** (`systemctl --user show -p MainPID palmux`, about 70 h of uptime):

| Cost today | Measured | A Rust server | Matters? |
|---|---|---|---|
| CPU | 65 s of CPU in 254,048 s: **0.03 %** | lower | no: nothing to win |
| Memory | server 108 MB + `tsx` wrapper 43 MB = **151 MB** of a 64 GB host | about 10–20 MB (estimate) | only in small containers; the server's own `tsx` wrapper (43 MB) is not removed by this change; a bundled server (`bin/`) already runs without it |
| Request latency | `/ping` answers in under 1 ms (curl, loopback) | same | no |
| Restart cost | every non-tmux shell dies | same without a host | solved by the Rust PTY host (D1), not by the server's language |
| CLI start (per hook event) | `tsx`: 0.12 s, 75 MB; the esbuild bundle run by `node`: 0.02 s, 52 MB (D10); a native client (`curl`): under 0.01 s, 11 MB | under 0.01 s | small: task 8.3 removes most of it without Rust |

**What it would cost:**
- **Size:** 14,675 lines of server code, plus the 2,990 lines of `@palmux/shared` it imports in 39 places. That shared code (anchoring, comment marks, the markdown export, file identity, the wire protocol) also runs in the browser, so it would exist twice, or the client would load it as WebAssembly.
- **Tests:** 16,895 lines of server tests to port.
- **Schedule:** every v2 feature in this change is built on the TypeScript server, so a rewrite first delays all of them, and a rewrite later redoes them.

**Verdict:** no full rewrite. Nothing it buys is a cost the owner pays today. The two real costs, shells dying on restart and memory in small containers, are fixed by the Rust PTY host, which needs no server rewrite. The `migrate-to-rust` method (PGO, SIMD layouts, seeded numeric parity) targets compute-bound code; this server is I/O-bound at 0.03 % CPU.

**What would reopen it:**
- palmux running where 150 MB matters (a 512 MB container);
- the server's CPU showing up in a profile;
- a decision to ship palmux as one binary with no Node at all.

| Part | Rust? | Reason |
|---|---|---|
| PTY host | **Yes** (D1) | long-lived, holds the shells, rarely changed; 2.3 MB against about 70 MB in Node (measured) |
| `palmux` CLI, `agent-hook`, `notify`, `mcp` | No | running the CLI as an esbuild bundle with `node` (task 8.3) takes a hook event from 0.12 s to 0.02 s. Rust would save a further ~15 ms and ~40 MB per event, at the price of a second implementation of the `/cli` request types and the port and secret lookup. The official Rust MCP SDK (`rmcp` 3.14.0) exists, so this is a cheap follow-up if the 0.02 s is ever noticed. |
| Output signals (BEL, OSC 9/777) | No | must work with the in-process fallback too |
| Transcript reader, chat routes, tmux poll | No | local file reads and one `tmux` call every 2 s |
| SIXEL/Kitty decoding | Already compiled | `sixel` and `xterm-wasm-parts` are WebAssembly |
| Rich editor, Mermaid, sidebar, UI | No | browser code |
| Native clients | Already Rust | Tauri 2 (D12) |

## Risks / Trade-offs

- [Transcript JSONL changes shape] → The mapper skips what it does not know, and the tests use recorded fixtures from real sessions. The terminal view is one chord away.
- [The PTY host crashes] → Same loss as a server crash today, for non-tmux shells. Cold restore runs, and `pty-host.log` keeps the reason.
- [Two PTY implementations, the Rust host and the in-process fallback] → One `PtyHostClient` contract and one test suite run against both. The fallback is today's code, not new code.
- [A second toolchain] → It is used for one crate only. Tests that need the binary are skipped, with a printed reason, when `cargo` or the musl target is missing, so `yarn test` passes on a machine without Rust. `yarn build:native` builds it, and a missing binary falls back to in-process PTYs with a log line, never a failure to start.
- [The release workflow does not ship the binary] → Installs from a release without it fall back to in-process PTYs. Changing the workflow is CI work, which this change does not do (owner rule); it is listed as an owner decision.
- [A protocol bump on a later upgrade] → It costs non-tmux shells once. The log line says so.
- [xterm betas regress] → Exact pins and the lockstep `resolutions`. Rollback is the previous pins plus the 0.9 addon.
- [The vendored addon drifts from upstream] → It is pinned to one version, and replaced when upstream ships placeholders.
- [24px controls are cramped] → It is one token, so a revert is one line plus the test numbers.
- [The hook adds latency to every prompt] → A 1.5 s timeout with exit 0, and the post is one loopback request.
- [Chat keys reach the wrong pane] → Keys go to the registered pane id (`%N`), never to "active". A stale pane id makes tmux fail, and the send reports it.

## Migration Plan

1. Archive `palmux-cli-commands` (task 1.1).
2. Ship the phases in tasks.md order. Each needs only a client build, except where a phase changes the server.
3. Build the host first (`yarn build:native`), so the server finds it. The first server restart on v2 is a cold start: no host exists yet, so non-tmux shells restart once. From then on, restarts keep every shell. The restart needs the owner's OK at the time.
4. Rollback to 1.4: run `scripts/stop.sh --all` (stops the host and its shells), then start 1.4. Tabs restore from snapshots as in 1.4.
5. `palmux hooks install` is run once by the owner, and `notify.ntfy` and `publicUrl` are added to `config.json`.
6. Before archiving this change, `specs/native-clients/` moves into a new change `palmux-native-clients` (task 11.1), so no living spec claims apps exist.

## Observability and cost

- **Log lines (`console.info`, one per event):**
  - `palmux: pty-host started pid=<n> sock=<path> bin=<path>`
  - `palmux: pty-host binary not found, PTYs run in-process (shells end with the server)`
  - `palmux: pty-host did not start (see <configDir>/pty-host.log), PTYs run in-process (shells end with the server)`
  - `palmux: removed group and other write access from <dir>, the pty-host refuses it`
  - `palmux: pty-host attached protocol=<n> sessions=<n>`
  - `palmux: pty-host incompatible protocol=<n>, cold restore`
  - `palmux: pty-host gone, cold restore`
  - `palmux: pty-host connection lost, reconnecting` and `palmux: pty-host reconnected sessions=<n>`
  - `palmux: pty-host taken over by another server, exiting`
  - `palmux: pty-host recovered session <oldId> as tab <newId>` (a shell whose tab record did not match)
  - `palmux: attention <key> <state> via <hook|notify|bel|osc>`
  - `palmux: tmux-clients poll <socket> failed: <reason>` (at most once a minute). Log lines name a tmux socket by its base name, never its full path
  - `palmux: ntfy publish failed: <reason>` (at most once a minute)
  - The existing `palmux: cli <cmd>` line covers `agent-hook`, `notify` and the MCP calls.
- **Cost:** no paid service. ntfy is the owner's own server. Transcript reads are local file reads, at most 2 MB per poll per visible chat.

## Open Questions

None that change the specs or the task breakdown.
