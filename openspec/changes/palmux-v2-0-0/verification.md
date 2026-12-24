# Palmux v2.0.0 verification

## Task 2.3 — native PTY host (2026-12-15)

Host gates ran in sequence with a private `TMPDIR`, `CARGO_NET_OFFLINE=true` and `NODE_DISABLE_COMPILE_CACHE=1`. The integration tests use owned child processes and private Unix sockets. No running Palmux server or systemd unit was used.

| Check | Result |
|---|---|
| `cd native && cargo fmt --check` | Pass |
| `cd native && cargo clippy --all-targets --locked -- -D warnings` | Pass. The integration harness permits test assertions to fail through `unwrap` and `expect`; production lints are unchanged. |
| `cd native && cargo build --release --locked --target x86_64-unknown-linux-musl` | Pass without test features |
| `yarn test:native` | 126 passed: 60 library, 57 binary, 8 Unix-socket integration and 1 doctest |
| `yarn build:native` | Pass |
| `ls -l` and `ldd` on `native/target/x86_64-unknown-linux-musl/release/palmux-pty-host` | 967,576 bytes; `statically linked` |
| `cd native && cargo llvm-cov --locked --summary-only --fail-under-lines 70` | Line coverage: crate 83.31%, `proto.rs` 97.43%, `scan.rs` 98.12% (floors: 70%, 85%, 85%) |
| Source scan for `unsafe` and production `unwrap()` / `expect()` | 2 documented unsafe blocks (`AsyncFd::register`, `pre_exec`); no production `unwrap()` / `expect()` |

- **Stray connection refused** and **Takeover**: `bad_token_does_not_displace_peer_but_authenticated_hello_does` passes. The old peer receives `superseded` then EOF, including when it has unread input. A partial frame that cannot finish before the deadline is not followed by another frame.
- **Tab closed**: the real PTY close test passes when Close immediately follows blocked input. The test with paused time verifies SIGHUP, SIGKILL after three seconds and idempotence. The host retains exit records until `forget`; verifying the server's removal and reconnect requires tasks 2.5 and 2.9.
- **Reconnect after output backpressure**: the first reconnect to a host that dropped a stalled reader returns the same PID and the exact trimmed ring suffix in order with subsequent live output.
- **Reopening a PTY slave**: the fixture waits until the actor observes the real read-side EIO. Retiring I/O on EIO makes the test fail; with retry enabled, both inputs and their responses arrive in order.

- **Child wait and close escalation**: owned-shell tests verify that a temporary wait error preserves I/O and the real exit status. If the `waitid` ownership check fails, the host uses the owned child's `try_wait` and retries an inconclusive escalation check. It sends no signal after reaping or `ECHILD`. Failed-spawn cleanup reaps asynchronously; it still cannot safely identify a child that loses its controlling TTY before Tokio reports the spawn error.

Systemd restart, TypeScript reconnect and throughput measurements are not part of this run.

### Second run, after the added D1 rules (2026-12-23)

Built by `claude-sonnet-5-6`, reviewed by `gpt-6.3-astra` (FAIL, 10 findings), repaired by `claude-opus-5-6`. The orchestrator then ran these again, in sequence, under the machine's heavy lock:

| Check | Result |
|---|---|
| `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings` | Pass |
| `cargo test --locked` | 149 passed: 67 library, 67 binary, 14 Unix-socket integration, 1 doctest |
| `cargo llvm-cov --locked --summary-only --fail-under-lines 70` | Lines: crate 92.21%, `proto.rs` 97.97%, `scan.rs` 98.12% |
| Release build, `ls -l`, `ldd` | 975,768 bytes; `statically linked` |

The open item of the first run is closed: input no longer waits, so nothing is deferred and Close is never delayed. The repair has not been reviewed again yet; the phase 2 inspection covers it.

## Live check of task 2.9, first run (2026-12-24, before the backpressure change)

Scratch server from source on 127.0.0.1:44099 with the release host; driver `~/.claude/claudex/palmux-v2/live/s29.mjs`.

- 1 pass: after `kill -9` of the server, the same shell (pid 1608750, start 245322592), its earlier output replayed, its background `sleep` alive.
- 2: host RSS 2,812 KiB idle, 9,664 KiB after 135 MB of output; 135 MB through the host in 1.71 s (79 MB/s) against 59 MB/s in-process.
- 3 pass: host killed; the terminal came back as a new shell in the same cwd with its command typed again, no tab lost.
- 4: same shell, sockets closed with 1012 and reconnected; the reconnect log lines of D1 were missing (being fixed).
- 5, 6, 7, 8, 9 pass.
- **Found:** one terminal printing 135 MB filled the 16 MiB queue and closed every terminal's socket. D1 "Backpressure" now pauses the PTY read instead; to be measured again.
