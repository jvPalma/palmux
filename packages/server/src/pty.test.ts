import { describe, it, expect, vi } from 'vitest';
import { buildShellEnv, PtySession, spawnSession } from './pty';
import type { PtyTransport } from './pty-transport';

function mockTransport() {
  let onData: Parameters<PtyTransport['onData']>[0] = () => {};
  let onExit: Parameters<PtyTransport['onExit']>[0] = () => {};
  const transport = {
    pid: 123,
    fd: 3,
    write: vi.fn<PtyTransport['write']>(),
    resize: vi.fn<PtyTransport['resize']>(),
    kill: vi.fn<PtyTransport['kill']>(),
    onData: (cb) => {
      onData = cb;
    },
    onExit: (cb) => {
      onExit = cb;
    },
  } satisfies PtyTransport;
  return {
    transport,
    emit: (data: string) => onData(data),
    exit: () => onExit(0, null),
  };
}

const DA1 = '\x1b[c';
const DA1_ZERO = '\x1b[0c';
const DA1_REPLY = '\x1b[?62;4;9;22c';

describe('PtySession DA1', () => {
  it('answers once with no client attached', () => {
    const { transport, emit } = mockTransport();
    new PtySession({ transport, cols: 80, rows: 24, answerDa1: true });
    emit(DA1);
    expect(transport.write.mock.calls).toEqual([[DA1_REPLY]]);
  });

  it('answers both forms with a client attached and preserves original output', () => {
    const { transport, emit } = mockTransport();
    const session = new PtySession({ transport, cols: 80, rows: 24, answerDa1: true });
    const onData = vi.fn();
    session.attach(
      {},
      'client',
      onData,
      () => {},
      () => {},
    );
    const data = `before${DA1}${DA1_ZERO}after`;
    emit(data);
    expect(transport.write.mock.calls).toEqual([[DA1_REPLY], [DA1_REPLY]]);
    expect(onData.mock.calls).toEqual([[data, Buffer.from(data)]]);
    expect(session.ringBytes()).toEqual(Buffer.from(data));
  });

  it('answers consecutive C1 queries once each, even across chunk boundaries', () => {
    const { transport, emit } = mockTransport();
    new PtySession({ transport, cols: 80, rows: 24, answerDa1: true });
    emit('\u009b0');
    expect(transport.write).not.toHaveBeenCalled();
    emit('c\u009bc');
    expect(transport.write.mock.calls).toEqual([[DA1_REPLY], [DA1_REPLY]]);
    emit('after');
    expect(transport.write).toHaveBeenCalledTimes(2);
  });

  it('ignores secondary DA and nonzero primary parameters', () => {
    const { transport, emit } = mockTransport();
    new PtySession({ transport, cols: 80, rows: 24, answerDa1: true });
    emit('\x1b[>c\x1b[1c\u009b>c\u009b1c');
    expect(transport.write).not.toHaveBeenCalled();
  });

  it('does not answer unless enabled', () => {
    const { transport, emit } = mockTransport();
    new PtySession({ transport, cols: 80, rows: 24 });
    emit(DA1 + DA1_ZERO);
    expect(transport.write).not.toHaveBeenCalled();
  });

  it('answers queries split across chunks without answering from the retained tail again', () => {
    const { transport, emit } = mockTransport();
    new PtySession({ transport, cols: 80, rows: 24, answerDa1: true });
    emit('\x1b[');
    expect(transport.write).not.toHaveBeenCalled();
    emit('c');
    expect(transport.write.mock.calls).toEqual([[DA1_REPLY]]);
    emit('');
    emit('\x1b');
    emit('[');
    emit('0');
    expect(transport.write.mock.calls).toEqual([[DA1_REPLY]]);
    emit('c');
    emit('after');
    expect(transport.write.mock.calls).toEqual([[DA1_REPLY], [DA1_REPLY]]);
  });

  it('does not answer a query carried in the seed ring', () => {
    const { transport, emit } = mockTransport();
    const session = new PtySession({
      transport,
      cols: 80,
      rows: 24,
      answerDa1: true,
      ring: Buffer.from(DA1 + '\x1b[0'),
    });
    emit('c');
    expect(transport.write).not.toHaveBeenCalled();
    expect(session.ringBytes()).toEqual(Buffer.from(DA1 + DA1_ZERO));
  });
});

describe('PtySession restore state', () => {
  it('resyncs a ring seeded as trimmed while retaining its raw bytes', () => {
    const { transport } = mockTransport();
    const ring = Buffer.from('partial\nkept\n');
    const session = new PtySession({ transport, cols: 80, rows: 24, ring, trimmed: true });
    expect(session.ringBytes()).toEqual(ring);
    expect(session.snapshot()).toEqual(Buffer.from('kept\n'));
  });

  it('writes the restore command once after 400 ms and cancels it on exit', () => {
    vi.useFakeTimers();
    try {
      const live = mockTransport();
      const dead = mockTransport();
      new PtySession({
        transport: live.transport,
        cols: 80,
        rows: 24,
        restoreCommand: 'echo live',
      });
      new PtySession({
        transport: dead.transport,
        cols: 80,
        rows: 24,
        restoreCommand: 'echo dead',
      });
      vi.advanceTimersByTime(399);
      expect(live.transport.write).not.toHaveBeenCalled();
      expect(dead.transport.write).not.toHaveBeenCalled();
      dead.exit();
      vi.advanceTimersByTime(1);
      expect(live.transport.write.mock.calls).toEqual([['echo live\r']]);
      vi.advanceTimersByTime(400);
      expect(live.transport.write.mock.calls).toEqual([['echo live\r']]);
      expect(dead.transport.write).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('buildShellEnv', () => {
  it('strips multiplexer context so the shell is not seen as nested', () => {
    const env = buildShellEnv({
      TMUX: '/tmp/tmux-1000/default,123,17',
      TMUX_PANE: '%52',
      STY: '4242.pts-0.host',
      WINDOW: '3',
      PATH: '/usr/bin',
      HOME: '/home/user',
    });
    expect(env['TMUX']).toBeUndefined();
    expect(env['TMUX_PANE']).toBeUndefined();
    expect(env['STY']).toBeUndefined();
    expect(env['WINDOW']).toBeUndefined();
  });

  it('preserves other inherited variables', () => {
    const env = buildShellEnv({ PATH: '/usr/bin', HOME: '/home/user', FOO: 'bar' });
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['HOME']).toBe('/home/user');
    expect(env['FOO']).toBe('bar');
  });

  it('forces terminal identity regardless of an inherited TERM', () => {
    const env = buildShellEnv({ TERM: 'tmux-256color' });
    expect(env['TERM']).toBe('xterm-256color');
    expect(env['COLORTERM']).toBe('truecolor');
    expect(env['TERM_PROGRAM']).toBe('palmux');
  });

  it('does not mutate the source environment object', () => {
    const base = { TMUX: 'x', PATH: '/bin' };
    buildShellEnv(base);
    expect(base.TMUX).toBe('x');
  });
});

describe('PtySession', () => {
  it('sizes the PTY to the one active client, ignoring evicted ones', () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    try {
      const c1 = {};
      const c2 = {};
      const noop = (): void => {};
      session.attach(c1, 'k1', noop, noop, noop);
      session.resizeClient(c1, 120, 40);
      expect([session.cols, session.rows]).toEqual([120, 40]);
      // A second attach takes over; its size applies whether bigger or smaller.
      session.attach(c2, 'k2', noop, noop, noop);
      session.resizeClient(c2, 80, 50);
      expect([session.cols, session.rows]).toEqual([80, 50]);
      // A resize still in flight from the EVICTED client must not reshape the
      // grid under the client that took over.
      session.resizeClient(c1, 200, 60);
      expect([session.cols, session.rows]).toEqual([80, 50]);
    } finally {
      session.kill();
    }
  });

  it('onExit fires when the shell exits', async () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    let called = false;
    const exited = new Promise<void>((resolve) => {
      session.onExit(() => {
        called = true;
        resolve();
      });
    });

    try {
      session.write('exit\n');
      await exited;
      expect(called).toBe(true);
    } finally {
      session.kill();
    }
  }, 5000);

  it('a new attach takes over: the previous client is evicted and goes silent', async () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    try {
      const noop = (): void => {};
      const first: string[] = [];
      let evictedFirst = false;
      let evictedSecond = false;

      session.attach({}, 'k1', (d) => first.push(d), noop, () => {
        evictedFirst = true;
      });
      const sawOutput = new Promise<void>((resolve) => {
        session.attach({}, 'k2', () => resolve(), noop, () => {
          evictedSecond = true;
        });
      });

      expect(evictedFirst).toBe(true); // the newcomer took the session
      expect(evictedSecond).toBe(false); // …and still holds it

      session.write('echo hi\n');
      await sawOutput;
      expect(first).toEqual([]); // the evicted client saw none of it
    } finally {
      session.kill();
    }
  }, 5000);

  it('the SAME client reconnecting is an eviction, but not a takeover', () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    try {
      const noop = (): void => {};
      let sameClient: boolean | null = null;
      // One pane, one stable key, two sockets: a network blip, not a rival.
      session.attach({}, 'pane-abc', noop, noop, (same) => {
        sameClient = same;
      });
      session.attach({}, 'pane-abc', noop, noop, noop);
      expect(sameClient).toBe(true); // → close quietly, no "opened somewhere else"
    } finally {
      session.kill();
    }
  }, 5000);

  it('a DIFFERENT client is a real takeover', () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    try {
      const noop = (): void => {};
      let sameClient: boolean | null = null;
      session.attach({}, 'pane-abc', noop, noop, (same) => {
        sameClient = same;
      });
      session.attach({}, 'pane-xyz', noop, noop, noop);
      expect(sameClient).toBe(false);
    } finally {
      session.kill();
    }
  }, 5000);

  it('an empty key never matches — an older client keeps takeover semantics', () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    try {
      const noop = (): void => {};
      let sameClient: boolean | null = null;
      session.attach({}, '', noop, noop, (same) => {
        sameClient = same;
      });
      session.attach({}, '', noop, noop, noop);
      expect(sameClient).toBe(false); // two unidentified clients are not "the same"
    } finally {
      session.kill();
    }
  }, 5000);

  it('the evicted client detaching does not tear down its successor', () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    try {
      const noop = (): void => {};
      const b = {};
      // A real evicted client calls its own detach from inside onEvict (that is
      // what the ws bridge does), which must not clear the attachment that just
      // replaced it. Wrong order leaves the session unattached — and reapable.
      let detachA: () => void = noop;
      detachA = session.attach({}, 'ka', noop, noop, () => detachA());
      session.attach(b, 'kb', noop, noop, noop);

      expect(session.emptySince()).toBeNull();
      session.resizeClient(b, 100, 30);
      expect([session.cols, session.rows]).toEqual([100, 30]);
    } finally {
      session.kill();
    }
  }, 5000);

  it('onExit listeners are independent of attach/detach', async () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    let attachExitCalled = false;
    const detach = session.attach(
      {},
      'k',
      () => {},
      () => {
        attachExitCalled = true;
      },
      () => {},
    );
    detach();

    let called = false;
    const exited = new Promise<void>((resolve) => {
      session.onExit(() => {
        called = true;
        resolve();
      });
    });

    try {
      session.write('exit\n');
      await exited;
      expect(called).toBe(true);
      expect(attachExitCalled).toBe(false);
    } finally {
      session.kill();
    }
  }, 5000);
});

describe('idle tracking (emptySince, for idle-session eviction)', () => {
  it('is empty at construction, null while a client is attached, set again on drop', () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    try {
      // Dormant / never-attached → eligible for the idle sweep.
      expect(session.emptySince()).not.toBeNull();
      const noop = (): void => {};
      const detach = session.attach({}, 'k', noop, noop, noop);
      expect(session.emptySince()).toBeNull(); // attached → never reaped
      detach();
      expect(session.emptySince()).not.toBeNull(); // empty again
    } finally {
      session.kill();
    }
  });
});

// ── The listener gets the ring's own buffer ───────────────────────────────────
//
// Every byte a shell prints crosses this path, from boot, with no transfer
// involved — so it was encoding the same chunk twice: once for the replay ring
// and once for the WebSocket frame. The listener now receives the ring's buffer,
// and this is the assertion that stops the second `Buffer.from` coming back.
describe('PtySession output chunks', () => {
  it('hands the listener the SAME buffer it appended to the replay ring', async () => {
    const session = spawnSession({ shell: '/bin/sh', cols: 80, rows: 24, env: buildShellEnv() });
    try {
      const seen: { text: string; bytes: Buffer }[] = [];
      session.attach(
        {},
        'k',
        (text, bytes) => seen.push({ text, bytes }),
        () => {},
        () => {},
      );
      session.write('printf PALMUX_MARK\r');
      await new Promise((r) => setTimeout(r, 1200));

      expect(seen.length).toBeGreaterThan(0);
      for (const { text, bytes } of seen) {
        expect(Buffer.isBuffer(bytes)).toBe(true);
        // Same content, and produced once: the ring's replay must be byte-equal
        // to the concatenation of what the socket was handed.
        expect(bytes.toString('utf8')).toBe(text);
      }
      const fromListener = Buffer.concat(seen.map((s) => s.bytes)).toString('utf8');
      expect(fromListener).toContain('PALMUX_MARK');
      expect(session.snapshot().toString('utf8')).toContain('PALMUX_MARK');
    } finally {
      session.kill();
    }
  });
});
