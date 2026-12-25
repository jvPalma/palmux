import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { liveHostPid } from './pty-host-client';

const BIN = process.env['PALMUX_PTY_HOST_BIN'];
const entry = fileURLToPath(new URL('./index.ts', import.meta.url));
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A port of 127.0.0.1 that something else has. */
async function takenPort(): Promise<{ port: number; holder: Server }> {
  for (let tries = 0; tries < 20; tries++) {
    const port = 45_000 + Math.floor(Math.random() * 1000);
    const holder = createServer();
    const bound = await new Promise<boolean>((done, fail) => {
      holder.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') done(false);
        else fail(error);
      });
      holder.listen(port, '127.0.0.1', () => done(true));
    });
    if (!bound) continue;
    cleanups.push(() => holder.close());
    return { port, holder };
  }
  throw new Error('no free port from 45000 to 45999');
}

/** A configuration directory whose run files name a host, with everything that host was sent. */
async function recordingHost(port: number) {
  const dir = mkdtempSync(join(tmpdir(), 'pm-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const base = join(dir, 'run', `pty-host-${port}`);
  mkdirSync(join(dir, 'run'), { mode: 0o700 });
  // This process, by the start time in its stat line.
  const stat = readFileSync('/proc/self/stat', 'utf8');
  const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  writeFileSync(`${base}.pid`, `${process.pid} ${started}\n`);
  writeFileSync(`${base}.token`, 'a'.repeat(64), { mode: 0o600 });
  const received = vi.fn<(data: Buffer) => void>();
  const host = createServer((socket) => socket.on('data', received).on('error', () => {}));
  await new Promise<void>((done) => host.listen(`${base}.sock`, done));
  cleanups.push(() => host.close());
  return { dir, received };
}

/** `inherited` are open files of this process, the server's from fd 3 on. */
function boot(port: number, dir: string, extra: NodeJS.ProcessEnv = {}, inherited: number[] = []) {
  const { PALMUX_PTY_HOST: _off, ...env } = process.env;
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', 'tsx', entry, '--port', String(port), '--host', '127.0.0.1'],
    {
      env: {
        ...env,
        HOME: dir,
        PALMUX_CONFIG_DIR: dir,
        PALMUX_PTY_HOST_BIN: join(dir, 'missing'),
        ...extra,
      },
      stdio: ['ignore', 'pipe', 'pipe', ...inherited],
    },
  );
  let output = '';
  child.stdout?.on('data', (chunk) => (output += String(chunk)));
  child.stderr?.on('data', (chunk) => (output += String(chunk)));
  const exited = new Promise<number | null>((done) => child.once('exit', done));
  cleanups.push(async () => {
    child.kill('SIGKILL');
    await exited;
  });
  return {
    exited,
    output: () => output,
    stop: () => child.kill('SIGTERM'),
    signal: (name: NodeJS.Signals) => child.kill(name),
    pid: child.pid,
  };
}

/** A free port, and a configuration directory of its own for a server that opens shells. */
async function serverPlace(prefix = 'pm-'): Promise<{ port: number; dir: string }> {
  const { port, holder } = await takenPort();
  await new Promise((done) => holder.close(done));
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ shell: '/bin/sh', auth: false }));
  cleanups.push(async () => {
    const pid = liveHostPid(dir, port);
    if (!pid) return;
    process.kill(pid, 'SIGTERM');
    await vi.waitFor(() => expect(liveHostPid(dir, port)).toBeNull(), 5000);
  });
  return { port, dir };
}

/** Types `line` into terminal 0 and answers with its screen once `shown` is on it. */
async function type(port: number, line: string, shown: RegExp): Promise<string> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?session=0&new=0a1b2c3d`);
  let screen = '';
  ws.on('message', (data, isBinary) => {
    if (isBinary) screen += String(data);
    else if (String(data).includes('"ready"')) ws.send(Buffer.from(line));
  });
  await vi.waitFor(() => expect(screen).toMatch(shown), 10_000);
  ws.close();
  return screen;
}

it('ends without a word to the PTY host when another server has the port', async () => {
  const { port } = await takenPort();
  const { dir, received } = await recordingHost(port);
  const server = boot(port, dir);
  expect(await server.exited).toBe(1);
  expect(server.output()).toContain('EADDRINUSE');
  expect(received).not.toHaveBeenCalled();
}, 20_000);

it('a successor waits for the port, and reaches for the PTY host only once it has it', async () => {
  const { port, holder } = await takenPort();
  const { dir, received } = await recordingHost(port);
  const answers = async (): Promise<boolean> => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/ping`)).ok;
    } catch {
      return false;
    }
  };
  let bound: Promise<boolean> | undefined;
  received.mockImplementationOnce(() => {
    bound = answers();
  });
  const refused = vi.fn();
  const server = boot(port, dir, { PALMUX_SUCCESSOR: '1' });
  void server.exited.then(refused);
  await new Promise((done) => setTimeout(done, 1000));
  expect(refused).not.toHaveBeenCalled();
  expect(received).not.toHaveBeenCalled();
  await new Promise((done) => holder.close(done));
  await vi.waitFor(() => expect(received).toHaveBeenCalled(), 10_000);
  expect(await bound).toBe(true);
  expect(server.output()).not.toContain('failed to start');
}, 20_000);

it.skipIf(!BIN)(
  'a restarted server has the same shell, with its screen',
  async () => {
    // A space, which every path in the log line may hold.
    const { port, dir } = await serverPlace('pm -');
    const listening = async () => {
      const server = boot(port, dir, { PALMUX_PTY_HOST_BIN: BIN });
      await vi.waitFor(() => expect(server.output()).toContain('palmux listening'), 10_000);
      return server;
    };

    const first = await listening();
    const before = await type(port, 'KEPT=yes; echo "pid $$."\n', /pid \d+\./);
    const [pid] = /pid \d+\./.exec(before)!;
    first.stop();
    expect(await first.exited).toBe(0);
    expect(first.output()).toMatch(/^palmux: pty-host started pid=\d+ sock=/m);
    const socket = join(dir, 'run', `pty-host-${port}.sock`);
    expect(first.output()).toContain(` sock=${socket} bin=${BIN}\n`);
    expect(first.output()).toContain('palmux: pty-host attached protocol=1 sessions=0\n');
    const second = await listening();
    const after = await type(port, 'echo "$KEPT $$."\n', /yes \d+\./);
    expect(after).toContain(pid);
    expect(after).toContain(pid.replace('pid', 'yes'));
    expect(second.output()).toContain('palmux: pty-host attached protocol=1 sessions=1\n');
    expect(second.output()).not.toMatch(/pty-host (started|gone|recovered)/);
    second.stop();
    expect(await second.exited).toBe(0);
  },
  40_000,
);

it.skipIf(!BIN)(
  'keeps its shells in the PTY host over a config directory its group may write to',
  async () => {
    const { port, dir } = await serverPlace();
    // What a umask of 0002 makes, and the host refuses.
    chmodSync(dir, 0o775);
    const server = boot(port, dir, { PALMUX_PTY_HOST_BIN: BIN });
    await vi.waitFor(() => expect(server.output()).toMatch(/pty-host attached|in-process/), 10_000);
    expect(server.output()).toContain('palmux: pty-host attached protocol=1 sessions=0\n');
    expect(statSync(dir).mode & 0o7777).toBe(0o755);
    expect(server.output()).toContain(`palmux: removed group and other write access from ${dir}`);
  },
  20_000,
);

it('drops what a 1.4 server handed over: its terminals end, and no shell is given their screens', async () => {
  const { port, dir } = await serverPlace();
  const master = openSync('/dev/ptmx', 'r+');
  const server = boot(port, dir, { PALMUX_HANDOFF: 'SCREENS' }, [master]);
  closeSync(master);
  await vi.waitFor(() => expect(server.output()).toContain('in-process'), 10_000);
  const fds = `/proc/${server.pid}/fd`;
  // Again when one was closed between the two reads.
  await vi.waitFor(() => {
    const open = readdirSync(fds).map((fd) => readlinkSync(join(fds, fd)));
    expect(open.filter((path) => path.endsWith('ptmx'))).toEqual([]);
  });
  const screen = await type(port, 'echo "[${PALMUX_HANDOFF-none}]"\n', /\[(none|SCREENS)\]/);
  expect(screen).toContain('[none]');
}, 20_000);

it('says that SIGUSR1 hands nothing over any more, and opens no debugger', async () => {
  const { port, dir } = await serverPlace();
  // A port of its own for the debugger, should one open.
  const server = boot(port, dir, { NODE_OPTIONS: '--inspect-port=0' });
  await vi.waitFor(() => expect(server.output()).toContain('in-process'), 10_000);
  server.signal('SIGUSR1');
  await vi.waitFor(() => expect(server.output()).toMatch(/SIGUSR1|Debugger/), 10_000);
  expect(server.output()).toContain('palmux: SIGUSR1 ignored');
  expect(server.output()).not.toContain('Debugger');
  expect((await fetch(`http://127.0.0.1:${port}/ping`)).ok).toBe(true);
}, 20_000);
