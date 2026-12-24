import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAgentSessions,
  openTranscript,
  paneOfKey,
  placeKey,
  procStat,
  unhookedSessions,
  type AgentSession,
  type Place,
} from './agent-sessions';
import { createTmuxClients, type TmuxPane } from './tmux-clients';

const SOCKET = '/tmp/tmux-1000/default';
const TMUX: Place = { tmux: { socket: SOCKET, sessionId: '$1', pane: '%2' } };
const DIRECT: Place = { tab: '3' };
/** The shell of the pane and of the direct terminal: every Claude below it is a descendant. */
const SHELL = 50;

const dirs: string[] = [];
const fresh = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pmx-agent-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

let proc: string;
let panes: TmuxPane[];
let ticks: { ms: number; run: () => void } | null;
let clock: number;
const refresh = vi.fn<(socket: string) => Promise<void>>();
const onState = vi.fn<(session: AgentSession, event: string) => void>();
const onRemoved = vi.fn<(session: AgentSession) => void>();

/** A process in the fake /proc. A shell sits between a Claude and the terminal's own. */
const run = (
  pid: number,
  {
    ppid = SHELL,
    start = pid * 10,
    comm = 'claude',
    state = 'S',
    group = pid,
    foreground = -1,
    cwd = '',
    argv = [] as string[],
    env = {} as Record<string, string>,
  } = {},
): void => {
  const dir = join(proc, String(pid));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  // pid (comm) state ppid pgrp session tty_nr tpgid …, the start time being field 22.
  const rest = Array.from({ length: 13 }, () => 0).join(' ');
  writeFileSync(
    join(dir, 'stat'),
    `${pid} (${comm}) ${state} ${ppid} ${group} 0 0 ${foreground} ${rest} ${start} 0 0\n`,
  );
  writeFileSync(join(dir, 'comm'), `${comm}\n`);
  writeFileSync(join(dir, 'cmdline'), argv.map((arg) => `${arg}\0`).join(''));
  const vars = Object.entries(env).map(([name, value]) => `${name}=${value}\0`);
  writeFileSync(join(dir, 'environ'), vars.join(''));
  if (cwd !== '') symlinkSync(cwd, join(dir, 'cwd'));
};
const exit = (pid: number): void => rmSync(join(proc, String(pid)), { recursive: true });

const create = () =>
  createAgentSessions({
    tmux: {
      refresh,
      pane: ({ socket, pane }) => panes.find((p) => p.socket === socket && p.pane === pane),
      panesOn: (tty) => (tty === 'pts/7' ? panes : []),
    },
    shellPid: (place) => ('tab' in place && place.tab === '3' ? SHELL : undefined),
    onState,
    onRemoved,
    procRoot: proc,
    every: (ms, tick) => {
      ticks = { ms, run: tick };
      return () => {
        ticks = null;
      };
    },
    now: () => clock,
  });
let sessions: ReturnType<typeof create>;

interface Sent {
  place?: Place;
  pid?: number | null;
  start?: number | null;
  id?: string;
  [field: string]: unknown;
}
const send = (event: string, sent: Sent = {}): Promise<boolean> => {
  const {
    place = TMUX,
    pid = 100,
    start = pid === null ? null : pid * 10,
    id = 'A',
    ...rest
  } = sent;
  return sessions.handle({
    place,
    claudePid: pid,
    claudeStart: start,
    payload: {
      hook_event_name: event,
      session_id: id,
      transcript_path: `/projects/${id}.jsonl`,
      cwd: '/repo',
      ...rest,
    },
  });
};
/** The one session the terminal on pts/7 displays. */
const shown = (): AgentSession | undefined => sessions.ofTerminal('9', 'pts/7')[0];

beforeEach(() => {
  proc = fresh();
  panes = [
    { socket: SOCKET, pane: '%2', sessionId: '$1', sessionName: 'work', pid: SHELL, current: true },
  ];
  ticks = null;
  clock = 1000;
  vi.clearAllMocks();
  refresh.mockResolvedValue();
  run(SHELL, { ppid: 1, comm: 'my (odd) sh' });
  run(100);
  sessions = create();
});

describe('placeKey', () => {
  it('names the tmux server and pane, the tab, or the tty', () => {
    expect(placeKey(TMUX)).toBe(`tmux:${SOCKET}:%2`);
    expect(placeKey({ tab: '3', gen: '0011aabb' })).toBe('tab:3');
    expect(placeKey({ tty: 'pts/4' })).toBe('tty:pts/4');
  });

  it('gives the pane back', () => {
    const odd = { socket: '/tmp/a:%1/s', pane: '%22' };
    expect(paneOfKey(placeKey({ tmux: { ...odd, sessionId: '$1' } }))).toEqual(odd);
    expect(paneOfKey('tab:3')).toBeNull();
    expect(paneOfKey('tty:pts/4')).toBeNull();
  });
});

describe('the sessions', () => {
  it('creates an entry from any event, with no SessionStart before it', async () => {
    expect(await send('Stop')).toBe(true);
    expect(shown()).toEqual({
      reg: expect.stringMatching(/^[0-9a-f]{16}$/),
      key: placeKey(TMUX),
      place: TMUX,
      sessionId: 'A',
      claudePid: 100,
      claudeStart: 1000,
      transcriptPath: '/projects/A.jsonl',
      cwd: '/repo',
      firstPrompt: null,
      attn: { state: 'done', since: 1000 },
      lastEventAt: 1000,
    });
  });

  it.each(['SessionStart', 'UserPromptSubmit'])(
    'moves to another conversation of the same process on %s, and ignores the last one',
    async (event) => {
      await send('UserPromptSubmit', { prompt: 'first' });
      const { reg } = shown()!;
      clock = 2000;
      expect(await send(event, { id: 'B', prompt: 'second' })).toBe(true);
      expect(shown()).toMatchObject({
        reg,
        sessionId: 'B',
        transcriptPath: '/projects/B.jsonl',
        firstPrompt: event === 'UserPromptSubmit' ? 'second' : null,
        lastEventAt: 2000,
      });
      const before = structuredClone(shown());
      expect(await send('Stop', { id: 'A' })).toBe(false);
      expect(shown()).toEqual(before);
    },
  );

  it('replaces the entry for a new Claude in the pane, and ignores the old one after that', async () => {
    await send('PermissionRequest', { tool_name: 'Bash' });
    const old = shown()!;
    exit(100);
    run(60, { comm: 'zsh' });
    run(200, { ppid: 60 });
    expect(await send('SessionStart', { pid: 200, id: 'B' })).toBe(true);
    const next = shown()!;
    expect(next).toMatchObject({ sessionId: 'B', claudePid: 200, attn: { state: 'none' } });
    expect(next.reg).not.toBe(old.reg);
    expect(onRemoved.mock.calls).toEqual([[old]]);
    expect(await send('Stop', { pid: 100, id: 'A' })).toBe(false);
    expect(shown()).toBe(next);
    expect(next.attn.state).toBe('none');
  });

  it('ignores the older of two live Claudes in the pane while the newer one lives', async () => {
    await send('SessionStart');
    // Claude 200 runs under Claude 100, as one its Bash tool starts does.
    run(200, { ppid: 100 });
    expect(await send('UserPromptSubmit', { pid: 200, id: 'B' })).toBe(true);
    const newer = shown()!;
    vi.clearAllMocks();
    expect(await send('Stop')).toBe(false);
    expect(await send('SessionStart')).toBe(false);
    expect(shown()).toBe(newer);
    expect(newer.attn.state).toBe('working');
    expect(onRemoved).not.toHaveBeenCalled();
    // It was killed, with no SessionEnd: the pane is the older one's again from its next event on.
    exit(200);
    expect(await send('Stop')).toBe(true);
    expect(shown()).toMatchObject({ claudePid: 100, sessionId: 'A', attn: { state: 'done' } });
    expect(onRemoved.mock.calls).toEqual([[newer]]);
  });

  it.each([
    ['is gone', () => exit(100)],
    ['is another process now', () => run(100, { start: 7 })],
    ['has exited and waits for its parent', () => run(100, { state: 'Z' })],
  ])('takes nothing from a late event of its own Claude, whose pid %s', async (_name, end) => {
    await send('UserPromptSubmit');
    const held = shown()!;
    vi.clearAllMocks();
    end();
    expect(await send('Stop')).toBe(false);
    expect(await send('SessionStart', { id: 'B' })).toBe(false);
    expect(held).toMatchObject({ sessionId: 'A', attn: { state: 'working' } });
    expect(onState).not.toHaveBeenCalled();
    expect(shown()).toBeUndefined();
    expect(onRemoved.mock.calls).toEqual([[held]]);
  });

  it.each([100, null])('holds no entry for a pane tmux does not list (pid %s)', async (pid) => {
    const other: Place = { tmux: { socket: '/tmp/other', sessionId: '$1', pane: '%2' } };
    expect(await send('Stop', { place: other, pid })).toBe(false);
    panes = [];
    expect(await send('Stop', { pid })).toBe(false);
    expect(sessions.panes()).toEqual([]);
    expect(onState).not.toHaveBeenCalled();
  });

  it.each([100, null])(
    'does not bring back a session its tmux server took along (pid %s)',
    async (pid) => {
      let gone = false;
      const tmux = createTmuxClients({
        tracked: () => sessions.panes(),
        onGone: (refs) => sessions.evictPanes(refs),
        onChange: () => {},
        bin: () => 'tmux',
        run: (_bin, args) =>
          Promise.resolve(
            gone
              ? { stdout: '', error: `no server running on ${SOCKET}` }
              : { stdout: args[2] === 'list-panes' ? `$1 work @1 1 %2 1 ${SHELL}\n` : '' },
          ),
        every: () => () => {},
      });
      sessions = createAgentSessions({
        tmux,
        shellPid: () => undefined,
        onState,
        onRemoved,
        procRoot: proc,
        every: () => () => {},
      });
      expect(await send('UserPromptSubmit', { pid })).toBe(true);
      gone = true;
      expect(await send('Stop', { pid })).toBe(false);
      expect(sessions.panes()).toEqual([]);
      expect(onRemoved).toHaveBeenCalledTimes(1);
      expect(onState.mock.calls.map(([, event]) => event)).toEqual(['UserPromptSubmit']);
    },
  );

  it('ignores another live process that is not under the pane', async () => {
    await send('Stop');
    run(300, { ppid: 1 });
    expect(await send('SessionStart', { pid: 300, id: 'B' })).toBe(false);
    expect(shown()?.sessionId).toBe('A');
  });

  it("reads the pane's process after asking tmux", async () => {
    await send('Stop');
    run(70, { ppid: 1, comm: 'zsh' });
    run(400, { ppid: 70 });
    // The pane was respawned since the last poll.
    refresh.mockImplementationOnce(() => {
      panes = [{ ...panes[0]!, pid: 70 }];
      return Promise.resolve();
    });
    expect(await send('SessionStart', { pid: 400, id: 'B' })).toBe(true);
    expect(refresh).toHaveBeenCalledWith(SOCKET);
    expect(shown()?.claudePid).toBe(400);
  });

  it('holds no entry for a process that is gone', async () => {
    exit(100);
    expect(await send('Stop')).toBe(false);
    run(100, { start: 7 });
    expect(await send('Stop')).toBe(false);
    expect(shown()).toBeUndefined();
    expect(ticks).toBeNull();
  });

  it('keeps an entry whose hook could not find its Claude, and tells it from one that could', async () => {
    expect(await send('Stop', { pid: null })).toBe(true);
    const { reg } = shown()!;
    expect(await send('UserPromptSubmit', { pid: null, id: 'B' })).toBe(true);
    ticks!.run();
    expect(shown()).toMatchObject({ reg, sessionId: 'B' });
    expect(await send('Stop', { id: 'C' })).toBe(true);
    expect(shown()).toMatchObject({ sessionId: 'C', claudePid: 100 });
    expect(await send('SessionStart', { pid: null, id: 'D' })).toBe(false);
    expect(shown()?.sessionId).toBe('C');
  });

  it('ends on the SessionEnd of its own conversation only', async () => {
    expect(await send('SessionEnd')).toBe(false);
    expect(shown()).toBeUndefined();
    await send('SessionStart');
    await send('SessionStart', { id: 'B' });
    expect(await send('SessionEnd', { id: 'A' })).toBe(false);
    // The Claude before this one had resumed the same conversation.
    expect(await send('SessionEnd', { pid: 90, id: 'B' })).toBe(false);
    const held = shown()!;
    expect(held.sessionId).toBe('B');
    expect(await send('SessionEnd', { id: 'B' })).toBe(true);
    expect(shown()).toBeUndefined();
    expect(onRemoved.mock.calls).toEqual([[held]]);
  });

  it.each([
    { hook_event_name: 'PreToolUse' },
    { hook_event_name: 'toString' },
    { session_id: '' },
    { session_id: 7 },
  ])('ignores a payload it does not know: %o', async (fields) => {
    expect(await send('Stop', fields)).toBe(false);
    expect(shown()).toBeUndefined();
  });
});

describe('the state', () => {
  it('follows the events', async () => {
    const attn = () => shown()!.attn;
    await send('SessionStart');
    expect(attn()).toEqual({ state: 'none', since: 1000 });
    expect(onState).not.toHaveBeenCalled();
    await send('UserPromptSubmit', { prompt: 'go' });
    expect(attn().state).toBe('working');
    await send('PermissionRequest', { tool_name: 'Bash' });
    expect(attn()).toMatchObject({ state: 'waiting', message: 'Permission: Bash' });
    await send('Stop');
    expect(attn()).toEqual({ state: 'done', since: 1000 });
    await send('Notification', { notification_type: 'auth_success', message: 'Signed in' });
    expect(attn().state).toBe('done');
    await send('Notification', { notification_type: 'idle_prompt', message: 'Waiting for you' });
    expect(attn()).toMatchObject({ state: 'waiting', message: 'Waiting for you' });
    await send('SessionStart', { source: 'clear', id: 'B' });
    expect(attn().state).toBe('none');
    expect(onState).toHaveBeenCalledTimes(5);
    expect(onState).toHaveBeenLastCalledWith(shown(), 'SessionStart');
  });

  it('changes nothing on a repeat, but asks again for the next permission', async () => {
    await send('PermissionRequest', { tool_name: 'Bash' });
    const first = shown()!.attn;
    clock = 7000;
    await send('Notification', {
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Bash',
    });
    expect(shown()!.attn).toBe(first);
    expect(onState).toHaveBeenCalledTimes(1);
    // Answering a prompt fires no hook, so the next one arrives while still `waiting`.
    await send('PermissionRequest', { tool_name: 'Bash' });
    expect(shown()!.attn).toEqual({
      state: 'waiting',
      message: 'Permission: Bash',
      since: 7000,
    });
    expect(onState).toHaveBeenCalledTimes(2);
  });

  it('keeps the first prompt of a conversation', async () => {
    await send('UserPromptSubmit', { prompt: 'first' });
    await send('UserPromptSubmit', { prompt: 'second' });
    expect(shown()?.firstPrompt).toBe('first');
  });
});

describe('a chat send or key', () => {
  it('sets the session to working at once, before any hook says so', async () => {
    await send('PermissionRequest', { tool_name: 'Bash' });
    const session = shown()!;
    vi.clearAllMocks();
    clock = 5000;
    sessions.setWorking(session);
    expect(session.attn).toEqual({ state: 'working', since: 5000 });
    expect(onState.mock.calls).toEqual([[session, 'chat']]);
    clock = 6000;
    sessions.setWorking(session);
    expect(session.attn.since).toBe(5000);
    expect(onState).toHaveBeenCalledTimes(1);
  });

  it('says nothing for a session that is gone', async () => {
    await send('Stop');
    const session = shown()!;
    exit(100);
    ticks!.run();
    vi.clearAllMocks();
    sessions.setWorking(session);
    expect(onState).not.toHaveBeenCalled();
  });
});

describe('a process', () => {
  it('is read with its group and the group its terminal reads from', () => {
    run(60, { comm: 'my (odd) sh', ppid: 7, group: 61, foreground: 62, start: 63 });
    expect(procStat(60, proc)).toEqual({ ppid: 7, group: 61, foreground: 62, start: 63 });
    expect(procStat(61, proc)).toBeNull();
  });
});

describe('a Claude no hook has reported', () => {
  let projects: string;
  const panesNow = vi.fn<(socket: string, tty: string) => Promise<TmuxPane[]>>();
  /** The panes the poll holds of the tmux session the terminal shows. */
  let polled: TmuxPane[];

  /** A transcript of a folder; the later one of two is the newer. */
  const transcript = (folder: string, id: string, at = 1000): string => {
    mkdirSync(join(projects, folder), { recursive: true });
    const path = join(projects, folder, `${id}.jsonl`);
    writeFileSync(path, '{}\n');
    utimesSync(path, at, at);
    return path;
  };
  const find = (...registered: Place[]) =>
    unhookedSessions(
      '3',
      { pid: SHELL, tty: 'pts/7' },
      {
        tmux: { panesOn: (tty) => (tty === 'pts/7' ? polled : []), panesNow },
        registered: registered.map(placeKey),
        projectsDir: projects,
        procRoot: proc,
      },
    );
  /** The terminal's shell runs a tmux client; pane %2 holds shell 70, and pane %4 shell 80. */
  const inTmux = (argv = ['tmux', '-S', SOCKET, 'attach']): void => {
    run(SHELL, { ppid: 1, comm: 'zsh', foreground: 90 });
    run(90, { comm: 'tmux: client', argv });
    run(70, { ppid: 1, comm: 'zsh' });
    run(80, { ppid: 1, comm: 'zsh' });
    const pane = { socket: SOCKET, sessionId: '$1', sessionName: 'work' };
    panesNow.mockResolvedValue([
      { ...pane, pane: '%2', pid: 70, current: false },
      { ...pane, pane: '%4', pid: 80, current: true },
    ]);
  };

  beforeEach(() => {
    projects = fresh();
    polled = [];
    exit(100);
    panesNow.mockResolvedValue([]);
  });

  it("is the terminal's foreground program, with the newest transcript of its folder", async () => {
    run(SHELL, { ppid: 1, comm: 'zsh', foreground: 200 });
    run(200, { cwd: '/work/my_app.v2' });
    transcript('-work-my-app-v2', 'old', 1000);
    const path = transcript('-work-my-app-v2', 'new', 2000);
    transcript('-work-my-app-v2', 'older', 500);
    mkdirSync(join(projects, '-work-my-app-v2', 'dir.jsonl'));
    writeFileSync(join(projects, '-work-my-app-v2', 'notes.txt'), '');
    const [session, ...rest] = await find();
    expect(rest).toEqual([]);
    expect(session).toEqual({
      reg: expect.stringMatching(/^[0-9a-f]{16}$/),
      key: 'tab:3',
      place: { tab: '3' },
      sessionId: 'new',
      claudePid: 200,
      claudeStart: 2000,
      transcriptPath: path,
      cwd: '/work/my_app.v2',
      firstPrompt: null,
      attn: { state: 'none', since: 0 },
      lastEventAt: 0,
      readOnly: true,
      active: true,
    });
    // The handle holds from one request to the next, and is another Claude's after this one.
    expect((await find())[0]!.reg).toBe(session!.reg);
    run(200, { cwd: '/work/my_app.v2', start: 9999 });
    expect((await find())[0]!.reg).not.toBe(session!.reg);
    expect(panesNow).not.toHaveBeenCalled();
  });

  it('is under a pane of the tmux session the terminal shows', async () => {
    inTmux();
    run(201, { ppid: 70, cwd: '/a' });
    run(202, { ppid: 80, cwd: '/b' });
    // In a pane of no session shown here.
    run(203, { ppid: 1, cwd: '/c' });
    for (const id of ['a', 'b', 'c']) transcript(`-${id}`, id);
    const found = await find();
    expect(found.map((s) => [s.sessionId, s.key, s.active])).toEqual([
      ['a', `tmux:${SOCKET}:%2`, false],
      ['b', `tmux:${SOCKET}:%4`, true],
    ]);
    expect(panesNow.mock.calls).toEqual([[SOCKET, 'pts/7']]);
  });

  it('is found through a tmux client a wrapper started', async () => {
    inTmux();
    run(90, { comm: 'bash' });
    run(91, { ppid: 90, group: 90, comm: 'tmux: client', argv: ['tmux', '-S', '/run/w', 'a'] });
    // Another terminal's client.
    run(92, { comm: 'tmux: client', argv: ['tmux', '-S', '/run/x', 'a'] });
    run(201, { ppid: 70, cwd: '/a' });
    transcript('-a', 'a');
    expect(await find()).toHaveLength(1);
    expect(panesNow.mock.calls).toEqual([['/run/w', 'pts/7']]);
  });

  it('is found on the server of that client, wherever palmux itself would look for one', async () => {
    vi.stubEnv('TMUX_TMPDIR', '/run/palmux');
    inTmux();
    run(201, { ppid: 70, cwd: '/a' });
    transcript('-a', 'a');
    const askedBy = async (argv: string[], env: Record<string, string>): Promise<string[]> => {
      run(90, { comm: 'tmux: client', argv, env });
      panesNow.mockClear();
      expect(await find()).toHaveLength(1);
      return panesNow.mock.calls.map(([socket]) => socket);
    };
    const uid = process.getuid!();
    const own = { PATH: '/bin', TMUX_TMPDIR: '/run/a=b' };
    expect(await askedBy(['tmux'], own)).toEqual([`/run/a=b/tmux-${uid}/default`]);
    expect(await askedBy(['tmux', '-L', 'x'], own)).toEqual([`/run/a=b/tmux-${uid}/x`]);
    expect(await askedBy(['tmux', '-S', '/run/w'], own)).toEqual(['/run/w']);
    expect(await askedBy(['tmux'], { PATH: '/bin' })).toEqual([`/tmp/tmux-${uid}/default`]);
  });

  it('asks tmux nothing when the poll holds the session', async () => {
    inTmux();
    polled = await panesNow(SOCKET, 'pts/7');
    panesNow.mockClear();
    run(201, { ppid: 70, cwd: '/a' });
    transcript('-a', 'a');
    expect(await find()).toHaveLength(1);
    expect(panesNow).not.toHaveBeenCalled();
  });

  it('is not one whose place the hooks have registered', async () => {
    inTmux();
    run(201, { ppid: 70, cwd: '/a' });
    run(202, { ppid: 80, cwd: '/b' });
    transcript('-a', 'a');
    transcript('-b', 'b');
    const place = { tmux: { socket: SOCKET, sessionId: '$1', pane: '%2' } };
    expect((await find(place)).map((s) => s.sessionId)).toEqual(['b']);
    run(SHELL, { ppid: 1, comm: 'zsh', foreground: 200 });
    run(200, { cwd: '/c' });
    transcript('-c', 'c');
    expect(await find({ tab: '3' })).toEqual([]);
    expect(await find({ tty: 'pts/7' })).toEqual([]);
    expect(await find({ tab: '4' })).toHaveLength(1);
  });

  it('is not offered when another Claude, anywhere, works in the same folder', async () => {
    inTmux();
    run(201, { ppid: 70, cwd: '/a' });
    run(202, { ppid: 80, cwd: '/b' });
    run(203, { ppid: 1, cwd: '/a' });
    transcript('-a', 'a');
    transcript('-b', 'b');
    expect((await find()).map((s) => s.sessionId)).toEqual(['b']);
  });

  it('is nothing without a transcript, a foreground program or a Claude in it', async () => {
    run(SHELL, { ppid: 1, comm: 'zsh', foreground: 200 });
    run(200, { cwd: '/a' });
    expect(await find()).toEqual([]);
    transcript('-a', 'a');
    expect(await find()).toHaveLength(1);
    // Suspended: the shell reads the terminal again.
    run(SHELL, { ppid: 1, comm: 'zsh', foreground: SHELL });
    expect(await find()).toEqual([]);
    run(SHELL, { ppid: 1, comm: 'zsh', foreground: 210 });
    run(210, { comm: 'vim' });
    expect(await find()).toEqual([]);
    expect(panesNow).not.toHaveBeenCalled();
  });
});

describe('where a session shows', () => {
  it('is the terminal of its tab, its tty, or the tmux session its pane is in', async () => {
    run(101);
    run(102);
    await send('Stop');
    await send('Stop', { place: DIRECT, pid: 101, id: 'B' });
    await send('Stop', { place: { tty: 'pts/8' }, pid: 102, id: 'C' });
    const ids = (tab: string, tty?: string) =>
      sessions.ofTerminal(tab, tty).map((s) => s.sessionId);
    expect(ids('3', 'pts/7')).toEqual(['B', 'A']);
    expect(ids('4', 'pts/8')).toEqual(['C']);
    expect(ids('3')).toEqual(['B']);
    // The terminal shows another tmux session now.
    panes = [];
    expect(ids('9', 'pts/7')).toEqual([]);
    expect(sessions.panes()).toMatchObject([{ socket: SOCKET, pane: '%2' }]);
  });
});

describe('eviction', () => {
  it('drops the entries of a removed terminal', async () => {
    run(101);
    await send('Stop', { place: DIRECT });
    await send('Stop', { place: { tty: 'pts/4' }, pid: 101, id: 'B' });
    sessions.forgetTerminal('3', 'pts/4');
    expect(sessions.ofTerminal('3', 'pts/4')).toEqual([]);
    expect(onRemoved).toHaveBeenCalledTimes(2);
    expect(ticks).toBeNull();
  });

  it('drops the entries of panes tmux no longer lists', async () => {
    await send('Stop');
    sessions.evictPanes([{ socket: '/tmp/other', pane: '%2' }]);
    expect(shown()).toBeDefined();
    sessions.evictPanes([{ socket: SOCKET, pane: '%2' }]);
    expect(shown()).toBeUndefined();
    expect(sessions.panes()).toEqual([]);
  });

  it('drops an entry within one 2 s tick of its Claude exiting, its shell alive', async () => {
    run(101);
    await send('Stop', { place: DIRECT });
    await send('Stop', { pid: 101, id: 'B' });
    expect(ticks?.ms).toBe(2000);
    ticks!.run();
    expect(onRemoved).not.toHaveBeenCalled();
    exit(100);
    ticks!.run();
    expect(sessions.ofTerminal('3', 'pts/7').map((s) => s.sessionId)).toEqual(['B']);
    expect(ticks).not.toBeNull();
    exit(101);
    ticks!.run();
    expect(ticks).toBeNull();
  });

  it.each([
    ['another process now', { start: 9999 }],
    ['a zombie', { state: 'Z' }],
  ])('drops an entry whose pid is %s', async (_name, now) => {
    await send('Stop', { place: DIRECT });
    run(100, now);
    ticks!.run();
    expect(sessions.ofTerminal('3')).toEqual([]);
  });
});

describe('the transcript', () => {
  it('is opened again on every read, so one Claude has not written yet appears', async () => {
    const projects = fresh();
    const path = join(projects, 'A.jsonl');
    await send('SessionStart', { transcript_path: path });
    const { transcriptPath } = shown()!;
    expect(await openTranscript(transcriptPath!, projects)).toBeNull();
    appendFileSync(path, '{}\n');
    const opened = await openTranscript(transcriptPath!, projects);
    expect(opened?.size).toBe(3);
    await opened?.handle.close();
  });

  it('is only a regular .jsonl file that is really under the projects folder', async () => {
    const root = fresh();
    const projects = join(root, 'projects');
    mkdirSync(join(projects, 'dir.jsonl'), { recursive: true });
    writeFileSync(join(root, 'outside.jsonl'), '{}\n');
    writeFileSync(join(projects, 'notes.txt'), '{}\n');
    mkdirSync(join(root, 'projects-2'));
    writeFileSync(join(root, 'projects-2', 'x.jsonl'), '{}\n');
    symlinkSync(join(root, 'outside.jsonl'), join(projects, 'link.jsonl'));
    execFileSync('mkfifo', [join(projects, 'fifo.jsonl')]);
    const refused = [
      join(projects, 'dir.jsonl'),
      join(projects, 'notes.txt'),
      join(projects, 'link.jsonl'),
      join(projects, 'fifo.jsonl'),
      join(root, 'projects-2', 'x.jsonl'),
      'relative.jsonl',
    ];
    expect(await Promise.all(refused.map((path) => openTranscript(path, projects)))).toEqual(
      refused.map(() => null),
    );
    // The projects folder itself may be a link.
    symlinkSync(projects, join(root, 'linked'));
    writeFileSync(join(projects, 'ok.jsonl'), '{}\n');
    const opened = await openTranscript(join(root, 'linked', 'ok.jsonl'), join(root, 'linked'));
    expect(opened).not.toBeNull();
    await opened?.handle.close();
  });
});
