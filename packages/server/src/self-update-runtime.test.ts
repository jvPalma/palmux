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
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { mkdtempSync, readdirSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clampIntervalMs, createUpdater, type UpdateDeps } from './self-update';
import { createUpdateDeps } from './self-update-runtime';
import { DEFAULT_SELF_UPDATE } from './app-config';

// Passthroughs: the stage() cases read where the work directory was made, fail one rename and
// cut a recursive delete short.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: vi.fn(actual.mkdtemp),
    rename: vi.fn(actual.rename),
    rm: vi.fn(actual.rm),
  };
});

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

let root: string;
let server: Server;
let base: string;
/** Served assets, keyed by URL path. */
const assets = new Map<string, Buffer>();
let releaseTag = 'v9.9.0';

/** A stand-in bundle: one executable that prints the version it claims to be, or runs `body`. */
function makeBundle(
  reportedVersion: string,
  wrapped = true,
  body = `echo ${reportedVersion}`,
): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'palmux-mkbundle-'));
  mkdirSync(join(dir, 'bin'));
  const exe = join(dir, 'bin', 'palmux');
  writeFileSync(exe, `#!/bin/sh\n${body}\n`);
  chmodSync(exe, 0o755);
  const payload = wrapped ? ['-C', dir, 'bin'] : ['-C', join(dir, 'bin'), 'palmux'];
  execFileSync('tar', ['-czf', join(dir, 'b.tar.gz'), ...payload]);
  const buf = readFileSync(join(dir, 'b.tar.gz'));
  rmSync(dir, { recursive: true, force: true });
  return buf;
}

/** Publish a bundle as a release, optionally corrupting one integrity input. */
function publish(reportedVersion: string, tamper?: 'bundle' | 'signature', body?: string): void {
  let bundle = makeBundle(reportedVersion, true, body);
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

const liveExe = (): string => join(root, 'bin', 'palmux');
const runLive = (): string => execFileSync(liveExe(), ['--version']).toString().trim();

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
  writeFileSync(liveExe(), '#!/bin/sh\necho 1.0.0\n');
  chmodSync(liveExe(), 0o755);

  server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (path.endsWith('/releases')) {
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
    { entry: join(root, 'bin', 'palmux') },
  );

describe('self-update end-to-end against a local release server', () => {
  it('verifies, stages and swaps the bundle, retaining the previous one', async () => {
    publish('9.9.0');
    expect(runLive()).toBe('1.0.0');

    const outcome = await updaterFor().checkNow();

    expect(outcome).toBe('staged');
    expect(runLive()).toBe('9.9.0'); // the live bundle really was replaced
    expect(
      execFileSync(join(root, 'bin.prev', 'palmux'), ['--version'])
        .toString()
        .trim(),
    ).toBe('1.0.0'); // and the previous one is retained for rollback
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

  it('kills a health check that hangs and rolls back, at every poll that finds the release', async () => {
    const started = join(root, 'started');
    publish('9.9.0', undefined, `echo $$ >> '${started}'\nexec sleep 60`);
    const pids = (): number[] => text(started).split('\n').slice(0, -1).map(Number);
    const prev = join(root, 'bin.prev', 'palmux');
    const before = text(liveExe());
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
      for (const [polls, wait] of [every, every - 10_000].entries()) {
        await vi.advanceTimersByTimeAsync(wait);
        await until(() => pids().length === polls + 1);
        expect(text(prev)).toBe(before);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(text(liveExe())).not.toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        await until(() => failures === polls + 1);
        expect(text(liveExe())).toBe(before);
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
    expect(existsSync(join(root, 'bin', 'palmux'))).toBe(true);
  }, 30000);
});

describe('stage() swaps the bundle without leaving its filesystem', () => {
  let parent: string;
  const live = (): string => join(parent, 'bin');
  const liveScript = (): string => readFileSync(join(live(), 'palmux'), 'utf8');
  const stage = (bundle: Buffer, entryName = 'palmux') =>
    createUpdateDeps({ repo: 'o/r', bundleDir: live(), entryName, notify: () => {} }).stage(
      bundle,
      '9.9.0',
    );

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), 'palmux-stage-'));
    mkdirSync(live());
    writeFileSync(join(live(), 'palmux'), '#!/bin/sh\necho 1.0.0\n');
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
    await stage(makeBundle('9.9.0', false));

    expect(readdirSync(live())).toEqual(['palmux']);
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
      const entry = join(String(path), 'palmux');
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

  it('leaves nothing behind when the tarball has no entry executable', async () => {
    await expect(stage(makeBundle('9.9.0'), 'absent')).rejects.toThrow('staged bundle has no');

    expect(liveScript()).toContain('1.0.0');
    expect(readdirSync(parent)).toEqual(['bin']);
  });
});
