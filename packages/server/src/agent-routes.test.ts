import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSessionInfo, ChatRecord, TranscriptPage } from '@palmux/shared';
import { registerAgentRoutes } from './agent-routes';
import {
  createAgentSessions,
  type AgentSessions,
  type AgentTerminal,
  type Place,
} from './agent-sessions';
import { createTmuxClients, type TmuxAnswer } from './tmux-clients';

const SOCKET = '/tmp/tmux-1000/work';
const HOST = 'palmux.test:44040';
const PAGE = 2 * 1024 * 1024;

/** A pane of tmux session $1, which the terminal on pts/7 shows. */
interface Pane {
  shell: number;
  current?: boolean;
  /** Its window is linked into session $0 as well, where it is the current one or not. */
  linked?: { current: boolean };
  inMode?: boolean;
  inputOff?: boolean;
  synchronized?: boolean;
}

let root: string;
let proc: string;
let projects: string;
let terminals: Map<string, AgentTerminal>;
/** Which terminal has each id now. */
let nonces: Map<string, string>;
let panes: Map<string, Pane>;
/** Every tmux command but the listings, as argv and stdin. */
let calls: { args: string[]; input?: string }[];
/** Runs before a tmux command is answered, where something else can change. */
let onCommand: (args: string[]) => void | Promise<void>;
let failing: Set<string>;
let agentSessions: AgentSessions;
let app: FastifyInstance;
const states: string[] = [];
const written: string[] = [];

/** A process in the fake /proc: its parent, its group and what its terminal reads. */
const run = (pid: number, { ppid = 1, foreground = pid, comm = 'claude', cwd = '' } = {}): void => {
  const dir = join(proc, String(pid));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  const rest = Array.from({ length: 13 }, () => 0).join(' ');
  writeFileSync(
    join(dir, 'stat'),
    `${pid} (${comm}) S ${ppid} ${pid} 0 0 ${foreground} ${rest} ${pid * 10} 0 0\n`,
  );
  writeFileSync(join(dir, 'comm'), `${comm}\n`);
  if (cwd !== '') symlinkSync(cwd, join(dir, 'cwd'));
};
const exit = (pid: number): void => rmSync(join(proc, String(pid)), { recursive: true });
/** Shell `shell` with Claude `claude` in its foreground. */
const claudeIn = (shell: number, claude: number): void => {
  run(shell, { comm: 'zsh', foreground: claude });
  run(claude, { ppid: shell, foreground: claude });
};

const tmuxAnswers = async (_bin: string, args: string[], input?: string): Promise<TmuxAnswer> => {
  expect(args.slice(0, 2)).toEqual(['-S', SOCKET]);
  const command = args[2]!;
  if (command === 'list-clients') return { stdout: '/dev/pts/8 $0\n/dev/pts/7 $1\n' };
  if (command === 'list-panes') {
    const flag = (on = false): number => (on ? 1 : 0);
    // A linked window has one pane, which is active in it whichever window its session shows.
    const linked = [...panes].flatMap(([id, { linked: at, shell }]) =>
      at ? [`$0 other @${id.slice(1)} ${flag(at.current)} ${id} 1 ${shell}\n`] : [],
    );
    const rows = [...panes].map(([id, { linked: at, current, shell }]) =>
      at
        ? `$1 my work @${id.slice(1)} ${flag(current)} ${id} 1 ${shell}\n`
        : `$1 my work @1 1 ${id} ${flag(current)} ${shell}\n`,
    );
    return { stdout: [...linked, ...rows].join('') };
  }
  await onCommand(args.slice(2));
  calls.push({ args, ...(input === undefined ? {} : { input }) });
  if (failing.has(command)) return { stdout: '', error: 'no' };
  if (command !== 'display') return { stdout: '' };
  const pane = panes.get(args[args.indexOf('-t') + 1]!);
  // What tmux 3.7b prints, with success, for a pane it does not have.
  if (!pane) return { stdout: '    0\n' };
  const flags = [pane.inMode, pane.inputOff, pane.synchronized].map((on) => (on ? 1 : 0));
  return { stdout: `${pane.shell} /dev/pts/40 ${flags.join(' ')}\n` };
};
const commands = (): string[] => calls.map(({ args }) => args[2]!);

const listen = async (allowedOrigins: string[] = []): Promise<void> => {
  const tmux = createTmuxClients({
    tracked: () => agentSessions.panes(),
    onGone: (gone) => agentSessions.evictPanes(gone),
    onChange: () => {},
    bin: () => '/opt/tmux',
    run: tmuxAnswers,
    every: () => () => {},
  });
  agentSessions = createAgentSessions({
    tmux,
    shellPid: (place) => ('tab' in place ? terminals.get(place.tab)?.pid : undefined),
    onState: (session, event) => states.push(`${session.sessionId} ${session.attn.state} ${event}`),
    onRemoved: () => {},
    procRoot: proc,
    every: () => () => {},
  });
  app = Fastify();
  registerAgentRoutes(app, {
    registry: {
      terminal: (id) => terminals.get(id),
      isCurrent: ({ id, nonce }) => nonces.get(id) === nonce,
    },
    agentSessions,
    tmux,
    allowedOrigins,
    projectsDir: projects,
    procRoot: proc,
  });
  await app.ready();
};

const inPane = (pane: string): Place => ({ tmux: { socket: SOCKET, sessionId: '$1', pane } });
const DIRECT: Place = { tab: '4' };
const hook = async (
  place: Place,
  claude: number,
  id: string,
  event = 'UserPromptSubmit',
  more: object = {},
): Promise<void> => {
  const applied = await agentSessions.handle({
    place,
    claudePid: claude,
    claudeStart: claude * 10,
    payload: {
      hook_event_name: event,
      session_id: id,
      transcript_path: join(projects, 'repo', `${id}.jsonl`),
      cwd: '/repo',
      ...more,
    },
  });
  expect(applied).toBe(true);
};

const list = async (tab = '3'): Promise<AgentSessionInfo[]> => {
  const res = await app.inject(`/agent/sessions?tab=${tab}`);
  expect(res.statusCode).toBe(200);
  return res.json<{ sessions: AgentSessionInfo[] }>().sessions;
};
const post = (
  route: 'send' | 'keys',
  body: object,
  headers: Record<string, string> = {},
): Promise<{ status: number; error?: string }> =>
  app
    .inject({
      method: 'POST',
      url: `/agent/${route}`,
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        'content-type': 'application/json',
        ...headers,
      },
      payload: JSON.stringify(body),
    })
    .then((res) => ({
      status: res.statusCode,
      ...(res.body === '' ? {} : { error: res.json<{ error: string }>().error }),
    }));
/** The body of a request to the session `id` of a terminal, as the list names it. */
const to = async (id: string, tab = '3'): Promise<{ tab: string; reg: string; id: string }> => {
  const { reg } = (await list(tab)).find((s) => s.id === id)!;
  return { tab, reg, id };
};
/** Let everything run that waits for no timer. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
};
/** A whole send: up to the wait before Enter, and past it. */
const send = async (body: object): Promise<{ status: number; error?: string }> => {
  const sent = post('send', { text: 'go on', ...body });
  await settle();
  await vi.advanceTimersByTimeAsync(150);
  return sent;
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pmx-ar-'));
  proc = join(root, 'proc');
  projects = join(root, 'projects');
  mkdirSync(proc);
  mkdirSync(join(projects, 'repo'), { recursive: true });
  states.length = 0;
  written.length = 0;
  calls = [];
  onCommand = () => {};
  failing = new Set();
  const write = (data: string) => void written.push(data);
  // Terminal 3 runs a tmux client with two panes, terminal 4 a shell.
  terminals = new Map([
    ['3', { pid: 30, tty: 'pts/7', write }],
    ['4', { pid: 40, tty: 'pts/8', write }],
  ]);
  nonces = new Map([
    ['3', 'aaaa0003'],
    ['4', 'aaaa0004'],
  ]);
  panes = new Map([
    ['%2', { shell: 50 }],
    ['%4', { shell: 60, current: true }],
  ]);
  run(30, { comm: 'zsh', foreground: 31 });
  run(31, { ppid: 30, comm: 'tmux: client' });
  writeFileSync(join(proc, '31', 'cmdline'), ['tmux', '-S', SOCKET, 'attach', ''].join('\0'));
  claudeIn(50, 100);
  claudeIn(60, 101);
  claudeIn(40, 102);
  await listen();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

describe('GET /agent/sessions', () => {
  it('lists what a terminal shows, with what the chat needs to name and use each', async () => {
    await hook(inPane('%2'), 100, 'aaaaaaaa-1', 'UserPromptSubmit', { prompt: 'x'.repeat(80) });
    await hook(inPane('%4'), 101, 'bbbbbbbb-2', 'PermissionRequest', { tool_name: 'Bash' });
    await hook(DIRECT, 102, 'cccccccc-3', 'Stop');
    const reg: unknown = expect.stringMatching(/^[0-9a-f]{16}$/);
    expect(await list('3')).toEqual([
      {
        reg,
        id: 'aaaaaaaa-1',
        pane: '%2',
        title: 'x'.repeat(60),
        active: false,
        cwd: '/repo',
        state: 'working',
        canSend: true,
      },
      {
        reg,
        id: 'bbbbbbbb-2',
        pane: '%4',
        title: 'Session bbbbbbbb',
        active: true,
        cwd: '/repo',
        state: 'waiting',
        message: 'Permission: Bash',
        canSend: true,
      },
    ]);
    expect(await list('4')).toMatchObject([
      { id: 'cccccccc-3', pane: null, active: true, state: 'done', canSend: true },
    ]);
  });

  it('takes for active what the terminal itself shows of windows two sessions share', async () => {
    panes = new Map([
      ['%2', { shell: 50, linked: { current: true } }],
      ['%4', { shell: 60, current: true, linked: { current: false } }],
    ]);
    // Terminal 4 is a client of the other session.
    exit(102);
    await hook(inPane('%2'), 100, 'A');
    await hook(inPane('%4'), 101, 'B');
    const active = async (tab: string) => (await list(tab)).map((s) => [s.id, s.active]);
    expect(await active('3')).toEqual([
      ['A', false],
      ['B', true],
    ]);
    expect(await active('4')).toEqual([
      ['A', true],
      ['B', false],
    ]);
  });

  it('lists nothing for a terminal without a Claude, or that is gone', async () => {
    exit(100);
    exit(101);
    exit(102);
    expect(await list('3')).toEqual([]);
    expect(await list('99')).toEqual([]);
    expect((await app.inject('/agent/sessions')).statusCode).toBe(400);
  });

  describe('for a terminal the request names', () => {
    const asked = async (query: string) => {
      const res = await app.inject(`/agent/sessions?${query}`);
      return { status: res.statusCode, body: res.json<unknown>() };
    };
    const another = { status: 409, body: { error: 'another terminal' } };

    it('lists its sessions, and none while its shell does not run', async () => {
      await hook(DIRECT, 102, 'C');
      expect(await asked('tab=4&nonce=aaaa0004')).toMatchObject({
        status: 200,
        body: { sessions: [{ id: 'C' }] },
      });
      terminals.delete('4');
      expect(await asked('tab=4&nonce=aaaa0004')).toEqual({ status: 200, body: { sessions: [] } });
    });

    it('lists nothing of another one that has its id by now', async () => {
      await hook(DIRECT, 102, 'C');
      for (const query of ['tab=4&nonce=aaaa0003', 'tab=4&nonce=', 'tab=99&nonce=aaaa0004']) {
        expect(await asked(query), query).toEqual(another);
      }
      expect((await asked('nonce=aaaa0004')).status).toBe(400);
    });

    it('lists nothing where another one gets its id while the sessions are looked for', async () => {
      await hook(DIRECT, 102, 'C');
      const shown = terminals.get('4');
      vi.spyOn(terminals, 'get').mockImplementationOnce(() => {
        nonces.set('4', 'bbbb0004');
        return shown;
      });
      expect(await asked('tab=4&nonce=aaaa0004')).toEqual(another);
    });
  });

  it('lists a Claude the hooks have not reported, to read only', async () => {
    run(100, { ppid: 50, cwd: '/repo' });
    run(101, { ppid: 60, cwd: '/other' });
    mkdirSync(join(projects, '-repo'));
    writeFileSync(join(projects, '-repo', 'aaaaaaaa-1.jsonl'), line('user', 'hello'));
    // Its own hooks reported the one in the other pane.
    await hook(inPane('%4'), 101, 'B');
    const found = await list();
    expect(found).toMatchObject([
      { id: 'B', canSend: true },
      { id: 'aaaaaaaa-1', pane: '%2', title: 'Session aaaaaaaa', state: 'none', canSend: false },
    ]);
    const { reg, id } = found[1]!;
    const { page } = await read({ reg });
    expect(page?.records).toMatchObject([{ kind: 'user', text: 'hello' }]);
    const body = { tab: '3', reg, id };
    expect(await post('send', { ...body, text: 'x' })).toEqual({ status: 409, error: 'read only' });
    expect(await post('keys', { ...body, key: '1' })).toEqual({ status: 409, error: 'read only' });
    expect(calls).toEqual([]);

    // Which transcript is whose cannot be told.
    run(200, { cwd: '/repo' });
    expect(await list()).toMatchObject([{ id: 'B' }]);
    expect(await read({ reg })).toEqual({ status: 404, error: 'unknown session' });
  });
});

/** One transcript line, `bytes` long with its newline when given. */
const line = (type: 'user' | 'assistant', text: string, bytes = 0): string => {
  const record = (body: string): string =>
    `${JSON.stringify({ type, uuid: text.slice(0, 8), message: { content: body } })}\n`;
  return record(text + 'x'.repeat(Math.max(0, bytes - Buffer.byteLength(record(text)))));
};
const read = async ({
  tab = '3',
  reg,
  session,
  cursor,
  file,
}: {
  tab?: string;
  reg: string;
  session?: string;
  cursor?: string;
  file?: string;
}): Promise<{ status: number; page?: TranscriptPage; error?: string }> => {
  const query = new URLSearchParams({
    tab,
    reg,
    ...(session === undefined ? {} : { session }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(file === undefined ? {} : { file }),
  });
  const res = await app.inject(`/agent/transcript?${query.toString()}`);
  const status = res.statusCode;
  return status === 200
    ? { status, page: res.json<TranscriptPage>() }
    : { status, error: res.json<{ error: string }>().error };
};

describe('GET /agent/transcript', () => {
  let path: string;
  let reg: string;
  /** The bytes each request read from the file. */
  let bytesRead: number;

  const next = async (from?: TranscriptPage): Promise<TranscriptPage> => {
    bytesRead = 0;
    const { page } = await read({
      reg,
      ...(from ? { cursor: from.cursor, file: from.fileId } : {}),
    });
    expect(bytesRead).toBeLessThanOrEqual(PAGE);
    return page!;
  };
  const texts = (records: ChatRecord[]): string[] =>
    records.map((r) =>
      r.kind === 'skipped' ? `skipped ${r.bytes}` : 'text' in r ? r.text[0]! : r.kind,
    );

  beforeEach(async () => {
    path = join(projects, 'repo', 'A.jsonl');
    await hook(inPane('%2'), 100, 'A');
    reg = (await to('A')).reg;
    const probe = await open(proc);
    const proto = Object.getPrototypeOf(probe) as typeof probe;
    await probe.close();
    const original = proto.read;
    vi.spyOn(proto, 'read').mockImplementation(async function (
      this: typeof probe,
      ...args: unknown[]
    ) {
      const answer = await Reflect.apply(original, this, args);
      bytesRead += answer.bytesRead;
      return answer;
    } as typeof proto.read);
  });

  it('answers nothing until Claude has written the file, then its records', async () => {
    expect(await read({ reg })).toEqual({ status: 404, error: 'no transcript' });
    writeFileSync(path, line('user', 'a') + line('assistant', 'b'));
    const st = statSync(path);
    const page = await next();
    expect(page).toEqual({
      records: [
        { kind: 'user', uuid: 'a:0', text: 'a' },
        { kind: 'assistant', uuid: 'b:0', text: 'b' },
      ],
      cursor: String(st.size),
      size: st.size,
      fileId: `${st.dev}:${st.ino}`,
      reset: true,
      more: false,
    });
    appendFileSync(path, line('assistant', 'c'));
    const later = await next(page);
    expect(texts(later.records)).toEqual(['c']);
    expect(later.reset).toBe(false);
  });

  it('leaves the file closed', async () => {
    writeFileSync(path, line('user', 'a'));
    await next(await next());
    const open = readdirSync('/proc/self/fd').map((fd) => {
      try {
        return readlinkSync(join('/proc/self/fd', fd));
      } catch {
        return '';
      }
    });
    expect(open).not.toContain(path);
  });

  it('ends a page before a line still being written, and reads it again', async () => {
    const half = line('assistant', 'é');
    writeFileSync(path, line('user', 'a') + half.slice(0, 20));
    const page = await next();
    expect(texts(page.records)).toEqual(['a']);
    expect(page).toMatchObject({ cursor: String(line('user', 'a').length), more: false });
    const same = await next(page);
    expect(same).toMatchObject({ records: [], cursor: page.cursor, more: false, reset: false });
    appendFileSync(path, half.slice(20));
    expect(texts((await next(same)).records)).toEqual(['é']);
  });

  it('gives a long transcript in pages, in order and once', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => String.fromCharCode(65 + i));
    writeFileSync(path, rows.map((r) => line('user', r, 100_000)).join(''));
    const seen: string[] = [];
    let page = await next();
    seen.push(...texts(page.records));
    let requests = 1;
    while (page.more) {
      page = await next(page);
      seen.push(...texts(page.records));
      requests += 1;
    }
    expect(seen).toEqual(rows);
    expect(requests).toBe(3);
    expect(page.cursor).toBe(String(5_000_000));
  });

  it('has more only while the next request moves on', async () => {
    // Past the first 2 MB there is only a line still being written.
    const unfinished = line('assistant', 'z', 200_000).slice(0, -1);
    writeFileSync(path, line('user', 'a', PAGE - 100_000) + line('user', 'b', 50_000) + unfinished);
    const first = await next();
    expect(first.more).toBe(true);
    const second = await next(first);
    expect(second.cursor).not.toBe(first.cursor);
    expect(second.more).toBe(false);
    expect(texts([...first.records, ...second.records])).toEqual(['a', 'b']);
  });

  it('skips a record of 3 MB, and goes on after it', async () => {
    const long = line('assistant', 'b', 3 * 1024 * 1024);
    writeFileSync(path, line('user', 'a') + long + line('user', 'c'));
    const records: ChatRecord[] = [];
    let page = await next();
    records.push(...page.records);
    while (page.more) {
      page = await next(page);
      records.push(...page.records);
    }
    expect(texts(records)).toEqual(['a', `skipped ${long.length - 1}`, 'c']);
    expect(page.cursor).toBe(String(page.size));
  });

  it('goes on looking for the end of a record that still grows', async () => {
    const start = line('user', 'a');
    const long = line('assistant', 'b', 5 * 1024 * 1024);
    writeFileSync(path, start + long.slice(0, PAGE + 10));
    const first = await next();
    expect(first).toMatchObject({ cursor: String(start.length), more: true });
    const scanning = await next(first);
    expect(scanning.cursor).toBe(`${start.length}:${start.length + PAGE}`);
    expect(scanning.more).toBe(true);
    const tail = await next(scanning);
    expect(tail.cursor).toBe(`${start.length}:${start.length + PAGE + 10}`);
    expect(tail).toMatchObject({ records: [], more: false });
    // Nothing of it is read twice.
    await next(tail);
    expect(bytesRead).toBe(0);
    appendFileSync(path, long.slice(PAGE + 10) + line('user', 'c'));
    const records: ChatRecord[] = [];
    let page = await next(tail);
    records.push(...page.records);
    while (page.more) {
      page = await next(page);
      records.push(...page.records);
    }
    expect(texts(records)).toEqual([`skipped ${long.length - 1}`, 'c']);
  });

  it('starts again on another file, a shorter one, or a cursor it did not give', async () => {
    writeFileSync(path, line('user', 'a') + line('user', 'b'));
    const page = await next();
    truncateSync(path, line('user', 'a').length);
    const shorter = await next(page);
    expect(shorter).toMatchObject({ reset: true, fileId: page.fileId });
    expect(texts(shorter.records)).toEqual(['a']);
    writeFileSync(join(root, 'other'), line('user', 'n') + line('user', 'o'));
    renameSync(join(root, 'other'), path);
    const replaced = await next(shorter);
    expect(replaced.reset).toBe(true);
    expect(replaced.fileId).not.toBe(page.fileId);
    expect(texts(replaced.records)).toEqual(['n', 'o']);
    expect((await next({ ...replaced, cursor: 'x' })).reset).toBe(true);
    expect((await next({ ...replaced, cursor: '0:99999' })).reset).toBe(true);
    expect((await next(replaced)).reset).toBe(false);
  });

  it('follows the conversation of the session, not the path of a request', async () => {
    writeFileSync(path, line('user', 'a'));
    writeFileSync(join(projects, 'repo', 'B.jsonl'), line('user', 'b'));
    const page = await next();
    await hook(inPane('%2'), 100, 'B', 'SessionStart');
    const cleared = await next(page);
    expect(cleared.reset).toBe(true);
    expect(texts(cleared.records)).toEqual(['b']);
  });

  it('reads nothing of another conversation than the one the owner looks at', async () => {
    writeFileSync(path, line('user', 'a'));
    writeFileSync(join(projects, 'repo', 'B.jsonl'), line('user', 'b'));
    const { page } = await read({ reg, session: 'A' });
    expect(texts(page!.records)).toEqual(['a']);
    const { cursor, fileId: file } = page!;
    await hook(inPane('%2'), 100, 'B', 'SessionStart');
    const changed = { status: 409, error: 'conversation changed' };
    bytesRead = 0;
    expect(await read({ reg, session: 'A' })).toEqual(changed);
    expect(await read({ reg, session: 'A', cursor, file })).toEqual(changed);
    expect(bytesRead).toBe(0);
    expect(texts((await read({ reg, session: 'B' })).page!.records)).toEqual(['b']);
  });

  it('knows a session no hook has reported by the id it lists', async () => {
    mkdirSync(join(projects, '-w'));
    writeFileSync(join(projects, '-w', 'C.jsonl'), line('user', 'c'));
    run(102, { ppid: 40, cwd: '/w' });
    const { reg: found, id } = (await list('4'))[0]!;
    const { page } = await read({ tab: '4', reg: found, session: id });
    expect(texts(page!.records)).toEqual(['c']);
    const other = await read({ tab: '4', reg: found, session: 'A' });
    expect(other).toEqual({ status: 409, error: 'conversation changed' });
  });

  it.each([
    [
      'a link to a file outside the projects',
      () => {
        writeFileSync(join(root, 'secret.jsonl'), line('user', 's'));
        symlinkSync(join(root, 'secret.jsonl'), path);
      },
    ],
    ['a FIFO', () => execFileSync('mkfifo', [path])],
    ['a folder', () => mkdirSync(path)],
  ])('has no transcript when the file is now %s', async (_name, replace) => {
    writeFileSync(path, line('user', 'a'));
    expect((await read({ reg })).status).toBe(200);
    rmSync(path);
    replace();
    expect(await read({ reg })).toEqual({ status: 404, error: 'no transcript' });
  });

  it('knows no session of another terminal, and none once the terminal is gone', async () => {
    writeFileSync(path, line('user', 'a'));
    expect(await read({ tab: '4', reg })).toEqual({ status: 404, error: 'unknown session' });
    expect(await read({ reg: 'ffff' })).toEqual({ status: 404, error: 'unknown session' });
    terminals.delete('3');
    expect(await read({ reg })).toEqual({ status: 409, error: 'session gone' });
    expect((await app.inject('/agent/transcript?tab=3')).statusCode).toBe(400);
  });
});

describe('POST /agent/send', () => {
  const CHECK = [
    'display',
    '-p',
    '-t',
    '%2',
    '#{pane_pid} #{pane_tty} #{pane_in_mode} #{pane_input_off} #{synchronize-panes}',
  ];

  it('pastes into the pane of the session, then presses Enter, each after a check', async () => {
    // Pane %4 is the active one.
    await hook(inPane('%2'), 100, 'A', 'PermissionRequest', { tool_name: 'Bash' });
    states.length = 0;
    const sent = post('send', { ...(await to('A')), text: 'one\r\ntwo\nthree' });
    await settle();
    await vi.advanceTimersByTimeAsync(149);
    await settle();
    expect(commands()).toEqual(['display', 'load-buffer', 'display', 'paste-buffer']);
    expect(states).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await sent).toEqual({ status: 204 });
    const buffer = calls[1]!.args[4]!;
    expect(buffer).toMatch(/^palmux-chat-[0-9a-f]{16}$/);
    expect(calls).toEqual(
      [
        { args: CHECK },
        { args: ['load-buffer', '-b', buffer, '-'], input: 'one\ntwo\nthree' },
        { args: CHECK },
        { args: ['paste-buffer', '-p', '-d', '-b', buffer, '-t', '%2'] },
        { args: CHECK },
        { args: ['send-keys', '-t', '%2', 'Enter'] },
      ].map(({ args, ...input }) => ({ args: ['-S', SOCKET, ...args], ...input })),
    );
    expect(states).toEqual(['A working chat']);
    expect(await list()).toMatchObject([{ id: 'A', state: 'working' }]);
  });

  it('keeps a text from ending the paste, or from typing keys', async () => {
    await hook(inPane('%2'), 100, 'A');
    await send({ ...(await to('A')), text: 'a\x1b[201~\x03b\tc\x9b' });
    expect(calls[1]!.input).toBe('a[201~b\tc');
    expect(await post('send', { ...(await to('A')), text: ' \x1b\n' })).toEqual({
      status: 400,
      error: 'text is required',
    });
  });

  it('sends to one pane at a time, and to two panes at once', async () => {
    await hook(inPane('%2'), 100, 'A');
    await hook(inPane('%4'), 101, 'B');
    const [a, b] = [await to('A'), await to('B')];
    const all = [
      post('send', { ...a, text: 'first' }),
      post('send', { ...a, text: 'second' }),
      post('keys', { ...a, key: 'Escape' }),
      post('send', { ...b, text: 'other' }),
    ];
    await settle();
    const loaded = () => calls.flatMap((c) => c.input ?? []);
    expect(loaded().sort()).toEqual(['first', 'other']);
    const buffers = calls.filter((c) => c.args[2] === 'load-buffer').map((c) => c.args[4]);
    expect(new Set(buffers).size).toBe(2);
    await vi.advanceTimersByTimeAsync(150);
    await settle();
    await vi.advanceTimersByTimeAsync(150);
    expect((await Promise.all(all)).map((r) => r.status)).toEqual([204, 204, 204, 204]);
    const toA = calls.filter(({ args }) => args.includes('%2') && args[2] !== 'display');
    expect(toA.map(({ args }) => args.at(-1))).toEqual(['%2', 'Enter', '%2', 'Enter', 'Escape']);
  });

  it('reaches the pane of the reg, when two panes resumed one conversation', async () => {
    await hook(inPane('%2'), 100, 'A');
    await hook(inPane('%4'), 101, 'A');
    const [first, second] = await list();
    expect(first!.reg).not.toBe(second!.reg);
    expect(await send({ tab: '3', reg: second!.reg, id: 'A' })).toEqual({ status: 204 });
    const targets = calls.flatMap(({ args }) => {
      const at = args.indexOf('-t');
      return at === -1 ? [] : [args[at + 1]];
    });
    expect(new Set(targets)).toEqual(new Set(['%4']));
  });

  it.each([
    ['is in copy mode', { inMode: true }, 'pane is in copy mode'],
    ['takes no input', { inputOff: true }, 'pane input is off'],
    ['is synchronized', { synchronized: true }, 'pane input is synchronized'],
  ])('types nothing into a pane that %s', async (_name, state, error) => {
    await hook(inPane('%2'), 100, 'A');
    panes.set('%2', { shell: 50, ...state });
    const target = await to('A');
    expect(await post('send', { ...target, text: 'x' })).toEqual({ status: 409, error });
    expect(await post('keys', { ...target, key: '1' })).toEqual({ status: 409, error });
    expect(commands()).toEqual(['display', 'display']);
  });

  it.each([
    ['suspended, with the shell in the foreground', () => run(50, { comm: 'zsh' })],
    ['gone, with the shell left', () => exit(100)],
    ['another process now', () => run(100, { ppid: 7 })],
    ['in a pane that is gone', () => panes.delete('%2')],
    ['on a server that does not answer', () => failing.add('display')],
  ])('types nothing for a Claude that is %s', async (name, change) => {
    await hook(inPane('%2'), 100, 'A');
    const target = await to('A');
    change();
    if (name === 'another process now') {
      // The same pid and foreground group, with another start time.
      const stat = join(proc, '100', 'stat');
      writeFileSync(stat, '100 (claude) S 50 100 0 0 100 0 0 0 0 0 0 0 0 0 0 0 0 0 77 0 0\n');
    }
    const gone = { status: 409, error: 'session gone' };
    expect(await post('send', { ...target, text: 'x' })).toEqual(gone);
    expect(await post('keys', { ...target, key: '1' })).toEqual(gone);
    expect(commands()).toEqual(['display', 'display']);
    expect(await list()).not.toMatchObject([{ state: 'done' }]);
  });

  it('presses no Enter when the foreground changed after the paste', async () => {
    await hook(inPane('%2'), 100, 'A', 'Stop');
    const sent = post('send', { ...(await to('A')), text: 'x' });
    await settle();
    run(50, { comm: 'zsh' });
    await vi.advanceTimersByTimeAsync(150);
    expect(await sent).toEqual({ status: 409, error: 'session gone' });
    expect(commands()).toEqual(['display', 'load-buffer', 'display', 'paste-buffer', 'display']);
    expect(await list()).toMatchObject([{ state: 'done' }]);
  });

  it.each(['load-buffer', 'paste-buffer'])('drops its buffer when %s fails', async (command) => {
    await hook(inPane('%2'), 100, 'A');
    failing.add(command);
    expect(await send(await to('A'))).toEqual({ status: 409, error: 'session gone' });
    const loaded = calls.find(({ args }) => args[2] === 'load-buffer')!;
    expect(calls.at(-1)!.args.slice(2)).toEqual(['delete-buffer', '-b', loaded.args[4]]);
    expect(commands()).not.toContain('send-keys');
  });

  it('refuses another conversation than the one the owner looks at', async () => {
    await hook(inPane('%2'), 100, 'A');
    const target = await to('A');
    const changed = { status: 409, error: 'conversation changed' };
    expect(await post('send', { ...target, id: 'B', text: 'x' })).toEqual(changed);
    expect(await post('keys', { ...target, id: 'B', key: '1' })).toEqual(changed);
    expect(calls).toEqual([]);
    // /clear lands while tmux answers the second check, with the text in the buffer.
    onCommand = async () => {
      if (commands().at(-1) === 'load-buffer') await hook(inPane('%2'), 100, 'B', 'SessionStart');
    };
    expect(await send({ ...target, text: 'x' })).toEqual(changed);
    expect(commands()).toEqual(['display', 'load-buffer', 'display', 'delete-buffer']);
  });

  it('knows no reg that was never given, or whose Claude was replaced', async () => {
    await hook(inPane('%2'), 100, 'A');
    const target = await to('A');
    const unknown = { status: 404, error: 'unknown session' };
    expect(await post('send', { ...target, reg: 'ffff', text: 'x' })).toEqual(unknown);
    claudeIn(50, 110);
    await hook(inPane('%2'), 110, 'A', 'SessionStart');
    expect(await post('send', { ...target, text: 'x' })).toEqual(unknown);
    expect(await post('keys', { ...target, key: '1' })).toEqual(unknown);
    terminals.delete('3');
    expect(await post('send', { ...target, text: 'x' })).toEqual({
      status: 409,
      error: 'session gone',
    });
    expect(calls).toEqual([]);
  });

  it('writes a bracketed paste, then Enter, to a terminal that runs Claude itself', async () => {
    await hook(DIRECT, 102, 'C');
    const sent = post('send', { ...(await to('C', '4')), text: 'one\ntwo' });
    await settle();
    expect(written).toEqual(['\x1b[200~one\rtwo\x1b[201~']);
    await vi.advanceTimersByTimeAsync(150);
    expect(await sent).toEqual({ status: 204 });
    expect(written.slice(1)).toEqual(['\r']);
    expect(calls).toEqual([]);
    // Suspended: its shell would read the text.
    written.length = 0;
    run(40, { comm: 'zsh' });
    const gone = { status: 409, error: 'session gone' };
    expect(await post('send', { ...(await to('C', '4')), text: 'x' })).toEqual(gone);
    expect(await post('keys', { ...(await to('C', '4')), key: '1' })).toEqual(gone);
    expect(written).toEqual([]);
  });
});

describe('POST /agent/keys', () => {
  it.each(['1', '2', '3', 'Escape'])('presses %s after a check', async (key) => {
    await hook(inPane('%2'), 100, 'A', 'PermissionRequest', { tool_name: 'Bash' });
    expect(await post('keys', { ...(await to('A')), key })).toEqual({ status: 204 });
    expect(commands()).toEqual(['display', 'send-keys']);
    expect(calls[1]!.args).toEqual(['-S', SOCKET, 'send-keys', '-t', '%2', key]);
    expect(await list()).toMatchObject([{ state: 'working' }]);
  });

  it('writes the bytes of a key to a terminal that runs Claude itself', async () => {
    await hook(DIRECT, 102, 'C');
    const target = await to('C', '4');
    await post('keys', { ...target, key: '2' });
    await post('keys', { ...target, key: 'Escape' });
    expect(written).toEqual(['2', '\x1b']);
  });

  it('presses no other key', async () => {
    await hook(inPane('%2'), 100, 'A');
    for (const key of ['4', 'Enter', 'C-c', '', 1, undefined]) {
      expect((await post('keys', { ...(await to('A')), key })).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });
});

describe('a write for a terminal the request names', () => {
  const another = { status: 409, error: 'another terminal' };

  it('goes to that terminal, and to no other that has its id by now', async () => {
    await hook(inPane('%2'), 100, 'A');
    const target = await to('A');
    for (const nonce of ['bbbb0003', '', null, 3]) {
      expect(await post('send', { ...target, nonce, text: 'x' })).toEqual(another);
      expect(await post('keys', { ...target, nonce, key: '1' })).toEqual(another);
    }
    expect(calls).toEqual([]);
    expect(await send({ ...target, nonce: 'aaaa0003' })).toEqual({ status: 204 });
    expect(await post('keys', { ...target, nonce: 'aaaa0003', key: '1' })).toEqual({ status: 204 });
  });

  it('says so first, also where nothing is left of that terminal', async () => {
    await hook(inPane('%2'), 100, 'A');
    const target = { ...(await to('A')), nonce: 'aaaa0003' };
    terminals.delete('3');
    nonces.delete('3');
    expect(await post('send', { ...target, text: 'x' })).toEqual(another);
    expect(await post('keys', { ...target, reg: 'ffff', key: '1' })).toEqual(another);
  });

  // The session stays the same: another terminal can attach to the tmux session of a closed one.
  it.each([
    { when: 'the first check', step: 0, ran: ['display'] },
    { when: 'the text is loaded', step: 1, ran: ['display', 'load-buffer', 'delete-buffer'] },
    {
      when: 'the second check',
      step: 2,
      ran: ['display', 'load-buffer', 'display', 'delete-buffer'],
    },
    { when: 'the paste', step: 3, ran: ['display', 'load-buffer', 'display', 'paste-buffer'] },
  ])('goes no further when another one gets the id during $when', async ({ step, ran }) => {
    await hook(inPane('%2'), 100, 'A');
    const target = { ...(await to('A')), nonce: 'aaaa0003' };
    onCommand = () => {
      if (calls.length === step) nonces.set('3', 'bbbb0003');
    };
    expect(await send(target)).toEqual(another);
    expect(commands()).toEqual(ran);
  });

  // What tmux cannot do any more says nothing about the one that has the id now.
  it.each([
    { when: 'the first check', step: 0, ran: ['display'] },
    { when: 'the text is loaded', step: 1, ran: ['display', 'load-buffer', 'delete-buffer'] },
    {
      when: 'the second check',
      step: 2,
      ran: ['display', 'load-buffer', 'display', 'delete-buffer'],
    },
  ])('says so as well when the pane went with it during $when', async ({ step, ran }) => {
    await hook(inPane('%2'), 100, 'A');
    const target = { ...(await to('A')), nonce: 'aaaa0003' };
    onCommand = () => {
      if (calls.length !== step) return;
      nonces.set('3', 'bbbb0003');
      panes.delete('%2');
      failing.add('load-buffer');
    };
    expect(await send(target)).toEqual(another);
    expect(commands()).toEqual(ran);
  });

  it('says so to a key when the pane went with it while tmux answers', async () => {
    await hook(inPane('%2'), 100, 'A');
    const target = { ...(await to('A')), nonce: 'aaaa0003' };
    onCommand = () => {
      nonces.set('3', 'bbbb0003');
      panes.delete('%2');
    };
    expect(await post('keys', { ...target, key: '1' })).toEqual(another);
    expect(commands()).toEqual(['display']);
  });

  it('presses no key when another one gets the id while tmux answers', async () => {
    await hook(inPane('%2'), 100, 'A');
    const target = { ...(await to('A')), nonce: 'aaaa0003' };
    onCommand = () => void nonces.set('3', 'bbbb0003');
    expect(await post('keys', { ...target, key: '1' })).toEqual(another);
    expect(commands()).toEqual(['display']);
  });

  it('presses no Enter in a terminal that got the id after the paste', async () => {
    await hook(DIRECT, 102, 'C');
    const sent = post('send', { ...(await to('C', '4')), nonce: 'aaaa0004', text: 'x' });
    await settle();
    nonces.set('4', 'bbbb0004');
    await vi.advanceTimersByTimeAsync(150);
    expect(await sent).toEqual(another);
    expect(written).toEqual(['\x1b[200~x\x1b[201~']);
  });

  it('is not called read only for what the other one runs', async () => {
    run(100, { ppid: 50, cwd: '/repo' });
    exit(101);
    mkdirSync(join(projects, '-repo'));
    writeFileSync(join(projects, '-repo', 'A.jsonl'), line('user', 'hello'));
    const target = { ...(await to('A')), key: '1' };
    expect(await post('keys', { ...target, nonce: 'bbbb0003' })).toEqual(another);
    expect(await post('keys', { ...target, nonce: 'aaaa0003' })).toEqual({
      status: 409,
      error: 'read only',
    });
  });
});

describe('write protection', () => {
  const statusOf = async (headers: Record<string, string>, drop?: string): Promise<number> => {
    const all: Record<string, string> = {
      host: HOST,
      origin: `http://${HOST}`,
      'content-type': 'application/json',
      ...headers,
    };
    if (drop !== undefined) delete all[drop];
    const statuses = await Promise.all(
      ['send', 'keys'].map(async (route) => {
        const url = `/agent/${route}`;
        return (await app.inject({ method: 'POST', url, headers: all, payload: '{}' })).statusCode;
      }),
    );
    expect(statuses[0]).toBe(statuses[1]);
    return statuses[0]!;
  };

  it('takes JSON from the same origin only', async () => {
    // A 400 is the answer of the route itself, to an empty body.
    expect(await statusOf({})).toBe(400);
    expect(await statusOf({ 'content-type': 'application/json; charset=utf-8' })).toBe(400);
    expect(await statusOf({ 'content-type': 'text/plain' })).toBe(403);
    expect(await statusOf({ 'content-type': 'application/x-www-form-urlencoded' })).toBe(403);
    expect(await statusOf({}, 'content-type')).toBe(403);
    expect(await statusOf({}, 'origin')).toBe(403);
    expect(await statusOf({ origin: 'https://other.example' })).toBe(403);
    expect(await statusOf({ origin: 'null' })).toBe(403);
    expect(await statusOf({ origin: 'http://palmux.test:5173' })).toBe(403);
  });

  it('takes a listed origin, whatever host a proxy asked for', async () => {
    await app.close();
    await listen(['https://palmux.example']);
    const host = '127.0.0.1:44040';
    expect(await statusOf({ host, origin: 'https://palmux.example' })).toBe(400);
    expect(await statusOf({ host, origin: 'https://other.example' })).toBe(403);
    expect(await statusOf({ host }, 'origin')).toBe(403);
    // No forwarded header is trusted.
    const forged = { host, origin: 'https://other.example', 'x-forwarded-host': 'other.example' };
    expect(await statusOf(forged)).toBe(403);
  });
});
