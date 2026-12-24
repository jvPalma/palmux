import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_SKILL,
  CLAUDE_HOOKS,
  CLI_COMMANDS,
  CLI_USAGE,
  type CliCommand,
} from '@palmux/shared';
import type { Caller } from './cli-api';
import {
  buildRequest,
  callerPlace,
  callerTerminal,
  claudeAbove,
  interpretReply,
  runCli,
  serverPath,
  ttyName,
  USAGE,
  type CliDeps,
} from './palmux-cli';
import { tmuxBinary } from './tmux';

const dirs: string[] = [];
const fresh = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pmx-cli-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ttyName', () => {
  it('names a pty the way the server does, and nothing else', () => {
    expect(ttyName('/dev/pts/11\n')).toBe('pts/11');
    expect(ttyName('/dev/tty2')).toBe('tty2');
    expect(ttyName('/dev/null')).toBeNull();
    expect(ttyName('pipe:[1234]')).toBeNull();
    expect(ttyName('')).toBeNull();
  });
});

const noFds = (): string => {
  throw new Error('closed');
};
/** What fds 0 to 2 are, by number. */
const fds =
  (...links: string[]) =>
  (fd: number): string =>
    links[fd]!;
const PIPES = fds('pipe:[1]', 'pipe:[2]', 'pipe:[3]');
const noTmux = (): string => {
  throw new Error('no server');
};
const TAB_ENV = { PALMUX_TAB_ID: '3', PALMUX_TAB_GEN: '0a1b2c3d' };

describe('callerTerminal', () => {
  it('under tmux, asks tmux for the client tty (the palmux terminal), not its own', () => {
    const calls: string[][] = [];
    const caller = callerTerminal(
      { TMUX: '/tmp/tmux-1000/default,1,0', ...TAB_ENV },
      (cmd, args) => {
        calls.push([cmd, ...args]);
        return '/dev/pts/11\n';
      },
      () => '/dev/pts/40',
    );
    expect(caller).toEqual({ tty: 'pts/11' });
    expect(calls).toEqual([['tmux', 'display-message', '-p', '#{client_tty}']]);
  });

  it('under tmux, a failing tmux is no terminal: the variable there is an old copy', () => {
    expect(callerTerminal({ TMUX: 'x', ...TAB_ENV }, noTmux, noFds)).toBeNull();
  });

  it('outside tmux, takes the first of fd 0, 1 and 2 that is a terminal', () => {
    const links = fds('/dev/null', 'pipe:[9]', '/dev/pts/7');
    expect(callerTerminal({}, noTmux, links)).toEqual({ tty: 'pts/7' });
  });

  it('believes a real terminal over a variable that names another one', () => {
    const links = fds('/dev/pts/7', 'pipe:[1]', 'pipe:[2]');
    expect(callerTerminal(TAB_ENV, noTmux, links)).toEqual({ tty: 'pts/7' });
  });

  it('reads the variables only when every stream is something else', () => {
    const none = () => false;
    expect(callerTerminal(TAB_ENV, noTmux, PIPES, none)).toEqual({ tab: '3', gen: '0a1b2c3d' });
    expect(callerTerminal({ PALMUX_TAB_ID: '3' }, noTmux, noFds, none)).toEqual({ tab: '3' });
    expect(callerTerminal({}, noTmux, PIPES, none)).toBeNull();
  });

  it('is nobody on a terminal it cannot name, which may not be the one the variables name', () => {
    // `/dev/tty` is whatever terminal the process is on.
    const links = fds('/dev/null', 'pipe:[2]', '/dev/tty');
    const third = (fd: number): boolean => fd === 2;
    expect(callerTerminal(TAB_ENV, noTmux, links, third)).toBeNull();
    // One that has a name says which it is.
    const both = fds('/dev/tty', '/dev/pts/7', 'pipe:[3]');
    expect(callerTerminal(TAB_ENV, noTmux, both, (fd) => fd < 2)).toEqual({ tty: 'pts/7' });
  });
});

describe('callerPlace', () => {
  const TMUX_ENV = { TMUX: '/tmp/tmux-1000/a,b,4711,0', TMUX_PANE: '%5', ...TAB_ENV };

  it('in tmux is the server, the pane and its session, and never a client', async () => {
    const run = vi.fn(async () => '$2\n');
    expect(await callerPlace(TMUX_ENV, run, () => '/dev/pts/40')).toEqual({
      tmux: { socket: '/tmp/tmux-1000/a,b', sessionId: '$2', pane: '%5' },
    });
    expect(run.mock.calls).toEqual([
      [['-S', '/tmp/tmux-1000/a,b', 'display-message', '-p', '-t', '%5', '#{session_id}']],
    ]);
  });

  it('in a tmux that does not answer is nowhere', async () => {
    expect(await callerPlace(TMUX_ENV, async () => noTmux(), noFds)).toBeNull();
    expect(await callerPlace(TMUX_ENV, async () => '\n', noFds)).toBeNull();
    expect(await callerPlace({ TMUX: TMUX_ENV.TMUX }, async () => '$2', noFds)).toBeNull();
  });

  it('outside tmux is the tab the shell was started for, else the tty', async () => {
    const tty = fds('/dev/pts/7');
    const run = vi.fn(async () => '');
    expect(await callerPlace(TAB_ENV, run, tty)).toEqual({ tab: '3', gen: '0a1b2c3d' });
    expect(await callerPlace({}, run, tty)).toEqual({ tty: 'pts/7' });
    expect(await callerPlace({}, run, PIPES)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('claudeAbove', () => {
  /** A /proc where 10 is the caller, 11 its parent, and so on for `comms`. */
  const tree = (...comms: string[]): string => {
    const root = fresh();
    for (const [level, comm] of comms.entries()) {
      const pid = 10 + level;
      mkdirSync(join(root, String(pid)));
      // pid (comm) state ppid …, the start time being field 22.
      const rest = Array.from({ length: 17 }, () => 0).join(' ');
      writeFileSync(
        join(root, String(pid), 'stat'),
        `${pid} (${comm}) S ${pid + 1} ${rest} ${pid * 100} 0 0\n`,
      );
      writeFileSync(join(root, String(pid), 'comm'), `${comm}\n`);
    }
    return root;
  };

  it('is the nearest claude, with its start time', () => {
    expect(claudeAbove(10, tree('node', 'my (odd) sh', 'claude', 'zsh', 'claude'))).toEqual({
      claudePid: 12,
      claudeStart: 1200,
    });
  });

  it('looks 8 parents up and no further', () => {
    const shells = (n: number): string[] => Array.from({ length: n }, () => 'sh');
    expect(claudeAbove(10, tree('node', ...shells(7), 'claude')).claudePid).toBe(18);
    const none = { claudePid: null, claudeStart: null };
    expect(claudeAbove(10, tree('node', ...shells(8), 'claude'))).toEqual(none);
    expect(claudeAbove(10, tree('node', 'zsh'))).toEqual(none);
  });
});

describe('serverPath', () => {
  it('reads a relative path from the current directory and keeps glob characters', () => {
    expect(serverPath('/home/u/renders', 'a.mp4')).toBe('/home/u/renders/a.mp4');
    expect(serverPath('/home/u/renders', '../video/*.mp4')).toBe('/home/u/video/*.mp4');
    expect(serverPath('/home/u', '.')).toBe('/home/u');
  });

  it('leaves an absolute path and a ~ path to the server', () => {
    expect(serverPath('/x', '/abs/a.mp4')).toBe('/abs/a.mp4');
    expect(serverPath('/x', '~/a.mp4')).toBe('~/a.mp4');
    expect(serverPath('/x', '~')).toBe('~');
    // Not a home path: a file named `~other` in the current directory.
    expect(serverPath('/x', '~other')).toBe('/x/~other');
  });
});

describe('runCli', () => {
  const harness = (
    reply: { status: number; text: string } | Error | ({ status: number; text: string } | Error)[],
    tty: string | null = 'pts/3',
    over: Partial<CliDeps> = {},
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    const posted: object[] = [];
    const written: string[] = [];
    let ttyCalls = 0;
    const deps: CliDeps = {
      env: {},
      cwd: '/home/u/renders',
      caller: () => {
        ttyCalls += 1;
        return tty === null ? null : { tty };
      },
      place: async () => (tty === null ? null : { tty }),
      claude: () => ({ claudePid: 40, claudeStart: 4000 }),
      input: async () => '',
      post: async (body) => {
        posted.push(body);
        // A list is answered in turn, its last entry repeating.
        const next = Array.isArray(reply)
          ? reply[Math.min(posted.length, reply.length) - 1]!
          : reply;
        if (next instanceof Error) throw next;
        return next;
      },
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      write: (t) => written.push(t),
      version: async () => '1.3.0+abc1234',
      address: 'http://127.0.0.1:44040',
      sleep: async () => {},
      ...over,
    };
    return { deps, out, err, posted, written, ttyCalls: () => ttyCalls };
  };
  const ok = (body: object) => ({ status: 200, text: JSON.stringify(body) });

  it('prints help for no command and for help, and exits 0', async () => {
    for (const argv of [[], ['help'], ['--help'], ['-h']]) {
      const h = harness(ok({}));
      expect(await runCli(argv, h.deps)).toBe(0);
      expect(h.out).toEqual([USAGE]);
      expect(h.posted).toEqual([]);
    }
  });

  it('prints the version for -v, --version and version, and posts nothing', async () => {
    for (const argv of [['-v'], ['--version'], ['version']]) {
      const h = harness(ok({}));
      expect(await runCli(argv, h.deps)).toBe(0);
      expect(h.out).toEqual(['palmux 1.3.0+abc1234']);
      expect(h.posted).toEqual([]);
    }
  });

  it('prints help for a command given -h or --help anywhere, and for help <command>', async () => {
    for (const argv of [
      ['open', '-h'],
      ['git', '--help'],
      ['download', 'a.mp4', '--help'],
      ['help', 'open'],
    ]) {
      const h = harness(ok({}));
      expect(await runCli(argv, h.deps)).toBe(0);
      expect(h.out).toEqual([USAGE]);
      expect(h.posted).toEqual([]);
      expect(h.ttyCalls()).toBe(0);
    }
  });

  it('refuses an unknown option with exit 2, and takes everything after -- as a path', async () => {
    const bad = harness(ok({}));
    expect(await runCli(['open', '-x', 'a.ts'], bad.deps)).toBe(2);
    expect(bad.err).toEqual(["palmux: unknown option '-x'", USAGE]);
    expect(bad.posted).toEqual([]);

    const h = harness(
      ok({
        commands: ['open'],
        opened: ['/home/u/renders/-x', '/home/u/renders/--help'],
        failed: [],
      }),
    );
    expect(await runCli(['open', '--', '-x', '--help'], h.deps)).toBe(0);
    expect(h.posted).toEqual([
      { cmd: 'open', tty: 'pts/3', paths: ['/home/u/renders/-x', '/home/u/renders/--help'] },
    ]);
  });

  it('exits 2 with the usage for an unknown command , or a command with missing or extra arguments', async () => {
    for (const argv of [
      ['frob', 'x'],
      ['download'],
      ['open'],
      ['git', 'extra'],
      ['comments', 'x'],
    ]) {
      const h = harness(ok({}));
      expect(await runCli(argv, h.deps)).toBe(2);
      expect(h.err).toEqual([USAGE]);
      expect(h.posted).toEqual([]);
    }
  });

  it('posts the tty and the resolved paths, and reports what was sent', async () => {
    const h = harness(ok({ sent: ['/home/u/renders/a.mp4', '~/b.mp4'], failed: [] }));
    expect(await runCli(['download', 'a.mp4', '~/b.mp4'], h.deps)).toBe(0);
    expect(h.posted).toEqual([
      { cmd: 'download', tty: 'pts/3', paths: ['/home/u/renders/a.mp4', '~/b.mp4'] },
    ]);
    expect(h.out).toEqual(['downloading /home/u/renders/a.mp4', 'downloading ~/b.mp4']);
    expect(h.err).toEqual([]);
  });

  it('names each path that failed and exits 1, while the rest still go', async () => {
    const h = harness(
      ok({ sent: ['/a'], failed: [{ path: '/home/u/renders/b.mp4', error: 'not found' }] }),
    );
    expect(await runCli(['download', '/a', 'b.mp4'], h.deps)).toBe(1);
    expect(h.out).toEqual(['downloading /a']);
    expect(h.err).toEqual(['palmux: /home/u/renders/b.mp4: not found']);
  });

  it('refuses to run with no terminal, without posting', async () => {
    const h = harness(ok({}), null);
    expect(await runCli(['download', 'a'], h.deps)).toBe(1);
    expect(h.err[0]).toMatch(/inside a palmux terminal/);
    expect(h.posted).toEqual([]);
  });

  it('shows the server refusal, an unreachable server, and an older server', async () => {
    const refused = harness({
      status: 409,
      text: JSON.stringify({ error: 'no open palmux terminal is on pts/3' }),
    });
    expect(await runCli(['download', 'a'], refused.deps)).toBe(1);
    expect(refused.err).toEqual(['palmux: no open palmux terminal is on pts/3']);

    const down = harness(new Error('connect ECONNREFUSED 127.0.0.1:44040'));
    expect(await runCli(['download', 'a'], down.deps)).toBe(1);
    expect(down.err[0]).toMatch(/cannot reach the palmux server \(connect ECONNREFUSED/);

    const old = harness({ status: 200, text: '<!doctype html><html>' });
    expect(await runCli(['download', 'a'], old.deps)).toBe(1);
    expect(old.err[0]).toMatch(/restart it/);
  });

  const newServer = (extra: object) => ok({ commands: CLI_COMMANDS, ...extra });

  it('tells a newer CLI that the server is older, and still downloads from it', async () => {
    const old = harness(ok({ commands: ['download'] }));
    expect(await runCli(['open', 'a'], old.deps)).toBe(1);
    expect(old.err).toEqual(['palmux: this palmux server predates `palmux open`; restart it']);

    const html = harness({ status: 200, text: '<!doctype html>' });
    expect(await runCli(['git'], html.deps)).toBe(1);
    expect(html.err[0]).toMatch(/predates `palmux git`/);

    const noList = harness(ok({ repo: '/x' }));
    expect(await runCli(['comments'], noList.deps)).toBe(1);
    expect(noList.err[0]).toMatch(/predates `palmux comments`/);

    const dl = harness(ok({ sent: ['/a'], failed: [] }));
    expect(await runCli(['download', '/a'], dl.deps)).toBe(0);
    expect(dl.out).toEqual(['downloading /a']);
  });

  it('open reports opened files, and each failure with exit 1', async () => {
    const good = harness(newServer({ opened: ['/home/u/renders/a.ts'], failed: [] }));
    expect(await runCli(['open', 'a.ts'], good.deps)).toBe(0);
    expect(good.posted).toEqual([{ cmd: 'open', tty: 'pts/3', paths: ['/home/u/renders/a.ts'] }]);
    expect(good.out).toEqual(['opened /home/u/renders/a.ts']);

    const dir = harness(
      newServer({ opened: [], failed: [{ path: '/d', error: 'is a directory' }] }),
    );
    expect(await runCli(['open', '/d'], dir.deps)).toBe(1);
    expect(dir.err).toEqual(['palmux: /d: is a directory']);

    const other = harness(
      newServer({ opened: [], failed: [{ path: '/a', error: 'open in another window' }] }),
    );
    expect(await runCli(['open', '/a'], other.deps)).toBe(1);
    expect(other.err).toEqual(['palmux: /a: open in another window']);

    const none = harness(ok({}), null);
    expect(await runCli(['open', 'a'], none.deps)).toBe(1);
    expect(none.err[0]).toMatch(/run palmux open inside a palmux terminal/);
    expect(none.posted).toEqual([]);
  });

  it('git names the repository, prints a note on stderr, and shows refusals', async () => {
    const nested = harness(newServer({ repo: '/home/u/dgsl' }));
    expect(await runCli(['git'], nested.deps)).toBe(0);
    expect(nested.posted).toEqual([{ cmd: 'git', tty: 'pts/3', cwd: '/home/u/renders' }]);
    expect(nested.out).toEqual(['Source Control: /home/u/dgsl']);

    const detached = harness(newServer({ repo: '/r', note: 'HEAD is detached' }));
    expect(await runCli(['git'], detached.deps)).toBe(0);
    expect(detached.err).toEqual(['palmux: HEAD is detached']);

    const bad = harness({
      status: 400,
      text: JSON.stringify({ commands: ['git'], error: 'not a git repository' }),
    });
    expect(await runCli(['git'], bad.deps)).toBe(1);
    expect(bad.err).toEqual(['palmux: not a git repository']);

    const none = harness(ok({}), null);
    expect(await runCli(['git'], none.deps)).toBe(1);
    expect(none.err[0]).toMatch(/run palmux git inside/);
  });

  it('comments writes the markdown exactly, needs no terminal, and reports errors', async () => {
    const md = '# Review\n\n- a\n';
    const h = harness(newServer({ markdown: md }), null);
    expect(await runCli(['comments'], h.deps)).toBe(0);
    expect(h.posted).toEqual([{ cmd: 'comments', cwd: '/home/u/renders' }]);
    expect(h.written).toEqual([md]);
    expect(h.out).toEqual([]);
    expect(h.ttyCalls()).toBe(0);

    const empty = harness(newServer({ markdown: '' }));
    expect(await runCli(['comments'], empty.deps)).toBe(0);
    expect(empty.written).toEqual([]);

    const bad = harness({
      status: 400,
      text: JSON.stringify({ commands: ['comments'], error: 'not inside a git work tree' }),
    });
    expect(await runCli(['comments'], bad.deps)).toBe(1);
    expect(bad.err).toEqual(['palmux: not inside a git work tree']);
    expect(bad.written).toEqual([]);

    const down = harness(new Error('connect ECONNREFUSED'));
    expect(await runCli(['comments'], down.deps)).toBe(1);
    expect(down.err[0]).toMatch(/cannot reach the palmux server/);
  });

  it('web sends the target as typed, prints the url, and needs exactly one', async () => {
    const h = harness(newServer({ url: 'http://localhost:5173/' }));
    expect(await runCli(['web', '5173'], h.deps)).toBe(0);
    expect(h.posted).toEqual([{ cmd: 'web', tty: 'pts/3', url: '5173' }]);
    expect(h.out).toEqual(['opened http://localhost:5173/']);

    for (const argv of [['web'], ['web', 'a', 'b']]) {
      const bad = harness(newServer({}));
      expect(await runCli(argv, bad.deps)).toBe(2);
      expect(bad.posted).toEqual([]);
    }
    const none = harness(newServer({}), null);
    expect(await runCli(['web', '80'], none.deps)).toBe(1);
    expect(none.err[0]).toMatch(/run palmux web inside/);
  });

  it('status prints both versions, the address and the terminal, and says when they differ', async () => {
    const h = harness(
      newServer({ version: '1.3.0+abc1234', terminal: { id: '3', window: null, attached: true } }),
    );
    expect(await runCli(['status'], h.deps)).toBe(0);
    expect(h.posted).toEqual([{ cmd: 'status', tty: 'pts/3' }]);
    expect(h.out).toEqual([
      'palmux  1.3.0+abc1234',
      'server  1.3.0+abc1234 at http://127.0.0.1:44040',
      'tty     pts/3: terminal 3, shown in the main window',
    ]);

    const older = harness(
      newServer({
        version: '1.2.0+0000000',
        terminal: { id: '3', window: 'wabc123', attached: false },
      }),
    );
    expect(await runCli(['status'], older.deps)).toBe(0);
    expect(older.out.slice(1)).toEqual([
      'server  1.2.0+0000000 at http://127.0.0.1:44040',
      'tty     pts/3: terminal 3, in detached window wabc123, not shown now',
    ]);
    expect(older.err).toEqual([
      'palmux: the server runs another build than this checkout; restart it to update it',
    ]);

    const outside = harness(newServer({ version: '1.3.0+abc1234', terminal: null }), null);
    expect(await runCli(['status'], outside.deps)).toBe(0);
    expect(outside.posted).toEqual([{ cmd: 'status' }]);
    expect(outside.out.at(-1)).toBe('tty     none: this shell has no terminal');

    const none = harness(newServer({ version: '1.3.0+abc1234', terminal: null }));
    await runCli(['status'], none.deps);
    expect(none.out.at(-1)).toBe('tty     pts/3: not a palmux terminal');
  });

  it.each([
    [{ mode: 'process', pid: 4711 }, ['pty-host  pid 4711']],
    [{ mode: 'in-process' }, ['pty-host  in-process']],
    // An older server does not say.
    [undefined, []],
  ])('status says where the shells run: %j', async (ptyHost, lines) => {
    const h = harness(newServer({ version: '1.3.0+abc1234', terminal: null, ptyHost }));
    expect(await runCli(['status'], h.deps)).toBe(0);
    expect(h.out.filter((line) => line.startsWith('pty-host'))).toEqual(lines);
  });

  it.each([
    ['1.3.0', '1.3.0+abc1234', true],
    ['1.3.0+abc1234', '1.3.0', true],
    ['1.3.0', '1.4.0+abc1234', false],
    ['1.3.0+abc1234', '1.3.0+0000000', false],
  ])('status of a %s with a %s server: the same build is %s', async (mine, version, same) => {
    // What `yarn build:cli` and `yarn bundle` make names no commit.
    const h = harness(newServer({ version, terminal: null }), 'pts/3', {
      version: async () => mine,
    });
    expect(await runCli(['status'], h.deps)).toBe(0);
    expect(h.err).toHaveLength(same ? 0 : 1);
  });

  it('status still prints this version when the server is down or predates it, and exits 1', async () => {
    const down = harness(new Error('connect ECONNREFUSED 127.0.0.1:44040'));
    expect(await runCli(['status'], down.deps)).toBe(1);
    expect(down.out).toEqual(['palmux  1.3.0+abc1234']);
    expect(down.err[0]).toMatch(/cannot reach the palmux server/);

    const old = harness(
      ok({ commands: ['download', 'open', 'git', 'comments'], error: 'expected' }),
    );
    expect(await runCli(['status'], old.deps)).toBe(1);
    expect(old.out).toEqual(['palmux  1.3.0+abc1234']);
    expect(old.err[0]).toMatch(/predates `palmux status`/);
  });

  it('open --wait returns once the window closed every opened file, asking with appear first', async () => {
    const opened = newServer({ opened: ['/home/u/renders/a.ts', '/b.ts'], failed: [] });
    const h = harness([
      opened,
      newServer({ open: ['/home/u/renders/a.ts', '/b.ts'] }),
      newServer({ open: ['/b.ts'] }),
      newServer({ open: [] }),
    ]);
    expect(await runCli(['open', '-w', 'a.ts', '/b.ts'], h.deps)).toBe(0);
    expect(h.posted).toEqual([
      { cmd: 'open', tty: 'pts/3', paths: ['/home/u/renders/a.ts', '/b.ts'] },
      { cmd: 'wait', paths: ['/home/u/renders/a.ts', '/b.ts'], appear: true },
      { cmd: 'wait', paths: ['/home/u/renders/a.ts', '/b.ts'] },
      { cmd: 'wait', paths: ['/b.ts'] },
    ]);

    const long = harness([opened, newServer({ open: [] })]);
    expect(await runCli(['open', '--wait', 'a.ts'], long.deps)).toBe(0);
    expect(long.posted).toHaveLength(2);
  });

  it('open --wait keeps waiting across a server restart, and gives up after a minute of it', async () => {
    const opened = newServer({ opened: ['/a.ts'], failed: [] });
    const blip = harness([
      opened,
      new Error('ECONNREFUSED'),
      new Error('ECONNREFUSED'),
      newServer({ open: [] }),
    ]);
    expect(await runCli(['open', '-w', '/a.ts'], blip.deps)).toBe(0);
    expect(blip.posted).toHaveLength(4);
    expect(blip.err).toEqual([]);

    const gone = harness([opened, new Error('ECONNREFUSED')]);
    expect(await runCli(['open', '-w', '/a.ts'], gone.deps)).toBe(1);
    expect(gone.err.at(-1)).toMatch(/cannot reach the palmux server/);
  });

  it('open --wait waits for what opened and still exits 1 for a failure; nothing opened waits for nothing', async () => {
    const partial = harness([
      newServer({ opened: ['/a.ts'], failed: [{ path: '/d', error: 'path is a directory' }] }),
      newServer({ open: [] }),
    ]);
    expect(await runCli(['open', '-w', '/a.ts', '/d'], partial.deps)).toBe(1);
    expect(partial.posted).toHaveLength(2);

    const nothing = harness(
      newServer({ opened: [], failed: [{ path: '/d', error: 'not found' }] }),
    );
    expect(await runCli(['open', '-w', '/d'], nothing.deps)).toBe(1);
    expect(nothing.posted).toHaveLength(1);

    const old = harness(
      ok({ commands: ['download', 'open', 'git', 'comments'], opened: ['/a.ts'], failed: [] }),
    );
    expect(await runCli(['open', '-w', '/a.ts'], old.deps)).toBe(1);
    expect(old.err).toEqual([
      'palmux: this palmux server predates `palmux open --wait`; restart it',
    ]);
  });

  it('takes -w only after open', async () => {
    const h = harness(newServer({}));
    expect(await runCli(['git', '-w'], h.deps)).toBe(2);
    expect(h.err[0]).toBe("palmux: unknown option '-w'");
  });

  it('names the terminal by its tab where no stream is one', async () => {
    const caller = (): Caller => ({ tab: '3', gen: '0a1b2c3d' });
    const h = harness(newServer({ opened: ['/a.ts'], failed: [] }), null, { caller });
    expect(await runCli(['open', '/a.ts'], h.deps)).toBe(0);
    expect(h.posted).toEqual([{ cmd: 'open', tab: '3', gen: '0a1b2c3d', paths: ['/a.ts'] }]);

    // Its shell was found again under another id.
    const terminal = { id: '5', window: null, attached: true };
    const s = harness(newServer({ version: '1.3.0+abc1234', terminal }), null, { caller });
    expect(await runCli(['status'], s.deps)).toBe(0);
    expect(s.posted).toEqual([{ cmd: 'status', tab: '3', gen: '0a1b2c3d' }]);
    expect(s.out.at(-1)).toBe('tab     3: terminal 5, shown in the main window');
  });

  it('notify posts the place and the state, and prints nothing', async () => {
    const h = harness(newServer({}));
    expect(await runCli(['notify', 'done', '--message', '--help me'], h.deps)).toBe(0);
    expect(await runCli(['notify', '--message', '', 'none'], h.deps)).toBe(0);
    expect(h.posted).toEqual([
      { cmd: 'notify', place: { tty: 'pts/3' }, state: 'done', message: '--help me' },
      { cmd: 'notify', place: { tty: 'pts/3' }, state: 'none' },
    ]);
    expect([...h.out, ...h.err]).toEqual([]);
  });

  it('notify outside palmux and tmux exits 1 and says so', async () => {
    const h = harness(newServer({}), null);
    expect(await runCli(['notify', 'done'], h.deps)).toBe(1);
    expect(h.err).toEqual(['palmux: not in a palmux terminal']);
    expect(h.posted).toEqual([]);
  });

  it.each([
    [['notify']],
    [['notify', 'bell']],
    [['notify', 'done', 'Build finished']],
    [['notify', 'done', '--message']],
    [['hooks']],
    [['hooks', 'remove']],
    [['skill', 'x']],
    [['mcp', 'x']],
    [['wait', '/a.ts']],
  ])('exits 2 with the usage for %j', async (argv) => {
    const h = harness(newServer({}));
    expect(await runCli(argv, h.deps)).toBe(2);
    expect(h.err).toEqual([USAGE]);
    expect(h.posted).toEqual([]);
  });

  const EVENT = {
    hook_event_name: 'PermissionRequest',
    session_id: 'abc',
    transcript_path: '/p/abc.jsonl',
    cwd: '/repo',
    tool_name: 'Bash',
  };

  it('agent-hook posts where Claude Code runs and what the server reads of the event', async () => {
    const input = async (): Promise<string> =>
      JSON.stringify({ ...EVENT, prompt: 'x'.repeat(10_000), tool_input: { command: 'rm' }, n: 1 });
    const h = harness(newServer({}), 'pts/3', { input });
    expect(await runCli(['agent-hook'], h.deps)).toBe(0);
    expect(h.posted).toEqual([
      {
        cmd: 'agent-hook',
        place: { tty: 'pts/3' },
        claudePid: 40,
        claudeStart: 4000,
        payload: { ...EVENT, prompt: 'x'.repeat(4096) },
      },
    ]);
    expect([...h.out, ...h.err]).toEqual([]);
  });

  it.each<[string, Error | { status: number; text: string }, Partial<CliDeps>]>([
    ['the server is down', new Error('ECONNREFUSED'), {}],
    ['the server refuses', { status: 409, text: '{"error":"no"}' }, {}],
    ['it runs nowhere palmux knows', ok({}), { place: async () => null }],
    ['the event is not JSON', ok({}), { input: async () => 'nope' }],
    ['the event is not an object', ok({}), { input: async () => '[]' }],
    ['stdin fails', ok({}), { input: () => Promise.reject(new Error('stopped')) }],
  ])('agent-hook exits 0 and prints nothing when %s', async (_why, reply, over) => {
    const input = async (): Promise<string> => JSON.stringify(EVENT);
    const h = harness(reply, 'pts/3', { input, ...over });
    // Claude Code reads an exit 2 as an order to stop, so no argument can lead to one either.
    expect(await runCli(['agent-hook', '-x', 'y'], h.deps)).toBe(0);
    expect([...h.out, ...h.err]).toEqual([]);
  });

  it('hooks install adds the hooks, and the second time says they are there', async () => {
    const dir = fresh();
    const path = join(dir, 'settings.json');
    writeFileSync(path, '{"model":"opus"}');
    const h = harness(new Error('down'), null, { env: { CLAUDE_CONFIG_DIR: dir } });
    expect(await runCli(['hooks', 'install'], h.deps)).toBe(0);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ model: 'opus', ...CLAUDE_HOOKS });
    expect(await runCli(['hooks', 'install'], h.deps)).toBe(0);
    expect(h.out).toEqual([
      `added the hooks to ${path}`,
      `the old file is ${path}.palmux-bak`,
      `the hooks are already installed in ${path}`,
    ]);

    writeFileSync(path, '[]');
    expect(await runCli(['hooks', 'install'], h.deps)).toBe(1);
    expect(h.err).toEqual([`palmux: ${path}: not a JSON object`]);
  });

  it('hooks print shows the entries and writes nothing', async () => {
    const dir = fresh();
    const h = harness(new Error('down'), null, { env: { CLAUDE_CONFIG_DIR: dir } });
    expect(await runCli(['hooks', 'print'], h.deps)).toBe(0);
    expect(JSON.parse(h.out.join('\n'))).toEqual(CLAUDE_HOOKS);
    expect(existsSync(join(dir, 'settings.json'))).toBe(false);
  });

  it('skill prints the document with the server down', async () => {
    const h = harness(new Error('down'), null);
    expect(await runCli(['skill'], h.deps)).toBe(0);
    expect(h.written).toEqual([AGENT_SKILL]);
    expect(h.posted).toEqual([]);
  });

  it('--help lists every command', async () => {
    const h = harness(new Error('down'), null);
    expect(await runCli(['--help'], h.deps)).toBe(0);
    for (const { forms } of CLI_USAGE) {
      for (const form of forms) expect(h.out[0]).toContain(`palmux ${form}\n`);
    }
  });
});

describe('buildRequest', () => {
  it('reads relative paths from the directory it is given, and the caller from the environment', async () => {
    const env = { ...TAB_ENV };
    // The test run has no terminal on its streams, or has one: either names the caller.
    const built = await buildRequest('open', ['a.ts:12', '-b'], '/r', env);
    expect(built).toMatchObject({
      ok: true,
      body: { cmd: 'open', paths: ['/r/a.ts:12', '/r/-b'] },
    });
  });

  it('answers a failure in place of a body', async () => {
    const nowhere = { caller: () => null, place: async () => null };
    expect(await buildRequest('git', [], '/r', {}, nowhere)).toEqual({
      ok: false,
      exitCode: 1,
      lines: [
        {
          to: 'err',
          text: 'palmux: this shell has no terminal; run palmux git inside a palmux terminal',
        },
      ],
    });
  });
});

describe('interpretReply', () => {
  it('is a failure when one path of a 200 was refused', () => {
    const text = JSON.stringify({
      commands: CLI_COMMANDS,
      opened: ['/a'],
      failed: [{ path: '/d', error: 'path is a directory' }],
    });
    expect(interpretReply('open', { status: 200, text })).toEqual({
      ok: false,
      exitCode: 1,
      lines: [
        { to: 'out', text: 'opened /a' },
        { to: 'err', text: 'palmux: /d: path is a directory' },
      ],
    });
  });
});

describe('interpretReply, for a caller with a reply and nothing else', () => {
  it.each<[CliCommand, object, string[]]>([
    ['download', { sent: ['/a'], failed: [] }, ['downloading /a']],
    ['open', { opened: ['/a'], failed: [] }, ['opened /a']],
    ['git', { repo: '/r' }, ['Source Control: /r']],
    ['comments', { markdown: '# Review' }, ['# Review']],
    ['web', { url: 'http://localhost:80/' }, ['opened http://localhost:80/']],
    ['wait', { open: [] }, []],
    ['notify', {}, []],
    ['agent-hook', {}, []],
    [
      'status',
      {
        version: '2.0.0',
        terminal: { id: '3', window: null, attached: true },
        ptyHost: { mode: 'process', pid: 4711 },
      },
      ['server  2.0.0', 'pty-host  pid 4711', 'terminal 3, shown in the main window'],
    ],
    ['status', { version: '2.0.0', terminal: null }, ['server  2.0.0', 'not a palmux terminal']],
    ['status', { version: '2.0.0' }, ['server  2.0.0', 'tty     none: this shell has no terminal']],
  ])('says what %s did: %j', (cmd, body, lines) => {
    const text = JSON.stringify({ commands: CLI_COMMANDS, ...body });
    const { ok, exitCode, lines: said } = interpretReply(cmd, { status: 200, text });
    expect({ ok, exitCode }).toEqual({ ok: true, exitCode: 0 });
    expect(said.map((line) => line.text)).toEqual(lines);
  });
});

describe('palmux agent-hook, as Claude Code runs it', () => {
  const MAIN = fileURLToPath(new URL('./palmux-cli-main.ts', import.meta.url));
  const TSX = createRequire(import.meta.url).resolve('tsx/cli');
  const servers: Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  /** A server that takes connections and never answers; the sockets it holds. */
  const silent = async (at: { port: number; host: string } | { path: string }) => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket.on('error', () => {}).resume());
    });
    servers.push(server);
    await once(server.listen(at), 'listening');
    return sockets;
  };

  /**
   * The same on a free port. Any of them can be taken: the kernel gives them to outgoing connections
   * too, and one that has closed keeps its port for a minute.
   */
  const silentPort = async () => {
    for (;;) {
      const port = 45_000 + Math.floor(Math.random() * 1000);
      try {
        const asked = await silent({ port, host: '127.0.0.1' });
        return { env: { PALMUX_PORT: String(port) }, asked };
      } catch (error) {
        if (!String(error).includes('EADDRINUSE')) throw error;
      }
    }
  };

  /** Runs the hook; `null` leaves its stdin open. */
  const hook = async (env: NodeJS.ProcessEnv, input: string | null) => {
    const { TMUX: _, TMUX_PANE: __, ...base } = process.env;
    const started = performance.now();
    const child = spawn(process.execPath, [TSX, MAIN, 'agent-hook'], {
      env: { ...base, PALMUX_NO_AUTH: '1', PALMUX_PORT: '45999', ...TAB_ENV, ...env },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    if (input !== null) child.stdin.end(input);
    const [code] = await once(child, 'close');
    return { code, output, inTime: performance.now() - started < 2000 };
  };
  const FINE = { code: 0, output: '', inTime: true };
  const EVENT = JSON.stringify({ hook_event_name: 'Stop', session_id: 'abc' });

  it('ends in time when the server never answers', async () => {
    const { env, asked } = await silentPort();
    expect(await hook(env, EVENT)).toEqual(FINE);
    expect(asked).toHaveLength(1);
  });

  it('ends in time when its input never does', async () => {
    expect(await hook({}, null)).toEqual(FINE);
  });

  it.skipIf(tmuxBinary() === null)(
    'ends in time when tmux never answers, and leaves none',
    async () => {
      const path = join(fresh(), 's');
      const asked = await silent({ path });
      expect(await hook({ TMUX: `${path},1,0`, TMUX_PANE: '%1' }, EVENT)).toEqual(FINE);
      expect(asked).toHaveLength(1);
      await vi.waitFor(() => expect(asked[0]!.closed).toBe(true));
    },
  );

  it.each(['config.json', 'secret'])(
    'ends in time when %s is a pipe nobody writes to',
    async (name) => {
      const dir = fresh();
      writeFileSync(join(dir, 'secret'), 'a'.repeat(64));
      rmSync(join(dir, name), { force: true });
      execFileSync('mkfifo', [join(dir, name)]);
      const { env } = await silentPort();
      const readsDir = { ...env, PALMUX_CONFIG_DIR: dir, PALMUX_NO_AUTH: '' };
      expect(await hook(readsDir, EVENT)).toEqual(FINE);
    },
  );

  it('ends in time when the disk its config is on never answers, and leaves none', async () => {
    const dir = fresh();
    const pid = join(dir, 'pid');
    // What looks at the files is the only thing that waits for them.
    writeFileSync(join(dir, 'sh'), `#!/bin/sh\necho $$ > '${pid}'\nexec sleep 60\n`, {
      mode: 0o755,
    });
    const { env, asked } = await silentPort();
    expect(await hook({ ...env, PATH: `${dir}:${process.env['PATH']}` }, EVENT)).toEqual(FINE);
    expect(asked).toHaveLength(0);
    const probe = Number(readFileSync(pid, 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(probe, 0)).toThrow());
  });

  it('says nothing when the server is down and the config cannot be read', async () => {
    const dir = fresh();
    writeFileSync(join(dir, 'config.json'), 'nope');
    expect(await hook({ PALMUX_CONFIG_DIR: dir, PALMUX_PORT: '45999' }, EVENT)).toEqual(FINE);
  });
});
