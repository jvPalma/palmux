// The client of the PTY host and its in-process twin. Cases that need a real host run when the
// global setup built one; ordering and failure cases use a synthetic host that speaks the codec.

import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_APP_CONFIG } from './app-config';
import { linkPtyHost } from './boot';
import { PtySession, prepareRestoreRing, type PtySessionInit } from './pty';
import {
  connectPtyHost,
  hostBinary,
  liveHostPid,
  spawnPtyHost,
  type ConnectPtyHostOptions,
  type PtyHostClient,
  type PtyHostConnection,
  type SessionTransport,
  type SpawnRequest,
} from './pty-host-client';
import { localPtyHost } from './pty-host-local';
import {
  decodeControl,
  encodeControl,
  encodeData,
  FrameDecoder,
  type ControlMsg,
  type HostMsg,
  type HostSession,
} from './pty-host-protocol';
import { createSessionRegistry } from './server';
import { createHintStore, memoryRestoreStore } from './session-restore';
import { memoryGroupsStore, memoryTabsStore, type PersistedTab } from './tabs-store';

const BIN = process.env['PALMUX_PTY_HOST_BIN'];
const HOOKS_BIN = process.env['PALMUX_PTY_HOST_TEST_BIN'];
const hostIt = it.skipIf(!BIN);
const REPO = resolve(import.meta.dirname, '../../..');
const DIR_PREFIX = 'pmx-hc-';
const SCROLLBACK = 512 * 1024;
const MIB = 1024 * 1024;

const dirs: string[] = [];
/** The names of every directory of this run, for the check that nothing outlives it. */
const madeDirs: string[] = [];
const hostDirs: string[] = [];
const clients: PtyHostClient[] = [];
/** The shells of `inProcessHost` that may still run. */
const shells = new Set<number>();
const fakes: { server: Server; sockets: Set<Socket> }[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), DIR_PREFIX));
  dirs.push(dir);
  madeDirs.push(basename(dir));
  return dir;
}

const randomPort = (): number => 45000 + Math.floor(Math.random() * 1000);

function script(body: string, dir = makeDir()): string {
  const path = join(dir, `sh-${Math.random().toString(36).slice(2)}`);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: tmpdir(),
  TERM: 'xterm-256color',
  ...extra,
});

let generations = 0;
function request(shell: string, extra: Partial<SpawnRequest> = {}): SpawnRequest {
  generations += 1;
  return {
    id: String(generations),
    gen: generations.toString(16).padStart(8, '0'),
    shell,
    cwd: tmpdir(),
    env: env(),
    cols: 80,
    rows: 24,
    ...extra,
  };
}

/** What a transport has delivered, and a promise for the moment a marker is in it. */
function collect(transport: SessionTransport) {
  let text = '';
  const waiting = new Set<() => void>();
  const exits: [number, number | null][] = [];
  transport.onData((data) => {
    text += data;
    for (const check of waiting) check();
  });
  transport.onExit((code, signal) => {
    exits.push([code, signal]);
    for (const check of waiting) check();
  });
  const until = <T>(found: () => T | undefined): Promise<T> =>
    new Promise((done) => {
      const check = (): void => {
        const value = found();
        if (value === undefined) return;
        waiting.delete(check);
        done(value);
      };
      waiting.add(check);
      check();
    });
  return {
    exits,
    get text() {
      return text;
    },
    see: (marker: string): Promise<true> => until(() => (text.includes(marker) ? true : undefined)),
    exit: (): Promise<[number, number | null]> => until(() => exits[0]),
  };
}

function mirror(transport: SessionTransport, init: Partial<PtySessionInit> = {}) {
  const { restoreCommand } = transport;
  const session = new PtySession({
    transport,
    cols: 80,
    rows: 24,
    ...(restoreCommand ? { restoreCommand } : {}),
    ...init,
  });
  let text = '';
  const waiting = new Set<() => void>();
  session.attach(
    {},
    '',
    (data) => {
      text += data;
      for (const check of waiting) check();
    },
    () => {},
    () => {},
  );
  return {
    session,
    get text() {
      return text;
    },
    see: (marker: string): Promise<void> =>
      new Promise((done) => {
        const check = (): void => {
          if (!text.includes(marker)) return;
          waiting.delete(check);
          done();
        };
        waiting.add(check);
        check();
      }),
  };
}

/** An in-process host whose shells end with the test, as no host process ends them. */
function inProcessHost(): PtyHostClient {
  const host = localPtyHost();
  return {
    ...host,
    spawn: (request) => {
      const transport = host.spawn(request);
      if (transport.pid) shells.add(transport.pid);
      return transport;
    },
  };
}

const isClient = (result: PtyHostConnection): result is PtyHostClient =>
  result !== null && 'mode' in result;

function hostFixture(scrollbackBytes = SCROLLBACK) {
  const dir = makeDir();
  const port = randomPort();
  hostDirs.push(dir);
  const options = (extra: Partial<ConnectPtyHostOptions> = {}): ConnectPtyHostOptions => ({
    port,
    configDir: dir,
    scrollbackBytes,
    off: false,
    binary: () => BIN ?? null,
    ...extra,
  });
  const connect = async (extra: Partial<ConnectPtyHostOptions> = {}): Promise<PtyHostClient> => {
    const result = await connectPtyHost(options(extra));
    if (!isClient(result)) throw new Error(`no client: ${JSON.stringify(result)}`);
    clients.push(result);
    return result;
  };
  return { dir, port, options, connect };
}

/** The pids of the hosts running over a config directory, whatever their binary is called. */
function hostPids(dir: string): number[] {
  if (!existsSync(dir)) return [];
  const real = realpathSync(dir);
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => {
      try {
        const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
        return argv.includes('--config-dir') && argv.includes(real);
      } catch {
        return false;
      }
    });
}

async function stopHosts(dir: string): Promise<void> {
  for (const pid of hostPids(dir)) {
    process.kill(pid, 'SIGCONT');
    process.kill(pid, 'SIGTERM');
  }
  await vi
    .waitFor(() => expect(hostPids(dir)).toEqual([]), { timeout: 5000, interval: 20 })
    .catch(() => {
      for (const pid of hostPids(dir)) process.kill(pid, 'SIGKILL');
    });
}

const isRunning = (pid: number): boolean => existsSync(`/proc/${pid}`);

async function endShells(): Promise<void> {
  const left = [...shells].filter(isRunning);
  shells.clear();
  for (const pid of left) process.kill(pid, 'SIGKILL');
  await vi.waitFor(() => expect(left.filter(isRunning)).toEqual([]), 5000);
}

/** Lets a fake clock run while real socket traffic keeps flowing. */
async function onFakeClock<T>(pending: Promise<T>, stepMs = 100): Promise<T> {
  const state = { settled: false };
  const watched = pending.finally(() => {
    state.settled = true;
  });
  watched.catch(() => {});
  while (!state.settled) {
    for (let turn = 0; turn < 5; turn++) await new Promise((done) => setImmediate(done));
    if (!state.settled) await vi.advanceTimersByTimeAsync(stepMs);
  }
  return watched;
}

const fakeClock = (): void => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
};

// ── synthetic host ──────────────────────────────────────────────────────────

interface Peer {
  socket: Socket;
  /** Control messages received and not yet taken by `next`. */
  inbox: ControlMsg[];
  /** Every frame received, in order: a control message's type, or `data <kind>`. */
  order: string[];
  hello: Extract<ControlMsg, { type: 'hello' }>;
  closed: Promise<void>;
  send(...frames: Buffer[]): void;
  /** The next control message of a type, among those already received or still to come. */
  next<T extends ControlMsg['type']>(type: T): Promise<Extract<ControlMsg, { type: T }>>;
}

function processStart(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]!;
}

async function fakeHost(
  onPeer: (peer: Peer, index: number) => void,
  record = `${process.pid} ${processStart(process.pid)}\n`,
) {
  const dir = makeDir();
  const port = randomPort();
  const run = join(dir, 'run');
  mkdirSync(run, { mode: 0o700 });
  writeFileSync(join(run, `pty-host-${port}.token`), 'ab'.repeat(32), { mode: 0o600 });
  writeFileSync(join(run, `pty-host-${port}.pid`), record, { mode: 0o600 });
  const peers: Peer[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    const decoder = new FrameDecoder();
    const inbox: ControlMsg[] = [];
    const order: string[] = [];
    const waiting = new Set<() => void>();
    const closed = new Promise<void>((done) => socket.on('close', () => done()));
    let peer: Peer | undefined;
    socket.on('data', (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 1) {
          order.push(`data ${frame.kind}`);
          continue;
        }
        const message = decodeControl(frame.payload);
        order.push(message.type);
        if (!peer && message.type === 'hello') {
          peer = {
            socket,
            inbox,
            order,
            hello: message,
            closed,
            send: (...frames) => {
              socket.write(Buffer.concat(frames));
            },
            next: (type) =>
              new Promise((done) => {
                const check = (): void => {
                  const at = inbox.findIndex((item) => item.type === type);
                  if (at === -1) return;
                  waiting.delete(check);
                  done(inbox.splice(at, 1)[0] as never);
                };
                waiting.add(check);
                check();
              }),
          };
          peers.push(peer);
          onPeer(peer, peers.length - 1);
        } else {
          inbox.push(message);
          for (const check of waiting) check();
        }
      }
    });
  });
  fakes.push({ server, sockets });
  await new Promise<void>((done) => server.listen(join(run, `pty-host-${port}.sock`), done));
  const spawnHost = vi.fn();
  const options = (extra: Partial<ConnectPtyHostOptions> = {}): ConnectPtyHostOptions => ({
    port,
    configDir: dir,
    scrollbackBytes: SCROLLBACK,
    off: false,
    binary: () => '/nonexistent',
    spawnHost,
    ...extra,
  });
  const connect = async (): Promise<PtyHostClient> => {
    const result = await connectPtyHost(options());
    if (!isClient(result)) throw new Error(`no client: ${JSON.stringify(result)}`);
    clients.push(result);
    return result;
  };
  return { dir, port, peers, options, connect, spawnHost };
}

const control = (message: HostMsg): Buffer => encodeControl(message);
const listed = (id: string, gen: string, extra: Partial<HostSession> = {}): HostSession => ({
  id,
  gen,
  cols: 80,
  rows: 24,
  pid: 4321,
  ringBytes: 0,
  trimmed: false,
  modes: [],
  title: '',
  closing: false,
  ...extra,
});
const welcome = (...sessions: HostSession[]): Buffer =>
  control({ type: 'welcome', protocol: 1, scrollbackBytes: SCROLLBACK, sessions });
const ringEnd = (id: string, gen: string): Buffer => control({ type: 'ringEnd', id, gen });
const ready = control({ type: 'ready' });
const live = (id: string, gen: string, bytes: string | number[]): Buffer =>
  encodeData(2, id, gen, Buffer.from(bytes as never));
const ringData = (id: string, gen: string, bytes: string | number[]): Buffer =>
  encodeData(3, id, gen, Buffer.from(bytes as never));
const emptyReplay = (...sessions: HostSession[]): Buffer[] => [
  welcome(...sessions),
  ...sessions.map(({ id, gen }) => ringEnd(id, gen)),
  ready,
];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const client of clients.splice(0)) client.detach();
  await endShells();
  for (const { server, sockets } of fakes.splice(0)) {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
  for (const dir of hostDirs.splice(0)) await stopHosts(dir);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  const left = readdirSync('/proc').filter((name) => {
    if (!/^\d+$/.test(name)) return false;
    try {
      const argv = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0');
      return argv.some((arg) => madeDirs.some((dir) => arg.includes(dir)));
    } catch {
      return false;
    }
  });
  expect(left).toEqual([]);
});

it('has the host binaries the setup meant to build', () => {
  expect(process.env['PALMUX_PTY_HOST_BUILD_ERROR']).toBeUndefined();
});

// ── one interface, both hosts ───────────────────────────────────────────────

const implementations: [string, boolean, () => Promise<PtyHostClient>][] = [
  ['in-process', false, async () => inProcessHost()],
  ['host binary', !BIN, () => hostFixture().connect()],
];

describe.each(implementations)('%s', (_name, skipped, make) => {
  const each = it.skipIf(skipped);

  each('spawns, writes, reads back, resizes and closes', async () => {
    const host = await make();
    const key = request(
      script('stty size; while read -r line; do echo "got $line"; stty size; done'),
    );
    const transport = host.spawn(key);
    const pid = new Promise((done) => transport.onPid(done));
    const output = collect(transport);
    await output.see('24 80');
    await expect(pid).resolves.toMatchObject({ fresh: true, cwdFallback: false });
    expect(transport.pid).toBeGreaterThan(0);
    expect(host.transport(key)).toBe(transport);
    transport.write('héllo\r');
    await output.see('got héllo');
    transport.resize(100, 30);
    transport.write('again\r');
    await output.see('30 100');
    const gone = new Promise((done) => host.onSessionExit((ended) => done(ended)));
    host.close(key);
    expect(await output.exit()).toEqual([0, 1]);
    await expect(gone).resolves.toEqual({ id: key.id, gen: key.gen });
  });

  each.each([
    ['SIGKILL', 'KILL', 9],
    ['SIG40', '40', 40],
  ])('reports an exit by %s', async (_label, signal, number) => {
    const host = await make();
    const output = collect(host.spawn(request(script(`kill -${signal} $$`))));
    expect(await output.exit()).toEqual([0, number]);
  });

  each('reports a missing shell as a failed spawn', async () => {
    const host = await make();
    const transport = host.spawn(request(join(makeDir(), 'no-such-shell')));
    const error = await new Promise<string>((done) => transport.onSpawnFailed(done));
    expect(error).not.toBe('');
  });

  each('falls back from a missing directory to HOME', async () => {
    const host = await make();
    const home = realpathSync(makeDir());
    const transport = host.spawn(
      request(script('pwd -P; read -r x'), { cwd: join(home, 'gone'), env: env({ HOME: home }) }),
    );
    const pid = new Promise((done) => transport.onPid(done));
    await collect(transport).see(home);
    await expect(pid).resolves.toMatchObject({ cwdFallback: true });
  });

  each('refuses to start a session twice, and leaves its shell alone', async () => {
    const host = await make();
    const key = request(script('read -r line; echo "got $line"; exit 3'));
    const first = host.spawn(key);
    const output = collect(first);
    const second = host.spawn({ ...key, shell: script('echo intruder') });
    const refused = new Promise((done) => second.onSpawnFailed(done));
    await expect(refused).resolves.toBe('id in use');
    second.write('from the second\r');
    second.kill();
    expect(host.transport(key)).toBe(first);
    first.write('one\r');
    expect(await output.exit()).toEqual([3, null]);
    expect(output.text).toContain('got one');
  });

  each('refuses a write over the frame limit whole', async () => {
    const host = await make();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = join(makeDir(), 'got');
    const transport = host.spawn(
      request(script('stty raw -echo; printf READY; head -c 4 > "$OUT"; printf DONE; sleep 30'), {
        env: env({ OUT: out }),
      }),
    );
    const output = collect(transport);
    await output.see('READY');
    expect(() => transport.write('x'.repeat(9 * MIB))).not.toThrow();
    expect(warn).toHaveBeenCalledWith(`palmux: input refused: ${9 * MIB} bytes is over the limit`);
    transport.write('END!');
    await output.see('DONE');
    expect(readFileSync(out, 'utf8')).toBe('END!');
  });

  each('starts no shell for a restore command with a control character in it', async () => {
    const host = await make();
    const started = join(makeDir(), 'started');
    const shell = script(`: > ${started}; read -r x`);
    for (const restoreCommand of ['ls\rrm x', 'ls\x7f']) {
      const key = request(shell, { restoreCommand });
      const transport = host.spawn(key);
      const failed = new Promise((done) => transport.onSpawnFailed(done));
      await expect(failed).resolves.toContain('restoreCommand');
      expect(transport.restoreCommand).toBeUndefined();
      expect(host.transport(key)).toBeUndefined();
    }
    // Whatever was started before this one would have run by the time it ends.
    await collect(host.spawn(request(script('exit 0')))).exit();
    expect(existsSync(started)).toBe(false);
  });

  each(
    'tells who listens for the exit alone, and keeps the output for a later listener',
    async () => {
      const host = await make();
      const transport = host.spawn(request(script('echo bye; exit 4')));
      const exit = new Promise((done) => transport.onExit((...how) => done(how)));
      await expect(exit).resolves.toEqual([4, null]);
      await collect(transport).see('bye');
    },
  );

  each('types the restore command once', async () => {
    const host = await make();
    const transport = host.spawn(
      request(script('echo READY; while read -r line; do eval "$line"; done'), {
        restoreCommand: 'echo typed-$((1+1))',
      }),
    );
    const view = mirror(transport);
    await view.see('typed-2');
    transport.write('echo end\r');
    await view.see('end\r\n');
    expect(view.text.split('typed-2')).toHaveLength(2);
  });

  each('gives the shell the restore command before what was typed ahead of it', async () => {
    const host = await make();
    const view = mirror(
      host.spawn(
        request(script('while read -r line; do echo "got $line"; done'), {
          restoreCommand: 'tmux attach',
        }),
      ),
    );
    view.session.write('x');
    view.session.write('yz\r');
    await view.see('got xyz');
    // Apart from what the terminal echoes.
    expect(view.text.match(/got [^\r]*/g)).toEqual(['got tmux attach', 'got xyz']);
  });
});

hostIt('builds a byte-identical mirror over either host', async () => {
  const shell = script(
    [
      "printf '\\033]0;parity title\\007\\033[?2004h\\033[?1000h\\033[?1006h'",
      "printf 'h\\303\\251llo \\342\\202\\254\\n\\033[31mred\\033[0m\\n'",
      "printf '\\033[?25l\\033[?25hDONE\\n'",
      'read -r x',
    ].join('\n'),
  );
  const snapshots: string[] = [];
  for (const host of [inProcessHost(), await hostFixture().connect()]) {
    const view = mirror(host.spawn(request(shell)));
    await view.see('DONE\r\n');
    snapshots.push(view.session.snapshot().toString('base64'));
    expect(view.session.title).toBe('parity title');
  }
  expect(snapshots[1]).toBe(snapshots[0]);
});

// ── the host binary ─────────────────────────────────────────────────────────

hostIt('lists a session again after the server reconnects', async () => {
  const host = hostFixture(4096);
  const first = await host.connect();
  expect(first.sessions).toEqual([]);
  expect(first.hostScrollbackBytes).toBe(4096);
  const key = request(
    script(
      "printf '\\033]2;kept\\007\\033[?2004h'; i=0; while [ $i -lt 500 ]; do echo line-$i; i=$((i+1)); done; echo END; read -r x",
    ),
  );
  const transport = first.spawn(key);
  await collect(transport).see('END');
  const { pid } = transport;
  first.detach();

  const second = await host.connect();
  expect(second.mode).toEqual({ type: 'process', pid: liveHostPid(host.dir, host.port) });
  expect(second.sessions).toHaveLength(1);
  const session = second.sessions[0]!;
  expect(session).toMatchObject({
    id: key.id,
    gen: key.gen,
    pid,
    cols: 80,
    rows: 24,
    trimmed: true,
    title: 'kept',
    closing: false,
  });
  expect(session.modes).toContainEqual([2004, true]);
  expect(session.ring.toString()).toContain('END');
  expect(second.ring(key)?.prefix).toEqual(session.ring);
  const again = second.transport(key)!;
  const found = new Promise((done) => again.onPid(done));
  await expect(found).resolves.toEqual({ pid, fresh: false, cwdFallback: false });
  const output = collect(again);
  again.write('bye\r');
  expect(await output.exit()).toEqual([0, null]);
});

hostIt('lists a restored terminal with its saved ring first', async () => {
  const host = hostFixture();
  const first = await host.connect();
  const restoreRing = prepareRestoreRing(Buffer.from('saved output\r\n'));
  const key = request(script('echo NEW; read -r x'), { restoreRing });
  await collect(first.spawn(key)).see('NEW');
  first.detach();
  const second = await host.connect();
  const ring = second.sessions[0]!.ring;
  expect(ring.subarray(0, restoreRing.length)).toEqual(restoreRing);
  expect(ring.toString()).toContain('NEW');
});

hostIt(
  'restores the newest bytes of a saved ring far larger than the scrollback',
  async () => {
    const host = hostFixture();
    const client = await host.connect();
    const lost = vi.fn();
    client.onClose(lost);
    const saved = Buffer.alloc(80 * MIB, `${'x'.repeat(63)}\n`);
    saved.write('NEWEST-LINE\n', saved.length - 12);
    const restoreRing = prepareRestoreRing(saved, Math.min(SCROLLBACK, client.hostScrollbackBytes));
    const key = request(script('echo ALIVE; read -r x'), { restoreRing });
    await collect(client.spawn(key)).see('ALIVE');
    client.detach();
    const second = await host.connect();
    const ring = second.sessions[0]!.ring.toString();
    expect(ring).toContain('NEWEST-LINE');
    expect(ring).toContain('── restored ──');
    expect(ring.length).toBeLessThanOrEqual(SCROLLBACK);
    expect(lost).not.toHaveBeenCalled();
  },
  30_000,
);

it.skipIf(!BIN || !HOOKS_BIN)('shuts a host of another protocol down', async () => {
  const host = hostFixture();
  const result = await connectPtyHost(
    host.options({
      binary: () => HOOKS_BIN ?? null,
      spawnHost: (bin, args, log) => spawnPtyHost(bin, [...args, '--protocol-override', '2'], log),
    }),
  );
  expect(result).toEqual({ incompatible: true });
  await vi.waitFor(() => expect(hostPids(host.dir)).toEqual([]), { timeout: 4000 });
});

hostIt('starts a host once, and only when none answers', async () => {
  const host = hostFixture();
  const spawnHost = vi.fn(spawnPtyHost);
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const first = await host.connect({ spawnHost });
  const dir = realpathSync(host.dir);
  const [pid] = hostPids(host.dir);
  const sock = join(dir, 'run', `pty-host-${host.port}.sock`);
  expect(info.mock.calls).toEqual([
    [`palmux: pty-host started pid=${pid} sock=${sock} bin=${BIN}`],
  ]);
  expect(spawnHost).toHaveBeenCalledTimes(1);
  expect(spawnHost).toHaveBeenCalledWith(
    BIN,
    ['--port', String(host.port), '--config-dir', dir, '--scrollback-bytes', String(SCROLLBACK)],
    join(dir, 'pty-host.log'),
  );
  expect(first.mode).toEqual({ type: 'process', pid: hostPids(host.dir)[0] });
  first.detach();
  await host.connect({ spawnHost });
  expect(spawnHost).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledTimes(1);
});

hostIt('uses a live host although there is no binary to start', async () => {
  const host = hostFixture();
  const first = await host.connect();
  first.detach();
  const second = await host.connect({ binary: () => null });
  expect(second.mode).toEqual(first.mode);
});

hostIt(
  'has a name the scripts recognise through a renamed binary and a linked folder',
  async () => {
    const host = hostFixture();
    const renamed = join(makeDir(), 'some-other-name');
    copyFileSync(BIN!, renamed);
    chmodSync(renamed, 0o755);
    const link = join(makeDir(), 'linked');
    symlinkSync(host.dir, link);
    const client = await host.connect({ configDir: link, binary: () => renamed });
    if (client.mode.type !== 'process') throw new Error('not a host process');
    execFileSync('bash', [
      '-c',
      'REPO=$1; . "$REPO/scripts/palmux-env.sh"; palmux_is_pty_host "$2" "$3"',
      'bash',
      REPO,
      String(client.mode.pid),
      realpathSync(host.dir),
    ]);
  },
);

hostIt(
  'never replaces a suspended host, and gets its shells back when it resumes',
  async () => {
    const host = hostFixture();
    const first = await host.connect();
    const key = request(script('echo UP; read -r x'));
    const transport = first.spawn(key);
    await collect(transport).see('UP');
    if (first.mode.type !== 'process') throw new Error('not a host process');
    const { pid } = first.mode;
    first.detach();
    process.kill(pid, 'SIGSTOP');

    const spawnHost = vi.fn(spawnPtyHost);
    fakeClock();
    const silent = await onFakeClock(connectPtyHost(host.options({ spawnHost })));
    vi.useRealTimers();
    expect(silent).toEqual({ unreachable: { pid } });
    expect(spawnHost).not.toHaveBeenCalled();

    process.kill(pid, 'SIGCONT');
    const again = await host.connect({ spawnHost });
    const superseded = vi.fn();
    again.onSuperseded(superseded);
    expect(again.sessions.map(({ id, gen }) => ({ id, gen }))).toEqual([
      { id: key.id, gen: key.gen },
    ]);
    const output = collect(again.transport(key)!);
    again.transport(key)!.write('bye\r');
    expect(await output.exit()).toEqual([0, null]);
    expect(superseded).not.toHaveBeenCalled();
    expect(spawnHost).not.toHaveBeenCalled();
  },
  20_000,
);

hostIt('hands the host to a second client and tells the first once', async () => {
  const host = hostFixture();
  const first = await host.connect();
  const superseded = vi.fn();
  const lost = vi.fn();
  const told = new Promise<void>((done) => first.onSuperseded(done));
  first.onSuperseded(superseded);
  first.onClose(lost);
  const second = await host.connect();
  await told;
  await collect(second.spawn(request(script('echo mine; read -r x')))).see('mine');
  expect(superseded).toHaveBeenCalledTimes(1);
  expect(lost).not.toHaveBeenCalled();
});

hostIt(
  'delivers a 7 MiB write whole and in order',
  async () => {
    const host = hostFixture();
    const client = await host.connect();
    const out = join(makeDir(), 'got');
    const size = 7 * MIB;
    const payload = Array.from({ length: size / 16 }, (_, i) => `${String(i).padStart(15, '0')}\n`)
      .join('')
      .slice(0, size);
    const transport = client.spawn(
      request(
        script(`stty raw -echo; printf READY; head -c ${size} > "$OUT"; printf DONE; sleep 30`),
        {
          env: env({ OUT: out }),
        },
      ),
    );
    const output = collect(transport);
    await output.see('READY');
    transport.write(payload);
    await output.see('DONE');
    expect(readFileSync(out).equals(Buffer.from(payload))).toBe(true);
  },
  30_000,
);

hostIt(
  'never leaves a partial line at a program that is not reading',
  async () => {
    const host = hostFixture();
    const client = await host.connect();
    const dir = makeDir();
    const out = join(dir, 'got');
    const go = join(dir, 'go');
    const fits = `${'a'.repeat(1023)}\n`.repeat(6 * 1024);
    const tooMuch = `${'b'.repeat(1023)}\n`.repeat(4 * 1024);
    const transport = client.spawn(
      request(
        script(
          'stty raw -echo; printf READY; while [ ! -e "$GO" ]; do sleep 0.02; done; head -n "$WANT" > "$OUT"; printf DONE; sleep 30',
        ),
        { env: env({ OUT: out, GO: go, WANT: String(6 * 1024 + 1) }) },
      ),
    );
    const output = collect(transport);
    await output.see('READY');
    const other = client.spawn(request(script('read -r x; echo seen; sleep 30')));
    const seen = collect(other);
    transport.write(fits);
    transport.write(tooMuch);
    transport.write('short\n');
    // One connection carries all input in order: once this is read, the host has the writes above.
    other.write('x\r');
    await seen.see('seen');
    writeFileSync(go, '');
    await output.see('DONE');
    expect(readFileSync(out).equals(Buffer.from(`${fits}short\n`))).toBe(true);
  },
  30_000,
);

// ── finding a host ──────────────────────────────────────────────────────────

describe('the binary lookup', () => {
  it('takes PALMUX_PTY_HOST_BIN as final, and nothing when the host is off', () => {
    const file = script('exit 0');
    vi.stubEnv('PALMUX_PTY_HOST', '');
    vi.stubEnv('PALMUX_PTY_HOST_BIN', file);
    expect(hostBinary()).toBe(file);
    vi.stubEnv('PALMUX_PTY_HOST_BIN', `${file}-gone`);
    expect(hostBinary()).toBeNull();
    vi.stubEnv('PALMUX_PTY_HOST_BIN', file);
    vi.stubEnv('PALMUX_PTY_HOST', 'off');
    expect(hostBinary()).toBeNull();
  });

  hostIt('finds the build of this checkout', () => {
    vi.stubEnv('PALMUX_PTY_HOST', '');
    vi.stubEnv('PALMUX_PTY_HOST_BIN', undefined);
    expect(hostBinary()).toBe(BIN);
  });
});

describe('the recorded host', () => {
  const recorded = (record: string | null): number | null => {
    const dir = makeDir();
    mkdirSync(join(dir, 'run'));
    if (record !== null) writeFileSync(join(dir, 'run', 'pty-host-45000.pid'), record);
    return liveHostPid(dir, 45000);
  };

  it('counts as running when its record cannot be read', async () => {
    const dir = makeDir();
    // A read of a directory fails for every user, root too.
    mkdirSync(join(dir, 'run', 'pty-host-45000.pid'), { recursive: true });
    expect(liveHostPid(dir, 45000)).toBe(0);
  });

  it.each([
    ['its record', 'pid', false],
    ['its record, with the host off', 'pid', true],
    ['its token, and nothing is recorded', 'token', false],
  ])('is never replaced when nobody can read %s', async (_label, name, off) => {
    const host = hostFixture();
    mkdirSync(join(host.dir, 'run', `pty-host-${host.port}.${name}`), { recursive: true });
    const spawnHost = vi.fn();
    fakeClock();
    const result = await onFakeClock(
      connectPtyHost(host.options({ off, binary: () => '/bin/true', spawnHost })),
    );
    expect(result).toEqual({ unreachable: { pid: 0 } });
    expect(spawnHost).not.toHaveBeenCalled();
  });

  it('is replaced once it is gone, although its token cannot be read', async () => {
    const host = hostFixture();
    const run = join(host.dir, 'run', `pty-host-${host.port}`);
    mkdirSync(`${run}.token`, { recursive: true });
    writeFileSync(`${run}.pid`, '2147483647 1\n');
    const spawnHost = vi.fn();
    fakeClock();
    await onFakeClock(connectPtyHost(host.options({ binary: () => '/bin/true', spawnHost })));
    expect(spawnHost).toHaveBeenCalledTimes(1);
  });

  it('is running only as the very process that was recorded', () => {
    const start = processStart(process.pid);
    expect(recorded(`${process.pid} ${start}\n`)).toBe(process.pid);
    expect(recorded(`${process.pid} ${Number(start) + 1}\n`)).toBeNull();
    expect(recorded('2147483647 1\n')).toBeNull();
    expect(recorded('not a record')).toBeNull();
    expect(recorded(null)).toBeNull();
  });

  it('is gone once it is a zombie', async () => {
    // The shell becomes `sleep`, which never reaps the child it started.
    const parent = spawn('sh', ['-c', 'true & echo $!; exec sleep 30'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const pid = Number(await new Promise((done) => parent.stdout.once('data', done)));
      const state = (): string => readFileSync(`/proc/${pid}/stat`, 'utf8');
      await vi.waitFor(() => expect(state()).toContain(') Z '));
      expect(recorded(`${pid} ${processStart(pid)}\n`)).toBeNull();
    } finally {
      parent.kill('SIGKILL');
    }
  });
});

describe('with the host off', () => {
  const session = listed('1', 'aaaaaaaa');
  const exited = listed('2', 'bbbbbbbb', { exit: { code: 0, signal: null } });

  it('still uses a running host that holds shells, and says why', async () => {
    const host = await fakeHost((peer) => peer.send(...emptyReplay(session, exited)));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await connectPtyHost(host.options({ off: true }));
    expect(isClient(result)).toBe(true);
    if (isClient(result)) clients.push(result);
    expect(warn).toHaveBeenCalledWith(
      `palmux: PALMUX_PTY_HOST=off ignored, pty-host ${process.pid} still holds 1 shells (scripts/stop.sh --all ends them)`,
    );
  });

  it('leaves a host that holds none', async () => {
    const host = await fakeHost((peer) => peer.send(...emptyReplay()));
    await expect(connectPtyHost(host.options({ off: true }))).resolves.toBeNull();
    await host.peers[0]!.closed;
    expect(host.spawnHost).not.toHaveBeenCalled();
  });

  it('hands over the exits nobody has processed, from a host with no shell left', async () => {
    const host = await fakeHost((peer) => peer.send(...emptyReplay(exited)));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await connectPtyHost(host.options({ off: true }));
    if (result === null || !('exited' in result)) throw new Error(JSON.stringify(result));
    clients.push(result.exited);
    expect(result.exited.sessions).toMatchObject([
      { id: '2', gen: 'bbbbbbbb', exit: { exitCode: 0, signal: null } },
    ]);
    result.exited.forget({ id: '2', gen: 'bbbbbbbb' });
    await expect(host.peers[0]!.next('forget')).resolves.toMatchObject({ id: '2' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('uses a host that answers although its record is gone', async () => {
    const host = await fakeHost((peer) => peer.send(...emptyReplay(session)), '2147483647 1\n');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await connectPtyHost(host.options({ off: true }));
    expect(isClient(result)).toBe(true);
    if (isClient(result)) clients.push(result);
  });

  it('starts none when no host answers', async () => {
    vi.stubEnv('PALMUX_PTY_HOST', 'off');
    const host = hostFixture();
    const spawnHost = vi.fn();
    const { off: _off, ...options } = host.options({ binary: () => '/bin/true', spawnHost });
    await expect(connectPtyHost(options)).resolves.toBeNull();
    expect(spawnHost).not.toHaveBeenCalled();
    expect(existsSync(join(host.dir, 'run'))).toBe(false);
  });
});

describe('without a host', () => {
  it('resolves null when there is no binary', async () => {
    const host = hostFixture();
    await expect(connectPtyHost(host.options({ binary: () => null }))).resolves.toBeNull();
  });

  it('names the log of what it starts when that never answers', async () => {
    const host = hostFixture();
    const spawnHost = vi.fn();
    fakeClock();
    const result = await onFakeClock(
      connectPtyHost(host.options({ binary: () => '/bin/true', spawnHost })),
    );
    const logPath = join(realpathSync(host.dir), 'pty-host.log');
    expect(result).toEqual({ notStarted: { logPath } });
    expect(spawnHost).toHaveBeenCalledTimes(1);
  });

  it('does not call a binary that could not be run a missing one', async () => {
    const host = hostFixture();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spawnHost = vi.fn(() => {
      throw new Error('no log');
    });
    const result = await connectPtyHost(host.options({ binary: () => '/bin/true', spawnHost }));
    const logPath = join(realpathSync(host.dir), 'pty-host.log');
    expect(result).toEqual({ notStarted: { logPath } });
    expect(warn.mock.calls).toEqual([['palmux: could not start /bin/true: Error: no log']]);
  });

  hostIt(
    'runs shells itself beside a binary that refuses to start, and says where it says why',
    async () => {
      vi.stubEnv('PALMUX_PTY_HOST', '');
      const host = hostFixture();
      mkdirSync(join(host.dir, 'run'));
      chmodSync(join(host.dir, 'run'), 0o755);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const registry = createSessionRegistry(
        DEFAULT_APP_CONFIG,
        memoryTabsStore(),
        memoryGroupsStore(),
        null,
        memoryRestoreStore(),
        createHintStore(makeDir()),
      );
      linkPtyHost({
        registry,
        connect: () => connectPtyHost(host.options()),
        onSuperseded: () => {},
      });
      await vi.waitFor(() => expect(registry.hostMode()).toEqual({ type: 'in-process' }), 10_000);
      const logPath = join(realpathSync(host.dir), 'pty-host.log');
      expect(warn.mock.calls).toEqual([
        [
          `palmux: pty-host did not start (see ${logPath}), PTYs run in-process (shells end with the server)`,
        ],
      ]);
      expect(readFileSync(logPath, 'utf8')).toContain('run directory must be owned by this user');
    },
    15_000,
  );
});

const modeOf = (dir: string): number => statSync(dir).mode & 0o7777;

describe('a config directory others may write to', () => {
  hostIt('loses only those bits before a host is started, through a link too', async () => {
    const host = hostFixture();
    chmodSync(host.dir, 0o1777);
    const link = join(makeDir(), 'linked');
    symlinkSync(host.dir, link);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const client = await host.connect({ configDir: link });
    expect(client.mode.type).toBe('process');
    expect(modeOf(host.dir)).toBe(0o1755);
    const said = info.mock.calls.map(([line]) => String(line));
    expect(said.filter((line) => line.includes('write access'))).toEqual([
      `palmux: removed group and other write access from ${realpathSync(host.dir)}, the pty-host refuses it`,
    ]);
  });

  it('is left as it is when no host is started', async () => {
    const host = hostFixture();
    chmodSync(host.dir, 0o775);
    const spawnHost = vi.fn();
    await connectPtyHost(host.options({ off: true, spawnHost }));
    await connectPtyHost(host.options({ binary: () => null, spawnHost }));
    expect(modeOf(host.dir)).toBe(0o775);
  });

  it('is reported when it cannot be changed, and the host is tried all the same', async () => {
    const host = hostFixture();
    chmodSync(host.dir, 0o775);
    vi.resetModules();
    vi.doMock('node:fs', async (original) => ({
      ...(await original<typeof import('node:fs')>()),
      chmodSync: () => {
        throw new Error('read-only file system');
      },
    }));
    const fresh = await import('./pty-host-client');
    vi.doUnmock('node:fs');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spawnHost = vi.fn();
    fakeClock();
    await onFakeClock(fresh.connectPtyHost(host.options({ binary: () => '/bin/true', spawnHost })));
    expect(spawnHost).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([
      [
        `palmux: could not remove group and other write access from ${realpathSync(host.dir)}: Error: read-only file system`,
      ],
    ]);
  });
});

describe('closing an in-process shell', () => {
  it('kills one that ignores SIGHUP after three seconds', async () => {
    const host = inProcessHost();
    const key = request(script("trap '' HUP; printf READY; exec sleep 30"));
    const output = collect(host.spawn(key));
    await output.see('READY');
    fakeClock();
    // Watched where it is sent: an exit takes real time to arrive, so none yet proves nothing.
    const signal = vi.spyOn(process, 'kill');
    host.close(key);
    await vi.advanceTimersByTimeAsync(2999);
    expect(signal.mock.calls.map((call) => call[1])).toEqual(['SIGHUP']);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.mock.calls.map((call) => call[1])).toEqual(['SIGHUP', 'SIGKILL']);
    expect(await output.exit()).toEqual([0, 9]);
  });
});

it('gives an in-process shell no more input once it is being closed', async () => {
  const host = inProcessHost();
  const key = request(
    script('trap \'\' HUP; printf READY; while read -r line; do echo "got $line"; done'),
    { restoreCommand: 'restored' },
  );
  const transport = host.spawn(key);
  const output = collect(transport);
  await output.see('READY');
  fakeClock();
  const { session } = mirror(transport);
  session.write('held\r');
  host.close(key);
  transport.write('typed\r');
  // Past the delay of the restore command, and up to the SIGKILL.
  await vi.advanceTimersByTimeAsync(3000);
  expect(await output.exit()).toEqual([0, 9]);
  expect(output.text).toBe('READY');
});

// ── ordering and failures, against a synthetic host ─────────────────────────

describe('a validated inventory', () => {
  it('is no inventory once the read that carried ready also names another server', async () => {
    const host = await fakeHost((peer) =>
      peer.send(...emptyReplay(listed('1', 'aaaaaaaa')), control({ type: 'superseded' })),
    );
    await expect(connectPtyHost(host.options())).resolves.toEqual({ superseded: true });
    expect(host.peers).toHaveLength(1);
  });

  it('holds output, a title and an exit from the read that carried ready', async () => {
    const host = await fakeHost((peer) =>
      peer.send(
        ...emptyReplay(listed('1', 'aaaaaaaa')),
        live('1', 'aaaaaaaa', 'hello'),
        control({ type: 'title', id: '1', gen: 'aaaaaaaa', title: 'named' }),
        control({ type: 'exit', id: '1', gen: 'aaaaaaaa', code: null, signal: 'SIGKILL' }),
      ),
    );
    const client = await host.connect();
    const transport = client.transport({ id: '1', gen: 'aaaaaaaa' })!;
    const events: unknown[] = [];
    const exited = new Promise<void>((done) => {
      transport.onData((data) => events.push(['data', data]));
      transport.onExit((code, signal) => {
        events.push(['exit', code, signal]);
        done();
      });
      transport.onTitle!((title) => events.push(['title', title]));
    });
    const ended = new Promise((done) => client.onSessionExit((key, exit) => done([key, exit])));
    await exited;
    expect(events).toEqual([
      ['data', 'hello'],
      ['title', 'named'],
      ['exit', 0, 9],
    ]);
    await expect(ended).resolves.toEqual([
      { id: '1', gen: 'aaaaaaaa' },
      { exitCode: 0, signal: 9 },
    ]);
    expect(client.sessions[0]!.exit).toEqual({ exitCode: 0, signal: 9 });
  });

  it('gives a title to who listens for nothing else', async () => {
    const host = await fakeHost((peer) =>
      peer.send(
        ...emptyReplay(listed('1', 'aaaaaaaa')),
        live('1', 'aaaaaaaa', 'hello'),
        control({ type: 'title', id: '1', gen: 'aaaaaaaa', title: 'named' }),
      ),
    );
    const client = await host.connect();
    const transport = client.transport({ id: '1', gen: 'aaaaaaaa' })!;
    await expect(new Promise((done) => transport.onTitle!(done))).resolves.toBe('named');
    await collect(transport).see('hello');
  });

  it('reports an exit from before ready with the inventory only, a later one as an event', async () => {
    const host = await fakeHost((peer) =>
      peer.send(
        welcome(listed('1', 'aaaaaaaa'), listed('2', 'bbbbbbbb')),
        ringEnd('1', 'aaaaaaaa'),
        control({ type: 'exit', id: '1', gen: 'aaaaaaaa', code: 1, signal: null }),
        ringEnd('2', 'bbbbbbbb'),
        ready,
        control({ type: 'exit', id: '2', gen: 'bbbbbbbb', code: 2, signal: null }),
      ),
    );
    const client = await host.connect();
    const ended: unknown[] = [];
    client.onSessionExit((key, exit) => ended.push([key.id, exit.exitCode]));
    await vi.waitFor(() => expect(ended).not.toEqual([]));
    expect(ended).toEqual([['2', 2]]);
    // A reconcile pass still under way reads the later one here too.
    expect(client.sessions.map((session) => session.exit?.exitCode)).toEqual([1, 2]);
  });

  it('keeps a character that the ring ends inside, and writes it once', async () => {
    const euro = [0xe2, 0x82, 0xac];
    const host = await fakeHost((peer) =>
      peer.send(
        welcome(listed('1', 'aaaaaaaa', { ringBytes: 4 })),
        ringData('1', 'aaaaaaaa', [0x61, 0x62, euro[0]!, euro[1]!]),
        ringEnd('1', 'aaaaaaaa'),
        ready,
        live('1', 'aaaaaaaa', [euro[2]!, 0x21, euro[0]!]),
        live('1', 'aaaaaaaa', [euro[1]!, euro[2]!]),
      ),
    );
    const client = await host.connect();
    const session = client.sessions[0]!;
    expect(session.ring).toEqual(Buffer.from('ab'));
    expect(client.ring(session)).toEqual({
      prefix: Buffer.from('ab'),
      suffix: Buffer.from([0xe2, 0x82]),
    });
    const view = mirror(client.transport(session)!, { ring: session.ring });
    await view.see('€!€');
    expect(view.session.snapshot()).toEqual(Buffer.from('ab€!€'));
  });

  it.each([
    ['a byte that starts nothing', [0xff]],
    ['an overlong start', [0xe0, 0x80]],
    ['a start past the last code point', [0xf4, 0x90]],
    ['half a surrogate', [0xed, 0xa0]],
    ['a whole byte order mark', [0xef, 0xbb, 0xbf]],
  ])('keeps %s at the end of a ring', async (_label, end) => {
    const bytes = [0x61, ...end];
    const host = await fakeHost((peer) =>
      peer.send(
        welcome(listed('1', 'aaaaaaaa', { ringBytes: bytes.length })),
        ringData('1', 'aaaaaaaa', bytes),
        ringEnd('1', 'aaaaaaaa'),
        ready,
        live('1', 'aaaaaaaa', '!'),
      ),
    );
    const client = await host.connect();
    const session = client.sessions[0]!;
    expect(client.ring(session)!.suffix).toHaveLength(0);
    const view = mirror(client.transport(session)!, { ring: session.ring });
    await view.see('!');
    expect(view.session.snapshot()).toEqual(Buffer.from([...bytes, 0x21]));
  });

  const good = (): Buffer[] => emptyReplay(listed('1', 'aaaaaaaa'));
  const three = (): Buffer => welcome(listed('1', 'aaaaaaaa', { ringBytes: 3 }));
  const bad: [string, () => Buffer[]][] = [
    ['a chunk of another generation', () => [three(), ringData('1', 'ffffffff', 'abc')]],
    ['more ring than advertised', () => [three(), ringData('1', 'aaaaaaaa', 'abcd')]],
    [
      'less ring than advertised',
      () => [three(), ringData('1', 'aaaaaaaa', 'ab'), ringEnd('1', 'aaaaaaaa'), ready],
    ],
    ['a second ringEnd', () => [...good().slice(0, 2), ringEnd('1', 'aaaaaaaa'), ready]],
    [
      'a chunk after ringEnd',
      () => [
        three(),
        ringData('1', 'aaaaaaaa', 'abc'),
        ringEnd('1', 'aaaaaaaa'),
        ringData('1', 'aaaaaaaa', 'd'),
        ready,
      ],
    ],
    ['a chunk before the welcome', () => [ringData('1', 'aaaaaaaa', 'abc'), ...good()]],
    ['an early ready', () => [three(), ready]],
    ['the end of an unadvertised ring', () => [welcome(), ringEnd('2', 'bbbbbbbb'), ready]],
    ['one id twice', () => emptyReplay(listed('1', 'aaaaaaaa'), listed('1', 'bbbbbbbb'))],
    ['a frame that is no frame', () => [Buffer.from([0, 0, 0, 0])]],
    [
      'an answer nobody asked for, right after ready',
      () => [...good(), control({ type: 'renamed', id: '1', gen: 'aaaaaaaa', newId: '3' })],
    ],
  ];

  it.each(bad)('asks the same host again after %s', async (_label, replay) => {
    const host = await fakeHost((peer, index) => peer.send(...(index === 0 ? replay() : good())));
    fakeClock();
    const client = await onFakeClock(host.connect());
    expect(host.peers).toHaveLength(2);
    await host.peers[0]!.closed;
    expect(client.sessions.map((session) => session.id)).toEqual(['1']);
    expect(host.spawnHost).not.toHaveBeenCalled();
  });

  it('publishes nothing and starts nothing while every replay is invalid', async () => {
    const host = await fakeHost((peer) => peer.send(three(), ready));
    fakeClock();
    const result = await onFakeClock(connectPtyHost(host.options()));
    expect(result).toEqual({ unreachable: { pid: process.pid } });
    expect(host.peers.length).toBeGreaterThan(1);
    expect(host.spawnHost).not.toHaveBeenCalled();
  });

  it('keeps one connection to a silent host, and takes its answer later', async () => {
    const host = await fakeHost(() => {});
    fakeClock();
    await expect(onFakeClock(connectPtyHost(host.options()))).resolves.toEqual({
      unreachable: { pid: process.pid },
    });
    await expect(onFakeClock(connectPtyHost(host.options()))).resolves.toEqual({
      unreachable: { pid: process.pid },
    });
    expect(host.peers).toHaveLength(1);
    host.peers[0]!.send(...good());
    const client = await onFakeClock(host.connect());
    expect(client.sessions).toHaveLength(1);
    expect(host.peers).toHaveLength(1);
    expect(host.spawnHost).not.toHaveBeenCalled();
  });

  it('reports a takeover that answers the hello', async () => {
    const host = await fakeHost((peer) => peer.send(control({ type: 'superseded' })));
    await expect(connectPtyHost(host.options())).resolves.toEqual({ superseded: true });
  });

  it('gives a host of another protocol five seconds to leave', async () => {
    let greeted: (peer: Peer) => void;
    const arrived = new Promise<Peer>((done) => {
      greeted = done;
    });
    const host = await fakeHost((peer) => {
      peer.send(control({ type: 'welcome', protocol: 2, sessions: [] }));
      greeted(peer);
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    fakeClock();
    const result = connectPtyHost(host.options());
    const settled = vi.fn();
    void result.then(settled);
    await (await arrived).next('shutdown');
    expect(info.mock.calls).toEqual([['palmux: pty-host incompatible protocol=2, cold restore']]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ incompatible: true });
  });

  it('calls a host of another protocol incompatible although it keeps talking', async () => {
    let greeted: (peer: Peer) => void;
    const arrived = new Promise<Peer>((done) => {
      greeted = done;
    });
    const host = await fakeHost((peer) => {
      peer.send(control({ type: 'welcome', protocol: 2, sessions: [] }));
      greeted(peer);
    });
    fakeClock();
    const result = connectPtyHost(host.options());
    const peer = await arrived;
    await peer.next('shutdown');
    peer.send(ready);
    await expect(onFakeClock(result)).resolves.toEqual({ incompatible: true });
  });

  it('presents one owner, and reconnect only once a host has answered', async () => {
    vi.resetModules();
    const fresh = await import('./pty-host-client');
    const host = await fakeHost((peer) => peer.send(...good()));
    for (let i = 0; i < 2; i++) {
      const client = await fresh.connectPtyHost(host.options());
      if (isClient(client)) client.detach();
    }
    const [first, second] = host.peers.map((peer) => peer.hello);
    expect(first).toMatchObject({ reconnect: false, protocol: 1, token: 'ab'.repeat(32) });
    expect(second).toMatchObject({ reconnect: true, owner: first!.owner });
    expect(first!.owner).toMatch(/^[0-9a-f]{16}$/);
  });

  // The host names its owner before it writes a byte, so a cut welcome was an accepted hello. One
  // that closes without a byte accepted nobody.
  it.each([
    ['cut inside its welcome', 20, [false, true]],
    ['closed without a byte', 0, [false, false]],
  ])('knows after a connection %s whether it had the host', async (_label, bytes, reconnects) => {
    vi.resetModules();
    const fresh = await import('./pty-host-client');
    const host = await fakeHost((peer, index) => {
      if (index > 0) peer.send(control({ type: 'superseded' }));
      else peer.socket.end(welcome(listed('1', 'aaaaaaaa')).subarray(0, bytes));
    });
    fakeClock();
    await expect(onFakeClock(fresh.connectPtyHost(host.options()))).resolves.toEqual({
      superseded: true,
    });
    expect(host.peers.map((peer) => peer.hello.reconnect)).toEqual(reconnects);
  });
});

describe('a live connection', () => {
  const key = { id: '7', gen: 'aaaaaaaa' };

  async function connected() {
    const host = await fakeHost((peer) => peer.send(...emptyReplay(listed(key.id, key.gen))));
    const client = await host.connect();
    return { host, client, peer: host.peers[0]! };
  }

  it('moves one transport and its decoder to the new id in the same read', async () => {
    const { client, peer } = await connected();
    const transport = client.transport(key)!;
    const output = collect(transport);
    const titles: string[] = [];
    transport.onTitle!((title) => titles.push(title));
    const ended = new Promise((done) => client.onSessionExit((ending) => done(ending)));
    const renamed = client.rename(key, '3');
    await expect(peer.next('rename')).resolves.toEqual({ type: 'rename', ...key, newId: '3' });
    const moved = { id: '3', gen: key.gen };
    peer.send(
      live('7', key.gen, [0xe2, 0x82]),
      control({ type: 'renamed', ...key, newId: '3' }),
      live('3', key.gen, [0xac]),
      live('3', 'bbbbbbbb', 'another generation'),
      live('7', key.gen, 'the old id'),
      control({ type: 'title', ...moved, title: 'still here' }),
      control({ type: 'exit', ...moved, code: 3, signal: null }),
    );
    await expect(renamed).resolves.toEqual({ ok: true });
    expect(await output.exit()).toEqual([3, null]);
    expect(output.text).toBe('€');
    expect(titles).toEqual(['still here']);
    await expect(ended).resolves.toEqual(moved);
    expect(client.transport(moved)).toBe(transport);
    expect(client.transport(key)).toBeUndefined();
    transport.resize(100, 30);
    await expect(peer.next('resize')).resolves.toMatchObject(moved);
  });

  it('leaves a session where it is when the rename is refused', async () => {
    const { client, peer } = await connected();
    const transport = client.transport(key)!;
    const renamed = client.rename(key, '3');
    await peer.next('rename');
    peer.send(control({ type: 'renameFailed', ...key, newId: '3', error: 'id in use' }));
    await expect(renamed).resolves.toEqual({ ok: false, error: 'id in use' });
    expect(client.transport(key)).toBe(transport);
    expect(client.transport({ id: '3', gen: key.gen })).toBeUndefined();
  });

  it('gives up on a rename after five seconds', async () => {
    const { client, peer } = await connected();
    fakeClock();
    const renamed = client.rename(key, '3');
    const settled = vi.fn();
    void renamed.then(settled);
    await peer.next('rename');
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(renamed).resolves.toEqual({ ok: false, error: 'timeout' });
  });

  it('drops a connection that answers a rename nobody asked for', async () => {
    const { client, peer } = await connected();
    const lost = new Promise<void>((done) => client.onClose(done));
    peer.send(control({ type: 'renamed', ...key, newId: '3' }));
    await lost;
    await peer.closed;
  });

  it('is lost before an answer from the read that broke the protocol is heard, and only once', async () => {
    const { client, peer } = await connected();
    const order: string[] = [];
    client.onClose(() => order.push('lost'));
    const heard = client.rename(key, '3').then(({ ok }) => order.push(`renamed ${ok}`));
    await peer.next('rename');
    const renamed = control({ type: 'renamed', ...key, newId: '3' });
    peer.send(renamed, renamed);
    await heard;
    await peer.closed;
    await new Promise((done) => setImmediate(done));
    expect(order).toEqual(['lost', 'renamed true']);
  });

  it('gives the registry nothing from a pass whose last read broke the protocol', async () => {
    const host = await fakeHost((peer) => peer.send(...emptyReplay(listed('0', key.gen))));
    const saved: PersistedTab[] = [{ id: '0', kind: 'editor' }];
    const tabs = memoryTabsStore(saved);
    const registry = createSessionRegistry(
      DEFAULT_APP_CONFIG,
      tabs,
      memoryGroupsStore(),
      null,
      memoryRestoreStore(),
      createHintStore(makeDir()),
    );
    const published = vi.fn();
    registry.onReady(published);
    registry.onListChanged(published);
    const { detach } = linkPtyHost({
      registry,
      connect: () => connectPtyHost(host.options()),
      onSuperseded: () => {},
    });
    await vi.waitFor(() => expect(host.peers).toHaveLength(1));
    await host.peers[0]!.next('rename');
    const renamed = control({ type: 'renamed', id: '0', gen: key.gen, newId: '1' });
    host.peers[0]!.send(renamed, renamed);
    // It asks for the inventory again, and what that one needs is all it knows.
    await vi.waitFor(() => expect(host.peers).toHaveLength(2));
    await host.peers[1]!.next('rename');
    expect(published).not.toHaveBeenCalled();
    expect(registry.ready()).toBe(false);
    expect(tabs.snapshot()).toBe(saved);
    detach();
  });

  it('drops a connection that replays a ring after ready', async () => {
    const { client, peer } = await connected();
    const lost = new Promise<void>((done) => client.onClose(done));
    peer.send(ringData(key.id, key.gen, 'late'));
    await lost;
    await peer.closed;
  });

  it('reports a lost connection, also to a listener added afterwards', async () => {
    const { client, peer } = await connected();
    const pending = client.rename(key, '3');
    await peer.next('rename');
    peer.socket.destroy();
    await expect(pending).resolves.toEqual({ ok: false, error: 'connection lost' });
    await new Promise<void>((done) => client.onClose(done));
  });

  it('reports a takeover once, and not as a lost connection', async () => {
    const { client, peer } = await connected();
    const superseded = vi.fn();
    const lost = vi.fn();
    client.onClose(lost);
    const told = new Promise<void>((done) => client.onSuperseded(done));
    client.onSuperseded(superseded);
    peer.send(control({ type: 'superseded' }));
    peer.socket.end();
    await told;
    await peer.closed;
    expect(superseded).toHaveBeenCalledTimes(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it('detaches without closing a session or reporting a loss', async () => {
    const { client, peer } = await connected();
    const lost = vi.fn();
    client.onClose(lost);
    client.detach();
    await peer.closed;
    expect(lost).not.toHaveBeenCalled();
    expect(peer.inbox.map((message) => message.type)).not.toContain('close');
  });

  it('sends the ring before the spawn, and fails the spawn the host refuses', async () => {
    const { client, peer } = await connected();
    const restoreRing = Buffer.from('before\r\n');
    const transport = client.spawn(
      request('/bin/sh', { id: '9', gen: 'cccccccc', restoreRing, restoreCommand: 'ls' }),
    );
    expect(transport).toMatchObject({ pid: 0 });
    expect(transport.restoreCommand).toBeUndefined();
    await expect(peer.next('spawn')).resolves.toMatchObject({
      restoreRingBytes: restoreRing.length,
      restoreCommand: 'ls',
    });
    expect(peer.order.slice(-2)).toEqual(['data 3', 'spawn']);
    const failed = new Promise<string>((done) => transport.onSpawnFailed(done));
    peer.send(control({ type: 'spawnFailed', id: '9', gen: 'cccccccc', error: 'id in use' }));
    await expect(failed).resolves.toBe('id in use');
    expect(client.transport(key)).toBeDefined();
  });

  it('fails a spawn it cannot put on the wire, and sends none of it', async () => {
    const { client, peer } = await connected();
    const other = { id: '9', gen: 'cccccccc' };
    const transport = client.spawn(
      request('/bin/sh', { ...other, restoreRing: Buffer.from('x'), restoreCommand: 'a\rb' }),
    );
    const failed = new Promise<string>((done) => transport.onSpawnFailed(done));
    await expect(failed).resolves.toContain('restoreCommand');
    expect(client.transport(other)).toBeUndefined();
    client.close(key);
    await peer.next('close');
    expect(peer.order).not.toContain('data 3');
  });

  it('closes and forgets by the whole pair', async () => {
    const { client, peer } = await connected();
    client.close(key);
    await expect(peer.next('close')).resolves.toMatchObject(key);
    client.forget(key);
    await expect(peer.next('forget')).resolves.toMatchObject(key);
    expect(client.transport(key)).toBeUndefined();
  });

  it('lets go of the ring of a forgotten session, under the id it was given', async () => {
    const other = { id: '8', gen: 'bbbbbbbb' };
    const host = await fakeHost((peer) =>
      peer.send(
        welcome(
          listed(key.id, key.gen, { ringBytes: 3 }),
          listed(other.id, other.gen, { ringBytes: 3 }),
        ),
        ringData(key.id, key.gen, 'abc'),
        ringEnd(key.id, key.gen),
        ringData(other.id, other.gen, 'def'),
        ringEnd(other.id, other.gen),
        ready,
      ),
    );
    const client = await host.connect();
    const peer = host.peers[0]!;
    const renamed = client.rename(key, '3');
    await peer.next('rename');
    peer.send(control({ type: 'renamed', ...key, newId: '3' }));
    await renamed;
    const moved = { id: '3', gen: key.gen };
    // A reconcile pass forgets sessions as it goes through them.
    const seen: string[] = [];
    for (const session of client.sessions) {
      seen.push(session.ring.toString());
      if (session.gen === key.gen) client.forget(moved);
    }
    expect(seen).toEqual(['abc', 'def']);
    expect(client.sessions).toMatchObject([other]);
    expect(client.ring(moved)).toBeUndefined();
  });
});
