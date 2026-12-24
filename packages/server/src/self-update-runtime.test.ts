// End-to-end self-update against a LOCAL fake release server.
//
// self-update.test.ts covers the policy with injected fakes; this file exercises
// the real plumbing — a real HTTP fetch, a real .tar.gz, a real Ed25519 signature,
// a real directory swap and a real `--version` health-check on a spawned process.
// It never touches the network: the release API is served from 127.0.0.1.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { mkdtempSync, readdirSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clampIntervalMs, createUpdater, type UpdateDeps } from './self-update';
import { createUpdateDeps } from './self-update-runtime';
import { DEFAULT_SELF_UPDATE } from './app-config';

// Passthroughs: the cases below read where the work directory was made, fail a rename and cut a
// recursive delete short.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: vi.fn(actual.mkdtemp),
    rename: vi.fn(actual.rename),
    rm: vi.fn(actual.rm),
  };
});

/** What the launcher starts for the `palmux` command. */
const COMMAND_FILES = ['palmux-cli.mjs', 'palmux-cli-commands.txt', 'palmux-mcp.mjs'];

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

let root: string;
let server: Server;
let base: string;
/** Served assets, keyed by URL path. */
const assets = new Map<string, Buffer>();
let releaseTag = 'v9.9.0';
/** For each time the release list was read, whether a bundle was live. */
const polls: boolean[] = [];

interface BundleShape {
  /** Under a `bin/` directory, or at the top of the tarball. */
  wrapped?: boolean;
  /** What the server runs. */
  body?: string;
  /** What the launcher runs. */
  launcher?: string;
  launcherMode?: number;
  without?: string;
}

/** A stand-in bundle: a server that prints the version it claims to be, or runs `body`, and a
 *  launcher that always answers, as the `palmux` command does without the server. */
function makeBundle(
  reportedVersion: string,
  {
    wrapped = true,
    body = `console.log('${reportedVersion}');`,
    launcher = `echo palmux ${reportedVersion}`,
    launcherMode = 0o755,
    without,
  }: BundleShape = {},
): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'palmux-mkbundle-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'palmux.mjs'), `${body}\n`);
  writeFileSync(join(bin, 'palmux'), `#!/bin/sh\n${launcher}\n`, { mode: launcherMode });
  for (const file of COMMAND_FILES) writeFileSync(join(bin, file), '');
  if (without) rmSync(join(bin, without));
  const payload = wrapped ? ['-C', dir, 'bin'] : ['-C', bin, ...readdirSync(bin)];
  execFileSync('tar', ['-czf', join(dir, 'b.tar.gz'), ...payload]);
  const buf = readFileSync(join(dir, 'b.tar.gz'));
  rmSync(dir, { recursive: true, force: true });
  return buf;
}

/** Publish a bundle as a release, optionally corrupting one integrity input. */
function publish(
  reportedVersion: string,
  tamper?: 'bundle' | 'signature',
  shape?: BundleShape,
): void {
  let bundle = makeBundle(reportedVersion, shape);
  const signature = cryptoSign(null, bundle, privateKey);
  const digest = createHash('sha256').update(bundle).digest('hex');
  if (tamper === 'bundle') bundle = Buffer.concat([bundle, Buffer.from('x')]);
  assets.set('/dl/bundle.tar.gz', bundle);
  assets.set('/dl/bundle.tar.gz.sha256', Buffer.from(`${digest}  bundle.tar.gz\n`));
  assets.set(
    '/dl/bundle.tar.gz.sig',
    tamper === 'signature' ? Buffer.from(signature).fill(0) : signature,
  );
}

const liveEntry = (): string => join(root, 'bin', 'palmux.mjs');
const prevEntry = (): string => join(root, 'bin.prev', 'palmux.mjs');
const runEntry = (path: string): string =>
  execFileSync(process.execPath, [path, '--version'], { timeout: 5000 }).toString().trim();
const runLive = (): string => runEntry(liveEntry());

/** Empty for a file that is missing, as the live one is for a moment of the rollback. */
const text = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};
const running = (pid: number): boolean => existsSync(`/proc/${pid}`);

/** Waits for a file or a process while the test's clock stands still. */
const until = async (done: () => boolean): Promise<void> => {
  const limit = performance.now() + 5000;
  while (!done() && performance.now() < limit) await new Promise((next) => setImmediate(next));
  expect(done()).toBe(true);
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'palmux-update-e2e-'));
  mkdirSync(join(root, 'bin'));
  writeFileSync(liveEntry(), "console.log('1.0.0');\n");

  server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (path.endsWith('/releases')) {
      polls.push(existsSync(liveEntry()));
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify([
          {
            tag_name: releaseTag,
            prerelease: false,
            draft: false,
            assets: [...assets.keys()].map((p) => ({
              name: p.slice(p.lastIndexOf('/') + 1),
              browser_download_url: `${base}${p}`,
            })),
          },
        ]),
      );
      return;
    }
    const body = assets.get(path);
    if (!body) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? String(addr.port) : '0'}`;
});

afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const updaterFor = (notify: UpdateDeps['notify'] = () => {}) =>
  createUpdater(
    { ...DEFAULT_SELF_UPDATE, enabled: true, repo: 'o/r', publicKey: PUBLIC_PEM },
    createUpdateDeps({
      repo: 'o/r',
      bundleDir: join(root, 'bin'),
      apiBase: base,
      notify,
    }),
    // A .ts entry would (correctly) short-circuit as a source deployment.
    { entry: liveEntry() },
  );

describe('self-update end-to-end against a local release server', () => {
  it('verifies, stages and swaps the bundle, retaining the previous one', async () => {
    publish('9.9.0');
    expect(runLive()).toBe('1.0.0');

    const outcome = await updaterFor().checkNow();

    expect(outcome).toBe('staged');
    expect(runLive()).toBe('9.9.0'); // the live bundle really was replaced
    expect(runEntry(prevEntry())).toBe('1.0.0'); // and the previous one is retained for rollback
  }, 30000);

  it('rolls back when the staged bundle fails its health-check', async () => {
    // Tag says 9.9.0 but the binary reports something else — exactly the
    // "shipped the wrong artifact" case rollback exists for.
    publish('0.0.7');
    const before = runLive();

    const outcome = await updaterFor().checkNow();

    expect(outcome).toBe('rolled-back');
    expect(runLive()).toBe(before); // restored, not left broken
  }, 30000);

  it('rolls back a bundle whose command works and whose server does not', async () => {
    publish('9.9.0', undefined, { body: 'process.exit(1);' });
    const before = runLive();

    expect(await updaterFor().checkNow()).toBe('rolled-back');
    expect(runLive()).toBe(before);
  }, 30000);

  it.each([
    ['fails', 'exit 1'],
    ['is of another version', 'echo palmux 0.0.7'],
  ])(
    'rolls back a bundle whose server works and whose command %s',
    async (_, launcher) => {
      publish('9.9.0', undefined, { launcher });
      const before = runLive();

      expect(await updaterFor().checkNow()).toBe('rolled-back');
      expect(runLive()).toBe(before);
    },
    30000,
  );

  it.each<[string, (from: string, to: string) => boolean]>([
    ['the previous bundle cannot be put back', (from) => from === join(root, 'bin.prev')],
    ['the rejected bundle cannot be moved aside', (_, to) => to.endsWith('.rejected')],
  ])(
    'keeps the only working bundle while %s, and does that before anything else',
    async (_, fails) => {
      publish('0.0.7');
      const before = text(liveEntry());
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const every = clampIntervalMs(DEFAULT_SELF_UPDATE.intervalHours);
      let failures = 0;
      const updater = updaterFor((stage) => {
        if (stage === 'failed') failures += 1;
      });
      polls.length = 0;
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (fails(String(from), String(to))) throw new Error('EIO: i/o error');
        await actual.rename(from, to);
      });
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      try {
        updater.start();
        for (const check of [1, 2]) {
          await vi.advanceTimersByTimeAsync(every);
          await until(() => failures === check);
          expect(text(prevEntry())).toBe(before);
          expect(error).toHaveBeenCalledTimes(check);
          expect(error).toHaveBeenLastCalledWith(expect.stringContaining('EIO'));
        }
        expect(polls).toEqual([true]);

        vi.mocked(rename).mockImplementation(actual.rename);
        await vi.advanceTimersByTimeAsync(every);
        await until(() => failures === 3);
        // The bundle was back before the release list was read again.
        expect(polls).toEqual([true, true]);
        expect(text(liveEntry())).toBe(before);
        expect(readdirSync(root).filter((name) => name.endsWith('.rejected'))).toEqual([]);
        expect(error).toHaveBeenCalledTimes(2);
      } finally {
        updater.stop();
        vi.useRealTimers();
        vi.mocked(rename).mockImplementation(actual.rename);
        error.mockRestore();
      }
    },
    30000,
  );

  // The bundle that failed starts its server just as well: nothing but the disk can tell the next
  // process that `bin.prev` is the only one with a command.
  it.each<[string, (from: string, to: string) => boolean]>([
    ['the previous bundle could not be put back', (from) => from === join(root, 'bin.prev')],
    ['the rejected bundle could not be moved aside', (_, to) => to.endsWith('.rejected')],
  ])(
    'finishes a rollback after a restart when %s',
    async (_, fails) => {
      publish('9.9.0', undefined, { launcher: 'exit 1' });
      const before = text(liveEntry());
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (fails(String(from), String(to))) throw new Error('EIO: i/o error');
        await actual.rename(from, to);
      });
      try {
        expect(await updaterFor().checkNow()).toBe('rollback-failed');
      } finally {
        vi.mocked(rename).mockImplementation(actual.rename);
        error.mockRestore();
      }
      polls.length = 0;

      expect(await updaterFor().checkNow()).toBe('rolled-back');
      expect(polls).toEqual([true]);
      expect(text(liveEntry())).toBe(before);
      expect(readdirSync(root).filter((name) => name.endsWith('.rejected'))).toEqual([]);
    },
    30000,
  );

  it('kills a health check that hangs and rolls back, at every poll that finds the release', async () => {
    const started = join(root, 'started');
    publish('9.9.0', undefined, {
      body: `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(started)}, \`\${process.pid}\\n\`);
setInterval(() => {}, 60_000);`,
    });
    const pids = (): number[] => text(started).split('\n').slice(0, -1).map(Number);
    const before = text(liveEntry());
    const every = clampIntervalMs(DEFAULT_SELF_UPDATE.intervalHours);
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    let failures = 0;
    const updater = updaterFor((stage) => {
      if (stage === 'failed') failures += 1;
    });
    try {
      updater.start();
      for (const [poll, wait] of [every, every - 10_000].entries()) {
        await vi.advanceTimersByTimeAsync(wait);
        await until(() => pids().length === poll + 1);
        expect(text(prevEntry())).toBe(before);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(text(liveEntry())).not.toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        await until(() => failures === poll + 1);
        expect(text(liveEntry())).toBe(before);
        await until(() => !pids().some(running));
      }
    } finally {
      updater.stop();
      vi.useRealTimers();
      for (const pid of pids().filter(running)) process.kill(pid, 'SIGKILL');
    }
  }, 30000);

  it('rejects a tampered bundle without touching the live install', async () => {
    publish('9.9.0', 'bundle');
    const before = runLive();

    const outcome = await updaterFor().checkNow();

    expect(outcome).toBe('rejected-checksum');
    expect(runLive()).toBe(before);
  }, 30000);

  it('rejects a bad signature even when the checksum matches', async () => {
    publish('9.9.0', 'signature');
    const before = runLive();

    const outcome = await updaterFor().checkNow();

    expect(outcome).toBe('rejected-signature');
    expect(runLive()).toBe(before);
  }, 30000);

  it('is up-to-date when the release is not newer than the running version', async () => {
    releaseTag = 'v0.0.1';
    publish('0.0.1');
    const before = runLive();

    const outcome = await updaterFor().checkNow();

    releaseTag = 'v9.9.0';
    expect(outcome).toBe('up-to-date');
    expect(runLive()).toBe(before);
    expect(existsSync(liveEntry())).toBe(true);
  }, 30000);
});

describe('stage() swaps the bundle without leaving its filesystem', () => {
  let parent: string;
  const live = (): string => join(parent, 'bin');
  const liveScript = (): string => readFileSync(join(live(), 'palmux.mjs'), 'utf8');
  const depsOf = (entryName = 'palmux.mjs') =>
    createUpdateDeps({ repo: 'o/r', bundleDir: live(), entryName, notify: () => {} });
  const stage = (bundle: Buffer, entryName?: string) => depsOf(entryName).stage(bundle, '9.9.0');

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), 'palmux-stage-'));
    mkdirSync(live());
    writeFileSync(join(live(), 'palmux.mjs'), "console.log('1.0.0');\n");
    vi.mocked(mkdtemp).mockClear();
    vi.mocked(rename).mockClear();
  });
  afterEach(() => rmSync(parent, { recursive: true, force: true }));

  it('works in a sibling of the bundle and removes it after the swap', async () => {
    await stage(makeBundle('9.9.0'));

    expect(vi.mocked(mkdtemp).mock.calls).toEqual([[join(parent, '.palmux-update-')]]);
    expect(liveScript()).toContain('9.9.0');
    expect(readdirSync(parent).toSorted()).toEqual(['bin', 'bin.prev']);
  });

  it('keeps the archive out of a bundle whose tarball has no wrapper directory', async () => {
    await (await stage(makeBundle('9.9.0', { wrapped: false }))).accept();

    expect(readdirSync(live()).toSorted()).toEqual(
      ['palmux', 'palmux.mjs', ...COMMAND_FILES].toSorted(),
    );
    expect(readdirSync(parent).toSorted()).toEqual(['bin', 'bin.prev']);
  });

  it('puts the live bundle back when the new one cannot be renamed into place', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(rename)
      .mockImplementationOnce(actual.rename) // the live bundle moves to .prev
      .mockImplementationOnce(() => Promise.reject(new Error('EXDEV: cross-device link')));

    await expect(stage(makeBundle('9.9.0'))).rejects.toThrow('EXDEV');

    expect(liveScript()).toContain('1.0.0');
    expect(readdirSync(parent)).toEqual(['bin']);
  });

  it('stages nothing until a live bundle it could not put back is back', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const deps = depsOf();
    vi.mocked(rename)
      .mockImplementationOnce(actual.rename) // the live bundle moves to .prev
      .mockRejectedValueOnce(new Error('EXDEV: cross-device link'))
      .mockRejectedValueOnce(new Error('EIO: i/o error'));

    await expect(deps.stage(makeBundle('9.9.0'), '9.9.0')).rejects.toThrow('EIO');
    await expect(deps.stage(makeBundle('9.9.0'), '9.9.0')).rejects.toThrow('no bundle is live');
    expect(readdirSync(parent)).toEqual(['bin.prev']);

    await deps.recover();
    expect(liveScript()).toContain('1.0.0');
    await deps.stage(makeBundle('9.9.0'), '9.9.0');
    expect(liveScript()).toContain('9.9.0');
  });

  it('stages nothing over a bundle that has not been accepted', async () => {
    await stage(makeBundle('9.9.0'));

    await expect(stage(makeBundle('9.9.1'))).rejects.toThrow('unfinished');

    expect(liveScript()).toContain('9.9.0');
    expect(runEntry(join(parent, 'bin.prev', 'palmux.mjs'))).toBe('1.0.0');
    await depsOf().recover();
    expect(liveScript()).toContain('1.0.0');
    expect(readdirSync(parent)).toEqual(['bin']);
  });

  it('leaves an accepted bundle live, whichever process looks next', async () => {
    await (await stage(makeBundle('9.9.0'))).accept();

    await depsOf().recover();

    expect(liveScript()).toContain('9.9.0');
    expect(readdirSync(parent).toSorted()).toEqual(['bin', 'bin.prev']);
  });

  it('never deletes the previous bundle when no bundle is live', async () => {
    renameSync(live(), join(parent, 'bin.prev'));

    await expect(stage(makeBundle('9.9.0'))).rejects.toThrow('no bundle is live');

    expect(readdirSync(parent)).toEqual(['bin.prev']);
    expect(readdirSync(join(parent, 'bin.prev'))).toEqual(['palmux.mjs']);
  });

  it('puts the previous bundle back on restore and keeps no copy of the rejected one', async () => {
    const staged = await stage(makeBundle('9.9.0'));

    await staged.restore();

    expect(liveScript()).toContain('1.0.0');
    expect(readdirSync(parent)).toEqual(['bin']);
  });

  it('never leaves a half-deleted bundle live when a rollback is cut short', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const staged = await stage(makeBundle('9.9.0'));
    vi.mocked(rm).mockImplementation(async (path, options) => {
      const entry = join(String(path), 'palmux.mjs');
      if (!existsSync(entry)) return actual.rm(path, options);
      rmSync(entry);
      throw new Error('cut short');
    });
    try {
      await staged.restore();
    } finally {
      vi.mocked(rm).mockImplementation(actual.rm);
      warn.mockRestore();
    }

    expect(liveScript()).toContain('1.0.0');
    // What could not be deleted stays under a name nothing starts.
    expect(readdirSync(parent).toSorted()).toEqual([
      expect.stringMatching(/^\.palmux-update-.+\.rejected$/),
      'bin',
    ]);
  });

  // The server runs without them, so nothing would say that the bundle has no command.
  it.each<[string, BundleShape]>([
    ...['palmux', ...COMMAND_FILES].map((without): [string, BundleShape] => [
      `has no ${without}`,
      { without },
    ]),
    ['cannot run palmux', { launcherMode: 0o644 }],
  ])('keeps the live bundle when the staged one %s', async (reason, shape) => {
    await expect(stage(makeBundle('9.9.0', shape))).rejects.toThrow(`staged bundle ${reason}`);

    expect(liveScript()).toContain('1.0.0');
    expect(readdirSync(parent)).toEqual(['bin']);
  });

  it('leaves nothing behind when the tarball has no entry executable', async () => {
    await expect(stage(makeBundle('9.9.0'), 'absent')).rejects.toThrow('staged bundle has no');

    expect(liveScript()).toContain('1.0.0');
    expect(readdirSync(parent)).toEqual(['bin']);
  });
});
