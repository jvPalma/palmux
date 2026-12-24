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

## Live check of task 2.9, second run (2026-12-24, after the fixes)

Same driver (`s29b.mjs`); every step passes.

- 1: same shell (636227, start 245841995) after `kill -9`, output replayed, background `sleep` alive.
- 2: host RSS 1,092 KiB idle, 4,228 KiB after 135 MB; 54 MB/s through the host, 93 MB/s in-process (one run each, on a shared machine).
- 4a (new): 136,842,246 bytes arrive in one terminal, no socket closes, the other terminal answers in at most 201 ms.
- 4: server stopped for 10 s: the host cut the connection, the server reconnected to the same host (`connection lost, reconnecting`, `reconnected sessions=1`), same shell.
- 3, 5, 6, 7, 8, 9 pass; `pty-host gone, cold restore` is logged in 3.
- Known, also in 1.4: output in very short lines (`yes`) runs at about 1 MB/s in both modes, because `PtySession.remember` shifts a long array per chunk. Not changed here.

## Success measures (task 10.1, 2026-12-24)

Scratch server from source on 127.0.0.1:44099 with the release PTY host, a client build in a scratch folder, Chrome 156 through Playwright, a real `claude` against a local stand-in for its API, and a local stand-in for ntfy (the real topic answers 403 without a token, so nothing was sent to a real phone). Drivers in `~/.claude/claudex/palmux-v2/live/`.

| Measure | How | Observed | Result |
|---|---|---|---|
| A waiting Claude in tmux notifies within 5 s with no palmux tab open | `m1.mjs`: every browser closed, a prompt that needs permission typed through tmux | One message, "Permission: Bash", with the `?focus` link, 337 ms after Enter | Pass, against the stand-in |
| `kill -9` of the server leaves a non-tmux `sleep 1000` alive | `m2.mjs` | shell 2470410 before and after; the pane shows the old output, and `echo $$` answers 2470410 | Pass |
| `chafa -f kitty`, `chafa -f sixel` and `timg -ps` draw inside a tmux pane | `p35b.mjs`, pixels on the image layer | 326, 792 and 648 pixels; 0 in another window and the same again on return; the Unicode placeholder fixture 512 | Pass. In tmux `chafa -f kitty` needs `--passthrough tmux` unless TERM starts with `screen`: chafa decides that by itself |
| A Claude session in tmux is read and answered from the chat on a phone | `p55j.mjs`, 390x844 with touch | Permission answered with 1, a reply in the chat 1194 ms after Send, the drawer opens by swipe from both bars, no page errors | Pass, in an emulated phone |
| An agent finds the instructions from the login page alone | `curl /auth`, then the link in it, with no cookie | The page links "Agent-only instructions" to `/palmux-skill-and-mcp.txt`, which answers the text | Pass |

The table was run again on the final code (19:04Z to 19:12Z), except the login page and the ntfy timing, which are from the 11:30Z code; on the final code the mark showed 404 ms after the hook and one ntfy message went out. Also checked live on the final code: a new terminal left at once and shown again is one terminal; keys typed while a tmux terminal starts reach tmux once; the 2.0 client against a 1.4 server creates, types into, reloads and closes terminals (`p14.mjs`), which is the state between the two upgrade steps. Checked live, the Mermaid drawing and Quick Open on earlier code of the same day: closing a terminal by its button and by "Close tabs to the right" ends its shell; 120 keys typed while a replay was parsed arrived whole and no query was answered a second time; a web page held at phone width measured 390 px without a reload; two windows creating a terminal at the same moment get two ids and no card (27 and 28); the sidebar toggles 240 px and 0; an edit of one paragraph in the formatted view leaves `*` bullets and `__bold__` as they were, a ticked task is saved, and a change on disk is followed; a Mermaid fence is drawn; an HTML file runs its script with no request answered and no access to palmux; a pasted Ghostty theme is listed; Quick Open finds and opens a file; the MCP server lists seven tools and opens a file; with inline images off nothing is drawn.

Command line, median on this machine: `palmux status` 0.05 s and 64 MB built, 0.12 s and 77 MB through tsx; `palmux agent-hook` the same; `--version` 0.02 s.

**Council inspection: not approved.** Six rounds by `gpt-6.3-astra`, all REVISE. The open findings are under tasks 2.5 and 7.2 (five, new in 2.0). Six more describe defects 1.4 already has: a detached window that comes back after its lease can take a tab that has its old id (P9-01); a clipboard read left waiting across a server restart answers the new shell (P9-02); input in flight from a pane that was just taken over still reaches the shell (P9-03); a key held on the phone bar goes on into a preview tab that another window swapped (P9-04); a phone composition over digits typed in two terminals (P9-09); a recorder that fails to start leaves the microphone on (P9-10). These come from reading the code; none was reproduced.

Not checked: a real phone, a real phone keyboard's composition (its code changed in this work), the real ntfy server, macOS, a real self-update (no signature file is published), and the production service, which was not restarted.
