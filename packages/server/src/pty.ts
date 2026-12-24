// ── PTY session ───────────────────────────────────────────────────────────────
//
// A shell PTY that OUTLIVES individual WebSocket connections. Sessions are
// addressed by URL id; clients attach/detach without killing the shell, so a
// page refresh re-attaches to the same running shell (with whatever — tmux,
// vim, a long job — still running inside it). We keep each process alive and
// replay recent output so a reconnecting client restores its screen.

import { homedir } from 'node:os';
import { spawnTransport, type PtyTransport } from './pty-transport';

export interface PtyOptions {
  cols: number;
  rows: number;
  cwd?: string;
  shell?: string;
  /** Output ring-buffer size replayed on reconnect (default 512 KiB). */
  scrollbackBytes?: number;
  /**
   * Cold-start restore (see session-restore.ts). `ring` is seeded into the
   * replay buffer so an attaching client sees what the terminal showed BEFORE
   * the restart; `command` is typed into the fresh shell to bring back whatever
   * was running in it. Both are absent on a normal spawn.
   */
  restore?: {
    ring?: Buffer;
    command?: string;
  };
}

export interface PtySessionInit {
  transport: PtyTransport;
  cols: number;
  rows: number;
  scrollbackBytes?: number;
  ring?: Buffer;
  trimmed?: boolean;
  modes?: [number, boolean][];
  title?: string;
  restoreCommand?: string;
  answerDa1?: boolean;
  /** Hears what the shell prints from now on, never the seeded ring. */
  onOutput?: (data: string) => void;
}

/**
 * How long to wait before typing a restore command. The shell has to have
 * finished loading its rc files first: input written earlier does sit in the
 * tty buffer, but a profile that reads stdin (or a prompt framework that drains
 * it) would eat the line instead.
 */
const RESTORE_DELAY_MS = 400;

/** How much input waits for the restore command, in bytes: what the PTY host queues for a shell. */
const HELD_INPUT_MAX = 8 * 1024 * 1024;
/** What each held write costs beside its bytes, as in the host, so that small ones are bounded too. */
const HELD_ENTRY_BYTES = 64;

// Variables that tell a shell it is running *inside* a terminal multiplexer.
// If the server was launched from within tmux/screen these leak into every
// spawned shell via process.env, so the shell wrongly believes it is nested —
// `$TMUX`-branching tools and multiplexer autostart then misbehave. A terminal
// emulator must present a clean, un-nested environment, like a native terminal.
const MULTIPLEXER_VARS = ['TMUX', 'TMUX_PANE', 'STY', 'WINDOW'] as const;

/**
 * The child shell's environment: inherited, minus multiplexer context, with TERM forced. `tabId` and
 * `gen` tell a program that has no terminal on any of its streams which one it runs in; an
 * inherited pair names the terminal this server was started from, so it never goes through.
 */
export function buildShellEnv(
  base: NodeJS.ProcessEnv = process.env,
  hintDir?: string,
  tabId?: string,
  gen?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of MULTIPLEXER_VARS) delete env[key];
  delete env['PALMUX_TAB_ID'];
  delete env['PALMUX_TAB_GEN'];
  env['TERM'] = 'xterm-256color';
  env['COLORTERM'] = 'truecolor';
  env['TERM_PROGRAM'] = 'palmux';
  if (hintDir) env['PALMUX_RESTORE_HINT_DIR'] = hintDir;
  if (tabId) env['PALMUX_TAB_ID'] = tabId;
  if (gen) env['PALMUX_TAB_GEN'] = gen;
  return env;
}

/** The ring drops whole chunks, so a seeded ring is cut no coarser than this. */
const SEED_CHUNK_BYTES = 64 * 1024;

// Alt-screen enter/leave. The restored ring is replayed as SCROLLBACK into a
// fresh terminal, so it must not switch buffers: a `?1049h` mid-replay would put
// the client in the alternate screen, and a later `?1049l` would then wipe
// everything the replay had just drawn. Stripping them flattens a full-screen
// app's last frame into ordinary scrollback — imperfect, but the restore command
// repaints over it immediately, and the alternative is a blank terminal.
const ALT_SCREEN_RE = /\x1b\[\?(?:1049|1047|47)[hl]/g;

// The marker is real text, so it is encoded as utf8, unlike the ring: through
// latin1 each box-drawing char would be truncated to one byte and emit mojibake.
const RESTORED_MARKER = Buffer.from('\x1b[0m\r\n\x1b[2m── restored ──\x1b[0m\r\n', 'utf8');

/**
 * Prepare a persisted ring for replay into a freshly spawned terminal, in at most
 * `maxBytes`: the ring that stores the result drops whatever is over its own size.
 */
export function prepareRestoreRing(ring: Buffer, maxBytes = Infinity): Buffer {
  let newest = ring;
  const room = maxBytes - RESTORED_MARKER.length;
  if (ring.length > room) {
    const start = ring.length - Math.max(0, room);
    // Searched from one byte early, so a line that starts at the cut is kept.
    const nl = ring.indexOf(0x0a, start - 1);
    newest = ring.subarray(nl === -1 ? start : nl + 1);
  }
  // The ring is RAW BYTES, so it round-trips through latin1.
  const flat = newest.toString('latin1').replace(ALT_SCREEN_RE, '');
  if (!flat.trim()) return Buffer.alloc(0);
  return Buffer.concat([Buffer.from(flat, 'latin1'), RESTORED_MARKER]);
}

export function spawnSession(opts: PtyOptions & { env: NodeJS.ProcessEnv }): PtySession {
  const cols = Math.max(1, opts.cols);
  const rows = Math.max(1, opts.rows);
  const shell = opts.shell || process.env['SHELL'] || '/bin/bash';
  // Login shell (-l) so the user's full profile loads, like a native terminal.
  const transport = spawnTransport(shell, ['-l'], {
    cols,
    rows,
    cwd: opts.cwd || homedir(),
    env: opts.env,
  });
  const { scrollbackBytes, restore } = opts;
  return new PtySession({
    transport,
    cols,
    rows,
    ...(scrollbackBytes === undefined ? {} : { scrollbackBytes }),
    ...(restore?.ring ? { ring: restore.ring } : {}),
    ...(restore?.command ? { restoreCommand: restore.command } : {}),
  });
}

/**
 * PTY output. `bytes` is the SAME chunk already encoded for the replay ring —
 * handed over so the socket does not encode it a second time. This is the
 * hottest path in the process (every byte a shell prints, from boot, with no
 * transfer involved), and the two encodes were of identical content.
 */
type DataListener = (data: string, bytes: Buffer) => void;
type ExitListener = (code: number, signal: number | null) => void;
type TitleListener = (title: string) => void;

// OSC 0/2 window-title sequences (BEL- or ST-terminated), as emitted by shells,
// tmux, and prompt frameworks. The last one in a chunk wins.
const TITLE_RE = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

// DEC private modes whose CURRENT state matters to a late-attaching client and
// whose set/reset is idempotent (safe to re-assert after replay). Mouse tracking
// + encodings, focus reporting, bracketed paste, cursor visibility. NOT the
// alt-screen modes (47/1047/1049) — re-asserting those clears the screen.
const SYNCED_MODES = new Set([25, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 2004]);
const MODE_RE = /\x1b\[\?([\d;]+)([hl])/g;

const DA1_RE = /(?:\x1b\[|\u009b)0?c/g;
const DA1_REPLY = '\x1b[?62;4;9;22c';
/** The longest query is four characters: this many of one can have come before the last. */
const DA1_TAIL = 3;

// A mode set/reset or a title that the end of a chunk cut short. Text that is
// already complete never matches, so it is not applied twice. The optional last
// ESC is the first half of a title's ST terminator.
const UNFINISHED_SEQUENCE_RE = /\x1b(?:\](?:[02](?:;[^\x07\x1b]*\x1b?)?)?|\[(?:\?[\d;]*)?)?$/;
const SCAN_TAIL_BYTES = 256;

// The same question for a whole replay, asked of its raw bytes: any escape sequence or control
// string its end cut short, of any length. A string stops at a C1 control (0xC2 and one more
// byte in UTF-8), as in the client's parser. Only that byte repeats a group: a group repeated
// for every byte overflows the matcher's stack on a string of some megabytes.
const UNFINISHED_REPLAY_RE =
  /(?:\x1b[\x00-\x17\x19\x1c-\x2f\x7f]*|(?:\x1b\[|\xc2\x9b)[\x00-\x17\x19\x1c-\x3f\x7f]*|(?:\x1b\]|\xc2\x9d)[^\x07\x18\x1a\x1b\xc2]*(?:\xc2(?![\x80-\x9f])[^\x07\x18\x1a\x1b\xc2]*)*\x1b?|(?:\x1b[PX^_]|\xc2[\x90\x98\x9e\x9f])[^\x18\x1a\x1b\xc2]*(?:\xc2(?![\x80-\x9f])[^\x18\x1a\x1b\xc2]*)*\x1b?)$/;

/** What of `output` the next chunk may still complete. */
function unfinishedSequence(output: string): string {
  const tail = UNFINISHED_SEQUENCE_RE.exec(output.slice(-SCAN_TAIL_BYTES))?.[0] ?? '';
  return Buffer.byteLength(tail) > SCAN_TAIL_BYTES ? '' : tail;
}

export class PtySession {
  private readonly pty: PtyTransport;
  // The ONE client currently owning this session (see `attach`). Output goes
  // only here; a new attach evicts whoever held it.
  private attachment: {
    client: object;
    /** Stable per-pane identity; equal keys mean the SAME logical client. */
    clientKey: string;
    onData: DataListener;
    onExit: ExitListener;
    onEvict: (byTheSameClient: boolean) => void;
  } | null = null;
  // Exit listeners NOT tied to a client attach (registry cleanup) — these
  // survive takeovers.
  private readonly exitListeners = new Set<ExitListener>();
  private readonly titleListeners = new Set<TitleListener>();
  // Ring buffer of recent output, replayed to (re)connecting clients.
  private readonly chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private readonly maxBufferedBytes: number;
  private trimmed: boolean;
  private da1Tail = '';
  // Carried into the next chunk's title and mode scan.
  private scanTail = '';
  private readonly detachTransport: () => void;
  private disposed = false;
  /** How the shell ended, for a client that attaches after it did. */
  private ended: { exitCode: number; signal: number | null } | null = null;

  cols: number;
  rows: number;
  alive = true;
  /** Last OSC 0/2 window title seen in the output stream ('' until one appears). */
  title: string;
  // Live values of SYNCED_MODES, scanned from the output stream. Appended to
  // every replay so a (re)connecting client's parser can't drift out of sync
  // when the enabling/disabling sequence was trimmed from the ring buffer —
  // a client that wrongly believes mouse reporting is on turns every tap into
  // an SGR report the shell just echoes ("0;78;49M").
  private readonly modeState = new Map<number, boolean>();
  /** Pending restore-command write; cleared if the shell exits before it fires. */
  private restoreTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * What is written while the restore command is pending. In front of it, it would become part of
   * that line, or run in the login shell and not in what the command starts.
   */
  private readonly held: string[] = [];
  private heldRoom = HELD_INPUT_MAX;

  constructor(init: PtySessionInit) {
    this.pty = init.transport;
    this.cols = Math.max(1, init.cols);
    this.rows = Math.max(1, init.rows);
    this.maxBufferedBytes = init.scrollbackBytes ?? 512 * 1024;
    this.trimmed = init.trimmed ?? false;
    this.title = init.title ?? '';
    if (init.ring?.length) {
      const start = Math.max(0, init.ring.length - this.maxBufferedBytes);
      if (start > 0) this.trimmed = true;
      for (let at = start; at < init.ring.length; at += SEED_CHUNK_BYTES) {
        // Copied, because a view would keep the whole seed in memory after its part of
        // the ring is dropped.
        this.chunks.push(Buffer.from(init.ring.subarray(at, at + SEED_CHUNK_BYTES)));
      }
      this.bufferedBytes = init.ring.length - start;
      const end = init.ring.subarray(-SCAN_TAIL_BYTES).toString('utf8');
      this.scanTail = unfinishedSequence(end);
      // The query the ring ends in the middle of is answered as its rest arrives.
      this.da1Tail = end.slice(-DA1_TAIL);
    }
    for (const [mode, on] of init.modes ?? []) this.modeState.set(mode, on);
    const { restoreCommand, answerDa1 = false, onOutput } = init;
    if (restoreCommand) {
      this.restoreTimer = setTimeout(() => {
        this.restoreTimer = null;
        // One write each, because the transport limits a single write.
        for (const input of [`${restoreCommand}\r`, ...this.held.splice(0)]) this.write(input);
      }, RESTORE_DELAY_MS);
    }
    const offData = this.pty.onData((data) => {
      const bytes = this.remember(data);
      this.scan(data);
      if (this.disposed) return;
      if (answerDa1) this.replyToDa1(data);
      this.attachment?.onData(data, bytes);
      onOutput?.(data);
    });
    const offExit = this.pty.onExit((exitCode, signal) => {
      this.alive = false;
      this.ended = { exitCode, signal };
      this.cancelRestore();
      this.attachment?.onExit(exitCode, signal);
      for (const l of this.exitListeners) l(exitCode, signal);
    });
    const offTitle = this.pty.onTitle?.((title) => this.applyTitle(title));
    this.detachTransport = () => {
      offData();
      offExit();
      offTitle?.();
    };
  }

  /** The child shell's pid — what session-restore inspects via /proc. */
  get pid(): number {
    return this.pty.pid;
  }

  /** The raw replay ring, for persisting a cold-start snapshot. */
  ringBytes(): Buffer {
    return Buffer.concat(this.chunks);
  }

  /** Everything needed to show this shell again without its transport. */
  exportState(): {
    pid: number;
    cols: number;
    rows: number;
    ring: string;
    modes: [number, boolean][];
    title: string;
  } {
    return {
      pid: this.pty.pid,
      cols: this.cols,
      rows: this.rows,
      ring: Buffer.concat(this.chunks).toString('base64'),
      modes: [...this.modeState.entries()],
      title: this.title,
    };
  }

  private replyToDa1(data: string): void {
    const tailLength = this.da1Tail.length;
    const stream = this.da1Tail + data;
    // A match wholly in the tail was answered when its last character arrived.
    this.da1Tail = stream.slice(-DA1_TAIL);
    for (const match of stream.matchAll(DA1_RE)) {
      // Past what is held for the restore command: a program that asks reads until it has an answer,
      // and what it read instead would be that command.
      if (match.index + match[0].length > tailLength) this.pty.write(DA1_REPLY);
    }
  }

  private cancelRestore(): void {
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    this.restoreTimer = null;
    this.held.length = 0;
  }

  private scan(data: string): void {
    const output = this.scanTail + data;
    this.scanTail = unfinishedSequence(output);
    this.scanModes(output);
    // A host that reports titles parses them by its own rules, so reading them here as well
    // would announce one title under two spellings. Last, because a listener may dispose.
    if (!this.pty.onTitle) this.scanTitle(output);
  }

  private applyTitle(title: string): void {
    if (title === this.title) return;
    this.title = title;
    for (const l of this.titleListeners) l(title);
  }

  private scanTitle(data: string): void {
    if (!data.includes('\x1b]')) return;
    let last: string | null = null;
    for (const m of data.matchAll(TITLE_RE)) last = m[1] ?? null;
    if (last !== null) this.applyTitle(last);
  }

  private scanModes(data: string): void {
    if (!data.includes('\x1b[?')) return;
    for (const m of data.matchAll(MODE_RE)) {
      const on = m[2] === 'h';
      for (const num of m[1]!.split(';')) {
        const mode = Number(num);
        if (SYNCED_MODES.has(mode)) this.modeState.set(mode, on);
      }
    }
  }

  /** Append to the replay ring and return the encoded chunk for reuse. */
  private remember(data: string): Buffer {
    const buf = Buffer.from(data, 'utf8');
    this.chunks.push(buf);
    this.bufferedBytes += buf.length;
    while (this.bufferedBytes > this.maxBufferedBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift();
      if (dropped) this.bufferedBytes -= dropped.length;
      this.trimmed = true;
    }
    return buf;
  }

  /** Recent output, replayed to a (re)connecting client so it restores its screen. */
  snapshot(): Buffer {
    let all = Buffer.concat(this.chunks);
    if (this.trimmed) {
      // The ring drops whole chunks from the front, so a trimmed buffer can start
      // mid-escape-sequence (or mid-UTF-8 rune) — xterm would render the dangling
      // tail as literal text (e.g. "8;83;158t"). Resync to the first line boundary.
      const nl = all.indexOf(0x0a);
      if (nl !== -1) all = all.subarray(nl + 1);
    }
    // Strip terminal identity/size/mode QUERIES (DA, DSR, XTWINOPS, DECRQM,
    // kitty-kbd). They're invisible on screen, but a replaying client would
    // answer them — and the program that asked is long gone, so the answer
    // lands at the shell prompt as typed junk ("?1;2c").
    const scrubbed = all
      .toString('latin1')
      .replace(/\x1b\[(>?[\d;]*c|[56]n|1[468]t|\?[\d;]*\$p|\?u)/g, '');
    // Re-assert the live mode state so the client ends the replay in sync even
    // if the toggling sequences were trimmed out of the ring. It goes before a
    // sequence the ring ends inside: the live output finishes that one, and anything
    // in between would cut it short and draw the rest of it as text.
    let sync = '';
    for (const [mode, on] of this.modeState) sync += `\x1b[?${mode}${on ? 'h' : 'l'}`;
    const end = UNFINISHED_REPLAY_RE.exec(scrubbed)?.index ?? scrubbed.length;
    return Buffer.from(scrubbed.slice(0, end) + sync + scrubbed.slice(end), 'latin1');
  }

  /** Whether another logical client than `clientKey` has the session. */
  heldByOther(clientKey: string): boolean {
    if (this.attachment === null) return false;
    return clientKey === '' || this.attachment.clientKey !== clientKey;
  }

  /**
   * Attach a client, taking the session OVER: a terminal has exactly one active
   * client, so any earlier one is evicted (its `onEvict` fires) and stops
   * receiving output. `onEvict` is told whether the newcomer is the SAME logical
   * client (same `clientKey`) — a reconnect rather than a takeover. Returns a
   * detach function that does NOT kill the PTY.
   */
  attach(
    client: object,
    clientKey: string,
    onData: DataListener,
    onExit: ExitListener,
    onEvict: (byTheSameClient: boolean) => void,
  ): () => void {
    const evicted = this.attachment;
    // Install BEFORE evicting: the evicted client's cleanup calls its own detach,
    // which must not tear down the attachment that just replaced it.
    this.attachment = { client, clientKey, onData, onExit, onEvict };
    this.lastEmptyAt = null;
    // A matching key is the SAME pane reconnecting (network blip, tab restore),
    // not a rival taking the session. Still evict — the old socket is spent —
    // but tell the caller, so it can go quietly instead of crying takeover.
    if (evicted) evicted.onEvict(evicted.clientKey !== '' && evicted.clientKey === clientKey);
    if (this.ended) onExit(this.ended.exitCode, this.ended.signal);
    return () => {
      if (this.attachment?.client !== client) return; // already superseded
      this.attachment = null;
      this.lastEmptyAt = Date.now();
    };
  }

  /** Register a persistent exit listener not tied to a client attach (registry cleanup). */
  onExit(listener: ExitListener): void {
    this.exitListeners.add(listener);
  }

  /** Register a listener for OSC window-title changes (session-list labels). */
  onTitle(listener: TitleListener): void {
    this.titleListeners.add(listener);
  }

  write(data: string): void {
    if (data === '') return;
    if (this.restoreTimer) this.hold(data);
    else this.pty.write(data);
  }

  private hold(data: string): void {
    // Once a write does not fit, none after it does either: without the paste before it, a command
    // would be another one.
    const fitted = this.heldRoom >= 0;
    this.heldRoom -= Buffer.byteLength(data) + HELD_ENTRY_BYTES;
    if (this.heldRoom >= 0) this.held.push(data);
    else if (fitted) {
      console.warn(
        `palmux: input refused: over ${HELD_INPUT_MAX} bytes before the restore command`,
      );
    }
  }

  // Timestamp when this PTY last had an attached client (for idle eviction);
  // null while one is attached. Seeded at construction so a dormant/never-
  // attached PTY is also eligible for the idle sweep.
  private lastEmptyAt: number | null = Date.now();

  /** Ms-epoch since this PTY last had an attached client, or null if attached. */
  emptySince(): number | null {
    return this.attachment === null ? this.lastEmptyAt : null;
  }

  /**
   * Report the active client's size. Only the client that currently owns the
   * session may resize it — an evicted socket can still have a resize in flight,
   * and honouring it would reshape the grid under the client that took over.
   */
  resizeClient(client: object, cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return;
    if (this.attachment?.client !== client) return;
    this.resize(cols, rows);
  }

  resize(cols: number, rows: number): void {
    if (cols > 0 && rows > 0 && (cols !== this.cols || rows !== this.rows)) {
      this.cols = cols;
      this.rows = rows;
      try {
        this.pty.resize(cols, rows);
      } catch {
        // pty already gone
      }
    }
  }

  kill(signal?: string): void {
    try {
      this.pty.kill(signal);
    } catch {
      // already dead
    }
  }

  /** Drop this mirror: it stops following its transport, and the shell runs on. */
  dispose(): void {
    this.disposed = true;
    this.detachTransport();
    this.cancelRestore();
    // A listener may be what disposes: clearing ends the round that called it.
    this.titleListeners.clear();
    this.exitListeners.clear();
  }
}
