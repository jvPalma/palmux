// Which terminal shows which tmux session, for the attention marks: an agent is registered by its
// tmux pane, and `switch-client` moves a terminal to another session without any event palmux could
// see. So every tmux server that holds a tracked pane is asked every 2 s, and before a hook event
// is applied. Nothing is asked while no pane is tracked.
//
// Every command names its server by socket (`-S`): pane and session ids are unique only within one.

import { execFile } from 'node:child_process';
import { basename, join } from 'node:path';
import { tmuxBinary } from './tmux';

/** One pane of one tmux server. */
export interface PaneRef {
  socket: string;
  /** `%7` */
  pane: string;
}

/** A pane as one session lists it: sessions of a group share their panes. */
export interface TmuxPane extends PaneRef {
  /** `$3` */
  sessionId: string;
  sessionName: string;
  /** The process the pane was started with. */
  pid: number;
  /** The active pane of the active window of this session. */
  current: boolean;
}

/** `error` is what tmux printed when it failed, or why it did not answer. */
export interface TmuxAnswer {
  stdout: string;
  error?: string;
}

/** Runs `run` every `ms` until the function it answers is called. */
export type Every = (ms: number, run: () => void) => () => void;

export const every: Every = (ms, run) => {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => clearInterval(timer);
};

export interface TmuxClientsOptions {
  /** The panes something is held for. Their sockets are polled. */
  tracked: () => Iterable<PaneRef>;
  /** Tracked panes that are gone: closed, or their whole server is. */
  onGone: (panes: PaneRef[]) => void;
  /** Another terminal shows a pane, or a terminal shows another. */
  onChange: () => void;
  bin?: () => string;
  /** Never rejects. `input` is what the command reads on stdin. */
  run?: (bin: string, args: string[], input?: string) => Promise<TmuxAnswer>;
  every?: Every;
  now?: () => number;
}

export interface TmuxClients {
  /** Ask this server now; resolves once an answer to a question asked after the call is applied. */
  refresh(socket: string): Promise<void>;
  /** The panes of the session the terminal on `tty` (`pts/7`) shows; empty when it shows none. */
  panesOn(tty: string): TmuxPane[];
  /** The ttys (`pts/7`) of the clients showing the pane's session. */
  ttysShowing(ref: PaneRef): string[];
  /** The pane as last listed, shown by a client or not. */
  pane(ref: PaneRef): TmuxPane | undefined;
  /**
   * `panesOn` asked of a server that may hold no tracked pane. The answer is this caller's alone: a
   * map kept from it would be dropped by the next poll and read as a change each time.
   */
  panesNow(socket: string, tty: string): Promise<TmuxPane[]>;
  /** Run one tmux command on this server. Never rejects. */
  command(socket: string, args: string[], input?: string): Promise<TmuxAnswer>;
}

interface ServerMap {
  clients: { tty: string; sessionId: string }[];
  panes: TmuxPane[];
}

const POLL_MS = 2000;
const ANSWER_MS = 2000;
const LOG_MS = 60_000;

const CLIENT_FORMAT = '#{client_tty} #{session_id}';
const PANE_FORMAT =
  '#{session_id} #{session_name} #{window_id} #{window_active} #{pane_id} #{pane_active} #{pane_pid}';

// A control-mode client has no tty, so its row starts with the space and does not match.
const CLIENT_ROW = /^\/dev\/(\S+) (\$\d+)$/;
// The name may hold spaces: the fields around it are what it is cut out by.
const PANE_ROW = /^(\$\d+) (.*) @\d+ ([01]) (%\d+) ([01]) (\d+)$/;

const SERVER_GONE = /^(no server running|error connecting)/m;

const runTmux = (bin: string, args: string[], input?: string): Promise<TmuxAnswer> =>
  new Promise((resolve) => {
    const child = execFile(bin, args, { timeout: ANSWER_MS }, (error, stdout, stderr) => {
      if (error === null) resolve({ stdout });
      else if (error.killed) resolve({ stdout, error: `no answer within ${ANSWER_MS / 1000} s` });
      else resolve({ stdout, error: stderr.trim() || error.message });
    });
    if (input === undefined) return;
    // A tmux that ends without reading breaks the pipe, and its exit already says so.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });

/** The options of tmux itself, before its command, that take a value. */
const TMUX_VALUES = 'cfLST';

/** The socket of the server a tmux client with this command line talks to. */
export function tmuxSocketOf(argv: string[], env: NodeJS.ProcessEnv = process.env): string {
  let name = 'default';
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith('-') || arg === '--') break;
    // As getopt reads them: several flags in one word, the value in the same word or the next.
    const at = [...arg].findIndex((flag) => TMUX_VALUES.includes(flag));
    if (at === -1) continue;
    const value = arg.slice(at + 1) || argv[(i += 1)] || '';
    if (arg[at] === 'S') return value;
    if (arg[at] === 'L') name = value;
  }
  return join(env['TMUX_TMPDIR'] || '/tmp', `tmux-${process.getuid?.()}`, name);
}

/** The folders of every absolute path in a text, up to the last name of each. */
const FOLDERS = /(?:\/[^\s/]+)+\/(?=[^\s/])/g;

const parseClients = (stdout: string): ServerMap['clients'] =>
  stdout.split('\n').flatMap((row) => {
    const m = CLIENT_ROW.exec(row);
    return m ? [{ tty: m[1]!, sessionId: m[2]! }] : [];
  });

const parsePanes = (socket: string, stdout: string): TmuxPane[] =>
  stdout.split('\n').flatMap((row) => {
    const m = PANE_ROW.exec(row);
    if (!m) return [];
    return [
      {
        socket,
        pane: m[4]!,
        sessionId: m[1]!,
        sessionName: m[2]!,
        pid: Number(m[6]),
        current: m[3] === '1' && m[5] === '1',
      },
    ];
  });

/** The panes of the session the client on `tty` shows. */
const panesShown = ({ clients, panes }: ServerMap, tty: string): TmuxPane[] => {
  const shown = new Set(clients.filter((c) => c.tty === tty).map((c) => c.sessionId));
  return panes.filter((p) => shown.has(p.sessionId));
};

/** What decides which terminal shows which pane, so a rename or another active pane is no change. */
const shownKey = (map: ServerMap | undefined): string =>
  JSON.stringify(map && [map.clients, map.panes.map((p) => [p.sessionId, p.pane])]) ?? '';

export function createTmuxClients({
  tracked,
  onGone,
  onChange,
  bin = () => tmuxBinary() ?? 'tmux',
  run = runTmux,
  every: repeat = every,
  now = Date.now,
}: TmuxClientsOptions): TmuxClients {
  const servers = new Map<string, ServerMap>();
  const polls = new Map<string, { running: Promise<void>; next?: Promise<void> }>();
  const loggedAt = new Map<string, number>();
  let stopTimer: (() => void) | null = null;

  const logFailure = (socket: string, error: string): void => {
    const last = loggedAt.get(socket);
    if (last !== undefined && now() - last < LOG_MS) return;
    loggedAt.set(socket, now());
    // tmux and node name the socket and the binary by their paths, which are the owner's own.
    const name = basename(socket);
    const reason = error.split('\n')[0]!.replaceAll(socket, name).replace(FOLDERS, '');
    console.info(`palmux: tmux-clients poll ${name} failed: ${reason}`);
  };

  const command = (socket: string, args: string[], input?: string): Promise<TmuxAnswer> =>
    run(bin(), ['-S', socket, ...args], input);

  /** Both listings of one server, or what tmux printed instead: that it is gone, before all else. */
  const list = async (socket: string): Promise<ServerMap | { error: string }> => {
    const [clients, panes] = await Promise.all([
      command(socket, ['list-clients', '-F', CLIENT_FORMAT]),
      command(socket, ['list-panes', '-a', '-F', PANE_FORMAT]),
    ]);
    const errors = [clients.error, panes.error].filter((e) => e !== undefined);
    const error = errors.find((e) => SERVER_GONE.test(e)) ?? errors[0];
    if (error !== undefined) return { error };
    return { clients: parseClients(clients.stdout), panes: parsePanes(socket, panes.stdout) };
  };

  const poll = async (socket: string): Promise<void> => {
    // Read before tmux is asked: a pane tracked meanwhile can be newer than the listing.
    const expected = [...tracked()].filter((p) => p.socket === socket);
    const listed = await list(socket);
    // Any other failure says nothing about the panes: the last map stands.
    if ('error' in listed && !SERVER_GONE.test(listed.error)) {
      logFailure(socket, listed.error);
      return;
    }
    const before = shownKey(servers.get(socket));
    if ('error' in listed) servers.delete(socket);
    else servers.set(socket, listed);
    const map = servers.get(socket);
    const missing = expected.filter((p) => !map?.panes.some((listed) => listed.pane === p.pane));
    if (missing.length > 0) onGone(missing);
    if (shownKey(map) !== before) onChange();
  };

  const refresh = (socket: string): Promise<void> => {
    stopTimer ??= repeat(POLL_MS, tick);
    const underWay = polls.get(socket);
    if (underWay) {
      underWay.next ??= underWay.running.then(() => refresh(socket));
      return underWay.next;
    }
    const running = poll(socket).finally(() => polls.delete(socket));
    polls.set(socket, { running });
    return running;
  };

  const tick = (): void => {
    const sockets = new Set([...tracked()].map((p) => p.socket));
    for (const socket of servers.keys()) if (!sockets.has(socket)) servers.delete(socket);
    // A poll under way belongs to an event whose pane is tracked once it has its answer.
    if (sockets.size === 0 && polls.size === 0) {
      stopTimer?.();
      stopTimer = null;
      loggedAt.clear();
      return;
    }
    for (const socket of sockets) if (!polls.has(socket)) void refresh(socket);
  };

  return {
    refresh,
    panesOn: (tty) => [...servers.values()].flatMap((map) => panesShown(map, tty)),
    ttysShowing({ socket, pane }) {
      const map = servers.get(socket);
      if (!map) return [];
      const holding = new Set(map.panes.filter((p) => p.pane === pane).map((p) => p.sessionId));
      return map.clients.filter((c) => holding.has(c.sessionId)).map((c) => c.tty);
    },
    pane: ({ socket, pane }) => servers.get(socket)?.panes.find((p) => p.pane === pane),
    async panesNow(socket, tty) {
      const listed = await list(socket);
      return 'error' in listed ? [] : panesShown(listed, tty);
    },
    command,
  };
}
