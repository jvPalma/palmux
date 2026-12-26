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
| A waiting Claude in tmux notifies within 5 s with no palmux tab open | `m1b.mjs`: every browser closed, a prompt that needs permission typed through tmux | One message, "Permission: Bash", with the `?focus` link, 346 ms after Enter | Pass, against the stand-in |
| `kill -9` of the server leaves a non-tmux `sleep 1000` alive | `m2.mjs` | shell 200606 before and after; the pane shows the old output, and `echo $$` answers 200606 | Pass |
| `chafa -f kitty`, `chafa -f sixel` and `timg -ps` draw inside a tmux pane | `p35b.mjs`, pixels on the image layer | 326, 792 and 648 pixels; 0 in another window and the same again on return; the Unicode placeholder fixture 512 | Pass. In tmux `chafa -f kitty` needs `--passthrough tmux` unless TERM starts with `screen`: chafa decides that by itself |
| A Claude session in tmux is read and answered from the chat on a phone | `p55l.mjs`, 390x844 with touch | Permission answered with 1, a reply in the chat 1187 ms after Send, the drawer opens by swipe from both bars, no page errors | Pass, in an emulated phone |
| An agent finds the instructions from the login page alone | `curl /auth`, then the link in it, with no cookie | The page links "Agent-only instructions" to `/palmux-skill-and-mcp.txt`, which answers the text | Pass |

The table was run again on 2026-12-24, 23:30Z to 23:37Z, on the code of that evening but for two client files (App.tsx held each close and sent it again, which was taken out later, and markdown-reconcile.ts held a longer front matter check, taken out as well). After that the client tests, the build and the checks of a new terminal, closing and the formatted edit were repeated (2026-12-25, from 04:22Z). In the same run: the mark showed 407 ms after the hook, one ntfy message went out, and none for a terminal being looked at; a new terminal left at once and shown again is one terminal; closing a terminal by its button and by "Close tabs to the right" ends its shell; 120 keys typed while a replay was parsed arrived whole; keys typed while a tmux terminal starts reach tmux once; two windows creating a terminal at the same moment get two ids and no card (43 and 44); the sidebar toggles 240 px and 0; an edit of one paragraph in the formatted view leaves `*` bullets and `__bold__` as they were, a ticked task is saved, and a change on disk is followed; an HTML file runs its script with no access to palmux; a pasted Ghostty theme is listed; Quick Open finds and opens a file; the MCP server opens a file; a web page held at phone width measured 390 px without a reload; with inline images off nothing is drawn. Checked live on earlier code of the same day and not again: the 2.0 client against a 1.4 server creates, types into, reloads and closes terminals (`p14.mjs`), which is the state between the two upgrade steps; a Mermaid fence is drawn; an HTML file gets no request answered; no query in a replay is answered a second time.

**On the final code (2026-12-25, 09:48Z to 10:00Z)** these measures were taken again. `s29c.mjs`: after `kill -9` of the server the same shell (3139727, start 257315117), its output replayed and its background `sleep` alive; the host killed, a cold restore with the command typed again; a closed tab does not come back; 135 MB in one terminal closes no socket; a second server exits and the first keeps the host; in-process mode and back. `m3.mjs`: `palmux notify waiting` with no window open sends one message to the ntfy stand-in and marks the tab, and none is sent for the terminal on screen. `p35b.mjs`, inside tmux: 326, 792 and 648 pixels for `chafa -f kitty`, `chafa -f sixel` and `timg -ps`, 512 for the placeholder fixture, the same again on return, and nothing with inline images off. `p8.mjs`: the MCP server opens a file. `p92.mjs`: a web page at phone width measures 390 px without a reload. **Not taken again on the final code:** the two with a real `claude` (its hook in tmux, and the chat on a phone, whose client code changed since and has unit tests only), and the login page's link to the agent text, whose code did not change.

Command line, median on this machine: `palmux status` 0.05 s and 64 MB built, 0.12 s and 77 MB through tsx; `palmux agent-hook` the same; `--version` 0.02 s.

Run again on the final code, 2026-12-25, 09:56Z to 10:00Z, against a production build on a new scratch server: two windows that ask at the same moment get a shell each and two tabs (`p17.mjs`); what is typed at once is not lost; a connection cut while a terminal is made leaves one terminal; a detached window has the same shell, keeps it over a reload and gives it back when closed; one request makes one terminal (`p13.mjs`); closing ends the shell (`p11.mjs`, `p14.mjs`); 120 keys typed during a replay arrive whole and no query is answered twice; the formatted edit, the HTML view, the Ghostty theme, the sidebar and Quick Open pass (`p101.mjs`, `p101b.mjs`). The 2.0 client against a real 1.4.0 server creates, types into, reloads and closes terminals. The 1.4 client that production serves, against the 2.0 server, neither makes nor closes a terminal until its window is reloaded, as designed.

**Council inspection: rounds 1 to 30 by Codex all REVISE; then, by the owner's decision of 2026-12-25, a council of Claude agents alone: APPROVE by every seat (rounds 32 to 35, below).** Rounds 1 to 30 were by `gpt-6.3-astra`. Rounds 1 and 2 looked at phases 3 to 9, rounds 3 to 6 at phases 2 to 10, rounds 7 to 23 at the repairs made after round 6 and what followed from them, and rounds 24 and 25 at these documents alone.

After round 25 every finding still open got a repair, each with a test that failed before it. P9-05, P9-08, P10-01, P10-02 and P10-03 had one cause, that the server could refuse the id of a new terminal, and the refusal is gone (design D1, "Session identity"). P9-07 and P10-05 are closed by keeping a terminal with a pending tmux command and saving it at once. P9-01, P9-02, P9-03, P9-04, P9-06, P9-09, P9-10, P9-11, P10-04 and P24-03 are repaired one by one.

**Round 26** (`i29`) looked at that whole change and answered REVISE with 11 findings (P29-01 to P29-11). Nine are repaired, eight of them in code with a test that failed before it where a test can show it. Two are not: P29-06 and P29-07 ask for a reader of two file forms (`next` in a closing record, chat choices stored as objects) that only builds between commits wrote and no release did.

**Round 27** (`i30`) answered REVISE with 12 findings (P30-01 to P30-12). Ten are repaired; P30-05 went with the change below, and P30-09 is in the list.

**Round 28** (`i31`) answered REVISE with 10 findings (P31-01 to P31-10), about half of them made by the repairs of rounds 26 and 27. So those were made simpler, not patched. On a server that names no terminals, a new terminal whose id another tab has got gives its request up and makes it again under a free id (P30-05, P31-01, P31-02). Only the first connection a pane makes to a terminal it has just asked for holds what is typed (P31-04). Indented text counts as metadata only when its first line reads as a key (P31-08, P31-09). The end card no longer says that Reconnect starts a shell. P31-03, P31-05, P31-06, P31-07 and P31-10 are in the lists below.

**Round 29** (`i32`) answered REVISE with 11 findings (P32-01 to P32-11), four of them high. Two of the four came from a buffer added for P31-03, and the buffer was taken out again (P32-02). P32-09 and P32-11 are repaired. After it, P32-01 with P31-03, P32-02, P32-04, P32-05, P32-06 with P31-05, P32-08 and P32-10 were repaired. One client at a time types for a shell that starts, the last that attached, as with a shell that runs. A close finds its terminal by the nonce and goes out as soon as the server has named it. An attach by a nonce the server does not know gets `exit`. Each has a test, except P32-10; the tests for P32-01, 04, 05 and 08 were seen failing without the repair. P32-07 is in the list below.

**Round 30** (`i33`) answered REVISE with 12 findings (P33-01 to P33-12), four of them high. 30 rounds, 30 times REVISE. Two of the four high ones were made by the repairs after round 29. P33-01, 02, 06, 07, 09, 11 and 12 are repaired, and P33-03 for two saved terminals with one name; the tests for 01, 02, 03 and 09 were seen failing without the repair, and 06 and 07 have no test. The block limit of the formatted view is again checked only when a text is loaded (P33-07 over P32-10). After it, the check that read YAML was taken out for a plain rule (P33-04; the two documents of P33-05 open as source now, see the list), the connection of a pane that leaves keeps what was typed until it is answered (P32-03, P33-08), and an uploaded path is inserted only once the shell runs (P31-07, P33-10).

**Round 31** (`i34`): Codex reached its usage limit before it gave a verdict. By the owner's fallback order `claude-fable-5-2` at `xhigh` took its place, read-only. It is of the family that wrote the code, so it is no outside view. It answered REVISE with four findings, none high: P34-01 (these measures were from before the last changes; taken again, above), P34-02 (a terminal closed before it was shown was kept in memory; repaired, with a test), P34-03 (two sentences in these documents; corrected) and P34-04 ("Disconnected" said of a terminal that starts; it reads "Terminal not ready" now).

Its second look at the repaired code answered **APPROVE** (2026-12-25, 10:12Z), with three low findings in the documents (P35-01 to P35-03), corrected after it; no code changed since. So version 2.0 has the approval of the fallback inspector and not of Codex, whose 30 verdicts were all REVISE. The Codex inspection of that code, planned for 2026-12-26, was cancelled when the owner decided to go on without Codex.

**Round 32** (2026-12-25, on `6ecd2c9`), three read-only seats, each on a part of its own. Terminal identity and input (`claude-fable-5-2`): APPROVE, 4 low. Specs and documents (`claude-fable-5-2`): APPROVE, 4 low. Markdown editor, chat, routes and PTY host (`claude-opus-5-6`): REVISE, two high (a fence indented past its list item, and the boxes of a numbered list, were deleted by an edit in Read) and three medium (the host refused a config directory with group write access, which this machine has; a pasted table with merged cells; pasted file names made links). All five are repaired, each with a test that failed before it. The server also drops what a 1.4 hand-over left in its environment, and logs `SIGUSR1` instead of opening the debugger.

**Round 33**, on those repairs, two seats (`claude-opus-5-6`: the one that found them, and a fresh one; Fable had reached its limit): REVISE twice. The five were closed; three medium in the formatted view were new (a typed `<file>` that other readers hide, Enter at the edge of a table cell, tasks right behind bullets). Repaired with two low ones.

**Round 34**, the same two: APPROVE, and REVISE for an empty quote, and for a wrapped line that starts with a number, which an edit changed without a word and these documents described wrongly. Repaired.

**Round 35** (23:25Z and 23:39Z), the same two, on the final code: **APPROVE and APPROVE**, with low findings only, which are in the list below. After it only sentences in these documents changed. The two Fable seats of round 32 did not look again at what changed after them: the server repairs were read by both seats of round 33, and nothing else outside the formatted view changed but a comment.

All seats are of the family that wrote the code. No model of another family has approved this version, and the owner accepted that on 2026-12-26 ("aceito").

Gates on the final code: typecheck and lint 0; shared 304, client 6,562, server 2,106 tests. Live on 2026-12-25: the host starts from a config directory with mode 0775 and its shell outlives a `kill -9` of the server, with cold restore, back-pressure and in-process mode (19:45Z, the server code has not changed since); images in tmux and ntfy (21:49Z); creating, closing, detached windows, the formatted edit, the HTML view and Quick Open (23:04Z).

Known limits of these repairs:

- A close confirmed while the control connection is down is not sent. A message says so and the tab stays. One confirmed while the server still takes its inventory of shells is dropped with no message; the tab stays and can be closed again.
- A detached window that lost its lease takes back a file tab it had, also while another window has unsaved text in that same tab; that text is lost, as in 1.4.
- The list of terminals that are gone ends with the server. One made and closed before a restart can be made once more, where its first connection never got an answer.
- A new terminal that ended while the control connection was down keeps its tab, with a card, until a reload.
- With the PTYs in-process, a server that dies in the 400 ms before a tmux command is typed loses it, and one whose disk refuses `tabs.json` as the shell starts, and that dies before a write succeeds, types it again.
- With the 2.0 client on a 1.4 server (between the two upgrade steps), what was typed for a new terminal is lost if another window gets its id before the server has answered. If the server's answer comes before the list that says so, the terminal is that window's, as in 1.4.
- A markdown document that opens with a rule and has another one below opens as source, though it has no front matter.
- Two terminals made on one machine with the same random 32-bit name would be taken for one (P33-03).
- With the 2.0 client on a 1.4 server, a list from before another tab was closed can make the window ask twice, and a second shell runs on in a tab of its own (P32-07).
- A detached window with two or more panes shows a terminal in its focused pane, and not in its own, after a crash of the server in which the terminal got another id (P31-06).
- In the formatted markdown view: code with tabs turned into a list is written and the file then opens as source; a tab in inline code in a list becomes spaces, a loose list becomes tight, once that list is edited; pasted plain text loses its indentation; code marking over a picture is not kept; an address with a tag or a `*` behind it, or inside a typed tag, without backticks, is not always written, and the line under the header says so; a line that starts with a number other than 1, typed under the words of an item, is not written either, or, in a task, is written and the file then opens as source; a tag typed bare and escaped in one block is written bare in both places; an empty `*` or `1.` right under the words of an item is read as a list, where a stricter reader sees text.
- The chat view shows a tag the agent wrote without backticks as other readers do: `Promise<User>` reads "Promise". The terminal shows it whole.
- With a host binary that cannot be executed, the log line that names `pty-host.log` sends the reader to an empty file; the reason is on the line before it.
- A paragraph of thousands of marked lines takes seconds to load in the formatted view, and again for each edit in it (8,000 lines: 4 to 17 s to load, 7 to 10 s an edit).
- A file that is uploaded before the shell runs is not inserted; the message gives its path.
- After 1,000 stored chat choices the oldest goes, also when its terminal is still there (P31-10).

Not checked: a real phone, a real phone keyboard's composition (its code changed in this work), the real ntfy server, macOS, a real self-update (no signature file is published), and the production service, which was not restarted.
