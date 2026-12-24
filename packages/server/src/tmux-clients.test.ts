import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTmuxClients,
  tmuxSocketOf,
  type PaneRef,
  type TmuxAnswer,
  type TmuxClientsOptions,
} from './tmux-clients';

const SOCKET = '/tmp/tmux-1000/default';
const OTHER = '/tmp/tmux-1000/other';
const ref = (pane: string, socket = SOCKET): PaneRef => ({ socket, pane });

/** What one tmux server answers: its two listings, or why it answered neither. */
type Server = { clients: string[]; panes: string[] } | { error: string };

// As tmux 3.7b prints them: a session name may hold spaces, and a pane of grouped sessions is
// listed once for each.
const PANES = [
  '$0 my work @0 0 %0 1 100',
  '$0 my work @1 1 %1 0 101',
  '$0 my work @1 1 %2 1 102',
  '$1 grp @0 1 %0 1 100',
  '$1 grp @1 0 %1 0 101',
  '$1 grp @1 0 %2 1 102',
  '$2 idle @2 1 %3 1 103',
];
const CLIENTS = ['/dev/pts/7 $0', ' $0', '/dev/pts/9 $1'];

let servers: Map<string, Server>;
let tracked: PaneRef[];
let calls: { bin: string; args: string[] }[];
let ticks: { ms: number; run: () => void } | null;
let clock: number;
const onGone = vi.fn();
const onChange = vi.fn();
const info = vi.spyOn(console, 'info').mockImplementation(() => {});

const answer = (bin: string, args: string[]): Promise<TmuxAnswer> => {
  calls.push({ bin, args });
  const server = servers.get(args[1]!);
  if (!server) throw new Error(`no fake server on ${args[1]}`);
  if ('error' in server) return Promise.resolve({ stdout: '', error: server.error });
  const rows = args[2] === 'list-clients' ? server.clients : server.panes;
  return Promise.resolve({ stdout: rows.map((row) => `${row}\n`).join('') });
};

const base: TmuxClientsOptions = {
  tracked: () => tracked,
  onGone: (panes) => {
    onGone(panes);
    tracked = tracked.filter((p) => !panes.includes(p));
  },
  onChange,
  bin: () => '/opt/tmux',
  every: (ms, run) => {
    ticks = { ms, run };
    return () => {
      ticks = null;
    };
  },
  now: () => clock,
};
const create = (run = answer) => createTmuxClients({ ...base, run });

/** One turn of the poll's timer, and everything it started. */
const tick = async (): Promise<void> => {
  ticks!.run();
  await new Promise(setImmediate);
};

beforeEach(() => {
  servers = new Map([[SOCKET, { clients: [...CLIENTS], panes: [...PANES] }]]);
  tracked = [ref('%2')];
  calls = [];
  ticks = null;
  clock = 1_000_000;
  vi.clearAllMocks();
});

describe('the tmux client map', () => {
  it('asks the resolved binary about the named socket', async () => {
    await create().refresh(SOCKET);
    expect(calls).toEqual([
      {
        bin: '/opt/tmux',
        args: ['-S', SOCKET, 'list-clients', '-F', '#{client_tty} #{session_id}'],
      },
      {
        bin: '/opt/tmux',
        args: [
          '-S',
          SOCKET,
          'list-panes',
          '-a',
          '-F',
          '#{session_id} #{session_name} #{window_id} #{window_active} #{pane_id} #{pane_active} #{pane_pid}',
        ],
      },
    ]);
  });

  it("lists the panes of the session a tty shows, by the registry's tty name", async () => {
    const tmux = create();
    await tmux.refresh(SOCKET);
    const pane = { socket: SOCKET, sessionId: '$0', sessionName: 'my work' };
    expect(tmux.panesOn('pts/7')).toEqual([
      { ...pane, pane: '%0', pid: 100, current: false },
      { ...pane, pane: '%1', pid: 101, current: false },
      // The active pane of the active window, and no other window's active pane.
      { ...pane, pane: '%2', pid: 102, current: true },
    ]);
    expect(tmux.panesOn('/dev/pts/7')).toEqual([]);
    expect(tmux.panesOn('')).toEqual([]);
  });

  it('shows a pane of grouped sessions on the client of each', async () => {
    const tmux = create();
    await tmux.refresh(SOCKET);
    expect(tmux.ttysShowing(ref('%2'))).toEqual(['pts/7', 'pts/9']);
    expect(tmux.panesOn('pts/9').find((p) => p.current)?.pane).toBe('%0');
  });

  it('marks no terminal for a session no client shows, and still knows its name', async () => {
    const tmux = create();
    await tmux.refresh(SOCKET);
    expect(tmux.ttysShowing(ref('%3'))).toEqual([]);
    expect(tmux.pane(ref('%3'))).toMatchObject({ sessionName: 'idle', pid: 103 });
    // Pane ids are unique only within one server.
    expect(tmux.pane(ref('%3', OTHER))).toBeUndefined();
  });

  it('follows a switch-client within one 2 s tick', async () => {
    const tmux = create();
    await tmux.refresh(SOCKET);
    expect(ticks?.ms).toBe(2000);
    expect(onChange).toHaveBeenCalledTimes(1);
    servers.set(SOCKET, { clients: ['/dev/pts/7 $2', '/dev/pts/9 $0'], panes: PANES });
    await tick();
    expect(tmux.ttysShowing(ref('%3'))).toEqual(['pts/7']);
    expect(tmux.ttysShowing(ref('%2'))).toEqual(['pts/9']);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('reports no change for the same map or for another active pane', async () => {
    const tmux = create();
    await tmux.refresh(SOCKET);
    await tick();
    servers.set(SOCKET, {
      clients: CLIENTS,
      panes: PANES.map((row) => row.replace('%1 0', '%1 1').replace('%2 1', '%2 0')),
    });
    await tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(tmux.panesOn('pts/7').find((p) => p.current)?.pane).toBe('%1');
  });
});

describe('eviction', () => {
  it('evicts a pane the listing no longer has', async () => {
    const tmux = create();
    tracked = [ref('%1'), ref('%2')];
    await tmux.refresh(SOCKET);
    expect(onGone).not.toHaveBeenCalled();
    servers.set(SOCKET, { clients: CLIENTS, panes: PANES.filter((row) => !row.includes('%2')) });
    await tick();
    expect(onGone.mock.calls).toEqual([[[ref('%2')]]]);
  });

  it('keeps a pane tracked while the listing was already under way', async () => {
    const tmux = create();
    const listing = tmux.refresh(SOCKET);
    tracked = [...tracked, ref('%8')];
    await listing;
    expect(onGone).not.toHaveBeenCalled();
  });

  it.each([
    `no server running on ${SOCKET}`,
    `error connecting to ${SOCKET} (No such file or directory)`,
  ])('evicts every pane of a socket that answers "%s", and no other', async (error) => {
    const tmux = create();
    servers.set(OTHER, { clients: ['/dev/pts/9 $0'], panes: PANES });
    tracked = [ref('%1'), ref('%2'), ref('%2', OTHER)];
    await Promise.all([tmux.refresh(SOCKET), tmux.refresh(OTHER)]);
    servers.set(SOCKET, { error });
    await tick();
    expect(onGone.mock.calls).toEqual([[[ref('%1'), ref('%2')]]]);
    expect(tmux.panesOn('pts/7')).toEqual([]);
    expect(tmux.ttysShowing(ref('%2', OTHER))).toEqual(['pts/9']);
    expect(info).not.toHaveBeenCalled();
  });

  it('keeps the map through any other failure, and says so once a minute', async () => {
    const tmux = create();
    await tmux.refresh(SOCKET);
    servers.set(SOCKET, { error: 'server exited unexpectedly' });
    await tick();
    clock += 59_999;
    await tick();
    expect(info.mock.calls).toEqual([
      ['palmux: tmux-clients poll default failed: server exited unexpectedly'],
    ]);
    clock += 1;
    await tick();
    expect(info).toHaveBeenCalledTimes(2);
    expect(onGone).not.toHaveBeenCalled();
    expect(tmux.ttysShowing(ref('%2'))).toEqual(['pts/7', 'pts/9']);
  });
});

describe('the failure log', () => {
  it.each([
    [`error creating ${SOCKET} (Permission denied)`, 'error creating default (Permission denied)'],
    [
      '/home/me/lib/libutf8proc.so.3: no version information',
      'libutf8proc.so.3: no version information',
    ],
    ['server/client mismatch 7/8', 'server/client mismatch 7/8'],
  ])('says "%s" without the paths', async (error, said) => {
    servers.set(SOCKET, { error });
    await create().refresh(SOCKET);
    expect(info.mock.calls).toEqual([[`palmux: tmux-clients poll default failed: ${said}`]]);
  });

  it('drops the whole path of a socket under a folder with spaces', async () => {
    const socket = '/home/me/my tmux/work';
    servers.set(socket, { error: `error creating ${socket} (Permission denied)` });
    await create().refresh(socket);
    expect(info.mock.calls).toEqual([
      ['palmux: tmux-clients poll work failed: error creating work (Permission denied)'],
    ]);
  });
});

describe('a question for one request', () => {
  it('lists the panes a tty shows on an untracked server, and holds nothing of it', async () => {
    tracked = [];
    const tmux = create();
    const panes = await tmux.panesNow(SOCKET, 'pts/7');
    expect(panes.map((p) => [p.pane, p.current])).toEqual([
      ['%0', false],
      ['%1', false],
      ['%2', true],
    ]);
    expect(await tmux.panesNow(SOCKET, 'pts/8')).toEqual([]);
    expect(tmux.panesOn('pts/7')).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
    expect(ticks).toBeNull();
    expect(calls.every(({ args }) => args[0] === '-S' && args[1] === SOCKET)).toBe(true);
  });

  it('lists nothing from a server that does not answer', async () => {
    servers.set(SOCKET, { error: `no server running on ${SOCKET}` });
    expect(await create().panesNow(SOCKET, 'pts/7')).toEqual([]);
    expect(onGone).not.toHaveBeenCalled();
  });

  it('runs a command on the named server only', async () => {
    const run = vi.fn(() => Promise.resolve({ stdout: 'x' }));
    const tmux = create(run);
    expect(await tmux.command(OTHER, ['load-buffer', '-'], 'text')).toEqual({ stdout: 'x' });
    expect(run).toHaveBeenCalledWith('/opt/tmux', ['-S', OTHER, 'load-buffer', '-'], 'text');
  });
});

describe('the server a tmux client was started for', () => {
  const uid = process.getuid!();
  it.each([
    [['tmux'], `/tmp/tmux-${uid}/default`],
    [['tmux', 'attach', '-t', 'work'], `/tmp/tmux-${uid}/default`],
    [['/opt/tmux', '-L', 'side', 'attach'], `/tmp/tmux-${uid}/side`],
    [['tmux', '-2Lside', 'new'], `/tmp/tmux-${uid}/side`],
    [['tmux', '-f', '-Lx', '-u', '-S', '/run/t.sock', 'new'], '/run/t.sock'],
    [['tmux', '-S/run/t.sock', '-L', 'side'], '/run/t.sock'],
    // From its command on, an option is that command's own.
    [['tmux', 'attach', '-S', '/run/t.sock'], `/tmp/tmux-${uid}/default`],
    [['tmux', '--', 'attach', '-L', 'side'], `/tmp/tmux-${uid}/default`],
  ])('reads %j', (argv, socket) => {
    expect(tmuxSocketOf(argv, {})).toBe(socket);
  });

  it("follows TMUX_TMPDIR, except for a socket's own path", () => {
    const env = { TMUX_TMPDIR: '/run/user/7' };
    expect(tmuxSocketOf(['tmux'], env)).toBe(`/run/user/7/tmux-${uid}/default`);
    expect(tmuxSocketOf(['tmux', '-S', '/run/t.sock'], env)).toBe('/run/t.sock');
  });
});

describe('the poll', () => {
  it('stops when the last entry goes, and starts again on the next event', async () => {
    const tmux = create();
    await tmux.refresh(SOCKET);
    tracked = [];
    calls = [];
    await tick();
    expect(calls).toEqual([]);
    expect(ticks).toBeNull();
    expect(tmux.panesOn('pts/7')).toEqual([]);
    tracked = [ref('%2')];
    await tmux.refresh(SOCKET);
    expect(ticks).not.toBeNull();
  });

  it('keeps running for an event whose entry waits for its first answer', async () => {
    const releases: (() => void)[] = [];
    const held = new Promise<void>((resolve) => {
      releases.push(resolve);
    });
    tracked = [];
    const tmux = create((bin, args) => held.then(() => answer(bin, args)));
    const first = tmux.refresh(SOCKET);
    await tick();
    expect(ticks).not.toBeNull();
    releases[0]!();
    await first;
    expect(tmux.pane(ref('%2'))?.pid).toBe(102);
  });

  it('never runs two listings of one socket at once', async () => {
    const releases: (() => void)[] = [];
    const tmux = create(async (bin, args) => {
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      return answer(bin, args);
    });
    const done: string[] = [];
    const first = tmux.refresh(SOCKET).then(() => done.push('first'));
    await tick();
    // An event during a listing waits for one that started after it.
    const second = tmux.refresh(SOCKET).then(() => done.push('second'));
    const third = tmux.refresh(SOCKET).then(() => done.push('third'));
    expect(releases).toHaveLength(2);
    for (const release of releases.splice(0)) release();
    await first;
    await new Promise(setImmediate);
    expect(done).toEqual(['first']);
    expect(releases).toHaveLength(2);
    for (const release of releases.splice(0)) release();
    await Promise.all([second, third]);
    expect(done).toEqual(['first', 'second', 'third']);
    expect(calls).toHaveLength(4);
  });
});

describe('running tmux', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const script = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'pmx-tmux-'));
    dirs.push(dir);
    const path = join(dir, 'tmux');
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };
  /** The real runner over a stand-in for the binary. */
  const against = async (bin: string) => {
    const tmux = createTmuxClients({ ...base, bin: () => bin });
    await tmux.refresh(SOCKET);
    return tmux;
  };

  it('reads what tmux prints', async () => {
    const tmux = await against(
      script(`case "$3" in
list-clients) echo '/dev/pts/7 $0';;
list-panes) echo '$0 my work @1 1 %2 1 102';;
esac`),
    );
    expect(tmux.panesOn('pts/7').map((p) => p.pane)).toEqual(['%2']);
  });

  it('gives a command its text on stdin', async () => {
    const bin = script('echo "$@"; cat');
    const tmux = createTmuxClients({ ...base, bin: () => bin });
    expect(await tmux.command(SOCKET, ['load-buffer', '-'], 'one\ntwo')).toEqual({
      stdout: `-S ${SOCKET} load-buffer -\none\ntwo`,
    });
    // A tmux that ends without reading it is an answer too.
    const deaf = createTmuxClients({ ...base, bin: () => script('echo no >&2; exit 1') });
    expect(await deaf.command(SOCKET, ['load-buffer', '-'], 'x'.repeat(1 << 20))).toEqual({
      stdout: '',
      error: 'no',
    });
  });

  it('reads the refusal of a server that is gone', async () => {
    await against(script(`echo 'no server running on ${SOCKET}' >&2; exit 1`));
    expect(onGone.mock.calls).toEqual([[[ref('%2')]]]);
  });

  it('reports a silent failure and a missing binary without evicting', async () => {
    await against(script('exit 3'));
    expect(info).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^palmux: tmux-clients poll default failed: Command failed: tmux -S default /,
      ),
    );
    await against('/nonexistent/tmux');
    expect(info).toHaveBeenLastCalledWith(
      'palmux: tmux-clients poll default failed: spawn tmux ENOENT',
    );
    expect(onGone).not.toHaveBeenCalled();
  });
});
