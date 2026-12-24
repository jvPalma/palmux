// The marks on terminals and the agent routes over the real server, registry and shells: what each
// module does alone is in its own test.

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentSessionList, ClientMessage, ServerMessage, TabMeta } from '@palmux/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { AGENT_DOC_PATHS } from './agent-docs';
import { procStat } from './agent-sessions';
import { DEFAULT_APP_CONFIG, type AppConfig } from './app-config';
import { SESSION_COOKIE } from './auth';
import { createServer, createSessionRegistry } from './server';
import { createHintStore, memoryRestoreStore } from './session-restore';
import { memoryGroupsStore, memoryTabsStore, type TabsStore } from './tabs-store';
import { tmuxBinary } from './tmux';

const exec = promisify(execFile);
const SECRET = 'c'.repeat(64);
const COOKIE = { cookie: `${SESSION_COOKIE}=${SECRET}` };

const undo: (() => unknown)[] = [];
let dir: string;
beforeEach(() => {
  // Short, because a tmux socket path under it must fit in 108 bytes.
  dir = mkdtempSync(join(tmpdir(), 'pmx-aw-'));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  vi.stubEnv('TMUX_TMPDIR', dir);
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(async () => {
  for (const step of undo.splice(0).toReversed()) await step();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

type Sessions = Extract<ServerMessage, { type: 'sessions' }>;

interface Setup {
  config?: Partial<AppConfig>;
  tabs?: TabsStore;
}

async function serve({ config, tabs = memoryTabsStore() }: Setup = {}) {
  const cfg: AppConfig = { ...DEFAULT_APP_CONFIG, fontDirs: [], shell: '/bin/sh', ...config };
  const registry = createSessionRegistry(
    cfg,
    tabs,
    memoryGroupsStore(),
    undefined,
    memoryRestoreStore(),
    createHintStore(join(dir, 'hints')),
  );
  const app = await createServer(cfg, SECRET, registry);
  undo.push(async () => {
    for (const id of registry.ids()) registry.kill(id);
    app.closeSockets();
    await app.close();
  });
  const port = await listen(app);

  /** A socket of the app, with every frame it got. */
  const dial = async (query: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`, { headers: COOKIE });
    const frames: ServerMessage[] = [];
    let bytes = '';
    ws.on('message', (data, isBinary) => {
      if (isBinary) bytes += String(data);
      else frames.push(JSON.parse(String(data)) as ServerMessage);
    });
    const send = (message: ClientMessage): void => ws.send(JSON.stringify(message));
    const lists = (): Sessions[] => frames.filter((f): f is Sessions => f.type === 'sessions');
    const tab = (id: string): TabMeta | undefined =>
      lists()
        .at(-1)
        ?.tabs?.find((t) => t.id === id);
    await vi.waitFor(() => expect(lists()).not.toHaveLength(0));
    return { ws, frames, send, lists, tab, bytes: () => bytes };
  };

  const cli = async (request: object) => {
    const res = await app.inject({
      method: 'POST',
      url: '/cli',
      headers: COOKIE,
      payload: request,
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  const get = (url: string, headers = {}) => app.inject({ method: 'GET', url, headers });

  /** A terminal whose shell runs, by what a program in it knows: its id and its gen. */
  const terminal = async (id: string) => {
    await registry.open(id);
    const { nonce } = registry.tabs().find((t) => t.id === id)!;
    return { tab: id, gen: nonce! };
  };
  const type = (id: string, line: string): void => registry.terminal(id)!.write(`${line}\r`);

  return { app, registry, dial, cli, get, terminal, type };
}

async function listen(app: FastifyInstance): Promise<number> {
  for (;;) {
    const port = 45_000 + Math.floor(Math.random() * 1000);
    try {
      await app.listen({ host: '127.0.0.1', port });
      return port;
    } catch (error) {
      if (!String(error).includes('EADDRINUSE')) throw error;
    }
  }
}

/** Every route under `prefix`, as `METHOD /path`. */
function routesUnder(app: FastifyInstance, prefix: string): string[] {
  const stack: string[] = [];
  const found: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
    const m = /^([│ ]*)[├└]── (\S+)(?: \(([^)]+)\))?$/.exec(line);
    if (!m) continue;
    stack.length = m[1]!.length / 4;
    stack.push(m[2]!);
    const path = stack.join('');
    if (path.startsWith(prefix))
      found.push(...(m[3]?.split(', ') ?? []).map((v) => `${v} ${path}`));
  }
  return found;
}

describe('what is answered without the cookie', () => {
  it('is what an agent reads first, and no page of another port under the same name', async () => {
    const { get } = await serve();
    for (const path of AGENT_DOC_PATHS) {
      const res = await get(path);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/plain/);
      const proxied = await get(path, { referer: 'http://localhost/webproxy/45999/' });
      expect(proxied.statusCode).toBe(401);
    }
  });

  it('is no /agent route', async () => {
    const { app } = await serve();
    const routes = routesUnder(app, '/agent/');
    expect(routes).toEqual(
      expect.arrayContaining([
        'GET /agent/sessions',
        'GET /agent/transcript',
        'POST /agent/send',
        'POST /agent/keys',
      ]),
    );
    for (const route of routes) {
      const [method, url] = route.split(' ') as ['GET' | 'POST' | 'HEAD', string];
      expect((await app.inject({ method, url })).statusCode, route).toBe(401);
    }
  });

  it('a wrong /agent path is a JSON 404 with it, never the app shell', async () => {
    const { get } = await serve();
    const res = await get('/agent/nope', { ...COOKIE, accept: 'text/html' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('application/json');
  });
});

describe('attention in the tab list', () => {
  it('says that the server answers device queries', async () => {
    const { dial } = await serve();
    const app = await dial('control=1');
    expect(app.frames.find((f) => f.type === 'ready')).toMatchObject({ answersDa1: true });
  });

  it('shows what palmux notify says until a window that looks at the tab has shown it', async () => {
    const { dial, cli, terminal } = await serve();
    const [zero, one] = [await terminal('0'), await terminal('1')];
    const app = await dial('control=1');
    const request = { cmd: 'notify', state: 'waiting', message: 'Which one?' };
    expect((await cli({ ...request, place: zero })).status).toBe(200);
    const waiting = { state: 'waiting', message: 'Which one?' };
    await vi.waitFor(() => expect(app.tab('0')?.attention).toEqual(waiting));
    expect(app.tab('1')).not.toHaveProperty('attention');
    app.send({ type: 'viewing', tabs: [{ id: '0', nonce: zero.gen }], visible: true });
    await vi.waitFor(() => expect(app.tab('0')).not.toHaveProperty('attention'));

    // Nothing marks a watched tab. Once its window is gone, nobody watches.
    await cli({ ...request, place: zero, state: 'done' });
    await cli({ ...request, place: one });
    await vi.waitFor(() => expect(app.tab('1')?.attention).toEqual(waiting));
    expect(app.tab('0')).not.toHaveProperty('attention');
    app.send({ type: 'interact', id: '1', nonce: one.gen });
    await vi.waitFor(() => expect(app.tab('1')).not.toHaveProperty('attention'));
    app.ws.close();
    const next = await dial('control=1');
    await vi.waitFor(async () => {
      await cli({ ...request, place: zero });
      expect(next.tab('0')?.attention).toEqual(waiting);
    });
  });

  it('takes what a window shows from the socket of the app alone', async () => {
    const { dial, cli, terminal } = await serve();
    const zero = await terminal('0');
    const pane = await dial('session=0');
    pane.send({ type: 'viewing', tabs: [{ id: '0', nonce: zero.gen }], visible: true });
    pane.send({ type: 'ping' });
    await vi.waitFor(() => expect(pane.frames.at(-1)).toEqual({ type: 'pong' }));
    await cli({ cmd: 'notify', place: zero, state: 'done' });
    await vi.waitFor(() => expect(pane.tab('0')?.attention).toEqual({ state: 'done' }));
    pane.send({ type: 'interact', id: '0', nonce: zero.gen });
    pane.send({ type: 'ping' });
    await vi.waitFor(() => expect(pane.frames.at(-1)).toEqual({ type: 'pong' }));
    // The first list of a window that comes later tells it as well.
    const late = await dial('control=1');
    expect(late.lists()[0]?.tabs).toMatchObject([{ id: '0', attention: { state: 'done' } }]);
  });

  it('stays on a terminal that a window, offline meanwhile, takes for the one before it', async () => {
    const { dial, cli, terminal, registry } = await serve();
    const old = await terminal('0');
    const shows = (nonce: string): ClientMessage => ({
      type: 'viewing',
      tabs: [{ id: '0', nonce }],
      visible: true,
    });
    const before = await dial('control=1');
    before.send(shows(old.gen));
    before.ws.close();
    registry.kill('0');
    const zero = await terminal('0');

    const app = await dial('control=1');
    app.send(shows(old.gen));
    app.send({ type: 'ping' });
    await vi.waitFor(() => expect(app.frames).toContainEqual({ type: 'pong' }));
    await cli({ cmd: 'notify', place: zero, state: 'waiting' });
    app.send({ type: 'interact', id: '0', nonce: old.gen });
    app.send({ type: 'ping' });
    await vi.waitFor(() => expect(app.frames.at(-1)).toEqual({ type: 'pong' }));
    // The first list of a window that comes later says what is marked now.
    const late = await dial('control=1');
    expect(late.tab('0')?.attention).toEqual({ state: 'waiting' });

    app.send(shows(zero.gen));
    await vi.waitFor(() => expect(late.tab('0')).not.toHaveProperty('attention'));
  });

  it('knows a terminal by its gen, whatever id it had, and no terminal without a shell', async () => {
    const dormant = { id: '5', kind: 'terminal', name: 'later', gen: 'dddddddd' } as const;
    const { dial, cli, terminal, registry } = await serve({ tabs: memoryTabsStore([dormant]) });
    const { gen } = await terminal('0');
    const app = await dial('control=1');
    const notify = (place: object) => cli({ cmd: 'notify', place, state: 'done' });
    expect((await notify({ tab: '9', gen })).status).toBe(200);
    await vi.waitFor(() => expect(app.tab('0')?.attention).toEqual({ state: 'done' }));
    for (const place of [
      { tab: '0', gen: '00000000' },
      { tab: '5', gen: 'dddddddd' },
      { tab: '7' },
    ]) {
      expect((await notify(place)).status).toBe(409);
    }
    expect(registry.terminal('5')).toBeUndefined();
    expect((await cli({ cmd: 'status', tab: '9', gen })).body).toMatchObject({
      terminal: { id: '0' },
    });
  });

  it('hears a program that rings or notifies, and forgets a closed terminal with its id', async () => {
    const { dial, terminal, type, registry } = await serve();
    await terminal('0');
    await terminal('1');
    const app = await dial('control=1');
    type('0', "printf '\\a'");
    type('1', "printf '\\033]9;built\\a'");
    await vi.waitFor(() => expect(app.tab('0')?.attention).toEqual({ state: 'bell' }));
    await vi.waitFor(() =>
      expect(app.tab('1')?.attention).toEqual({ state: 'done', message: 'built' }),
    );
    registry.kill('1');
    await vi.waitFor(() => expect(app.tab('1')).toBeUndefined());
    const { gen } = await terminal('1');
    await vi.waitFor(() => expect(app.tab('1')?.nonce).toBe(gen));
    expect(app.tab('1')).not.toHaveProperty('attention');
  });

  it('tells nobody of a closed terminal before the close is saved', async () => {
    const store = memoryTabsStore();
    const steps: string[] = [];
    const save: TabsStore['save'] = (list) => {
      steps.push('saved');
      store.save(list);
    };
    const { cli, terminal, registry } = await serve({ tabs: { ...store, save } });
    const zero = await terminal('0');
    await cli({ cmd: 'notify', place: zero, state: 'waiting' });
    const titles = registry.titles.bind(registry);
    vi.spyOn(registry, 'titles').mockImplementation(() => {
      steps.push('told');
      return titles();
    });
    steps.length = 0;
    registry.kill('0');
    expect(steps).toEqual(['saved', 'told']);
  });

  it('publishes to ntfy, by the name of the tab and with a link to it', async () => {
    const posted: unknown[] = [];
    const ntfy = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += String(chunk)));
      req.on('end', () => {
        posted.push(JSON.parse(body));
        res.end();
      });
    });
    await new Promise<void>((done) => ntfy.listen(0, '127.0.0.1', done));
    undo.push(() => ntfy.close());
    const url = `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}`;
    const { cli, terminal, registry } = await serve({
      config: { notify: { ntfy: { url, topic: 'mine' } }, publicUrl: 'https://p.example' },
    });
    const zero = await terminal('0');
    registry.updateTab('0', { name: 'api' });
    await cli({ cmd: 'notify', place: zero, state: 'waiting', message: 'Which one?' });
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({
      topic: 'mine',
      title: 'api',
      message: 'Which one?',
      click: `https://p.example/?focus=0&n=${zero.gen}`,
    });
  });

  it('costs neither the shell nor the request when the list cannot be sent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { dial, cli, terminal, type, registry } = await serve();
    const zero = await terminal('0');
    const app = await dial('control=1');
    const broken = vi.spyOn(registry, 'titles').mockImplementation(() => {
      throw new Error('no list');
    });
    type('0', "printf '\\a'");
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('no list')));
    expect((await cli({ cmd: 'notify', place: zero, state: 'waiting' })).status).toBe(200);
    broken.mockRestore();
    await cli({ cmd: 'notify', place: zero, state: 'done' });
    await vi.waitFor(() => expect(app.tab('0')?.attention).toEqual({ state: 'done' }));
  });
});

describe('agents in a terminal', () => {
  /** The shell stands in for Claude: a live process of the terminal, which reads from it. */
  const hookOf = (pid: number, place: object) => (event: string, fields: object) => ({
    cmd: 'agent-hook',
    place,
    claudePid: pid,
    claudeStart: procStat(pid)!.start,
    payload: { hook_event_name: event, session_id: 'abc', ...fields },
  });

  it('are listed, marked and typed into, and go with the terminal', async () => {
    const { app: server, dial, cli, get, terminal, registry } = await serve();
    const zero = await terminal('0');
    const app = await dial('control=1');
    const hook = hookOf(registry.terminal('0')!.pid, zero);
    const listed = async () =>
      (await get('/agent/sessions?tab=0', COOKIE)).json<AgentSessionList>().sessions;
    await cli(hook('SessionStart', {}));
    await cli(hook('PermissionRequest', { tool_name: 'Bash' }));
    const waiting = { state: 'waiting', message: 'Permission: Bash' };
    await vi.waitFor(() => expect(app.tab('0')?.attention).toEqual(waiting));
    const [session] = await listed();
    expect(session).toMatchObject({ id: 'abc', ...waiting, canSend: true, active: true });

    // An answer in the terminal fires no hook: looking away, a second question marks it again.
    app.send({ type: 'interact', id: '0', nonce: zero.gen });
    await vi.waitFor(() => expect(app.tab('0')).not.toHaveProperty('attention'));
    await cli(hook('PermissionRequest', { tool_name: 'Write' }));
    await vi.waitFor(() =>
      expect(app.tab('0')?.attention).toEqual({ ...waiting, message: 'Permission: Write' }),
    );

    const pane = await dial('session=0');
    const res = await server.inject({
      method: 'POST',
      url: '/agent/keys',
      headers: { ...COOKIE, host: 'palmux.test', origin: 'http://palmux.test' },
      payload: { tab: '0', reg: session!.reg, id: 'abc', key: '1' },
    });
    expect(res.statusCode, res.body).toBe(204);
    await vi.waitFor(() => expect(pane.bytes()).toContain('1'));
    await vi.waitFor(() => expect(app.tab('0')?.attention?.state).toBe('working'));

    registry.kill('0');
    const { gen } = await terminal('0');
    expect(await listed()).toEqual([]);
    const named = async (nonce: string) =>
      (await get(`/agent/sessions?tab=0&nonce=${nonce}`, COOKIE)).json<unknown>();
    expect(await named(zero.gen)).toEqual({ error: 'another terminal' });
    expect(await named(gen)).toEqual({ sessions: [] });
    await vi.waitFor(() => expect(app.tab('0')?.nonce).toBe(gen));
    expect(app.tab('0')).not.toHaveProperty('attention');
  });

  it('are known by the tty as well, and another one there only when it runs in that shell', async () => {
    const { cli, terminal, registry, get } = await serve();
    await terminal('0');
    const { pid, tty } = await vi.waitFor(() => {
      const shell = registry.terminal('0')!;
      expect(shell.tty).toBeDefined();
      return shell;
    });
    const reg = async (): Promise<string | undefined> =>
      (await get('/agent/sessions?tab=0', COOKIE)).json<AgentSessionList>().sessions[0]?.reg;
    // The process that runs this test started earlier than the shell, which runs in the terminal.
    await cli(hookOf(process.pid, { tty })('SessionStart', {}));
    const stranger = await reg();
    expect(stranger).toBeDefined();
    await cli(hookOf(pid, { tty })('SessionStart', {}));
    expect(await reg()).not.toBe(stranger);
    const shell = await reg();
    await cli(hookOf(process.pid, { tty })('SessionStart', {}));
    expect(await reg()).toBe(shell);
  });

  it('are asked about no more once the server closes', async () => {
    const { app, cli, terminal, registry } = await serve();
    const zero = await terminal('0');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const hook = hookOf(registry.terminal('0')!.pid, zero);
    await cli(hook('SessionStart', {}));
    const socket = join(dir, 'none');
    await cli({
      cmd: 'notify',
      place: { tmux: { socket, sessionId: '$0', pane: '%0' } },
      state: 'done',
    });
    expect(vi.getTimerCount()).toBe(2);
    app.closeSockets();
    await app.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.skipIf(tmuxBinary() === null)(
    'leave nothing to ask tmux once their pane is gone',
    async () => {
      const { cli } = await serve();
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const place = { tmux: { socket: join(dir, 'none'), sessionId: '$0', pane: '%0' } };
      await cli({ cmd: 'notify', place, state: 'done' });
      expect(vi.getTimerCount()).toBe(1);
      await vi.waitFor(() => {
        vi.advanceTimersByTime(2000);
        expect(vi.getTimerCount()).toBe(0);
      });
    },
  );

  it.skipIf(tmuxBinary() === null)(
    'mark the terminal that shows their tmux session, until the pane is gone',
    async () => {
      const { dial, cli, terminal, type } = await serve();
      await terminal('0');
      await terminal('1');
      const app = await dial('control=1');
      const socket = join(dir, 's');
      const tmux = async (...args: string[]): Promise<string> =>
        (await exec(tmuxBinary()!, ['-S', socket, ...args])).stdout.trim();
      undo.push(() => tmux('kill-server').catch(() => {}));
      type('1', `'${tmuxBinary()}' -S ${socket} -f /dev/null new-session -s work`);
      const [sessionId, pane] = await vi.waitFor(
        async () => (await tmux('list-panes', '-a', '-F', '#{session_id} #{pane_id}')).split(' '),
        { timeout: 5000 },
      );
      await vi.waitFor(async () => expect(await tmux('list-clients')).not.toBe(''));
      const place = { tmux: { socket, sessionId, pane } };
      expect((await cli({ cmd: 'notify', place, state: 'waiting' })).status).toBe(200);
      await vi.waitFor(() => expect(app.tab('1')?.attention).toEqual({ state: 'waiting' }));
      expect(app.tab('0')).not.toHaveProperty('attention');
      await tmux('kill-server');
      // The next poll finds the pane gone.
      await vi.waitFor(() => expect(app.tab('1')).not.toHaveProperty('attention'), {
        timeout: 5000,
      });
    },
    15_000,
  );
});

describe('a program that asks the terminal what it is', () => {
  it('is answered once with a window attached, whose own answer is dropped', async () => {
    const { dial, terminal, type } = await serve();
    await terminal('0');
    const pane = await dial('session=0');
    // The program reads for a second after its query, and prints what it read.
    type('0', "stty raw -echo min 0 time 10; printf '\\033[c'; od -An -c; stty sane; echo ov''er");
    await vi.waitFor(() => expect(pane.bytes()).toContain('\x1b[c'));
    pane.ws.send(Buffer.from('\x1b[?62;4;9;22c'));
    await vi.waitFor(() => expect(pane.bytes()).toContain('over'), { timeout: 5000 });
    const read = pane.bytes().replace(/\s+/g, '');
    expect(read.split('033[?62;4;9;22c')).toHaveLength(2);
  }, 10_000);
});
