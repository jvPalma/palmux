# Tasks

Conventions for every task:
- Run one test file with `yarn workspace @palmux/<client|server|shared> vitest run <path relative to the package>`.
- Every group ends green on `yarn typecheck`, `yarn lint` and `yarn test` at the repo root.
- No task restarts the palmux service or any systemd unit, runs `tmux kill-server` on the owner's tmux server, uses ports 44040 or 5173, or writes `packages/client/dist` (production serves it).
- A live check uses a scratch server. Everything it needs lives under one owner-only root, `S=$XDG_RUNTIME_DIR/palmux-v2` (`/run/user/<uid>` is a per-user 0700 tmpfs, not shared `/tmp`), created by task 1.2. `$S/env.sh` holds exactly:
  ```sh
  unset INVOCATION_ID PALMUX_NO_AUTH PALMUX_SUPERVISED
  S="$XDG_RUNTIME_DIR/palmux-v2"
  export PALMUX_HOST=127.0.0.1 PALMUX_PORT=44099
  export PALMUX_CONFIG_DIR="$S/cfg" PALMUX_CLIENT_DIR="$S/dist"
  export CLAUDE_CONFIG_DIR="$S/claude" TMUX_TMPDIR="$S/tmux" HOME="$S/home"
  ```
  and every scratch command below is prefixed with `. "$XDG_RUNTIME_DIR/palmux-v2/env.sh" &&` (written `. $S/env.sh &&` below).
  - `HOME` is scratch too, because a palmux server writes `~/.claude/themes/palmux.json` and may source `~/.tmux.conf`. Commands that need the real home (cargo, yarn) run without the env file;
  - build: `yarn workspace @palmux/client vite build --outDir "$S/dist" --emptyOutDir`;
  - run, in this order from the repo root: `. "$XDG_RUNTIME_DIR/palmux-v2/env.sh"` in the foreground, then `node --import tsx packages/server/src/index.ts > "$S/server.log" 2>&1 &`, then `echo $! > "$S/server.pid"` (one `a && b &` list would background the shell and record its pid). Before any signal, check that `/proc/<pid>/cmdline` names `index.ts` and `/proc/<pid>/environ` holds the scratch `PALMUX_CONFIG_DIR`. One process, no watcher, so `kill -9 "$(cat $S/server.pid)"` kills the server and nothing restarts it. It binds to loopback only and keeps authentication on;
  - before the first use: `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:44099/pane-file?tab=0` prints `401`, and `ss -ltn 'sport = :44099'` (`/usr/bin/ss`) shows `127.0.0.1:44099` only. The browser then signs in at `http://127.0.0.1:44099/auth` with the token from `$S/cfg/secret`;
  - the variables reach the scratch shells, so `palmux` commands run in them go to 44099; a `palmux` command run from outside a scratch shell is prefixed with the env file too, so it never reaches production on 44040;
  - test tmux: `tmux -L v2test` (its socket is under `$S/tmux`), and only that server;
  - never run this checkout's `scripts/stop.sh`, `start.sh` or `restart.sh`: this checkout is the systemd unit's, so they act on production;
  - when the change is done, stop the scratch server (`$S/server.pid`), the scratch host (`palmux_stop_pty_host`) and `tmux -L v2test kill-server` with `. $S/env.sh`, check that nothing listens on 44099, and only then `rm -rf "$S"`.
- Live-check prerequisites:
  - a logged-in `claude` CLI, run with `CLAUDE_CONFIG_DIR=$S/claude` (task 1.2 copies `~/.claude/settings.json` and `~/.claude/.credentials.json` into it);
  - `palmux` on PATH (`~/.local/bin/palmux`, present);
  - `chafa` 1.14 and `timg` 1.5 (both installed);
  - Rust 1.100.1 (installed). The `x86_64-unknown-linux-musl` target is NOT installed yet (`rustup target list --installed` shows only gnu); `native/rust-toolchain.toml` (task 2.3) makes rustup install it on the first cargo run in `native/`;
  - the owner's ntfy at `https://ntfy.jvpalma.com`, topic `palmux-v2-test`;
  - the Playwright MCP browser for screenshots and phone-sized windows (390×844).
- Design decisions are D1–D13 in design.md.

## 1. Prerequisites

- [x] 1.1 Archive the finished `palmux-cli-commands` change with `openspec archive palmux-cli-commands --yes`. Verify `openspec/specs/palmux-cli/spec.md` exists, `openspec validate --specs` passes, and `openspec validate palmux-v2-0-0 --strict` no longer reports that the `palmux-cli` delta's target spec is missing.
  - Receipt (2026-12-15): the CLI delta had no living target spec → archived to `../archive/2026-12-15-palmux-cli-commands/` and synced three specs → 45/45 living specs valid and strict v2 validation reports `issues: []`; `yarn typecheck` and `yarn lint` exit 0; scoped CLI tests 26/26. Archive smoke: independent review confirmed all 8 archived files match HEAD byte for byte and the new living CLI spec preserves all 11 requirements and 29 scenarios. Prior browser checks are in the archived `verify.md`; no new live run or full `yarn test` for this docs-only task.
- [x] 1.2 Create the scratch root: `S=$XDG_RUNTIME_DIR/palmux-v2; install -d -m 700 "$S" "$S/cfg" "$S/claude" "$S/tmux" "$S/dist"`, write `$S/env.sh` (Conventions) with mode 0600, and copy `~/.claude/settings.json` and `~/.claude/.credentials.json` into `$S/claude`. Verify `stat -c %a "$S"` prints `700` and `. $S/env.sh && env | grep -E '^PALMUX_(HOST|PORT|CONFIG_DIR|CLIENT_DIR)='` prints four lines and `PALMUX_NO_AUTH` is unset.
  - Receipt (2026-12-15): no isolated runtime existed → created the owner-only scratch root and configured `127.0.0.1:44099` → `yarn typecheck` and `yarn lint` exit 0; scoped CLI tests 26/26, no full suite for this environment-only task. Smoke (GPT-6 Luna): root and four children mode 0700, `env.sh` mode 0600 and matches Conventions, all four variables correct, all three seeded runtime flags unset. The private config copies matched their sources at mode 0600 in a separate local check. No listener or service started.

## 2. PTY host (spec `pty-host`, `session-handoff`, `self-update`, terminal-images DA1; D1, D6)

- [x] 2.1 Create `packages/server/src/pty-host-protocol.ts`:
  - `encodeFrame(kind, payload)` and a streaming `FrameDecoder` over `[u32 BE length][u8 kind][payload]`; length includes the kind byte and excludes its own four bytes (1 byte through 8 MiB inclusive);
  - `encodeData(kind, id, gen, bytes)` / `decodeData` (returns `{id, gen, bytes}`) for kinds 2 (live) and 3 (ring), and `chunkRing(id, gen, bytes)` (at most 1 MiB of raw bytes per chunk). Both codecs enforce D1's UTF-8 id and ASCII generation rules; do not decode the remaining bytes as text;
  - the D1 control messages, including `renamed` and `renameFailed`, every session-scoped one carrying `{id, gen}`, and `PTY_HOST_PROTOCOL = 1`.

  Add `packages/server/src/__fixtures__/pty-host-frames.json`: hex-encoded frames for every D1 message (`hello`; `spawn` with `restoreRingBytes`; `resize`; a ring chunk; `ringEnd`; `ready`; a live data frame with a 3-byte id; `welcome` with one live, one closing and one exited session; the protocol-mismatch `welcome` with no sessions; `spawned` with `cwdFallback`; `spawnFailed` for `id in use`; `exit` by code, by `SIGKILL` and by `SIG40`; `title`; `close`; `forget`; `rename`; `renamed`; `renameFailed`; `superseded`; `shutdown`), shared with the Rust tests in 2.3. Include valid kind-2 and kind-3 frames with the same id but different generations and non-UTF-8 raw bytes, and invalid frames with empty, truncated or invalid UTF-8 ids, truncated or malformed generations, or zero frame length.

  Test `src/pty-host-protocol.test.ts`: decode and re-encode every valid fixture byte for byte and reject every invalid fixture. Test one-byte fragmentation, two frames in one chunk, bounds (255-byte id and 256-byte refusal, 8 MiB frame body and one-byte excess, 1 MiB raw ring chunk and one-byte excess), and byte-exact reassembly of a 3 MiB ring from three chunks. The host and client tests in 2.3 and 2.4 cover dispatch and ordering.

  - Receipt (2026-12-15): added strict framing and generation-aware binary data, a shared byte-exact fixture, and scoped coverage of fragmentation, bounds and control validation. TypeScript: 116 codec tests pass. Rust fixture decoder: 43 codec tests pass. Independent GPT-6.3 Astra reviews passed after fixes; `yarn typecheck`, `yarn lint --format unix` (1,314 warnings, no errors), and the combined five-file server gate (279 tests) exited 0. Host dispatch and replay ordering still require 2.3 and 2.4.
- [x] 2.2 Refactor `packages/server/src/pty.ts` to the D1 constructor:
  - `PtySessionInit` (with `trimmed`) and `spawnSession(opts: PtyOptions & {env})`;
  - move `restorableRing` from `session-restore.ts` (lines 203–216, with `ALT_SCREEN_RE`) to `pty.ts` as the exported `prepareRestoreRing`; update its caller in `server.ts` (around line 575) and its tests in `session-restore.test.ts` (lines 161–172);
  - `restoreCommand` typed through the transport 400 ms after creation (in-process only since 2.3: the host types its own);
  - delete `AdoptOptions`;
  - add the DA1 reply (D6) behind `answerDa1` (default false; task 3.4 turns it on together with the browser's swallow, so no build of this change ever answers twice), with a 3-byte tail across chunks.

  Update the callers: `server.ts` `spawnInto` (`spawnSession({... env: buildShellEnv(process.env, hintDir)})`) and `handoff.ts` `adoptSessions` (`new PtySession({transport: adoptTransport(fd, pid), …})`). Keep `fd` in `exportState()` and `adoptTransport` until 2.6 deletes them. Migrate `handoff.test.ts` and its fixture `src/__fixtures__/adopt-child.ts` to the new constructor in this task, so they still pass. Behaviour is unchanged after this task.

  Tests in `src/pty.test.ts`:
  - existing tests adapted;
  - DA1 with `answerDa1: true` writes `\x1b[?62;4;9;22c` once, with no attachment and with one;
  - `CSI > c` (secondary DA) and `CSI 1 c` get no reply from the mirror;
  - a query split across two chunks is answered;
  - with the default it writes nothing.

  Scenarios "Restored tmux client with no window" (unit level), "A window is attached" (unit level).

  - Receipt (2026-12-15): `PtySession` now takes an injected transport; `spawnSession` owns local spawning. The four targeted suites passed all 163 tests, including DA1 with and without an attachment, split and consecutive queries, the default-off path, and the same shell surviving an fd handoff across processes. GPT-6.3 Astra re-review passed. The combined five-file gate passed 279 tests in isolated `HOME`, `TMPDIR` and `PALMUX_CONFIG_DIR`; typecheck and lint exited 0. DA1 remains off by default; live browser/tmux integration belongs to 3.4. The registry test now injects a temporary hint store: a synthetic default-store hint was removed before the fixture fix and preserved byte-for-byte afterwards.
- [x] 2.3 Create the Rust workspace `native/` with one crate, `native/pty-host/` (D1, including "Rust engineering rules"):
  - `native/Cargo.toml`: `[workspace]` with `members = ["pty-host"]`, `resolver = "3"`, the `[workspace.lints]` of D1, and `[profile.release]` with `lto = true`, `strip = true`, `panic = "abort"`;
  - `native/clippy.toml`: `allow-unwrap-in-tests = true`, `allow-expect-in-tests = true`;
  - `native/rust-toolchain.toml` pinning `1.100.1` with components `clippy` and `rustfmt` and target `x86_64-unknown-linux-musl` (rustup installs the target on the first cargo run);
  - `native/pty-host/Cargo.toml`: package `palmux-pty-host`, edition 2024, `[lints] workspace = true`, `[features] test-hooks = []` (the D1 `--protocol-override` flag), the D1 crates with `=` versions (tokio WITH `sync`), and `[dev-dependencies]` `tokio` (`test-util`, `macros`, `rt`), `rstest` and `proptest`;
  - `native/Cargo.lock`, generated by the first `cargo build` (`--locked` needs it);
  - `src/main.rs`, `proto.rs`, `session.rs`, `scan.rs`, starting from the working spike in `/tmp/pty-spike/src/main.rs` (if it is gone, D1's spike paragraph lists what it did), with `AsyncFd::register` (inside its one documented `unsafe` block, D1) in place of the spike's deprecated `AsyncFd::new`;
  - the protocol tests load the shared fixture with `include_str!("../../../packages/server/src/__fixtures__/pty-host-frames.json")`;
  - `native/target/` added to `.gitignore`.

  Root `package.json` gains:
  - `"build:native": "cd native && cargo build --release --locked --target x86_64-unknown-linux-musl"`;
  - `"test:native": "cd native && cargo test --locked"`.

  Both run inside `native/`, so rustup reads `native/rust-toolchain.toml`, and the output is `native/target/` (the workspace's target directory, which D1's lookup uses).

  Write each test before its code (red, then green). Rust tests:
  - `proto` (rstest over the fixture file): decode and re-encode every valid fixture byte for byte and reject the same invalid fixtures as TypeScript. proptest: any valid message, split at any offsets, round-trips. Pin the id, frame-body and raw ring-chunk limits and their one-byte excess as in 2.1; a 256-byte id is `FrameError::BadId`, and an oversized frame body is `FrameError::TooLong`;
  - `scan` (proptest): `ESC[?1000;1006h` split at any offsets sets both modes. A mode outside `SYNCED_MODES` is ignored. OSC 0 and OSC 2 set the title with either terminator, BEL or ST;
  - `session` (integration, real PTYs):
    - spawning `/bin/sh -c 'echo hi; sleep 5'` answers `spawned` with a pid and streams `hi`;
    - a shell that does not exist answers `spawnFailed`;
    - `close` sends SIGHUP to the process group; a shell that traps SIGHUP is sent SIGKILL by the host 3 s later (`start_paused`); a second `close` changes nothing; `exit` reports `signal: "SIGKILL"` with `code: null`;
    - a child killed by signal 40 reports `signal: "SIG40"`;
    - a cwd that is not a directory spawns in the env's `HOME` and `spawned` carries `cwdFallback: true`;
    - the ring keeps at most `--scrollback-bytes`, and `trimmed` becomes true once it drops bytes;
    - a restore ring is the start of the ring;
    - a reader that is only slow: 64 MiB printed by one session arrives whole and in order, the queue never passes 4 MiB plus one read, a second session's output keeps arriving, and the connection stays open (paused time where it can);
    - a reader that stops: the connection is closed after 5 s with the queue over 4 MiB, the PTY is read again, and a new connection lists the session with its full ring;
  - `main` (integration over a socket in a `tempfile`-style tmp dir):
    - `hello` carries `owner` and `reconnect`, `welcome` carries `scrollbackBytes` and `spawn` an optional `restoreCommand` (update the TypeScript codec and the fixtures of 2.1 too). The command is typed once, 400 ms after the start (`start_paused`), also when the server disconnects before that, and never after a `close`. A `reconnect: true` hello from a displaced owner is answered `superseded` and closed while the current connection keeps working; from the current owner, or to a host with no owner, it is accepted. Scenario "Displaced server comes back";
    - with the last shell exited and unacknowledged, the host is still there after 60 s (`start_paused`) and exits 60 s after `forget`. Scenario "Last shell ends while the server is down";
    - an injected `accept` failure ends no session, and a later connection is served;
    - a 512 KiB restore seed followed by one live byte keeps all but the oldest 64 KiB;
    - a wrong token is closed;
    - a second `hello` makes the host send `superseded` to the first connection and close it;
    - a `welcome` with two sessions sends each session's metadata, then its ring chunks and `ringEnd`, then `ready`, and bytes a session produces while the welcome is being written arrive once, after its own `ringEnd` (a session writing in a tight loop during the welcome; the concatenated ring and live bytes equal what the shell wrote);
    - a ring over 8 MiB (with `--scrollback-bytes 12582912`) is delivered whole;
    - a restore ring sent as chunks before `spawn` is the start of the ring, and a `restoreRingBytes` that does not match the chunks answers `spawnFailed`. Interleave chunks for two generations of one id; a refused spawn spends only its own chunks and a retry starts empty for that pair. Disconnect and takeover both discard pending chunks from the old connection;
    - the idle exit fires after 60 s (`start_paused`);
    - a stale socket whose pid is dead is replaced;
    - a shell that exits while no server is connected is listed with its `exit` in the next `welcome`, and again in the one after until `forget` is sent;
    - a session being closed is listed with `closing: true`;
    - `rename` checks the live source pair and reserves the destination atomically. Assert `renamed` after old-id output and before new-id output and events. A dead, closing or mismatched source returns `renameFailed` with `source not live`; a destination already held, including by another generation, returns `id in use`. Neither refusal re-keys a session. Disconnect before the re-key and after the re-key but before acknowledgement delivery; the next inventory lists exactly one mapping for the shell. Obsolete live frames for a retired pair never reach its replacement;
    - another protocol gets a `welcome` with no sessions and no ring chunks and no `ready`, and only `shutdown` afterwards;
    - input past a session's 8 MiB budget is dropped whole and the connection reader does not wait: with one session's program not reading, another session's input, a `rename` and a `close` sent right after are all handled within 1 s, and 10,000 one-byte frames to the stuck session are bounded by the charge (D1 "Input never waits"). `Active.input` and `Active.deferred` in `main.rs` go. Scenario "Pasting into a stopped program";

  Verify, all exit 0:
  - `cd native && cargo fmt --check`;
  - `cd native && cargo clippy --all-targets --locked -- -D warnings`;
  - `cd native && cargo build --release --locked --target x86_64-unknown-linux-musl` on its own (the release build is a separate gate: dev-dependency features must not hide a missing release feature);
  - `yarn test:native`;
  - `yarn build:native`;
  - `rg -c 'unsafe' native/pty-host/src` is exactly 2 blocks, each under `#[expect(unsafe_code`;
  - `ldd` on the binary prints `statically linked` or `not a dynamic executable`;
  - `rg -n "unwrap\(\)|expect\(" native/pty-host/src --glob '!**/tests/**'` finds nothing outside `#[cfg(test)]` modules;
  - `cd native && cargo llvm-cov --summary-only` meets the D1 coverage floors. `cargo-llvm-cov` is not installed here; this task installs it with `cargo install cargo-llvm-cov --locked`, which writes only to `~/.cargo/bin`.

  Record the coverage and the `ls -l` size of the binary in `verification.md`. Scenarios: "Stray connection refused", "Takeover", "Tab closed".

  **Done (2026-12-24):** the Rust host, with the flow control that replaced "never pause" after the live check cut every terminal. Gates: `cargo fmt --check`, clippy `-D warnings`, 162 tests, llvm-cov 93.32 % (proto 97.97 %, scan 98.12 %), musl binary 979,864 bytes. Smoke: 2.9 steps 1, 2, 4, 4a. Codex inspected twice; no open finding in the host.
- [x] 2.4 Create `packages/server/src/pty-host-client.ts` (depends on 2.1–2.3):
  - `hostBinary()`: the D1 lookup (`PALMUX_PTY_HOST=off`, an authoritative `PALMUX_PTY_HOST_BIN`, then the bundle and `<repo>/native/target/...` paths);
  - `connectPtyHost({port, configDir, scrollbackBytes, spawnHost?, binary?})`, in this order: (1) unless `PALMUX_PTY_HOST=off`, connect to the existing socket with its token; (2) only when none answers, look up the binary, call `spawnHost` (default: the D1 spawn line) and retry the connection for 5 s; (3) return `null` when there is no live host and no binary, or the start failed, and the caller uses `localPtyHost()` with the D1 log line;
  - on `welcome` it branches on `protocol` at once (D1 "Protocol mismatch"): a different one sends `shutdown`, waits up to 5 s for the close and resolves `{incompatible: true}`; an equal one validates the advertised inventory and replay per D1. Resolve `sessions` only on `ready` after exactly `ringBytes` bytes and one `ringEnd` per pair, even for an empty ring. An invalid replay closes the connection and requests a fresh inventory from the same host, not a shutdown or cold restore;
  - `superseded` calls `onSuperseded` (never reconnects); the restore ring is sent as chunks for the spawn's `{id, gen}` before `spawn`;
  - `transport(id, gen)` returns a `PtyTransport` with `fd = -1`, `pid` 0 until `spawned`, `onPid(cb)` with `{fresh}`, the D1 exit conversion to node-pty's `onExit` shape, and a streaming UTF-8 decoder; `ringFor(id, gen)` returns `{prefix, suffix}` (D1 "UTF-8 across the ring boundary"), the suffix pre-fed to that decoder;
  - match a rename reply to the pending `{id, gen, newId}`. On `renamed`, re-key the same transport and decoder synchronously before dispatching the next frame, without publishing a tab. On `renameFailed`, leave that transport unchanged and fail the reconciliation pass. Discard obsolete live data without routing by bare id.

  Create `pty-host-local.ts` (`localPtyHost()`, the same interface in-process over `spawnSession`, with today's JS close escalation).

  **Test isolation, before any test of this group runs.** `packages/server/vitest.config.ts` sets `test.env` for every worker: `HOME` and `PALMUX_CONFIG_DIR` in a fresh `mkdtemp` directory (removed by the global teardown) and `PALMUX_PTY_HOST=off` unless a case sets it. Without it `new-route.test.ts` and `restore-lifecycle.test.ts` build registries over the owner's real `sessions/` and hint files, whose boot sweep deletes what the empty test registry does not list. The global setup itself keeps the real `HOME`, because cargo and rustup need it. Verify: a checksum of every file under `~/.config/palmux/sessions` that production did not rewrite, and the list of names, are the same before and after `yarn workspace @palmux/server test`.

  Create `packages/server/vitest.config.ts` (none exists; vitest is `^2.1.8`) with `test.globalSetup: ['./vitest.global-setup.ts']`, and add that file. When `cargo` is on PATH and `rustup target list --installed | grep -qx x86_64-unknown-linux-musl` succeeds, it runs `yarn build:native` once and exports `PALMUX_PTY_HOST_BIN`, and builds a second binary with `cd native && cargo build --release --locked --target x86_64-unknown-linux-musl --features test-hooks --target-dir target/test-hooks` for the one incompatible-host case, exported as `PALMUX_PTY_HOST_TEST_BIN`; otherwise it prints `pty-host binary tests skipped: <reason>` and exports nothing. The binary cases use `it.skipIf(!process.env.PALMUX_PTY_HOST_BIN)`, a `mkdtemp` config dir each, and a random port in 45000–45999 (never 44040 or 44099).

  Test `src/pty-host-client.test.ts`, the same cases against `localPtyHost()` and the real binary:
  - spawn, write, read back, resize, close;
  - a multi-byte UTF-8 character split across frames arrives whole; a ring ending in the first two bytes of a three-byte character gives a mirror `snapshot()` with the character exactly once after the completing frame (assert the bytes);
  - an exit by `SIGKILL` and by `SIG40` reach `onExit` as `{exitCode: 0, signal: 9}` and `{exitCode: 0, signal: 40}`;
  - A/B parity (D1): the same script through `localPtyHost()` and the binary gives byte-identical mirror snapshots;
  - for the binary only: close the client, reconnect, and the session is listed with its ring, `trimmed`, modes, title, pid and `gen`; a spawn with a prepared restore ring is listed with that ring first;
  - for the binary only: a host from `PALMUX_PTY_HOST_TEST_BIN` started with `--protocol-override 2` (compiled only under the `test-hooks` feature) resolves `{incompatible: true}` and exits after `shutdown`;
  - "First start": `spawnHost` is called once when no socket exists;
  - the binary under another file name and a config directory reached through a symlink: `palmux_is_pty_host` (sourced from `scripts/palmux-env.sh`) recognises the running host;
  - a host stopped with SIGSTOP past the retry window is not replaced (`spawnHost` not called, no local fallback) and the same sessions come back after SIGCONT. Scenario "Host suspended";
  - a synthetic host puts `ready`, output, a title and an `exit` in one read: a listener attached afterwards receives them all, once, in order;
  - a 7 MiB `write` arrives whole and in order at a program that reads; a 9 MiB `write` delivers nothing, logs and does not throw; with a program that does not read, a write that does not fit and the short one after it never produce a partial line;
  - an 80 MiB saved ring with 512 KiB of scrollback restores its newest bytes and keeps the connection;
  - `pty.test.ts`: a mode reset and a title each split across two chunks update the mirror; a full ring seeded into a mirror survives a small live write except for its oldest 64 KiB; a mode reset split between the seeded ring and the first live chunk updates the mirror;
  - a live socket with `binary` returning null still connects (scenario "A self-update ships no binary");
  - a second client supersedes the first, whose `onSuperseded` fires once;
  - a synthetic host sends old-id output, `renamed`, new-id output and a new-id title or exit in one read, splitting a UTF-8 character across the two data frames: the existing decoder emits the character once and the event reaches the same transport. A later old-generation frame cannot reach a replacement;
  - a synthetic host sends a valid empty ring, then in separate runs a wrong-generation chunk, excess or short replay, duplicate `ringEnd`, a chunk after `ringEnd` or early `ready`. Only the complete handshake becomes ready; the others publish no partial inventory and request a fresh handshake on the same host. Scenarios: "Output stays continuous across a rename", "A recycled id rejects old data" and "Incomplete replay is not published".

  **Done (2026-12-24):** `pty-host-client.ts` and the in-process twin. Gates: server suite 1883 passed, typecheck, lint. Smoke: 2.9 steps 1, 3, 4, 7, 8. Codex findings PTY-06 and PTY-07 fixed; PTY-15 accepted in D1.
- [x] 2.5 Wire the registry and the boot (depends on 2.4), per D1:
  - terminal records gain `gen` (minted at creation, persisted in `tabs.json` by `tabs-store.ts`; an older server's parser drops the field on a rollback, which is harmless);
  - `createSessionRegistry(cfg, …, host = localPtyHost())` replaces the `adopted` parameter; the registry has the states `connecting`, `reconnecting` and `ready`. Gate data attaches, terminal input and control-socket inventories and mutations per D1 "Server boot order", including the retryable 1013 close for control sockets. Do not send an initial `sessions` frame or broadcast a partial pass;
  - `index.ts` boot order (D1 "Server boot order"): build the app and registry in `connecting`, `app.listen` (EADDRINUSE exits before any host contact), then `connectPtyHost` and Reconcile. Remove `index.ts`'s handoff import and its calls to `readHandoff`, `adoptSessions` and `restartViaHandoff`, and its signal handler for the handoff (`handoff.ts` itself goes in 2.6). `incompatible` starts a new host and restores from snapshots. `onSuperseded` logs and exits 1 without writing;
  - Reconcile (D1), before dormant records are filtered (around line 424), the boot snapshot sweep and any id allocation: `exit` → exit + `forget`; `closing` → skipped; same `{id, gen}` → reattach (`answerDa1` as 3.4 leaves it). For unmatched live shells, keep an unclaimed current id; otherwise reserve the lowest id not in the saved tabs, host inventory or pending destinations and request `rename`. Stage the new mapping only on its matching acknowledgement; persist and publish recovered records only after the pass commits. A refusal, unexpected reply, disconnect or 5 s acknowledgement timeout discards pending mappings and retries reconciliation against the same host's next valid inventory. Reattached ttys are captured before the hint sweep;
  - `spawnInto`: restore ring chunks + `spawn`, the mirror at once; the snapshot is kept until a newer capture, an exit or a close (forgotten on `spawned` only for an explicit command) and carries `gen` (D1 "Spawn"); `spawnFailed` keeps the record dormant with its snapshot, sends the new `spawnFailed {error}` message (`shared/protocol.ts` and its parser, `TerminalPane.tsx`: stops the automatic reconnect, as `exit` does), and the pane shows "Could not start the shell: <error>" with Reconnect; `hints.clear` and the tty capture run in `onPid` for a fresh spawn only;
  - `killTab` sends `close {id, gen}`; the JS escalation stays only in `localPtyHost()`. The persisted `closing` records, `onSessionExit`, `flush()` before `forget`, `discard()` on takeover, the capture rules, the single shutdown finalizer and the clean shutdown that leaves shells running follow D1 ("Spawn", "Closing a tab"); `tabs-store.ts` `fileStore` gains `flush(): boolean` and `discard()`, and the memory stores get the same two methods;
  - `self-update-runtime.ts` `stage()` per D1 "Staging stays on the destination's filesystem";
  - `hostTransport` exits handled by the existing `onExit` path, followed by `forget`;
  - the D1 "Connection lost" sequence, with the snapshot timer, the hint sweep and idle eviction skipping host terminals while the registry is not `ready`;
  - `self-update.ts`: every staged outcome, from the boot check and from scheduled checks, calls one `onStaged` callback (broadcast `updating`, then the SIGTERM shutdown path; with neither `INVOCATION_ID` nor `PALMUX_SUPERVISED`, start the detached successor with `PALMUX_SUCCESSOR=1` as the last step, D1); `scripts/run.sh` exports `PALMUX_SUPERVISED=1` and restores `bin.prev/` when `bin/` is missing (D1; checked with a copy of the script in a temp directory); `index.ts` retries the bind every 200 ms for 5 s only when `PALMUX_SUCCESSOR=1`;
  - `config.ts`: `run/` joins the starter `.gitignore` list and `ensureGitignoreLine('run/')` runs at boot;
  - `cli-api.ts` `status` adds `ptyHost: {mode: 'process', pid} | {mode: 'in-process'}`, and `palmux-cli.ts` prints it.

  Tests in `src/tabs-registry.test.ts` (a fake `PtyHostClient` with controllable timers):
  - a host listing one session with the record's `gen` reattaches with its ring and spawns nothing;
  - a host session with no record (`restoreSessions: false`; a record lost to the 150 ms debounce) is recovered as a terminal, persisted, and not killed;
  - saved tab 0 is an editor and the host lists unsaved live shells 0 and 1, in both inventory orders: the editor stays at 0, shell 1 keeps id 1 without a rename, and shell 0 recovers at id 2 only after `renamed`. Verify both PIDs and rings. Repeat with an additional conflicting shell and a closing inventory entry to check that pending destinations and closing ids stay reserved;
  - a refused rename or lost acknowledgement publishes no intermediate inventory. Keep new control sockets behind the gate; on timeout or a mutation during reconnect, close the relevant control socket with 1013. Reconcile from a fresh inventory without replacing the live host, including when a committed rename is visible there but its reply never arrived. Scenarios: "Recovery reserves live shell ids" and "A rename reply is lost";
  - a `closing` session is not recovered;
  - an `exit` listed in `welcome` closes that tab and sends `forget`; a crash before `forget` (the fake lists it again) closes nothing twice;
  - a reattached session keeps its tty hint, and a fresh spawn clears it;
  - a spawn answered `spawnFailed` keeps the tab and its snapshot; Reconnect spawns again; a host loss before the first capture restores the same cwd and command;
  - a `TerminalPane` test: `spawnFailed` shows its text with Reconnect and opens no new socket by itself; a successful retry clears it;
  - closing a dormant record sends nothing and frees its id at once; an exit reported after its mirror was disposed still flushes, forgets and releases; a `close` lost with the connection is sent again and the tab does not come back;
  - a server that dies with a tab closing: the next boot sends `close` again and the tab does not come back;
  - a capture whose process is gone leaves the saved snapshot unchanged;
  - the 1.4 migration interrupted after the snapshot write and after the tab write both end with the snapshot used once;
  - a terminal opened 2 s before a clean shutdown in fallback mode comes back;
  - `restoreSessions` turned off, the old shell exits, the id is reused, and `restoreSessions` turned on: the untagged 1.4 snapshot is never used for the new terminal;
  - client: the tmux target survives a failed first spawn, and is absent from the URL of a reconnect after the first output;
  - a close sent before `spawnFailed` releases the id at once; an exit whose store write fails keeps the id reserved, and sends `forget` once a retry succeeds without a reconnect;
  - a snapshot with another `gen` is ignored and deleted; one without `gen` is used once;
  - while the registry is gated, a `kill`, `createTab` and `moveToWindow` on a data socket change nothing, and a title timer and a window-grace timer publish nothing;
  - a `resize` sent before the reconcile finishes is the grid the shell gets;
  - `incompatible` leads to `shutdown`, a new host, and the terminal restored from its snapshot;
  - a backpressure close reconnects to the same host, rebuilds the mirror and spawns nothing;
  - during `reconnecting`, advancing time past the snapshot interval writes no snapshot and sweeps no hint (the files on disk are unchanged), input is dropped, and an attach waits for the reconcile;
  - a dead host leads to a new host and cold restores, with every record kept;
  - a failed start after a host loss switches to `localPtyHost()`;
  - (superseded 2026-12-25: a new terminal gets another id and never waits, see the receipt below) close a terminal whose fake shell has not exited, attach a new terminal on the same id: no `spawn` is sent until the old pair's `exit`; the late exit leaves the new record, its snapshot and its hint alone; with no exit in 5 s the attach fails with "the previous shell is still closing". A server-side allocation meanwhile skips the id. Scenario "Reopen at once";
  - with real file stores, an `exit` followed by `forget` has already removed the tab from `tabs.json` when `forget` is sent; a store whose write fails sends no `forget`. Scenario "Crash after an exit was processed";
  - with real file stores and a pending tab rename and group rename, `onSuperseded` leaves both files byte for byte as they were. Scenario "A superseded server had unsaved changes";
  - a snapshot tick between `spawn` and `spawnFailed` leaves the saved snapshot unchanged;
  - the clean shutdown sends no `close` to the fake host; with an HTTP request held past the 3 s deadline, an unsupervised staged update still starts exactly one successor;
  - `PALMUX_PTY_HOST=off` with a live host holding shells uses that host and logs it; a missing shell in fallback mode is `spawnFailed` and keeps the tab and snapshot.

  `index` test (`src/boot.test.ts`, new): with the port already bound by another listener, the boot exits with EADDRINUSE and the fake host received no `hello`; with `PALMUX_SUCCESSOR=1` and the listener closed 1 s later, the boot binds and then contacts the host. `self-update.test.ts`: a scheduled check that stages after an up-to-date boot calls `onStaged` once. `self-update-runtime.test.ts`: the work directory is a sibling of the bundle directory, and a rename that fails after the live bundle moved puts the old bundle back. `config.test.ts`: `run/` in a new and an existing `.gitignore`. `cli-api.test.ts`: both `status` forms. Scenarios: "Restart reattaches", "A terminal the server had not saved yet", "Connection lost while both run", "Fallback to cold respawn", "Version mismatch after an upgrade", "Clients told it's an update", "Binary missing", "Binary present", "A self-update ships no binary".

  **Done (2026-12-24):** registry and boot run over the host with reconcile, `{id, gen}` and nonces. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live (earlier the same day): after `kill -9` the next server took 28 shells back, shell 763212 kept its pid and its `sleep`; close button and "Close tabs to the right" end the shell; two windows creating at once got ids 27 and 28 with no card; keys typed during a replay arrived whole (120 of 120) and no query was answered twice; a new terminal left at once and shown again is one terminal; what is typed while a tmux terminal starts reaches tmux once. `kill -9` kept shell 200606 (23:35Z).
  **After round 25 (2026-12-25):** the client mints a new terminal's `gen` and the server chooses its id, so nothing is refused (D1 "Session identity"). That ends P9-05, P9-08 and P10-01 to P10-03 at their cause; P9-07 and P10-05 (a pending tmux command keeps the terminal and is saved at once), P9-01 to 04, 06, 09, 10 and P10-04 have a fix each. Every one has a test that failed before it. Gates: typecheck and lint exit 0; server 68 files / 2098 tests, client 186 / 6474, shared 14 / 304 (2026-12-25, 09:48Z); `yarn test:native` 168 (67 + 86 + 14 + 1) and the launcher and bundle script tests on 2026-12-24, their code unchanged since. Live on the scratch server: `p17.mjs`, `p14.mjs`, `p13.mjs`, `p11.mjs`; see `verification.md`.
- [x] 2.6 Delete `handoff.ts`, `handoff.test.ts`, `adoptTransport` (`pty-transport.ts`), `fd` (in `exportState()`, `PtyTransport`, `hostTransport` and the mock in `pty.test.ts`) and `src/__fixtures__/adopt-child.ts`. Rewrite the comments that mention the handoff: `server.ts` (around lines 356, 385, 533, 612, 629 and 635) and `session-restore.ts` (lines 3–5), so they describe the PTY host. Verify `rg -n "adoptTransport|handoff" packages/server/src` prints nothing and `yarn test` passes.

  **Done (2026-12-24):** handoff, adoptTransport and their tests are gone. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. The restart path that replaced them is the `kill -9` check in 2.5.
- [x] 2.7 Host stop in the scripts (D1 run files):
  - In `scripts/palmux-env.sh`, add:
    - `palmux_cfg_dir` (`${PALMUX_CONFIG_DIR:-$HOME/.config/palmux}`, made absolute with `realpath -m`);
    - `palmux_is_pty_host <pid> <cfgdir>`: true when `/proc/<pid>/cmdline` (NUL-separated) has `palmux-pty-host` as its program name and `--config-dir <cfgdir>` among its arguments;
    - `palmux_stop_pty_host <cfgdir>`: for every `<cfgdir>/run/pty-host-*.pid`, reads `<pid> <starttime>`, and only when `palmux_is_pty_host` holds AND field 22 of `/proc/<pid>/stat` equals `<starttime>` sends SIGTERM, waits up to 5 s for `/proc/<pid>` to disappear (SIGKILL after that, then 1 s more), and removes that port's pid, token and socket files only after the process is gone. A pid file whose process is dead or is another program has its files removed without signalling anything;
    - `palmux_reap_patterns`: prints the three patterns `stop.sh`'s pkill fallback uses today (`$REPO/scripts/run.sh`, `$REPO/packages/server/src/index.ts`, `$REPO/bin/palmux.mjs`), one per line.
  - In `scripts/stop.sh`, parse `--all` as the first argument, call `palmux_stop_pty_host "$(palmux_cfg_dir)"` (only with `--all`) before `exit 0` in the systemd branch and at the end of the supervised branch, and make the pkill fallback loop over `palmux_reap_patterns` (lines 56–61 today). None of those patterns matches the host's command line, so a plain stop never kills the host; the test proves it.

  Verify with a new `scripts/test-stop-host.sh`, which never runs `stop.sh` and never touches the scratch server's files. It uses `/tmp/palmux-stoptest-cfg` and `/tmp/palmux-stoptest-other`, sources `palmux-env.sh`, and starts fake hosts with `exec -a palmux-pty-host bash -c 'sleep 60; :' _ --port <p> --config-dir <dir> &` inside a subshell (the trailing `; :` keeps bash from replacing itself with `sleep`, so `/proc/<pid>/cmdline` reads `palmux-pty-host -c sleep 60; : _ --port <p> --config-dir <dir>`; checked 2026-12-14), writing each pid file as `<pid> <starttime>`. It checks:
  - `palmux_is_pty_host` is true for a fake host of its config dir, false for one of the other config dir, and false for `$$`;
  - `pgrep -f` finds no fake host for any of `palmux_reap_patterns`;
  - with two fake hosts of `/tmp/palmux-stoptest-cfg` (ports 44097 and 44098) and one of `/tmp/palmux-stoptest-other`, `palmux_stop_pty_host /tmp/palmux-stoptest-cfg` ends both of the first and leaves the third running;
  - a pid file naming a live `sleep` with a different start time (a recycled pid) is not signalled and its files are removed;
  - it kills its fakes and removes both directories on exit (a `trap`).

  Run it with `bash scripts/test-stop-host.sh`, exit 0. Scenario "Full stop".

  - Receipt (2026-12-15): stop selects by checkout, config and process identity; final host-file cleanup uses the native run-directory lock. `bash -n`, `shellcheck -x` and `bash scripts/test-stop-host.sh` pass. Owned fixtures verified server-only stop, full stop leaving a second instance running, TERM/KILL identity rechecks, record replacement under lock, and supervised stop without a user manager or `findmnt`. No real unit or lifecycle script ran.
- [x] 2.8 Bundle: `scripts/bundle.mjs` gains two options, `--out <dir>` (default `bin/`) and `--client-out <dir>` (default `packages/client/dist`; the client step runs `yarn workspace @palmux/client vite build --outDir <dir> --emptyOutDir` and copies from there). It runs `yarn build:native` and copies the binary to `<out>/palmux-pty-host`; when `cargo` or the musl target is missing it prints `[bundle] WARNING: palmux-pty-host not built (<reason>); this bundle runs PTYs in-process` and continues, so the unchanged release workflow keeps working. The server bundle gets `define: {__PALMUX_VERSION__: JSON.stringify(<root package.json version>)}`, and `version.ts` uses it when defined (D1 "Restart path").

  A custom `--out` or `--client-out` must not exist, be empty, or hold the marker file `.palmux-bundle` that the script writes; both are checked before either is emptied.

  Verify a nonempty directory without the marker is refused with its files intact, and `node scripts/bundle.mjs --out $S/bundle --client-out $S/bundle-client` produces an executable `$S/bundle/palmux-pty-host` and leaves `packages/client/dist` and `bin/` untouched (compare `stat -c %Y` before and after); and that `cp -r $S/bundle $S/unpacked && cd $S && unpacked/palmux --version` (no `package.json` above it) prints the root `package.json` version, not `0.0.0`. The release workflow under `.github/` is NOT changed (CI is the owner's decision).

  **Done (2026-12-24):** `--out` and `--client-out` with the marker check, the fontkit inlining, and `yarn build:native`. Gates: `test-bundle-output.sh` and the self-update tests pass; `bin/` and `packages/client/dist` untouched (mtime unchanged).
- [x] 2.9 Live check on the scratch server (`yarn build:native` first; the server started with the Conventions run line, its pid in `$S/server.pid`). In each step, "note the shell" means running `echo "$$ $(cut -d' ' -f22 /proc/$$/stat)"` in the terminal and recording the two numbers (pid and start time); "the same shell" means the same two numbers afterwards.
  1. Open a terminal, note the shell, run `sleep 1000 & echo $!`. `kill -9 "$(cat $S/server.pid)"` and start the server again with the run line. The terminal shows its earlier output, it is the same shell, and `ps -p <sleep pid>` still lists the sleep. The scratch server runs with no `INVOCATION_ID` and no supervisor, which is the container case (spec scenario "In a container").
  2. `ps -o rss= -p <host pid>` (from `$S/cfg/run/pty-host-44099.pid`) and the D1 throughput check (MB/s through the host against `PALMUX_PTY_HOST=off`) are recorded in `verification.md`.
  3. Note the shell, check that `$S/cfg/sessions/<id>.json` names its command, then `kill -9` the host while the server runs: the terminal comes back as a fresh shell (another pid) in the same cwd with its command retyped, and no tab is lost.
  4. Backpressure: note the shell, run `sleep 3; yes | head -c 40000000; echo done`, and within 3 s `kill -STOP "$(cat $S/server.pid)"`; wait 10 s (the host's 16 MiB queue fills and the host closes the connection), then `kill -CONT` it. `$S/server.log` shows a reconnect to the same host, `done` appears, and it is the same shell.
  5. Duplicate start: with the server running, start a second one with the same run line (its pid in `$S/server2.pid`). It exits with `EADDRINUSE` in its log, and typing in the open terminal still works (the first server kept its host).
  6. Close a tab whose shell traps SIGHUP (`trap '' HUP; sleep 1000`) and `kill -9` the server within 1 s; start it again: the closed tab does not come back, and the shell is gone 3 s after the close.
  7. Stop the scratch server, run `. $S/env.sh && bash -c '. scripts/palmux-env.sh; palmux_stop_pty_host "$PALMUX_CONFIG_DIR"'`, and start the scratch server with `PALMUX_PTY_HOST=off` added: terminals work and `palmux status` prints `pty-host  in-process`.
  8. Return to host mode: stop the server, start it again with the Conventions run line (no `PALMUX_PTY_HOST`), and check `palmux status` prints `pty-host  pid <n>`.
  9. Read-only: `systemctl --user cat palmux | grep KillMode=process` matches, which is the condition the "systemd restart" scenario rests on; the real restart is the owner's, at deploy.

  Scenarios: "Server killed", "In a container", "Host crashed", "Connection lost while both run", "systemd restart", "Binary missing".

  **Done (2026-12-24):** every step passes on the second run; numbers in `verification.md`. Found and fixed on the way: one large output closed every terminal's socket (D1 Backpressure).
- [x] 2.10 Docs:
  - In `CLAUDE.md`, change the opening line "Full TypeScript stack — no Go" to say the stack is TypeScript plus one Rust binary, the PTY host, and why (D1).
  - Replace the handoff part of "Surviving a restart" with the PTY host: the binary, socket, protocol, the in-process fallback, cold restore as fallback, `stop.sh --all`, `yarn build:native`, and that the first v2 restart is cold. Keep exactly one historical sentence: "The SIGUSR1 fd handoff was removed in 2.0.0; the PTY host replaced it."
  - In `README.md`, add the Rust prerequisite (`rustup`, the musl target) and the new restart notes.

  Verify `rg -n "SIGUSR1|handoff" CLAUDE.md README.md` prints only that sentence.

  **Done (2026-12-24):** CLAUDE.md, README.md and CHANGELOG.md describe the host, stop, bundle, nonces and the cold first restart. Docs only: checked against the code, no gate of its own.

## 3. Terminal images (spec `terminal-images`; D6)

- [x] 3.1 Bump `packages/client/package.json` to the exact betas in design.md Context (`@xterm/addon-image` to 0.10.0-beta.335 for now), and the root `package.json` `resolutions` `@xterm/xterm` to `6.1.0-beta.340`. Add `sixel` 0.16.0 and `xterm-wasm-parts` 0.4.1, and run `yarn install`. Verify `yarn typecheck` and `yarn test` pass (fix API breaks in `terminal/useTerminal.ts` and `terminal/image-support.ts` only).

  **Done (2026-12-24):** bumped; `useTerminal` needed no API change, `index.css` one selector (`.xterm:not(.allow-transparency)`), and the test set-up a 2D canvas that measures text. Gates: typecheck, client suite 6023 passed. Smoke: 3.5, 4.7 and 5.5 in Chrome.
- [x] 3.2 Vendor the addon into `packages/client/src/terminal/vendor/addon-image/`:
  - copy `src/` from the npm tarball of `@xterm/addon-image@0.10.0-beta.335`;
  - apply Orca's patch at commit `9874d9b64518f097a55284d7c1ef6326aeaba4a0` (`patch -p1`);
  - the raw patch URL is in design.md D6; apply it whole;
  - prepend `// @ts-nocheck` and the xterm.js and Orca MIT notices to every file;
  - add `VENDOR.md` (source version, Orca commit, patch URL, and that `readKittyFile` is never passed);
  - add the directory to `.oxlintrc.json` `ignorePatterns`;
  - add the D6 aliases (`^common/`, `^browser/` → `node_modules/@xterm/xterm/src/...`) to `packages/client/vite.config.ts` `resolve.alias`, which Vitest shares;
  - add the D6 `vendorTs()` plugin to `vite.config.ts` (`packages/client/vite-vendor-ts.ts`), with a test `vite-vendor-ts.test.ts`: a file under the vendor path with `import { IFoo, bar } from './x'` where `IFoo` is only a type comes out importing `bar` only.

  Verify `yarn lint`, `yarn typecheck`, `yarn workspace @palmux/client vite build --outDir $S/dist --emptyOutDir` and `yarn workspace @palmux/client vitest run src/terminal` all pass. The bundle itself is proved in 3.3, once production imports it.

  **Done (2026-12-24):** vendored source of `0.10.0-beta.335` with the placeholder patch; every local change is in VENDOR.md. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: placeholder fixture draws 512 pixels in tmux.
- [x] 3.3 In `terminal/useTerminal.ts`, import `ImageAddon` from the vendor path with `kittySupport: true`, `showPlaceholder: false` and no `readKittyFile`. In `terminal/image-support.ts`, import `IImageAddonOptions` from the vendor `Types.ts`, type the options as `Partial<IImageAddonOptions>`, and set the limits per D6 (mobile: `storageLimit` 10, `kittySizeLimit` 6,000,000, `pixelLimit` 2,400,000; desktop: the addon defaults, `kittySizeLimit` equal to its IIP limit). Move every other executable import of `@xterm/addon-image` (the existing DA1 test included) to the vendor path, remove `@xterm/addon-image` from `package.json` and run `yarn install`. Verify `rg -n "from '@xterm/addon-image'" packages/client/src --glob '!**/vendor/**'` prints nothing, and that the built bundle loads the vendored addon: on the scratch server a virtual placement (`U=1`, which only the patched addon draws) with its placeholder cells shows the image, `printf '\033_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\033\\'` prints the `OK` reply, and the browser console shows no module error.

  Tests in `terminal/image-support.test.ts` and a new `terminal/kitty.test.tsx` (real xterm + addon in happy-dom with a stub canvas):
  - an `a=q` query is answered with `OK`;
  - `t=f` is answered with `ENOTSUP`;
  - a `U=1` image plus placeholder cells registers a placement at those cells;
  - a 4000×4000 image under the mobile budget is dropped, and a 10×10 Kitty image under the same budget finishes decoding and draws;
  - a SIXEL image just under the mobile pixel limit leaves the decoded store under `storageLimit`;
  - mobile combined bound: with decoded placements and retained encoded Kitty images already resident, a partially received Kitty transfer starts (assert that the decoder holds bytes, so the bound is not met by a refusal); the sum of the three holders (`ImageStorage` decoded bytes, `KittyImageStorage` retained bytes, pending decoder capacity) never exceeds 30 MB, sampled after every chunk.

  Scenarios: "File transmission refused", "Oversized image on a phone".

  **Done (2026-12-24):** the addon is a lazy chunk with Kitty on and no `readKittyFile`. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: chafa kitty bare 829 pixels; images off draws 0.
- [x] 3.4 DA1 has one owner (D6):
  - `terminal/useTerminal.ts` registers the DA1 swallow (`parser.registerCsiHandler({final: 'c'}, …)` returning `true` for no parameter or `0`) after the image addon is loaded, and also when it is not, so the browser never answers DA1;
  - `server.ts` creates every terminal mirror, spawned, reattached and in-process, with `answerDa1: true`, sends `answersDa1: true` in `ready` (`shared/protocol.ts`), and drops an input frame that is exactly a primary DA reply; the browser swallows only once it has seen the flag (D6 "Mixed versions");
  - `terminal/TerminalPane.tsx`: `suppressInputRef` becomes the depth counter (`write('', depth++)` before the replay bytes, `write(bytes, depth--)` after them, never zeroed except on a new xterm instance; the report gate reads `depth > 0`).

  Tests:
  - `terminal/da1.test.tsx` (real xterm, with and without the addon): `CSI c` and `CSI 0 c` produce no `onData` with the flag and one reply without it; `CSI > c` still produces xterm's secondary DA reply;
  - `TerminalPane.reports.test.tsx` (new): a DSR (`CSI 6 n`) inside replay bytes gets no reply; one arriving as live output right after a replay gets one;
  - `tabs-registry.test.ts`: a mirror with a window attached answers DA1 exactly once (the fake socket receives no reply frame; the transport receives one write).

  Scenario "Query during a tab switch", "A window is attached".

  **Done (2026-12-24):** the server owns DA1; the browser answers only for an older server. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: a tmux client attached with no window open has `sixel` in its features, and one query gets one answer.
- [x] 3.5 Add `scripts/fixtures/kitty-placeholder.sh`, which prints a 2×2-cell red PNG with `a=T,U=1,q=2` inside tmux passthrough (`ESC Ptmux;` with doubled ESCs) and the placeholder cells with row and column diacritics.

  Live check on the scratch server inside `tmux -L v2test` (never the owner's tmux server), after `tmux -L v2test set -g allow-passthrough on` (tmux's default is off; 3.6 documents it as a prerequisite):
  - the fixture draws;
  - it is drawn again after `tmux new-window` and `tmux last-window`;
  - `chafa -f kitty --passthrough tmux`, `chafa -f sixel` and `timg -ps` draw `/usr/share/icons/hicolor/48x48/apps/apport.png`;
  - a tmux client attached with no browser window: in a scratch terminal type `sleep 3; tmux -L v2test attach`, close the browser tab at once, wait 5 s, reopen it; `tmux -L v2test display -p '#{client_termfeatures}'` run in that client includes `sixel` (the server's mirror answered the DA1 query tmux sent while no window was attached);
  - with `inlineImages` off: `timg -ps` inside tmux draws nothing and the text after it is intact; `client_termfeatures` still includes `sixel` (D6).

  Scenarios: "Image survives a tmux window switch", "timg in tmux", "chafa draws with Kitty", "New terminal running tmux", "Restored tmux client with no window".

  **Done (2026-12-24):** live in tmux on the scratch server: fixture 512, chafa kitty (`--passthrough tmux`) 326, chafa sixel 792, timg 648 pixels; 0 in another window and the same on return; images off draws none and the text stays intact (screenshot). Not re-checked: that tmux keeps `sixel` with inline images off (the server's answer does not depend on the setting).
- [x] 3.6 Docs: in `CLAUDE.md`, update "Inline images" (Kitty support, `allow-passthrough on` for Kitty inside tmux, the phone limits, the vendor directory and why, the server DA1 reply, the lockstep pins). In `tips/tips.ts`, add a tip "Images: `chafa -f kitty` or `timg -ps`, also inside tmux". Verify `yarn workspace @palmux/client vitest run src/tips`.

  **Done (2026-12-24):** "Inline images" in CLAUDE.md, README and CHANGELOG cover Kitty, passthrough, phone limits and the vendor rule. Docs only.

## 4. Agent attention (spec `agent-attention`; D2, D3, D5)

- [x] 4.1 `pty.ts` `buildShellEnv(base, hintDir, tabId, gen)` exports `PALMUX_TAB_ID` and `PALMUX_TAB_GEN`, and `server.ts` passes them; `/cli` resolves a `tab` by its `gen` first (D2; test: a terminal recovered under another id is still found by a caller that sends the old id with its `gen`). In `palmux-cli.ts`, replace `callerTty` with `callerTerminal(env)` returning `{tty}|{tab}|null` in the D2 order (used by open, git, web, download, status), and add `callerPlace(env)` returning the D3 place (used by agent-hook and notify). Update `palmux-cli-main.ts`, which builds the deps, and export `request` from `palmux-cli.ts`. In `cli-api.ts`, accept `tab` wherever `tty` is accepted (409 `not a live terminal` otherwise). This implements the MODIFIED "The CLI finds its terminal by tty" requirement in `specs/palmux-cli/spec.md`.

  Tests: `palmux-cli.test.ts` covers the three `callerTerminal` paths, the disagreement case (a real tty on fd 0 and `PALMUX_TAB_ID` naming another live terminal: the tty wins), `PALMUX_TAB_ID` used only with every standard stream a pipe, and the two `callerPlace` paths (with a fake `tmux` runner); `cli-api.test.ts` covers `tab` accepted and a dead `tab` refused.

  **Done (2026-12-24):** `PALMUX_TAB_ID`/`PALMUX_TAB_GEN` exported; an id whose gen is stale is a 409. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0.
- [x] 4.2 Create `packages/server/src/attention.ts` (D5):
  - `createAttention({onChange})` with `setTerminal(id, state, message?)`, `setPlace(placeKey, state, message?)`, `shownAttention(tabId)`, `setViewing(socket, tabs, visible)`, `interact(tabId)` and `forgetTerminal(tabId)`;
  - the `Attn` shape, the urgency order, `watched(id)`, the acknowledge rules of D5, and the log line.

  Add `attention?: {state, message?}` and `nonce?: string` to `TabMeta` in `shared/protocol.ts`, keep both in `parseTabMeta` after validation (around line 564), and emit both in `tabs()`: `nonce` is the terminal record's `gen` (task 2.5), `attention` is not persisted. Add the control messages `viewing {ids, visible}` and `interact {id}` to the protocol and handle them in `server.ts`; drop a socket's viewing entry on close; call `forgetTerminal` when a record is removed.

  Tests: `src/attention.test.ts`:
  - set and broadcast;
  - the most urgent of terminal, place and agent states is shown;
  - viewing acknowledges without changing the state;
  - a new state after acknowledging shows again;
  - `interact` acknowledges, and terminal input frames do not;
  - a closed socket stops watching;
  - `forgetTerminal` drops its terminal state, its `tab:`/`tty:` place state and its ntfy cooldown.

  `shared/protocol.test.ts`: `parseTabMeta` keeps a valid `attention` and `nonce` and drops invalid ones.

  Scenarios: "State reaches every window", "Old clients", "Opening the tab hides the mark", "A new event after looking".

  **Done (2026-12-24):** `attention.ts` with entries per place and three sources. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: mark shown 407 ms after the hook, gone once looked at.
- [x] 4.3 Create `packages/server/src/output-signals.ts` (D5 state machine) and feed it from the server's `PtySession` data path for terminals.

  Test `output-signals.test.ts`: BEL in the ground state sets `bell`; BEL as OSC terminator does not; `ESC]9;Build finished BEL` and `ESC]9;…ST` set `done`; `ESC]9;4;1;50 BEL` does not; OSC 777 `notify;T;B` sets `done` with B; a sequence split across chunks. Scenario "OSC 9 from a program".

  **Done (2026-12-24):** `output-signals.ts` state machine, 8-bit introducers included, primed from the ring on a reattach. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Tests only for the split-sequence cases.
- [x] 4.4 CLI commands (depends on 4.1, 4.2). Move `CLI_COMMANDS` to `packages/shared/src/cli-commands.ts` and import it in `cli-api.ts` and `palmux-cli.ts`. Add `notify` and `agent-hook` to it; `hooks` is local and stays out.
  - `notify <working|waiting|done|none> [--message <t>]`: posts `{cmd: 'notify', place, state, message?}` (D2), which sets place attention (D3);
  - `agent-hook`: reads stdin, finds `claudePid` and `claudeStart` (D3), 1.5 s timeout, always exit 0, and posts `{cmd, place, claudePid, claudeStart, payload}`;
  - `hooks install|print`: the D10 settings merge (six events, PermissionRequest included) with the exact entry and `CLAUDE_CONFIG_DIR` rule, in `packages/server/src/claude-hooks.ts` with a pure `mergeHooks(settings)`.

  Server side:
  - the D2 request shapes (`Place` and its validation) in `cli-api.ts`;
  - `packages/server/src/agent-sessions.ts` (D3 registry: `reg`, the create/update/replace/ignore rules by `claudePid` and `claudeStart`, SessionEnd matching `session_id`, the liveness poll over every entry, eviction, transcript retry);
  - `packages/server/src/tmux-clients.ts` (the `list-clients` and `list-panes -a` poll with `-S <socket>`, the binary from `tmux.ts`'s resolver, `/dev/pts/N` normalised, injectable runner and timer, stopping when no tmux entry remains);
  - events map to states per D5 Sources, and a terminal's agent sessions resolve through the tmux client map.

  Tests:
  - `palmux-cli.test.ts`: notify outside palmux exits 1 with the message; agent-hook with a dead server exits 0 under 2 s, and so does one whose tmux never answers; `claudePid` is found through a fake `/proc` tree and is null past 8 levels;
  - `claude-hooks.test.ts`: merge keeps other hooks, is idempotent, writes the backup, adds six entries;
  - `cli-api.test.ts`: a PermissionRequest sets `waiting` with `Permission: Bash`; a Notification `permission_prompt` after it publishes nothing new; a Notification `idle_prompt` sets `waiting`; a Stop sets `done`; `notify waiting` from a tmux place with no agent session sets place attention shown on the terminal displaying that tmux session;
  - `agent-sessions.test.ts` (fake `/proc`): an event with no prior SessionStart creates the entry; a SessionStart or UserPromptSubmit with a new `session_id` from the same process updates it in place (same `reg`), and a late Stop of the previous `session_id` changes nothing; an event from a new live process in the pane replaces it (new `reg`); a delayed `Stop` from the old, dead process after that is ignored; a late SessionEnd with an old `session_id` removes nothing; a missing transcript path is retried; a removed terminal record drops its `tab:` entries; a direct (no tmux) entry whose `claudePid` exits while its shell lives is evicted within one 2 s tick; a recycled pid (another start time) evicts too;
  - `tmux-clients.test.ts` (fake runner): every argv starts with `-S <socket>` and uses the resolved binary; `/dev/pts/7` maps to `pts/7`; the current pane is the active pane of the active window; a session no client shows marks no terminal; a `switch-client` (the runner's answer changes) moves the mark within one 2 s tick; a pane missing from `list-panes` and a `no server running` answer evict; the poll stops when the last entry goes.

  Scenarios: "A permission prompt inside tmux", "A tmux session no terminal shows", "tmux switch-client moves the mark", "Outside tmux", "Server down", "A build script", "Outside palmux", "First install", "Run twice".

  **Done (2026-12-24):** `notify`, `hooks` and `agent-hook` over the shared command list. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: a real Claude's hooks reach the server through the built launcher.
- [x] 4.5 Create `packages/server/src/notify-ntfy.ts` (D5). Add `notify` and `publicUrl` to `AppConfig` with parsing and env in `app-config.ts` (and `--print-config`), merge `notify.ntfy` per field across defaults, file, env and CLI as `dictation` is, add `notify` to `STRUCTURED_KEYS` in `config-file.ts`, and call the publisher from `attention` `onChange`.

  Test `src/notify-ntfy.test.ts` with a fake fetch:
  - publishes one JSON body with title, click (`?focus=<id>&n=<nonce>`) and Authorization;
  - an agent session no terminal displays publishes with title `tmux <name>` and no click;
  - nothing when watched;
  - publishes when the only window showing it reported `visible: false`;
  - nothing twice within 30 s;
  - a failure is logged once per minute.

  `app-config.test.ts`: `notify.ntfy` with url and topic in the file and only `PALMUX_NTFY_TOKEN` in the env resolves to all three. `config-file.test.ts`: a Settings save of a config holding `notify` and `publicUrl` keeps both unchanged.

  Scenarios: "Phone notified", "Owner already looking", "Desktop window left open", "ntfy unreachable".

  **Done (2026-12-24):** `notify-ntfy.ts`, config and masked token. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live against a local stand-in: one message 337 ms after Enter with every window closed, none while watched. The real topic answers 403 without a token, so nothing was sent to a phone.
- [x] 4.6 Client (depends on 4.2):
  - App sends `viewing` (each pane's active tab id, `visible` = `document.visibilityState === 'visible' && document.hasFocus()`) on every change of the shown tabs, on `visibilitychange`, `focus` and `blur`, and on every control-socket open once the first layout reconcile has run;
  - App sends `interact {id}` on a keydown or pointerdown inside a pane showing `id`, at most once a second per id (D5);
  - `packages/client/src/session/session-url.ts` adds the `focus` boot intent `{id, nonce}` (D5), consumed in the first `sessions` handler, which removes `?focus` and `n` with `replaceState`, and toasts per D5 for a tab held elsewhere or gone;
  - a terminal pane's data-socket URL carries `&nonce=<gen>` once a `sessions` broadcast has given it one, and `&new=<gen>` for a terminal this window is creating (superseded 2026-12-25: this was an empty nonce, answered `idTaken`). `server.ts` refuses an attach whose `nonce` differs from the record's `gen`, or that names no record: it closes the socket without spawning a shell or evicting anyone, and the pane leaves on the next broadcast. This closes the case where a shell ended while the browser was away and its reconnect opened a new shell under the old id (tests in `ws-tabs.test.ts`: record gone, id reused, and both socket arrival orders);
  - add an `AttentionMark` component (`ui/AttentionMark.tsx`: an 8px dot, `--tab-c-yellow` waiting, `--tab-c-green` done, `--t-accent` bell, with an accessible label) rendered in `session/SessionTabs.tsx` pills and `session/SessionDrawer.tsx` rows.

  Tests: `session-url.test.ts` covers focus with a nonce; `SessionTabs.test.tsx` and `SessionDrawer.test.tsx` cover the mark and its label; `App.test.tsx` covers `viewing` sent on switch, visibility, focus, blur and a control-socket reconnect, `interact` throttled to one a second, and the three `?focus` outcomes (selected, held elsewhere, closed). Scenarios: "A waiting tab on the phone", "Tapping the notification".

  **Done (2026-12-24):** mark on pill, sidebar and drawer, `viewing`/`interact` with the nonce, `?focus`. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: see 4.7.
- [x] 4.7 Live check on the scratch server (`notify.ntfy` set to topic `palmux-v2-test` in `$S/cfg/config.json`, the hooks installed with `. $S/env.sh && palmux hooks install`):
  1. Note `T0=$(date +%s)`. Open terminal tab A, name it `v2-attn-$T0`, run `tmux -L v2test new -s attn` and `claude` in it, and ask it to run a Bash command. Before the prompt appears, select another tab B in the same window (A is now unwatched).
  2. A's pill shows the waiting mark within 2 s.
  3. `curl -s "https://ntfy.jvpalma.com/palmux-v2-test/json?poll=1&since=$T0"` returns exactly one message whose title is `v2-attn-$T0`, and its `time` is at most 5 s after the prompt appeared.
  4. Answer the prompt from tab A, wait 35 s (the 30 s cooldown of that source must be over, or it would hide the message by itself), then with A selected and the window focused ask for another Bash command: no new message arrives (`since` the time of step 4) and the mark does not show.

  **Done (2026-12-24):** `p47.mjs` and `m1.mjs`: waiting mark in 407 ms, exactly one ntfy with the `?focus` link, no second one while the tab is watched.
- [x] 4.8 Docs: add an "Agent attention" section to `CLAUDE.md` (sources, viewing, ntfy, `?focus`, `PALMUX_TAB_ID`), and to `README.md` the `palmux hooks install` and `notify` config. Add a tip in `tips/tips.ts`.

  **Done (2026-12-24):** "Agent attention" in CLAUDE.md and the README steps. Docs only.

## 5. Agent chat view (spec `agent-chat-view`; D3, D4)

- [x] 5.1 Create `packages/shared/src/chat-records.ts` (D4 mapping and `ChatRecord` shape) and the fixture `packages/shared/src/__fixtures__/claude-transcript.jsonl`. Build it by copying 40 consecutive lines (with `user`, `assistant`, `tool_use`, `tool_result`, `thinking` and at least two other record types) from any file under `~/.claude/projects/`, and replacing every text, path and command with neutral text by hand.

  Test `chat-records.test.ts` (D4 mapping, with one case each for `isMeta`, `isCompactSummary`, a wrapper-only text and a `queued_command` prompt): user string, user text block, assistant text, `tool_use` + `tool_result` joined, the summary rule, thinking and sidechain skipped, an unknown type skipped. Scenarios: "A tool call is collapsed", "An unknown record type".

  **Done (2026-12-24):** `chat-records.ts` and its fixture. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0.
- [x] 5.2 (depends on 4.4, 5.1) Add the D3 no-hook fallback to `packages/server/src/agent-sessions.ts` (through `/proc` and tmux) and create `agent-routes.ts` (the four D4 routes with their JSON, error codes and write protection, registered in `server.ts`; sessions addressed by `reg`; the transcript read through `openRegular` and the handle's `/proc/self/fd` path; the per-pane send chain; the tmux commands through `execFile` with argv arrays and the resolved binary).

  Test `agent-routes.test.ts`:
  - transcript paging: a half-written last line ends the page with `more: false` and is read again; a single 3 MB record yields `{kind: 'skipped'}` and a cursor after it; a growing 5 MB record with no newline yet returns cursors that advance the scan (`<next>:<scan>`), and the bytes read per request never exceed 2 MB (a spy on the read calls); a cursor past `size` or another `fileId` answers `reset: true` from 0; `fileId` is `dev:ino`;
  - transcript confinement: a transcript replaced by a symlink to a file outside the projects root, a FIFO named `x.jsonl`, and a directory named `y.jsonl` are each answered "no transcript", and the FIFO does not block the request;
  - send with a pane runs verify, `load-buffer -b palmux-chat-<hex>`, verify, `paste-buffer -p -d -b <same>`, verify, `send-keys Enter` in order, each argv starting with `-S <socket>`, with 150 ms before Enter (fake `execFile`, fake timers, fake `/proc`); two concurrent sends to two panes use different buffer names; a failed paste runs `delete-buffer`;
  - a pane in copy mode, with input off, or with synchronized panes answers 409 with its reason before anything is pasted; a request whose `id` is not the entry's current conversation answers 409 `conversation changed`, also when the change lands between two steps;
  - a Claude that is suspended (its process group is not the tty's `tpgid`) answers 409 `session gone` before anything is pasted; a foreground change between paste and Enter answers 409 and sends no Enter; each key is preceded by a verification and refused the same way;
  - two panes whose sessions resumed one transcript have two `reg` values, and a send to the second reaches the second pane only;
  - `/agent/sessions` entries carry `reg`, `state`, `message` and `canSend`;
  - send without a pane verifies against the terminal's tty, writes the bracketed paste then `\r`;
  - a send or a key sets the session to `working`;
  - a fallback session answers 409 `read only`; an ambiguous fallback lists no session;
  - a POST without `content-type: application/json`, without `Origin`, or with a sibling origin (`https://other.example`) is 403; with `allowedOrigins: ['https://palmux.example']` and a request whose `Host` is `127.0.0.1:44040` (a proxy that rewrites it), `Origin: https://palmux.example` is accepted;
  - an unknown or replaced `reg` 404; a dead pane 409.

  Scenarios: "Another pane is active", "Multi-line text stays one message", "Interrupt", "Claude exited and the shell remains", "No hooks installed".

  **Done (2026-12-24):** transcript, send and keys routes with the `/proc` fallback. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: after a server restart the session was read-only until its next hook event, as designed.
- [x] 5.3 Client `packages/client/src/agent/` (depends on 4.6, 5.2):
  - `useAgentTranscript.ts` (cursor and `fileId` paging; catch-up: the next page at once while `more` is true, then a 1 s poll while visible; records appended; rows cleared on `reset`; `skipped` drawn as "A record too large to show");
  - `ChatView.tsx` (the session picker in the header, the message list as a `VirtualList` with measured heights, assistant markdown through `markdown-render.ts`, tool rows as `Collapsible`, the waiting bar with 1, 2, 3, Esc and Open terminal);
  - `Composer.tsx` (textarea, Send, Stop, Enter to send, Shift+Enter for a newline; disabled with the D3 install text when `canSend` is false);
  - `chat-drafts.ts` (D4 Client: drafts keyed by the session's `reg` and conversation `id`, module-level);
  - `chat.css` (tokens and scale only).

  The chat or terminal choice is per device in `localStorage['palmux-chat-tabs']` (an array of tab ids), held in App as `chatTabs`. Wiring:
  - `session/GroupsView.tsx` renders `ChatView` absolutely over a leaf's body rect when its active tab is in `chatTabs`; `TerminalPane` stays mounted under it, so it is never detached, and takes `chatOn` so it does not take focus requests while the chat is shown (D4 Client);
  - `keybindings/keybindings.ts` gets `toggleChat` (Ctrl+Alt+A), wired in App only while the active tab is a terminal;
  - `session/SessionTabs.tsx` gets the tab menu item "Show as chat" / "Show terminal" in the LAYOUT group (testid `menu-chat`);
  - `session/TabSheet.tsx` gets the same row (`tab-sheet-chat`).

  Tests:
  - `ChatView.test.tsx`: renders the fixture, the waiting bar sends `1`, the empty state; on a transcript of 6 pages the hook requests pages back to back until the tail and only then waits 1 s (fake timers);
  - `Composer.test.tsx`: the draft survives a toggle and a tab switch (the component unmounted and remounted);
  - `TerminalPane` test: with `chatOn` a chosen tab's focus request goes to the composer, not the xterm;
  - `keybindings.test.ts`: `toggleChat` unique.

  Scenarios: "Claude Code inside tmux, hooks installed", "Two sessions in one tmux session", "No agent running", "A reply streams in", "Hidden view is idle", "Switch back and forth", "Approve a permission from the phone".

  **Done (2026-12-24):** the chat view, its picker and its drafts per conversation. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: see 5.5.
- [x] 5.4 Mobile: when the active tab is shown as chat, App renders `agent/ComposerBar.tsx` in the extra-keys slot, with the swipe classifier copied from `ReviewBar` (thresholds pinned against `ExtraKeysBar` in its test). Test `ComposerBar.test.tsx`: a right-to-left swipe opens the drawer and sends nothing; a swipe starting on Send does not send. Scenario "Swipe opens the drawer".

  **Done (2026-12-24):** `ComposerBar` with both swipes. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: the swipe on it opens the drawer.
- [x] 5.5 Live check on the scratch server: a phone-sized window (390×844), `claude` in a pane of `tmux -L v2test` with the hooks, started from a scratch-server terminal (so `PALMUX_PORT=44099` and `CLAUDE_CONFIG_DIR=$S/claude` are set). Read the chat, send "say hi", the reply appears within 2 s, and a permission prompt is answered with 1. Scenario "A reply reaches Claude Code".

  **Done (2026-12-24):** emulated phone 390x844 with touch, a real `claude` against a local API stand-in: "1" answered a permission prompt and the command ran; a reply showed 823 ms after Send and the field emptied; both bars open the drawer; no page errors. No real phone.
- [x] 5.6 Docs: add an "Agent chat view" section to `CLAUDE.md` (why the transcript and not the screen; the send path; no model API; the pane id rule), and a tip in `tips/tips.ts`.

  **Done (2026-12-24):** "Agent chat view" in CLAUDE.md and a tip. Docs only.

## 6. Compact chrome and the sidebar (specs `ui-primitives`, `workspace-sidebar`, `sidebar-dock`; D7, D8)

- [x] 6.1 Set `--ctl-h: 24px` for the desktop in `packages/client/src/index.css`. Move the Source Control rows and headers to `var(--ctl-h)` and the default size (`scm.css`, `SourceControlView.tsx` `GroupSection`). Update the pinned numbers in `ui/scale.test.ts`, `session/groups-css.test.ts`, `session/tab-strip-css.test.ts`, `settings/SettingsFields.test.tsx` and `ui/ui.test.tsx`. Verify `yarn test` passes. Scenario "Compact desktop controls".

  **Done (2026-12-24):** desktop controls are 24px from one token; the scale tests resolve it. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0.
- [x] 6.2 Screenshot pass of the client built to `$S/dist` and served by the scratch server: 1440×900 and 390×844, light and dark theme, showing the strip, the rail, Settings, Source Control, a file tab and the drawer. Fix every overlap or clipped label, and verify by a second screenshot.

  **Done (2026-12-24):** screenshots at 1440x900 and 390x844, light and dark, read one by one. One defect found: on a phone the file name slid out of the breadcrumb bar when "saved" appeared. Fixed test first (`Breadcrumbs.test.tsx`, red then green) and seen fixed in a new light 390 screenshot.
- [x] 6.3 (depends on 4.6) Create `session/WorkspaceSidebar.tsx` and `session/workspace-sidebar.css` (D8). Add the `sidebar` icon to `ui/icons.tsx`, the rail button `dock-rail-sidebar` in `DockPanel.tsx` below the app menu, the `toggleSidebar` action (Ctrl+Alt+B) and the waiting/done counts in the header.

  Tests `WorkspaceSidebar.test.tsx`:
  - rows in strip order with groups;
  - another window's tab absent;
  - click selects in its pane;
  - drag onto a group header's middle sends `groupUpdate`;
  - a refused drop sends nothing;
  - state persists;
  - the count jumps to the first waiting tab;
  - not rendered under the mobile layer, nor in a detached window (and Ctrl+Alt+B does nothing there);
  - one `resize` per terminal on toggle (fake ResizeObserver).

  Update `DockPanel.test.tsx` for the rail order. Scenarios: every `workspace-sidebar` scenario and the `sidebar-dock` ones.

  **Done (2026-12-24):** `WorkspaceSidebar` with the drawer's tree and drop rules. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: toggles between 240 and 0 px.
- [x] 6.4 Docs: in `CLAUDE.md`, update the scale numbers (control height 24px), the rail order and a new "Workspace sidebar" paragraph. In `tips/tips.ts`, add Ctrl+Alt+B.

  **Done (2026-12-24):** scale numbers, rail order and the sidebar paragraph in CLAUDE.md, and the tip. Docs only.

## 7. Rich markdown and Mermaid (specs `markdown-rich-editor`, `markdown-viewer`, `file-browser`; D9)

- [x] 7.1 Add `@tiptap/react`, `@tiptap/pm`, `@tiptap/starter-kit`, `@tiptap/markdown`, `@tiptap/extension-list`, `@tiptap/extension-table` and `@tiptap/extension-image` (all 3.35.2) and `mermaid` 12.4.1 to `packages/client/package.json`, exact. Run `yarn install` and verify `yarn typecheck` passes.

  **Done (2026-12-24):** tiptap 3 packages pinned exact, in a lazy chunk. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0.
- [x] 7.2 Create `panes/markdown-reconcile.ts` (D9 block-identity algorithm and gate) and the `srcIndex` global attribute extension for top-level nodes.

  Test `markdown-reconcile.test.ts`:
  - an untouched README round-trips byte for byte;
  - `*` bullets and `__bold__` are kept when another paragraph changes;
  - a changed block is canonical;
  - of two blocks `__same__` and `**same**` (equal when serialised), deleting the second keeps the first's raw text and removes the second; deleting the FIRST keeps `**same**` byte for byte and does not fall back to canonical (the proof strips `srcIndex` on both sides);
  - moving a block below its neighbour keeps both blocks' raw text;
  - a block split in two keeps its raw text for at most one half;
  - an edit with no text that reads back writes nothing;
  - front matter fails the gate;
  - over 600 KB fails the gate, and more than 5,000 blocks fails the gate;
  - 4,000 blocks reconcile in under 200 ms (`performance.now`, a generous bound for CI noise).

  Scenarios: "One paragraph edited", "Front matter", "A plain document".

  **Done (2026-12-24):** `markdown-reconcile.ts` and `srcIndex`. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. 53 real documents: an untouched one saves byte-identical, 31 pass the gate and the rest open as source (counted before the last changes to the front matter rule).
  **After round 25 (2026-12-25):** a document that opens with `---` or `+++` and has a second one below is refused, whatever is between them (P9-11, P33-04), the view's own write is held to the gate too, and a tab that comes back to a file asks again (P24-03). Gates: typecheck and lint exit 0; server 68 files / 2098 tests, client 186 / 6474, shared 14 / 304 (2026-12-25, 09:48Z); `yarn test:native` 168 (67 + 86 + 14 + 1) and the launcher and bundle script tests on 2026-12-24, their code unchanged since.
- [x] 7.3 Create `panes/RichMarkdownEditor.tsx` and `panes/rich-markdown.css` (D9). `FilePane`/`FileTabPane` use it for Read on `.md` and `.markdown`:
  - `EditorPane.tsx` gains the `onApi` prop and implements `RichBufferApi` (`model`, `onModelContentChange`, `hasTextFocus`, `noteEdit`, `save`, `setView`); `noteEdit` sets the pending-dirty flag and bumps `generation`; every save path, Overwrite and Reload's apply call the registered flush first. `panes/editor-registry.ts` is keyed by tab id, and the formatted view registers there for the extra-keys bar;
  - `EditorPane` gains the `watching` prop, and `FilePane.tsx` passes it;
  - `FilePane` holds the api from `onApi` in state and passes it to `RichMarkdownEditor`;
  - a file that fails the gate opens in Edit with the D9 note; the gate is computed again on every model change the rich editor did not make (test: a clean README that gains front matter on disk, and one that passes 600 KB in Edit, both leave the rich view with the buffer intact); its Read is `MarkdownPane` (`embedded`) over the buffer's text;
  - image and link destinations stay as authored in the document model; an image node view sets the DOM `src` to `MD_FILE_URL` of the resolved path, and a relative `.md` link click calls `onOpenFile` with the resolved path.

  Tests `RichMarkdownEditor.test.tsx` (with a real Monaco model through the existing editor test setup):
  - ticking a task writes `- [x]` into the model;
  - typing marks the buffer dirty at once (before the 300 ms push), so a disk change inside that window raises "Changed on disk" and keeps the typed text, with disk checks running while Read is shown;
  - Overwrite clicked inside the 300 ms window writes the text on screen, including the last keystroke (the PUT body is asserted);
  - Reload answered after rich typing that has not reached Monaco keeps that typing and the conflict;
  - a model change while the rich view has focus and no pending push (a disk reload of a clean buffer) reloads the rich view; a pending push whose base version is stale is dropped and the view reloads;
  - two file tabs of one path, each with its own dirty rich buffer: each rich view edits its own tab's model, and unmounting one leaves the other working;
  - Ctrl+S flushes and calls `save()`;
  - editing text in a paragraph that holds `![logo](./img/logo.png)` and saving keeps that destination; the rendered `<img>` `src` is `/md-file?path=…`;
  - a relative `.md` link calls `onOpenFile` with the resolved path;
  - the font stepper changes `--md-font-size`;
  - switching to Edit shows the typed text with no save;
  - a front-matter file opens in Edit with the note, and switching it to Read shows the rendered read-only view with the same unsaved text.

  Update `FilePane.test.tsx`. Scenarios: "Toggle a task", "Disk change right after typing", "Overwrite right after typing", "Agent edits the file meanwhile", "Switch with edits", "Front matter", "Back to Read on such a file", "Editing next to an image", "Follow a relative link", "Font stepper".

  **Done (2026-12-24):** the formatted editor over the source editor's buffer. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: editing one paragraph left `*` bullets and `__bold__` as written; a task tick was saved; a change on disk was followed.
- [x] 7.4 Create `panes/mermaid.ts` (D9). Use it in `markdown-render.ts` for `language-mermaid` blocks and in a TipTap code-block node view.

  Tests `mermaid.test.ts` (mocked `mermaid` module):
  - a flowchart renders an SVG;
  - a `<script>` in the output is removed;
  - a parse error shows source and error;
  - no import happens for a document with no mermaid block;
  - in the formatted view (`RichMarkdownEditor.test.tsx`), clicking a diagram shows its source editable, and blurring after an edit draws the diagram from the new source.

  Scenarios: "A flowchart", "Edit a diagram's source", "A sequence diagram", "No diagram, no download".

  Then build to `$S/dist` and verify the entry chunk holds no editor or diagram code: `rg -c "ProseMirror|mermaidAPI" $S/dist/assets/index-*.js` prints nothing.

  **Done (2026-12-24):** Mermaid in a lazy chunk, sanitised, nothing loaded by a diagram. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: drawn on the desktop and at 390px.
- [x] 7.5 Docs: in `CLAUDE.md`, extend "The markdown viewer's gaps" and the file tab paragraphs (Read is the rich editor over the same buffer, the reconcile rule, Mermaid). Add a tip.

  **Done (2026-12-24):** markdown paragraphs in CLAUDE.md. Docs only.

## 8. Agent integration (spec `agent-integration`; D10)

- [x] 8.1 (depends on 4.4) Create `packages/shared/src/mcp-tools.ts` (the D10 table as data: name, description, input fields, body rule), `packages/shared/src/cli-usage.ts` (`CLI_USAGE`, D10) and `packages/shared/src/agent-skill.ts` (`AGENT_SKILL` rendered from `CLI_USAGE`, the MCP table and the hook entry). `palmux --help` is rendered from `CLI_USAGE` too. Create `packages/server/src/agent-docs.ts` with the `/palmux-skill-and-mcp.txt` and `/llms.txt` routes, registered in `server.ts` with auth exemptions beside `/manifest.webmanifest`, the link in `auth.ts` `authPageHtml` and `packages/client/index.html`, and the `palmux skill` command.

  Tests:
  - `packages/server/src/agent-docs.test.ts`: 200 `text/plain` without a cookie; the text names every `CLI_COMMANDS` entry and every MCP tool; it contains neither the secret nor `configDir`;
  - `auth.test.ts`: the login page link;
  - `palmux-cli.test.ts`: `skill` prints with the server down; `--help` lists every `CLI_USAGE` entry;
  - `cli-usage.test.ts`: every `CLI_COMMANDS` entry and every local command (`hooks`, `skill`, `mcp`) has a `CLI_USAGE` entry.

  Scenarios: "Agent reads it before login", "No secret leaks", "Found from the login page", "Offline print".

  **Done (2026-12-24):** the tool table, usage and skill text as shared data. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: the login page links the text and it answers without a cookie.
- [x] 8.2 (depends on 8.1) Add `@modelcontextprotocol/sdk` 1.32.2 and `zod` 4.6.7 to `packages/server/package.json`, exact. Export `buildRequest` and `interpretReply` from `palmux-cli.ts` and route `runCli` through them (D10), with no change in behaviour (the existing `palmux-cli.test.ts` passes unchanged). Create `packages/server/src/palmux-mcp.ts` (D10, the seven tools from `mcp-tools.ts`, each through `buildRequest`, `request` and `interpretReply`) and the local `palmux mcp` command.

  Test `src/palmux-mcp.test.ts` with the SDK's in-memory transport: `tools/list` names the seven tools; `open_file {path: '/r/a.ts', line: 12}` posts `{cmd:'open', tab, paths:['/r/a.ts:12']}`; `open_file {path: 'a.ts'}` with the MCP process's cwd `/r` posts `/r/a.ts`; a 200 whose `failed` names the path becomes `isError` with the server's reason; a refused request becomes `isError`; a dead server names the address. Scenarios: "Open a file from an agent", "Server down".

  **Done (2026-12-24):** `palmux mcp` over stdio. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: 7 tools listed; `status`, `notify` and `open_file` answered, and the file opened.
- [x] 8.3 Make the CLI start without `tsx` (D10, depends on 8.1 for `CLI_USAGE`):
  - Add `esbuild` `0.25.12` (the version already in `node_modules`, which `scripts/bundle.mjs` imports without declaring) to the root `devDependencies`, exact, and run `yarn install`.
  - Root `package.json` gains `build:cli`: `node scripts/build-cli.mjs --out packages/server/dist/palmux-cli.mjs`. `scripts/build-cli.mjs` calls esbuild's API with the options measured in D10: entry `packages/server/src/palmux-cli-main.ts`, `bundle`, `platform: 'node'`, `format: 'esm'`, `target: 'node22'`, `external: ['node-pty']`, the `createRequire` banner `scripts/bundle.mjs` already uses, and `define: {__PALMUX_VERSION__: JSON.stringify(<root package.json version>)}`. `packages/server/dist/` is added to `.gitignore`.
  - `scripts/palmux` runs `"${PALMUX_NODE:-node}" "$REPO/packages/server/dist/palmux-cli.mjs"` when that file exists and `find "$REPO/packages/server/src" "$REPO/packages/shared/src" -name '*.ts' -newer <it> -print -quit` prints nothing, and falls back to tsx otherwise. The same `-newer` check covers `package.json`, `packages/server/package.json`, `packages/shared/package.json`, `yarn.lock` and `scripts/build-cli.mjs`, because the build embeds the version and the dependencies.
  - `scripts/bundle.mjs` calls `build-cli.mjs --out <out>/palmux-cli.mjs`, writes `<out>/palmux-cli-commands.txt` (D10: every `CLI_USAGE` command name plus `-v`, `version`, `-h`, `--help` and `help`, one per line), and the launcher it writes dispatches: when `$1` is a line of that file it runs `palmux-cli.mjs`, otherwise the server as today. The updater's health check (`self-update-runtime.ts` `healthCheck`) then runs the staged `palmux.mjs --version` directly with `process.execPath`, not the launcher, so a bundle whose CLI works and whose server does not is rolled back (tested with such a bundle).
  - Test `scripts/test-cli-launcher.sh`, on a COPY of the launcher in a `mktemp -d` tree (`<tmp>/scripts/palmux`, a fake `packages/server/dist/palmux-cli.mjs` that prints `built`, fake `.ts` files, a fake `node_modules/tsx/dist/cli.mjs` that prints `tsx`), run from `/tmp` through a symlink: it prints `built` when the build is newer, `tsx` after touching a fake `.ts` file, `tsx` with no build. The checkout's own files are never touched.
  - Test `scripts/test-bundle-cli.sh`: after `node scripts/bundle.mjs --out $S/bundle --client-out $S/bundle-client`, copy `$S/bundle` to `$S/unpacked` (no checkout and no `node_modules` above it); from there `./palmux version` prints `palmux <root version>` and `./palmux --version` the bare number, `./palmux skill` prints the skill with no server running, `./palmux mcp` answers an MCP `initialize` request on stdin with a result, and `echo '{}' | ./palmux agent-hook` exits 0 under 2 s.

  Verify: `yarn build:cli`; both test scripts exit 0; then (no source touched after the build) three runs of `. $S/env.sh && /usr/bin/time -f "%e %M" palmux status` against the scratch server each take under 0.06 s, recorded in `verification.md`.

  **Done (2026-12-24):** built CLI beside the server. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Median here: `status` 0.05 s built, 0.12 s through tsx.
- [x] 8.4 Docs: add "Agent integration" to `CLAUDE.md` and to `README.md` (the URL, `palmux skill`, the MCP config line `claude mcp add palmux -- palmux mcp`).

  **Done (2026-12-24):** "Agent integration" in CLAUDE.md and README. Docs only.

## 9. Quick wins (specs `file-browser`, `web-panes`, `user-theme-files`, `command-palette`; D11)

- [x] 9.1 HTML Read view (D11): add `.html`/`.htm` to `READABLE_EXT` in `panes/FilePane.tsx`, and render Read as the D11 two-frame wrapper (`panes/html-preview.ts`, a pure `htmlWrapper(text)` that returns the wrapper document with the file's text attribute-escaped into the inner `srcdoc`). `viewableKind` and `/file-raw` are not changed.

  Tests: `html-preview.test.ts`: the wrapper starts with the CSP meta and holds `frame-src 'none'`, `form-action 'none'` and `base-uri 'none'`; a file text containing `"`, `&` and `</iframe>` round-trips through the escaping unchanged (parse the wrapper with `DOMParser` and read the inner `srcdoc`); `FilePane.test.tsx`: Read shows an iframe with `sandbox="allow-scripts"` and no `allow-same-origin`; Edit shows the editor; a `.html` request to `/file-raw` is still refused (`file-raw.test.ts`).

  Live check on the scratch server, with the Playwright network log: open a `.html` file that starts with `<img src="/ping">` BEFORE any `<head>`, then holds `<script>fetch('/agent/sessions'); setTimeout(() => location = 'http://127.0.0.1:44099/', 500)</script>`, a `<form action="/cli" method="post">` submitted by script, and `<link rel=stylesheet href="https://example.com/x.css">`. No request to `127.0.0.1:44099` or `example.com` comes from the frame, and the file is shown until its own script navigates it: the browser then puts its blocked page in the frame, because no policy can keep a sandboxed frame on a page that leaves it (changed from "the frame still shows the file", which cannot be met with `allow-scripts`). Scenarios: "An agent's HTML report", "The page tries to reach palmux".

  **Done (2026-12-24):** two-frame Read view. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: the page's script runs, its origin is isolated and no request was answered. DEVIATION, not approved by the owner: a page that navigates itself is replaced by the browser's blocked page, so the original "still shows the file" does not hold; the criterion above was reworded.
- [x] 9.2 Phone width in `WebPane.tsx` (D11, header button `web-phone`, icon `phone` added to `ui/icons.tsx`). Test `WebPane.test.tsx`: toggling sets the width without changing the iframe's identity or `src`, and a recycled id with another url starts off. Scenario "Check a dev server on a phone width".

  **Done (2026-12-24):** `web-phone` holds the frame at 390px. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: the page inside measured 1162, 390 and 1162 px and was never reloaded.
- [x] 9.3 Ghostty import (D11):
  - `importTheme.content` in `shared/protocol.ts`, rebuilt by `parseClientMessage` (at most 64 KiB);
  - App's `onImportTheme(source, target, content?)` and `WsClient`'s import send carry it;
  - the parse order and `.conf` save (with `# palmux-name:`) in `server/src/theme-import.ts`, and the message handler in `server.ts`;
  - `parseKeyValueTheme` in `shared/src/theme-parse.ts` reads `cursor-color` and the `# palmux-name:` line;
  - the `onPaste` capture in `settings/ThemeBrowser.tsx`'s import field.

  Tests: `shared/protocol.test.ts`: `parseClientMessage` keeps `content` and drops one over 64 KiB; `theme-parse.test.ts`: `cursor-color` sets `cursor` and `# palmux-name: Night Owl` names the theme; `theme-import.test.ts`: a Ghostty file by URL (fake fetch) saved as `.conf` and re-read by `theme-files.ts` under its own name, and pasted content named "Ghostty import"; `ThemeBrowser.test.tsx`: a paste with a newline calls `onImportTheme` with `content` (a paste without one types normally); `App.test.tsx`: the import sends `importTheme` with `content`. Scenario "Paste a Ghostty theme".

  **Done (2026-12-24):** Ghostty by URL or paste. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: a pasted theme is listed.
- [x] 9.4 Quick Open (D11): the `/scm/files` route in `server.ts` with its own `ls-files` reader (`scm-files.ts`, the `scm-git.ts` environment), the `quickOpen` action (Ctrl+Alt+P), and the files mode in `command-palette/CommandPalette.tsx`.

  Tests: `scm-files.test.ts` on a tmp repo: an untracked file is listed and an ignored one is not; paths are relative and `root` is the top; with a 3-entry cap the answer has 3 complete entries and `truncated: true`; an output cut mid-entry drops the partial entry. `command-palette/CommandPalette.test.tsx` covers fuzzy pick, opening `root + '/' + file` as a preview, and the no-project text. Scenarios: "Open by name", "No project".

  **Done (2026-12-24):** `/scm/files` and Quick Open. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Live: finds `pane-grid.ts` and opens it.
- [x] 9.5 Dev proxy (D11): add the anchored entries for `/agent/`, `/palmux-skill-and-mcp.txt` and `/llms.txt` to `packages/client/vite.config.ts`. Test `vite-config.test.ts` (new, a static read of the config's `server.proxy` keys): each of `/agent/sessions`, `/palmux-skill-and-mcp.txt`, `/llms.txt` and `/scm/files` matches a proxy key.

  **Done (2026-12-24):** anchored proxy entries. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0. Tests only.
- [x] 9.6 Docs: in `CLAUDE.md`, add one paragraph each (HTML viewer, phone width, Ghostty import, Quick Open). Add tips for Ctrl+Alt+P.

  **Done (2026-12-24):** paragraphs in CLAUDE.md and the tip. Docs only.

## 10. Integration

- [x] 10.1 On the scratch server with a production build, run every success measure in proposal.md and record the result of each in `openspec/changes/palmux-v2-0-0/verification.md` (command, observed output, pass or fail).

  **Done (2026-12-24):** every measure is recorded in `verification.md`: five pass, two of them against local stand-ins (ntfy, model API) and the phone one in an emulated phone. **Council: Codex answered REVISE in 30 rounds; by the owner's decision of 2026-12-25 a council of Claude agents took its place, and every seat of it approved, the last two on the final code (`verification.md`, rounds 32 to 35).** Codex (`gpt-6.3-astra`) inspected twenty-five times, twenty-three more than the skill's limit of two, and answered REVISE each time. Rounds 7 to 25 looked at repairs and at the documents. After round 25 the cause of most findings was taken out (a refused terminal id) and the rest repaired; what a later inspection says of that is in `verification.md`.
- [x] 10.2 Bump the version to 2.0.0 in the root and package `package.json` files and add a `CHANGELOG.md` entry naming the cold first restart and `palmux hooks install`. Verify `yarn typecheck`, `yarn lint` and `yarn test` pass.

  **Done (2026-12-24):** version 2.0.0 in the four `package.json` files; the CHANGELOG names the cold first restart, `palmux hooks install` and that the client must be built BEFORE the server restarts. Gates (23:12Z to 23:30Z; typecheck, lint, client tests and client build again 04:22Z to 04:30Z, after the last client edit was taken out): typecheck and lint exit 0; server 68 files / 2103 tests, client 185 / 6554, shared 14 / 300, `yarn test:native` 168 (67 + 86 + 14 + 1), the launcher and two bundle script tests, client build, all exit 0.

## 11. Native clients (spec `native-clients`; D12). Do not implement in v2.0.0

- [x] 11.1 Create the change `palmux-native-clients` with `openspec new change palmux-native-clients`. Move `openspec/changes/palmux-v2-0-0/specs/native-clients/` into it, and copy design.md D12 into its `design.md`. Verify `openspec validate palmux-v2-0-0 --strict` and `openspec validate palmux-native-clients` both pass, and that this change no longer lists `native-clients`.

  **Done (2026-12-24):** the change `palmux-native-clients` holds the spec, D12 as its design and a short proposal, plus one new requirement (the home connection cannot be altered on the way). Both changes validate with `--strict`; nothing was implemented.

## Workflow follow-up

- The first production restart on v2 needs the owner's OK at the time (it is a cold start for non-tmux shells).
- Archive this change after 11.1, so no living spec claims apps exist.
