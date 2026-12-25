// ── PTY host client ───────────────────────────────────────────────────────────
//
// The server's side of `palmux-pty-host` (native/pty-host): finding a running host, starting
// one, and keeping one transport per session. `pty-host-local.ts` implements the same
// interface in-process.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { constants } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { TextDecoder } from 'node:util';

import {
  chunkRing,
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  FrameDecoder,
  PTY_HOST_PROTOCOL,
  type ControlMsg,
  type Frame,
  type HostSession,
} from './pty-host-protocol';
import type { PtyTransport } from './pty-transport';

/** A shell as the server names it. Tab ids are recycled, so an id alone names no shell. */
export type SessionKey = { id: string; gen: string };

/** How a shell ended, in the shape node-pty's `onExit` gives. */
export type SessionExit = { exitCode: number; signal: number | null };

/** `fresh` is false for a shell that already ran when this server connected. */
export type PidInfo = { pid: number; fresh: boolean; cwdFallback: boolean };

/** Where the shells live: in a host process, or in this server. */
export type PtyHostMode = { type: 'process'; pid: number } | { type: 'in-process' };

/** One session of the inventory a host held when the connection was made. */
export type HostedSession = SessionKey & {
  pid: number;
  cols: number;
  rows: number;
  /** The ring up to its last complete character: the seed of the mirror. */
  ring: Buffer;
  trimmed: boolean;
  modes: [number, boolean][];
  title: string;
  closing: boolean;
  /** Set once the shell has ended. One that had ended before `ready` is reported here only. */
  exit?: SessionExit;
};

/** A replayed ring, apart from the character its end cut in two. */
export type RingParts = { prefix: Buffer; suffix: Buffer };

/** What a new shell is started with. */
export type SpawnRequest = SessionKey & {
  shell: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols: number;
  rows: number;
  /** From `prepareRestoreRing`; seed the mirror with the same bytes. */
  restoreRing?: Buffer;
  restoreCommand?: string;
};

/** How a `rename` ended. */
export type RenameResult =
  | { ok: true }
  | { ok: false; error: 'source not live' | 'id in use' | 'timeout' | 'connection lost' };

/** The transport of one session. Its output, titles and exit each wait for their first listener. */
export interface SessionTransport extends PtyTransport {
  /** What the mirror has to type, because no host does: pass it to `PtySessionInit`. */
  readonly restoreCommand?: string;
  onPid(cb: (info: PidInfo) => void): () => void;
  onSpawnFailed(cb: (error: string) => void): () => void;
}

/** The shells of this server, wherever they live. */
export interface PtyHostClient {
  readonly mode: PtyHostMode;
  /** The ring size the running host was started with; `Infinity` without a host. */
  readonly hostScrollbackBytes: number;
  readonly sessions: readonly HostedSession[];
  /** Returns at once; `onPid` or `onSpawnFailed` tells how it went. */
  spawn(request: SpawnRequest): SessionTransport;
  transport(key: SessionKey): SessionTransport | undefined;
  ring(key: SessionKey): RingParts | undefined;
  close(key: SessionKey): void;
  forget(key: SessionKey): void;
  /** After a result that is not ok, the inventory is uncertain: connect again. */
  rename(key: SessionKey, newId: string): Promise<RenameResult>;
  /**
   * Every exit after the connection was made, whether or not the transport has a listener. A
   * shell that had ended by then has its `exit` in `sessions` and is not reported here.
   */
  onSessionExit(cb: (key: SessionKey, exit: SessionExit) => void): () => void;
  /** The connection was lost. Never after `onSuperseded` or `detach`. */
  onClose(cb: () => void): () => void;
  onSuperseded(cb: () => void): () => void;
  /** Leaves every shell running. */
  detach(): void;
}

/**
 * What `connectPtyHost` found. `unreachable` is a host that runs but gives no usable
 * inventory: the caller keeps trying, and nothing may start beside it. Its `pid` is 0 when
 * nobody can tell which process it is. `exited` is a host that is switched off and has no shell
 * left, only exits no server has processed: the caller forgets each one there, detaches, and
 * then starts its shells in-process. `notStarted` is a binary that gave no host; what it said is
 * in `logPath`. Null is no host and none to start.
 */
export type PtyHostConnection =
  | PtyHostClient
  | { exited: PtyHostClient }
  | { incompatible: true }
  | { unreachable: { pid: number } }
  | { superseded: true }
  | { notStarted: { logPath: string } }
  | null;

/** `spawnHost`, `binary` and `off` default to what a server uses. */
export interface ConnectPtyHostOptions {
  port: number;
  configDir: string;
  scrollbackBytes: number;
  spawnHost?: (binary: string, args: string[], logPath: string) => void;
  binary?: () => string | null;
  /** `PALMUX_PTY_HOST=off`, read from the environment when absent. */
  off?: boolean;
}

/** A larger write is refused whole: its frame would not fit. */
const INPUT_WRITE_MAX = 8 * 1024 * 1024 - 1024;
/** How long a host may say nothing before it counts as not answering. */
const ANSWER_MS = 3000;
/** How long a host of another protocol has to leave. */
const LEAVE_MS = 5000;
const RENAME_MS = 5000;

export const keyOf = ({ id, gen }: SessionKey): string => `${gen}${id}`;

/** An event whose values wait for the first listener. */
export function heldEvent<A extends unknown[]>() {
  const listeners = new Set<(...args: A) => void>();
  let held: A[] | null = [];
  const fire = (args: A): void => {
    for (const listener of listeners) listener(...args);
  };
  return {
    emit(...args: A): void {
      if (held) held.push(args);
      else fire(args);
    },
    on(listener: (...args: A) => void): () => void {
      listeners.add(listener);
      if (held) {
        // Later, so that whoever subscribes beside this one hears the same.
        queueMicrotask(() => {
          const waiting = held ?? [];
          held = null;
          waiting.forEach(fire);
        });
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

type Output =
  | { type: 'data'; data: string }
  | { type: 'title'; title: string }
  | { type: 'exit'; exit: SessionExit };

type ChannelIo = Pick<PtyTransport, 'write' | 'resize' | 'kill'>;

/** The half of a transport that both hosts share: the limit on input, and output kept in order. */
export class SessionChannel implements SessionTransport {
  pid = 0;
  readonly restoreCommand?: string;
  readonly onTitle?: (cb: (title: string) => void) => () => void;
  readonly spawned = heldEvent<[PidInfo]>();
  readonly failed = heldEvent<[string]>();
  private readonly listeners = {
    data: new Set<(data: string) => void>(),
    title: new Set<(title: string) => void>(),
    exit: new Set<(exitCode: number, signal: number | null) => void>(),
  };
  /** What nobody has listened for yet. Each kind waits on its own, so none is lost to another. */
  private held: Output[] = [];
  private readonly released = new Set<Output['type']>();

  constructor(
    private readonly io: ChannelIo,
    options: { titles: boolean; restoreCommand?: string | undefined },
  ) {
    if (options.restoreCommand) this.restoreCommand = options.restoreCommand;
    // Without `onTitle`, `PtySession` reads titles from the output itself.
    if (options.titles) this.onTitle = (cb) => this.listen('title', this.listeners.title, cb);
  }

  started(info: PidInfo): void {
    this.pid = info.pid;
    this.spawned.emit(info);
  }

  deliver(output: Output): void {
    if (this.released.has(output.type)) this.dispatch(output);
    else this.held.push(output);
  }

  onData(cb: (data: string) => void): () => void {
    return this.listen('data', this.listeners.data, cb);
  }

  onExit(cb: (exitCode: number, signal: number | null) => void): () => void {
    return this.listen('exit', this.listeners.exit, cb);
  }

  onPid(cb: (info: PidInfo) => void): () => void {
    return this.spawned.on(cb);
  }

  onSpawnFailed(cb: (error: string) => void): () => void {
    return this.failed.on(cb);
  }

  write(data: string): void {
    const length = Buffer.byteLength(data);
    if (length > INPUT_WRITE_MAX) {
      console.warn(`palmux: input refused: ${length} bytes is over the limit`);
      return;
    }
    this.io.write(data);
  }

  resize(cols: number, rows: number): void {
    this.io.resize(cols, rows);
  }

  kill(signal?: string): void {
    this.io.kill(signal);
  }

  private listen<T>(type: Output['type'], listeners: Set<T>, listener: T): () => void {
    listeners.add(listener);
    // Later, so that what listeners of several kinds, added together, hear is in order.
    if (!this.released.has(type)) queueMicrotask(() => this.release());
    return () => {
      listeners.delete(listener);
    };
  }

  private release(): void {
    const { data, title, exit } = this.listeners;
    const heard = { data: data.size > 0, title: title.size > 0, exit: exit.size > 0 };
    const kept: Output[] = [];
    // By index, because a listener can add to it.
    for (let at = 0; at < this.held.length; at++) {
      const output = this.held[at]!;
      if (heard[output.type]) this.dispatch(output);
      else kept.push(output);
    }
    this.held = kept;
    if (heard.data) this.released.add('data');
    if (heard.title) this.released.add('title');
    if (heard.exit) this.released.add('exit');
  }

  private dispatch(output: Output): void {
    switch (output.type) {
      case 'data':
        for (const cb of this.listeners.data) cb(output.data);
        return;
      case 'title':
        for (const cb of this.listeners.title) cb(output.title);
        return;
      case 'exit':
        for (const cb of this.listeners.exit) cb(output.exit.exitCode, output.exit.signal);
    }
  }
}

/** The transport of a shell that was never started. It reaches no session, whoever has the pair. */
export function failedSpawn(error: unknown): SessionChannel {
  const channel = new SessionChannel(
    { write: () => {}, resize: () => {}, kill: () => {} },
    { titles: false },
  );
  channel.failed.emit(error instanceof Error ? error.message : String(error));
  return channel;
}

/** The `spawn` message of a request. Throws for one the protocol refuses. */
export function encodeSpawn(request: SpawnRequest): Buffer {
  const { id, gen, shell, cwd, restoreRing, restoreCommand } = request;
  return encodeControl({
    type: 'spawn',
    id,
    gen,
    shell,
    cwd,
    env: Object.fromEntries(
      Object.entries(request.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    cols: Math.max(1, request.cols),
    rows: Math.max(1, request.rows),
    restoreRingBytes: restoreRing?.length ?? 0,
    ...(restoreCommand ? { restoreCommand } : {}),
  });
}

function sessionExit(status: { code: number | null; signal: string | null }): SessionExit {
  const { code, signal } = status;
  if (!signal) return { exitCode: code ?? 0, signal: null };
  // The host names a signal Node has no name for `SIG<n>`.
  const known: Partial<Record<string, number>> = constants.signals;
  return { exitCode: code ?? 0, signal: known[signal] ?? Number(signal.slice(3)) };
}

/** node-pty keeps a byte order mark, so this does too. */
const streamDecoder = (): TextDecoder => new TextDecoder('utf-8', { ignoreBOM: true });

/** Splits off an unfinished character at the end, for a streaming decoder to finish. */
function splitUtf8(bytes: Buffer): RingParts {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    if ((bytes[bytes.length - back]! & 0xc0) === 0x80) continue;
    // Only what a decoder waits on: bytes it gives up on at once would be gone from the ring.
    const suffix = bytes.subarray(-back);
    if (streamDecoder().decode(suffix, { stream: true }) !== '') break;
    return { prefix: bytes.subarray(0, -back), suffix };
  }
  return { prefix: bytes, suffix: bytes.subarray(bytes.length) };
}

let owner: string | undefined;
/** True once any host took a hello of this process: every later hello is a reconnect. */
let connectedBefore = false;

type Session = {
  key: SessionKey;
  channel: SessionChannel;
  decoder: TextDecoder;
  /** Only for a session the inventory listed. */
  info?: HostedSession;
  ring?: RingParts;
};

type Replay = { session: Session; chunks: Buffer[]; missing: number; done: boolean };

type Outcome = 'ready' | 'incompatible' | 'superseded' | 'failed';

type Welcome = Extract<ControlMsg, { type: 'welcome' }>;

class HostClient implements PtyHostClient {
  mode: PtyHostMode = { type: 'process', pid: 0 };
  hostScrollbackBytes = 0;
  sessions: HostedSession[] = [];
  /** Something answered there, whatever it said. */
  heard = false;
  private readonly socket: Socket;
  private readonly frames = new FrameDecoder();
  private readonly outcome: Promise<Outcome>;
  private settle!: (outcome: Outcome) => void;
  private phase: 'welcome' | 'replay' | 'live' | 'leaving' = 'welcome';
  /** The connection is over, and everybody who waits on it knows. */
  private ended = false;
  private detached = false;
  private superseded = false;
  private leaveTimer: ReturnType<typeof setTimeout> | undefined;
  private progress: (leaving: boolean) => void = () => {};
  private readonly known = new Map<string, Session>();
  private readonly replay = new Map<string, Replay>();
  private readonly renames = new Map<
    string,
    { newId: string; done: (result: RenameResult) => void }
  >();
  private readonly exits = heldEvent<[SessionKey, SessionExit]>();
  private readonly lost = heldEvent<[]>();
  private readonly taken = heldEvent<[]>();

  constructor(socketPath: string, token: string) {
    this.outcome = new Promise((done) => {
      this.settle = done;
    });
    this.socket = createConnection(socketPath);
    // A `close` follows every error.
    this.socket.on('error', () => {});
    this.socket.on('data', (chunk) => this.read(chunk));
    this.socket.on('close', () => this.closed());
    owner ??= randomBytes(8).toString('hex');
    this.send(
      encodeControl({
        type: 'hello',
        token,
        protocol: PTY_HOST_PROTOCOL,
        owner,
        reconnect: connectedBefore,
      }),
    );
  }

  /** The handshake's outcome, or `silent` after `ANSWER_MS` without a byte. */
  answer(): Promise<Outcome | 'silent'> {
    return new Promise((done) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (): void => {
        timer = setTimeout(() => {
          this.progress = () => {};
          done('silent');
        }, ANSWER_MS);
      };
      this.progress = (leaving) => {
        clearTimeout(timer);
        if (!leaving) arm();
      };
      if (this.phase !== 'leaving') arm();
      void this.outcome.then((outcome) => {
        clearTimeout(timer);
        this.progress = () => {};
        // The read that carried `ready` may have gone on to say that another server has the host,
        // or to break the protocol.
        if (this.superseded) done('superseded');
        else done(outcome === 'ready' && this.ended ? 'failed' : outcome);
      });
    });
  }

  /** For a connection nothing answered: `detach` would wait for the peer. */
  abandon(): void {
    this.detached = true;
    this.socket.destroy();
  }

  detach(): void {
    this.detached = true;
    this.socket.end();
  }

  spawn(request: SpawnRequest): SessionTransport {
    // Before anything is sent or kept: the pair names the shell that has it.
    if (this.known.has(keyOf(request))) return failedSpawn('id in use');
    try {
      this.sendSpawn(request);
    } catch (error) {
      return failedSpawn(error);
    }
    return this.open(request).channel;
  }

  private sendSpawn(request: SpawnRequest): void {
    if (this.phase !== 'live' || this.socket.destroyed) {
      throw new Error('not connected to the pty-host');
    }
    // Encoded first, so a request the codec refuses leaves no ring behind at the host.
    const message = encodeSpawn(request);
    const ring = request.restoreRing ?? Buffer.alloc(0);
    for (const frame of chunkRing(request.id, request.gen, ring)) this.send(frame);
    this.send(message);
  }

  transport(key: SessionKey): SessionTransport | undefined {
    return this.known.get(keyOf(key))?.channel;
  }

  ring(key: SessionKey): RingParts | undefined {
    return this.known.get(keyOf(key))?.ring;
  }

  close({ id, gen }: SessionKey): void {
    this.send(encodeControl({ type: 'close', id, gen }));
  }

  forget({ id, gen }: SessionKey): void {
    this.send(encodeControl({ type: 'forget', id, gen }));
    const info = this.known.get(keyOf({ id, gen }))?.info;
    this.known.delete(keyOf({ id, gen }));
    // By identity, because a renamed session keeps its first id there. A new array, because the
    // caller may be going through the old one.
    if (info) this.sessions = this.sessions.filter((session) => session !== info);
  }

  rename({ id, gen }: SessionKey, newId: string): Promise<RenameResult> {
    if (this.socket.destroyed) return Promise.resolve({ ok: false, error: 'connection lost' });
    return new Promise((resolveRename) => {
      // The entry stays after a timeout: a late `renamed` still tells where the session is.
      const timer = setTimeout(() => resolveRename({ ok: false, error: 'timeout' }), RENAME_MS);
      this.renames.set(keyOf({ id, gen }), {
        newId,
        done: (result) => {
          clearTimeout(timer);
          resolveRename(result);
        },
      });
      this.send(encodeControl({ type: 'rename', id, gen, newId }));
    });
  }

  onSessionExit(cb: (key: SessionKey, exit: SessionExit) => void): () => void {
    return this.exits.on(cb);
  }

  onClose(cb: () => void): () => void {
    return this.lost.on(cb);
  }

  onSuperseded(cb: () => void): () => void {
    return this.taken.on(cb);
  }

  private send(frame: Buffer): void {
    if (this.socket.writable) this.socket.write(frame);
  }

  private write({ id, gen }: SessionKey, data: string): void {
    if (data) this.send(encodeData(2, id, gen, Buffer.from(data, 'utf8')));
  }

  private open(key: SessionKey): Session {
    const channel = new SessionChannel(
      {
        write: (data) => this.write(session.key, data),
        resize: (cols, rows) =>
          this.send(encodeControl({ type: 'resize', ...session.key, cols, rows })),
        kill: () => this.close(session.key),
      },
      { titles: true },
    );
    const session: Session = {
      key: { id: key.id, gen: key.gen },
      channel,
      decoder: streamDecoder(),
    };
    this.known.set(keyOf(key), session);
    return session;
  }

  /** Reads nothing more. The loss is told now, because the read may just have answered a rename. */
  private drop(): void {
    this.socket.destroy();
    this.closed();
  }

  private closed(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.leaveTimer);
    for (const rename of this.renames.values()) {
      rename.done({ ok: false, error: 'connection lost' });
    }
    this.renames.clear();
    // Without effect once the inventory was ready.
    if (this.phase === 'leaving') this.settle('incompatible');
    else this.settle(this.superseded ? 'superseded' : 'failed');
    if (this.phase === 'live' && !this.detached && !this.superseded) this.lost.emit();
  }

  private read(chunk: Buffer): void {
    this.heard = true;
    // A host makes this server its owner before the first byte of its welcome, so a welcome that
    // was cut short counts too. To a hello it does not accept it answers nothing.
    connectedBefore = true;
    // A host that is leaving has its own time limit.
    this.progress(this.phase === 'leaving');
    let frames: Frame[];
    try {
      frames = this.frames.push(chunk);
    } catch {
      this.drop();
      return;
    }
    for (const frame of frames) {
      if (this.ended || this.phase === 'leaving') return;
      this.receive(frame);
    }
  }

  private receive({ kind, payload }: Frame): void {
    const decoded = this.decode(() =>
      kind === 1 ? { control: decodeControl(payload) } : { data: decodeData(kind, payload) },
    );
    if (!decoded) return;
    if ('control' in decoded) this.control(decoded.control);
    else if (kind === 2) this.output(decoded.data);
    else this.replayed(decoded.data);
  }

  private decode<T>(read: () => T): T | null {
    try {
      return read();
    } catch {
      this.drop();
      return null;
    }
  }

  private output({ id, gen, bytes }: SessionKey & { bytes: Buffer }): void {
    const key = keyOf({ id, gen });
    const session = this.known.get(key);
    if (!session) return;
    // A session's live output follows the whole of its ring.
    if (this.replay.get(key)?.done === false) {
      this.drop();
      return;
    }
    const data = session.decoder.decode(bytes, { stream: true });
    if (data) session.channel.deliver({ type: 'data', data });
  }

  private replayed({ id, gen, bytes }: SessionKey & { bytes: Buffer }): void {
    const ring = this.replay.get(keyOf({ id, gen }));
    if (!ring || ring.done || bytes.length > ring.missing) {
      this.drop();
      return;
    }
    ring.chunks.push(bytes);
    ring.missing -= bytes.length;
  }

  private control(message: ControlMsg): void {
    if (message.type === 'superseded') {
      this.superseded = true;
      this.taken.emit();
      this.drop();
      return;
    }
    if (this.phase === 'welcome') {
      if (message.type === 'welcome') this.welcomed(message);
      else this.drop();
      return;
    }
    switch (message.type) {
      case 'title':
        this.known.get(keyOf(message))?.channel.deliver({ type: 'title', title: message.title });
        return;
      case 'exit': {
        const session = this.known.get(keyOf(message));
        if (!session) return;
        const exit = sessionExit(message);
        // A later exit shows there too, for a reconcile pass that has not reached it yet.
        if (session.info) session.info.exit = exit;
        session.channel.deliver({ type: 'exit', exit });
        // Before `ready` the inventory alone carries it, so that it is handled once.
        if (this.phase === 'live') this.exits.emit({ ...session.key }, exit);
        return;
      }
    }
    if (this.phase === 'replay') this.replaying(message);
    else this.answered(message);
  }

  private welcomed(welcome: Welcome): void {
    if (welcome.protocol !== PTY_HOST_PROTOCOL) {
      console.info(`palmux: pty-host incompatible protocol=${welcome.protocol}, cold restore`);
      this.phase = 'leaving';
      this.progress(true);
      this.send(encodeControl({ type: 'shutdown' }));
      this.leaveTimer = setTimeout(() => this.socket.destroy(), LEAVE_MS);
      return;
    }
    if (new Set(welcome.sessions.map(({ id }) => id)).size !== welcome.sessions.length) {
      this.drop();
      return;
    }
    this.phase = 'replay';
    this.hostScrollbackBytes = welcome.scrollbackBytes!;
    for (const listed of welcome.sessions) this.list(listed);
  }

  private list({ ringBytes, exit, ...listed }: HostSession): void {
    const session = this.open(listed);
    session.info = {
      ...listed,
      ring: Buffer.alloc(0),
      ...(exit ? { exit: sessionExit(exit) } : {}),
    };
    session.channel.started({ pid: listed.pid, fresh: false, cwdFallback: false });
    if (session.info.exit) session.channel.deliver({ type: 'exit', exit: session.info.exit });
    this.replay.set(keyOf(listed), { session, chunks: [], missing: ringBytes, done: false });
  }

  private replaying(message: ControlMsg): void {
    if (message.type === 'ringEnd') {
      const ring = this.replay.get(keyOf(message));
      if (!ring || ring.done || ring.missing > 0) {
        this.drop();
        return;
      }
      ring.done = true;
      const parts = splitUtf8(Buffer.concat(ring.chunks));
      ring.chunks = [];
      ring.session.ring = parts;
      ring.session.info!.ring = parts.prefix;
      // Held by the decoder until the first live bytes complete the character.
      ring.session.decoder.decode(parts.suffix, { stream: true });
      return;
    }
    const replayed = [...this.replay.values()];
    if (message.type !== 'ready' || replayed.some((ring) => !ring.done)) {
      this.drop();
      return;
    }
    this.sessions = replayed.map((ring) => ring.session.info!);
    this.replay.clear();
    this.phase = 'live';
    this.settle('ready');
  }

  private answered(message: ControlMsg): void {
    switch (message.type) {
      case 'spawned': {
        const { pid, cwdFallback } = message;
        this.known.get(keyOf(message))?.channel.started({ pid, fresh: true, cwdFallback });
        return;
      }
      case 'spawnFailed': {
        const session = this.known.get(keyOf(message));
        this.known.delete(keyOf(message));
        session?.channel.failed.emit(message.error);
        return;
      }
      case 'renamed':
      case 'renameFailed': {
        const key = keyOf(message);
        const rename = this.renames.get(key);
        if (rename?.newId !== message.newId) {
          this.drop();
          return;
        }
        this.renames.delete(key);
        if (message.type === 'renameFailed') {
          rename.done({ ok: false, error: message.error });
          return;
        }
        const session = this.known.get(key);
        if (session) {
          // The same transport and decoder, before the next frame is read.
          this.known.delete(key);
          session.key = { id: message.newId, gen: message.gen };
          this.known.set(keyOf(session.key), session);
        }
        rename.done({ ok: true });
        return;
      }
      default:
        this.drop();
    }
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The user asked for shells that run in the server. */
export const ptyHostOff = (): boolean => process.env['PALMUX_PTY_HOST'] === 'off';

/** The host binary to start, or null when there is none. */
export function hostBinary(): string | null {
  if (ptyHostOff()) return null;
  const chosen = process.env['PALMUX_PTY_HOST_BIN'];
  if (chosen !== undefined) return isFile(chosen) ? chosen : null;
  const target = resolve(import.meta.dirname, '../../../native/target');
  const entry = process.argv[1];
  const candidates = [
    // Beside the bundle, when one runs.
    ...(entry ? [join(dirname(entry), 'palmux-pty-host')] : []),
    join(target, 'x86_64-unknown-linux-musl/release/palmux-pty-host'),
    join(target, 'release/palmux-pty-host'),
  ];
  return candidates.find(isFile) ?? null;
}

const errorCode = (error: unknown): unknown =>
  error instanceof Error && 'code' in error ? error.code : undefined;

/**
 * The pid of the host the run files record, when that very process still runs. What cannot be
 * inspected counts as running, because a second host must never start beside a first: 0 stands
 * for a host whose own run files cannot be read.
 */
export function liveHostPid(configDir: string, port: number): number | null {
  const run = join(configDir, 'run', `pty-host-${port}`);
  let record: string;
  try {
    record = readFileSync(`${run}.pid`, 'utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') return 0;
    // A token nobody can read may be a running host's. One that can be read is tried on the socket.
    return readToken(`${run}.token`) === null && existsSync(`${run}.token`) ? 0 : null;
  }
  const match = /^([1-9]\d*) (\d+)\n?$/.exec(record);
  if (!match) return null;
  const pid = Number(match[1]);
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // From field 3 on: the name before it may hold spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const exited = (fields[0] === 'Z' || fields[0] === 'X') && fields[17] === '1';
    return fields[19] === match[2] && !exited ? pid : null;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') return pid;
  }
  try {
    // A hidden process reads as missing too.
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    return errorCode(error) === 'ESRCH' ? null : pid;
  }
}

/** Starts a host that outlives this process, logging to `logPath`. */
export function spawnPtyHost(binary: string, args: string[], logPath: string): void {
  const log = openSync(logPath, 'a', 0o600);
  try {
    const child = spawn(binary, args, {
      // The name the scripts know it by, whatever the file is called.
      argv0: 'palmux-pty-host',
      detached: true,
      stdio: ['ignore', log, log],
    });
    child.on('error', (error) => {
      console.warn(`palmux: could not start ${binary}: ${error.message}`);
    });
    child.unref();
  } finally {
    closeSync(log);
  }
}

/**
 * The host refuses a directory that others may write to, as a umask of 0002 makes it. No other bit
 * changes: who may read it is the user's choice.
 */
function refuseOtherWriters(dir: string): void {
  try {
    const { uid, mode } = statSync(dir);
    if (uid !== process.geteuid?.() || (mode & 0o022) === 0) return;
    chmodSync(dir, mode & ~0o022);
    console.info(
      `palmux: removed group and other write access from ${dir}, the pty-host refuses it`,
    );
  } catch (error) {
    console.warn(
      `palmux: could not remove group and other write access from ${dir}: ${String(error)}`,
    );
  }
}

/**
 * Connections a host has not answered yet, by socket. Each new try would queue one more hello,
 * and a host that runs again takes them in any order, each taking over from the one before.
 */
const unanswered = new Map<string, HostClient>();

type RunPaths = { configDir: string; port: number; socket: string; token: string };

type Found =
  | HostClient
  | { incompatible: true }
  | { unreachable: { pid: number } }
  | {
      superseded: true;
    };

/** Null for a token that is missing or cannot be read: `liveHostPid` tells the two apart. */
function readToken(path: string): string | null {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * Null when nothing answers there and nothing is recorded. `starting` says that a host was
 * just started, so its absence is not final before the last try.
 */
async function findHost(
  paths: RunPaths,
  tries: number,
  pauseMs: number,
  starting: boolean,
): Promise<Found | null> {
  const recorded = (): number | null => liveHostPid(paths.configDir, paths.port);
  for (let attempt = 1; ; attempt++) {
    const token = readToken(paths.token);
    let heard = false;
    if (token !== null) {
      const client = unanswered.get(paths.socket) ?? new HostClient(paths.socket, token);
      unanswered.delete(paths.socket);
      const outcome = await client.answer();
      switch (outcome) {
        case 'ready':
          client.mode = { type: 'process', pid: recorded() ?? 0 };
          return client;
        case 'incompatible':
          return { incompatible: true };
        case 'superseded':
          return { superseded: true };
        case 'silent': {
          const pid = recorded();
          if (pid === null) {
            client.abandon();
            return null;
          }
          unanswered.set(paths.socket, client);
          return { unreachable: { pid } };
        }
        case 'failed':
          heard = client.heard;
      }
    }
    const pid = recorded();
    const nobody = pid === null && !heard;
    if (nobody && !starting) return null;
    if (attempt >= tries) return nobody ? null : { unreachable: { pid: pid ?? 0 } };
    await new Promise((done) => setTimeout(done, pauseMs));
  }
}

/**
 * With the host off, one that still holds shells is used: local copies would double them. One
 * that holds only exits is handed over apart, because no later server would hear of them.
 */
function keptThoughOff(found: Found): PtyHostConnection {
  if (!(found instanceof HostClient) || found.mode.type !== 'process') return found;
  if (found.sessions.length === 0) {
    found.detach();
    return null;
  }
  const shells = found.sessions.filter((session) => !session.exit).length;
  if (shells === 0) return { exited: found };
  console.warn(
    `palmux: PALMUX_PTY_HOST=off ignored, pty-host ${found.mode.pid} still holds ${shells} shells (scripts/stop.sh --all ends them)`,
  );
  return found;
}

/**
 * Connects to the running host of this config directory and port, or starts one. A host that
 * answers or is recorded as running is never replaced.
 */
export async function connectPtyHost(options: ConnectPtyHostOptions): Promise<PtyHostConnection> {
  const { port, scrollbackBytes } = options;
  const off = options.off ?? ptyHostOff();
  // The host and the scripts know the directory by its real path only.
  const configDir = realpathSync(options.configDir);
  const run = join(configDir, 'run', `pty-host-${port}`);
  const paths = { configDir, port, socket: `${run}.sock`, token: `${run}.token` };

  // With the host off too: one that lost its record may still hold shells, and it answers.
  const running = await findHost(paths, 15, 200, false);
  if (off) return running && keptThoughOff(running);
  if (running) return running;

  const binary = (options.binary ?? hostBinary)();
  if (binary === null) return null;
  const args = ['--port', String(port), '--config-dir', configDir];
  args.push('--scrollback-bytes', String(scrollbackBytes));
  const logPath = join(configDir, 'pty-host.log');
  refuseOtherWriters(configDir);
  try {
    (options.spawnHost ?? spawnPtyHost)(binary, args, logPath);
  } catch (error) {
    console.warn(`palmux: could not start ${binary}: ${String(error)}`);
    return { notStarted: { logPath } };
  }
  const started = await findHost(paths, 100, 50, true);
  if (started === null) return { notStarted: { logPath } };
  if (started instanceof HostClient && started.mode.type === 'process') {
    console.info(
      `palmux: pty-host started pid=${started.mode.pid} sock=${paths.socket} bin=${binary}`,
    );
  }
  return started;
}
