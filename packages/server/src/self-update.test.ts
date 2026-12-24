import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { DEFAULT_SELF_UPDATE, type SelfUpdateConfig } from './app-config';
import {
  clampIntervalMs,
  createUpdater,
  isSourceDeployment,
  pickRelease,
  verifyBundle,
  type Release,
  type UpdateDeps,
} from './self-update';

// A real Ed25519 keypair + a real signature: the crypto path is exercised, not mocked.
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const OTHER_PEM = generateKeyPairSync('ed25519')
  .publicKey.export({ type: 'spki', format: 'pem' })
  .toString();

const BUNDLE = Buffer.from('palmux bundle bytes');
const SHA256 = createHash('sha256').update(BUNDLE).digest('hex');
const SIGNATURE = signBytes(null, BUNDLE, privateKey);

/** Far ahead of any real APP_VERSION, so "newer" never depends on the package version. */
const NEXT = '999.1.0';
const BUNDLE_ENTRY = '/opt/palmux/bin/palmux';

const makeRelease = (over: Partial<Release> = {}): Release => ({
  tag: `v${NEXT}`,
  prerelease: false,
  assets: [
    { name: 'palmux-linux-x64.tgz', url: 'https://rel/bundle' },
    { name: 'palmux-linux-x64.tgz.sha256', url: 'https://rel/sum' },
    { name: 'palmux-linux-x64.tgz.sig', url: 'https://rel/sig' },
  ],
  ...over,
});

const makeConfig = (over: Partial<SelfUpdateConfig> = {}): SelfUpdateConfig => ({
  ...DEFAULT_SELF_UPDATE,
  enabled: true,
  repo: 'jvpalma/palmux',
  publicKey: PUBLIC_PEM,
  ...over,
});

interface FakeOpts {
  release?: Release | null;
  sha256?: string;
  signature?: Buffer;
  health?: () => Promise<string>;
}

function makeDeps(opts: FakeOpts = {}) {
  const restore = vi.fn(async () => {});
  const accept = vi.fn(async () => {});
  const deps = {
    fetchLatestRelease: vi.fn(async () =>
      opts.release === undefined ? makeRelease() : opts.release,
    ),
    download: vi.fn(async (url: string) => {
      if (url.endsWith('/sum')) return Buffer.from(`${opts.sha256 ?? SHA256}  palmux.tgz\n`);
      if (url.endsWith('/sig')) return opts.signature ?? SIGNATURE;
      return BUNDLE;
    }),
    stage: vi.fn(async () => ({ accept, restore })),
    recover: vi.fn(async () => {}),
    healthCheck: vi.fn(opts.health ?? (async () => NEXT)),
    notify: vi.fn(),
    now: vi.fn(() => 0),
  } satisfies UpdateDeps;
  return { deps, accept, restore };
}

const stages = (deps: { notify: { mock: { calls: unknown[][] } } }): unknown[] =>
  deps.notify.mock.calls.map((c) => c[0]);

describe('isSourceDeployment', () => {
  it('is true for a .ts entry (tsx) and false for the bundle', () => {
    expect(isSourceDeployment('/home/u/palmux/packages/server/src/index.ts')).toBe(true);
    expect(isSourceDeployment('/home/u/palmux/src/index.mts')).toBe(true);
    expect(isSourceDeployment(BUNDLE_ENTRY)).toBe(false);
    expect(isSourceDeployment('/opt/palmux/bin/palmux.js')).toBe(false);
  });
});

describe('pickRelease', () => {
  it('ignores prereleases on the stable channel and accepts them on prerelease', () => {
    const pre = makeRelease({ prerelease: true });
    expect(pickRelease(pre, 'stable', '1.0.0')).toBeNull();
    expect(pickRelease(pre, 'prerelease', '1.0.0')).toBe(pre);
  });

  it('returns null for an equal or older tag, ignoring build metadata', () => {
    expect(pickRelease(makeRelease({ tag: 'v2.0.0' }), 'stable', '2.0.0+ab12cd3')).toBeNull();
    expect(pickRelease(makeRelease({ tag: 'v1.9.9' }), 'stable', '2.0.0')).toBeNull();
    expect(pickRelease(null, 'stable', '2.0.0')).toBeNull();
  });

  it('returns a newer release', () => {
    const rel = makeRelease({ tag: 'v2.1.0' });
    expect(pickRelease(rel, 'stable', '2.0.0+ab12cd3')).toBe(rel);
  });
});

describe('verifyBundle', () => {
  const base = { bundle: BUNDLE, sha256: SHA256, signature: SIGNATURE, publicKey: PUBLIC_PEM };

  it('accepts a matching checksum and a valid signature', () => {
    expect(verifyBundle(base)).toEqual({ ok: true });
  });

  it('rejects a bad checksum before looking at the signature', () => {
    expect(verifyBundle({ ...base, sha256: 'aa'.repeat(32) })).toEqual({
      ok: false,
      reason: 'checksum',
    });
    expect(verifyBundle({ ...base, sha256: 'short' })).toEqual({ ok: false, reason: 'checksum' });
  });

  it('rejects a signature made by another key', () => {
    expect(verifyBundle({ ...base, publicKey: OTHER_PEM })).toEqual({
      ok: false,
      reason: 'signature',
    });
    expect(verifyBundle({ ...base, signature: Buffer.alloc(64) })).toEqual({
      ok: false,
      reason: 'signature',
    });
  });

  it('reports an unusable public key', () => {
    expect(verifyBundle({ ...base, publicKey: 'not a pem' })).toEqual({ ok: false, reason: 'key' });
  });
});

describe('clampIntervalMs', () => {
  it('floors zero, negative, tiny and non-finite values at one hour', () => {
    expect(clampIntervalMs(0)).toBe(3_600_000);
    expect(clampIntervalMs(-5)).toBe(3_600_000);
    expect(clampIntervalMs(0.1)).toBe(3_600_000);
    expect(clampIntervalMs(Number.NaN)).toBe(3_600_000);
  });

  it('keeps a sane interval', () => {
    expect(clampIntervalMs(24)).toBe(24 * 3_600_000);
  });
});

describe('createUpdater', () => {
  it('does nothing while disabled (the default) — no release is even fetched', async () => {
    const { deps } = makeDeps();
    const updater = createUpdater(DEFAULT_SELF_UPDATE, deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('disabled');
    updater.start();
    updater.stop();
    expect(deps.fetchLatestRelease).not.toHaveBeenCalled();
    expect(deps.notify).not.toHaveBeenCalled();
  });

  it('is a no-op on a source deployment', async () => {
    const { deps } = makeDeps();
    const updater = createUpdater(makeConfig(), deps, { entry: '/src/index.ts' });
    await expect(updater.checkNow()).resolves.toBe('source-deployment');
    expect(deps.fetchLatestRelease).not.toHaveBeenCalled();
  });

  it('reports no-release when the repo has none', async () => {
    const { deps } = makeDeps({ release: null });
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('no-release');
    expect(deps.download).not.toHaveBeenCalled();
  });

  it('reports up-to-date for an older release', async () => {
    const { deps } = makeDeps({ release: makeRelease({ tag: 'v0.0.1' }) });
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('up-to-date');
    expect(deps.download).not.toHaveBeenCalled();
  });

  it('filters a prerelease out on the stable channel', async () => {
    const { deps } = makeDeps({ release: makeRelease({ prerelease: true }) });
    const updater = createUpdater(makeConfig({ channel: 'stable' }), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('up-to-date');
    expect(deps.download).not.toHaveBeenCalled();
  });

  it('takes the same prerelease on the prerelease channel', async () => {
    const { deps } = makeDeps({ release: makeRelease({ prerelease: true }) });
    const updater = createUpdater(makeConfig({ channel: 'prerelease' }), deps, {
      entry: BUNDLE_ENTRY,
    });
    await expect(updater.checkNow()).resolves.toBe('staged');
  });

  it('rejects a checksum mismatch without staging', async () => {
    const { deps } = makeDeps({ sha256: 'bb'.repeat(32) });
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('rejected-checksum');
    expect(deps.stage).not.toHaveBeenCalled();
    expect(stages(deps)).toEqual(['downloading', 'failed']);
  });

  it('rejects a signature mismatch without staging', async () => {
    const { deps } = makeDeps({ signature: signBytes(null, Buffer.from('other'), privateKey) });
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('rejected-signature');
    expect(deps.stage).not.toHaveBeenCalled();
    expect(stages(deps)).toEqual(['downloading', 'failed']);
  });

  it('rejects a release missing its integrity assets', async () => {
    const bundleOnly = makeRelease({ assets: [{ name: 'palmux.tgz', url: 'https://rel/bundle' }] });
    const { deps } = makeDeps({ release: bundleOnly });
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('rejected-checksum');
    expect(deps.download).not.toHaveBeenCalled();
    expect(deps.stage).not.toHaveBeenCalled();
  });

  it('stages a verified bundle and announces every stage', async () => {
    const { deps, accept } = makeDeps({
      health: async () => {
        expect(accept).not.toHaveBeenCalled();
        return NEXT;
      },
    });
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('staged');
    expect(accept).toHaveBeenCalledTimes(1);
    expect(deps.stage).toHaveBeenCalledWith(BUNDLE, NEXT);
    expect(stages(deps)).toEqual(['downloading', 'staging', 'restarting']);
  });

  it('rolls back when the health-check throws', async () => {
    const { deps, restore } = makeDeps({
      health: async () => {
        throw new Error('staged bundle will not start');
      },
    });
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('rolled-back');
    expect(restore).toHaveBeenCalledTimes(1);
    expect(stages(deps)).toEqual(['downloading', 'staging', 'failed']);
  });

  it('rolls back when the health-check reports the wrong version', async () => {
    const { deps, accept, restore } = makeDeps({ health: async () => '1.2.3' });
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('rolled-back');
    expect(restore).toHaveBeenCalledTimes(1);
    expect(accept).not.toHaveBeenCalled();
  });

  // The next check would take it for a bundle that failed, and roll it back.
  it('rolls back a bundle it cannot mark as good', async () => {
    const { deps, accept, restore } = makeDeps();
    accept.mockRejectedValueOnce(new Error('EROFS: read-only file system'));
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('rolled-back');
    expect(restore).toHaveBeenCalledTimes(1);
  });

  describe('with a rollback that fails', () => {
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());
    const fault = new Error('EIO: i/o error');

    it('says so, and says why in the log, as nobody reads what a scheduled check answers', async () => {
      const { deps, restore } = makeDeps({ health: async () => '1.2.3' });
      restore.mockRejectedValueOnce(fault);
      const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
      await expect(updater.checkNow()).resolves.toBe('rollback-failed');
      expect(stages(deps)).toEqual(['downloading', 'staging', 'failed']);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('EIO'));
    });

    it('does nothing else until it has been finished', async () => {
      const { deps } = makeDeps();
      deps.recover.mockRejectedValueOnce(fault);
      const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
      await expect(updater.checkNow()).resolves.toBe('rollback-failed');
      expect(deps.fetchLatestRelease).not.toHaveBeenCalled();
      expect(stages(deps)).toEqual(['failed']);
      await expect(updater.checkNow()).resolves.toBe('staged');
    });

    it('tells a swap that left no live bundle from one that changed nothing', async () => {
      const { deps } = makeDeps();
      deps.stage.mockRejectedValue(new Error('EXDEV: cross-device link'));
      const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
      await expect(updater.checkNow()).resolves.toBe('error');
      deps.recover.mockResolvedValueOnce().mockRejectedValueOnce(fault);
      await expect(updater.checkNow()).resolves.toBe('rollback-failed');
    });
  });

  it('calls onStaged once for a boot check that stages', async () => {
    const { deps } = makeDeps();
    const onStaged = vi.fn();
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY, onStaged });
    await expect(updater.checkNow()).resolves.toBe('staged');
    expect(onStaged).toHaveBeenCalledTimes(1);
  });

  it('calls onStaged once for a scheduled check that stages after an up-to-date boot', async () => {
    vi.useFakeTimers();
    try {
      const { deps } = makeDeps();
      deps.now.mockImplementation(() => Date.now());
      deps.fetchLatestRelease.mockResolvedValueOnce(makeRelease({ tag: 'v0.0.1' }));
      const onStaged = vi.fn();
      const cfg = makeConfig({ intervalHours: 1 });
      const updater = createUpdater(cfg, deps, { entry: BUNDLE_ENTRY, onStaged });

      await expect(updater.checkNow()).resolves.toBe('up-to-date');
      updater.start();
      expect(onStaged).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(clampIntervalMs(1));
      await vi.waitFor(() => expect(onStaged).toHaveBeenCalledTimes(1));
      expect(deps.stage).toHaveBeenCalledTimes(1);
      updater.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['stage', 'healthCheck'] as const)(
    'leaves the bundle alone at the polls that find %s pending',
    async (step) => {
      vi.useFakeTimers();
      try {
        const { deps, accept, restore } = makeDeps({ health: async () => '1.2.3' });
        deps.now.mockImplementation(() => Date.now());
        let finish = (): void => {};
        const held = new Promise<void>((done) => {
          finish = done;
        });
        if (step === 'stage')
          deps.stage.mockImplementationOnce(() => held.then(() => ({ accept, restore })));
        else deps.healthCheck.mockImplementationOnce(() => held.then(() => '1.2.3'));
        const cfg = makeConfig({ intervalHours: 1 });
        const updater = createUpdater(cfg, deps, { entry: BUNDLE_ENTRY });

        const boot = updater.checkNow();
        updater.start();
        await vi.waitFor(() => expect(deps[step]).toHaveBeenCalledTimes(1));
        await vi.advanceTimersByTimeAsync(2 * clampIntervalMs(1));
        await expect(updater.checkNow()).resolves.toBe('in-progress');
        expect(deps.fetchLatestRelease).toHaveBeenCalledTimes(1);
        expect(deps.stage).toHaveBeenCalledTimes(1);
        expect(restore).not.toHaveBeenCalled();

        finish();
        await expect(boot).resolves.toBe('rolled-back');
        await vi.advanceTimersByTimeAsync(clampIntervalMs(1));
        expect(deps.stage).toHaveBeenCalledTimes(2);
        updater.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('leaves onStaged alone when nothing was staged', async () => {
    const onStaged = vi.fn();
    const run = (opts: FakeOpts) =>
      createUpdater(makeConfig(), makeDeps(opts).deps, {
        entry: BUNDLE_ENTRY,
        onStaged,
      }).checkNow();
    await expect(run({ release: null })).resolves.toBe('no-release');
    await expect(run({ sha256: 'aa'.repeat(32) })).resolves.toBe('rejected-checksum');
    await expect(run({ health: async () => '1.2.3' })).resolves.toBe('rolled-back');
    expect(onStaged).not.toHaveBeenCalled();
  });

  it('does not report a fault in onStaged as a failed update', async () => {
    const { deps } = makeDeps();
    const onStaged = vi.fn(() => {
      throw new Error('shutdown path broke');
    });
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY, onStaged });
    await expect(updater.checkNow()).rejects.toThrow('shutdown path broke');
    expect(stages(deps)).toEqual(['downloading', 'staging', 'restarting']);
  });

  it('logs a fault in onStaged from a scheduled check, which nobody awaits', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { deps } = makeDeps();
      deps.now.mockImplementation(() => Date.now());
      const onStaged = vi.fn(() => {
        throw new Error('shutdown path broke');
      });
      const cfg = makeConfig({ intervalHours: 1 });
      const updater = createUpdater(cfg, deps, { entry: BUNDLE_ENTRY, onStaged });
      updater.start();
      await vi.advanceTimersByTimeAsync(clampIntervalMs(1));
      await vi.waitFor(() =>
        expect(error).toHaveBeenCalledWith(expect.stringContaining('shutdown path broke')),
      );
      updater.stop();
    } finally {
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  it('surfaces a transport failure as error', async () => {
    const { deps } = makeDeps();
    deps.download.mockRejectedValueOnce(new Error('connection reset'));
    const updater = createUpdater(makeConfig(), deps, { entry: BUNDLE_ENTRY });
    await expect(updater.checkNow()).resolves.toBe('error');
    expect(deps.stage).not.toHaveBeenCalled();
  });
});
