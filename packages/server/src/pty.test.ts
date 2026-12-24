import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { buildShellEnv, prepareRestoreRing, PtySession, spawnSession } from './pty';
import { spawnTransport, type PtyTransport } from './pty-transport';

/** By default its titles are read from its output, as for a shell this process owns. */
function mockTransport({ reportsTitles = false } = {}) {
  const data = new Set<Parameters<PtyTransport['onData']>[0]>();
  const exits = new Set<Parameters<PtyTransport['onExit']>[0]>();
  type TitleCallback = Parameters<NonNullable<PtyTransport['onTitle']>>[0];
  const titles = new Set<TitleCallback>();
  const transport = {
    pid: 123,
    write: vi.fn<PtyTransport['write']>(),
    resize: vi.fn<PtyTransport['resize']>(),
    kill: vi.fn<PtyTransport['kill']>(),
    onData: (cb) => {
      data.add(cb);
      return () => data.delete(cb);
    },
    onExit: (cb) => {
      exits.add(cb);
      return () => exits.delete(cb);
    },
    ...(reportsTitles
      ? {
          onTitle: (cb: TitleCallback) => {
            titles.add(cb);
            return () => titles.delete(cb);
          },
        }
      : {}),
  } satisfies PtyTransport;
  return {
    transport,
    emit: (chunk: string) => {
      for (const cb of data) cb(chunk);
    },
    exit: () => {
      for (const cb of exits) cb(0, null);
    },
    title: (title: string) => {
      for (const cb of titles) cb(title);
    },
  };
}

// Typed by hand: xterm's own types bring those of the DOM into the whole package.
const { Terminal } = createRequire(import.meta.url)('@xterm/xterm') as {
  Terminal: new (options: { allowProposedApi: boolean; cols: number; rows: number }) => {
    rows: number;
    buffer: {
      active: { getLine(row: number): { translateToString(trim: boolean): string } | undefined };
    };
    modes: { mouseTrackingMode: string; bracketedPasteMode: boolean; showCursor: boolean };
    onTitleChange(heard: (title: string) => void): void;
    write(data: string | Buffer, done: () => void): void;
    dispose(): void;
  };
};

/** What the browser's own parser makes of these writes, in order. */
async function parsed(...writes: (string | Buffer)[]) {
  const term = new Terminal({ allowProposedApi: true, cols: 60, rows: 8 });
  const titles: string[] = [];
  term.onTitleChange((title) => titles.push(title));
  for (const data of writes) await new Promise<void>((done) => term.write(data, done));
  const buffer = term.buffer.active;
  const lines = Array.from({ length: term.rows }, (_, row) =>
    buffer.getLine(row)?.translateToString(true),
  );
  const { mouseTrackingMode, bracketedPasteMode, showCursor } = term.modes;
  term.dispose();
  return { lines, titles, mouseTrackingMode, bracketedPasteMode, showCursor };
}

/** The mode sequences a replay ends with, for a whole ring that holds no queries. */
const syncedModes = (session: PtySession): string =>
  session.snapshot().subarray(session.ringBytes().length).toString();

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
    const ring = Buffer.from(`before${DA1}`);
    new PtySession({ transport, cols: 80, rows: 24, answerDa1: true, ring });
    emit('c');
    emit('after');
    expect(transport.write).not.toHaveBeenCalled();
  });

  // The host hands over the ring as it stands, which may be in the middle of a query.
  it.each([
    ['\x1b[0', 'c'],
    ['\x1b', '[c'],
    ['\u009b', '0c'],
  ])('answers once a query that began as %j at the end of the seed ring', (begun, rest) => {
    const { transport, emit } = mockTransport();
    const ring = Buffer.from(DA1 + begun);
    const session = new PtySession({ transport, cols: 80, rows: 24, answerDa1: true, ring });
    expect(transport.write).not.toHaveBeenCalled();
    emit(rest);
    emit('after');
    expect(transport.write.mock.calls).toEqual([[DA1_REPLY]]);
    expect(session.ringBytes()).toEqual(Buffer.from(`${DA1}${begun}${rest}after`));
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

  describe('input before the restore command', () => {
    const restoring = () => {
      const mock = mockTransport();
      const session = new PtySession({
        transport: mock.transport,
        cols: 80,
        rows: 24,
        restoreCommand: 'tmux attach',
        answerDa1: true,
      });
      return { ...mock, session, written: () => mock.transport.write.mock.calls.map(([d]) => d) };
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('goes out right behind it, each write on its own and in order', () => {
      const { session, written } = restoring();
      session.write('x');
      session.write('make\r');
      vi.advanceTimersByTime(399);
      expect(written()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(written()).toEqual(['tmux attach\r', 'x', 'make\r']);
      session.write('y');
      expect(written().slice(3)).toEqual(['y']);
    });

    // A startup file that asks what the terminal is reads until it has an answer, and what it read
    // instead would be the command.
    it('does not hold up what the terminal says it is, however much is held', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { session, emit, written } = restoring();
      session.write('x');
      emit(DA1);
      expect(written()).toEqual([DA1_REPLY]);
      session.write('y'.repeat(8 * 1024 * 1024));
      expect(warn).toHaveBeenCalledTimes(1);
      emit(DA1);
      expect(written()).toEqual([DA1_REPLY, DA1_REPLY]);
      vi.advanceTimersByTime(400);
      expect(written().slice(2)).toEqual(['tmux attach\r', 'x']);
      warn.mockRestore();
    });

    it('is dropped when the shell ends or the mirror is given up', () => {
      const ended = restoring();
      const disposed = restoring();
      for (const { session } of [ended, disposed]) session.write('rm -r build\r');
      ended.exit();
      disposed.session.dispose();
      vi.advanceTimersByTime(400);
      expect([...ended.written(), ...disposed.written()]).toEqual([]);
    });

    it('ends before the write that brings it over 8 MiB, which nothing follows', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const [full, over] = [restoring(), restoring()];
      // Each one costs its bytes and 64 more.
      const half = 'é'.repeat(2 * 1024 * 1024 - 32);
      for (const input of [half, half]) full.session.write(input);
      expect(warn).not.toHaveBeenCalled();
      for (const input of [half, `${half}!`, '\r']) over.session.write(input);
      expect(warn).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(400);
      over.session.write('y');
      const lengths = ({ written }: typeof full) => written().map((data) => data.length);
      expect(lengths(full)).toEqual([12, half.length, half.length]);
      expect(lengths(over)).toEqual([12, half.length, 1]);
      warn.mockRestore();
    });

    it('is bounded in how many writes it keeps, and an empty one is none', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { session, written } = restoring();
      for (let i = 0; i < 200_000; i += 1) session.write('');
      for (let i = 0; i < 200_000; i += 1) session.write('x');
      vi.advanceTimersByTime(400);
      session.write('');
      expect(written()).toHaveLength(1 + Math.floor((8 * 1024 * 1024) / 65));
      expect(written()).not.toContain('');
      warn.mockRestore();
    });

    it('does not wait where there is none', () => {
      const { transport } = mockTransport();
      new PtySession({ transport, cols: 80, rows: 24 }).write('x');
      expect(transport.write.mock.calls).toEqual([['x']]);
    });
  });
});

describe('PtySession seeded ring', () => {
  const BLOCK = 64 * 1024;
  const ring = Buffer.concat([...'abcdefgh'].map((c) => Buffer.alloc(BLOCK, c)));

  it('keeps all but its oldest 64 KiB when the first live byte overflows it', () => {
    const { transport, emit } = mockTransport();
    const session = new PtySession({ transport, cols: 80, rows: 24, ring });
    expect(session.ringBytes().equals(ring)).toBe(true);
    emit('x');
    const kept = Buffer.concat([ring.subarray(BLOCK), Buffer.from('x')]);
    expect(session.ringBytes().equals(kept)).toBe(true);
  });

  it('keeps only the newest bytes of a seed over its limit, as a trimmed ring', () => {
    const { transport } = mockTransport();
    const seed = Buffer.concat([ring, Buffer.from('cut line\nkept\n')]);
    const scrollbackBytes = 10;
    const session = new PtySession({ transport, cols: 80, rows: 24, ring: seed, scrollbackBytes });
    expect(session.ringBytes().toString()).toBe('line\nkept\n');
    expect(session.snapshot().toString()).toBe('kept\n');
  });

  it('holds nothing of the buffer it was seeded from', () => {
    const { transport } = mockTransport();
    const seed = Buffer.from(ring);
    const session = new PtySession({ transport, cols: 80, rows: 24, ring: seed });
    seed.fill('z');
    expect(session.ringBytes().equals(ring)).toBe(true);
  });
});

describe('PtySession sequences cut between chunks', () => {
  const create = (init: { ring?: Buffer; title?: string; modes?: [number, boolean][] } = {}) => {
    const mock = mockTransport();
    const session = new PtySession({ transport: mock.transport, cols: 80, rows: 24, ...init });
    const titled = vi.fn();
    session.onTitle(titled);
    return { ...mock, session, titled };
  };

  it.each([
    ['BEL', '\x1b]0;hello\x07\x1b[?1000;1006h', '\x1b[?1000h\x1b[?1006h'],
    ['ST', '\x1b]2;hello\x1b\\\x1b[?1006;1000h', '\x1b[?1006h\x1b[?1000h'],
  ])('applies a %s title and a mode set cut at any point, once', (_name, stream, modes) => {
    for (let cut = 1; cut < stream.length; cut++) {
      const { session, emit, titled } = create();
      emit(stream.slice(0, cut));
      emit(stream.slice(cut));
      expect({ cut, title: session.title, calls: titled.mock.calls }).toEqual({
        cut,
        title: 'hello',
        calls: [['hello']],
      });
      expect(syncedModes(session)).toBe(modes);
    }
  });

  it('applies a mode reset cut in two', () => {
    const { session, emit } = create();
    emit('\x1b[?1000h');
    emit('\x1b[?10');
    emit('00l');
    expect(syncedModes(session)).toBe('\x1b[?1000l');
  });

  it('keeps a sequence over as many chunks as it takes', () => {
    const { session, emit, titled } = create();
    for (const char of '\x1b]0;hello\x1b\\\x1b[?1000h') emit(char);
    expect(titled.mock.calls).toEqual([['hello']]);
    expect(syncedModes(session)).toBe('\x1b[?1000h');
  });

  it.each([
    ['x'.repeat(252), true],
    ['x'.repeat(253), false],
    ['é'.repeat(126), true],
    ['é'.repeat(127), false],
  ])('holds at most 256 bytes of a cut sequence (%#)', (name, held) => {
    const { session, emit } = create();
    emit(`\x1b]0;${name}`);
    emit('\x07');
    expect(session.title).toBe(held ? name : '');
  });

  it('does not apply a finished sequence again with the next chunk', () => {
    const { session, emit, titled } = create();
    emit('\x1b]0;first\x07');
    emit('\x1b]0;second\x07');
    emit('more output');
    expect(session.title).toBe('second');
    expect(titled.mock.calls).toEqual([['first'], ['second']]);
  });

  it('finishes a mode reset the seeded ring cut short', () => {
    const { session, emit } = create({
      ring: Buffer.from('ready\r\n\x1b[?1000'),
      modes: [[1000, true]],
    });
    emit('l');
    expect(syncedModes(session)).toBe('\x1b[?1000l');
  });

  it('finishes a title the seeded ring cut short', () => {
    const { session, emit } = create({ ring: Buffer.from('ready\r\n\x1b]0;ca') });
    emit('fé\x07');
    expect(session.title).toBe('café');
  });

  it('takes nothing that was already complete from the seeded ring', () => {
    const { session, emit, titled } = create({
      ring: Buffer.from('\x1b]0;old\x07\x1b[?1000h'),
      title: 'current',
      modes: [[1000, false]],
    });
    emit('after');
    expect(session.title).toBe('current');
    expect(titled).not.toHaveBeenCalled();
    expect(syncedModes(session)).toBe('\x1b[?1000l');
  });
});

describe('PtySession replay of a ring that ends inside a sequence', () => {
  it.each([
    ['a mode reset', '\x1b[?1000l'],
    ['a mode set', '\x1b[?1000;2004h'],
    ['a colour', '\x1b[38;5;196m'],
    ['an 8-bit introducer', '\u009b1;31m'],
    ['a sequence with a control character in it', '\x1b[3\r1m'],
    ['a character set', '\x1b(B'],
    ['a title', '\x1b]0;caf\u00e9\x07'],
    ['a title ended by ST', '\x1b]2;title\x1b\\'],
    ['an 8-bit title', '\u009d2;title\u009c'],
    ['a device control string', '\x1bPzunknown\x1b\\'],
    ['an application command', '\x1b_unknown\x1b\\'],
    ['a sequence that another one cut short', '\x1b]0;lost\x1b[?1000l'],
  ])('draws and sets what the whole output would, for %s cut anywhere', async (_name, sequence) => {
    const before = '\x1b[?1000h\x1b[?25lready ';
    const whole = await parsed(`${before}${sequence}after`);
    for (let cut = 1; cut <= sequence.length; cut++) {
      const { transport, emit } = mockTransport();
      const session = new PtySession({ transport, cols: 60, rows: 8 });
      emit(before + sequence.slice(0, cut));
      const live = `${sequence.slice(cut)}after`;
      expect({ cut, ...(await parsed(session.snapshot(), live)) }).toEqual({ cut, ...whole });
    }
  });

  it('replays a string of many megabytes the ring ends inside', () => {
    const { transport, emit } = mockTransport();
    const scrollbackBytes = 32 * 1024 * 1024;
    const session = new PtySession({ transport, cols: 80, rows: 24, scrollbackBytes });
    const image = `\x1bPq${'~'.repeat(16 * 1024 * 1024)}`;
    emit(`\x1b[?1000h${image}`);
    expect(session.snapshot().equals(Buffer.from(`\x1b[?1000h\x1b[?1000h${image}`))).toBe(true);
  });

  it('restates the modes at the very end of a ring that ends in none', () => {
    const { transport, emit } = mockTransport();
    const session = new PtySession({ transport, cols: 80, rows: 24 });
    emit('\x1b[?1000h\x1b]0;done\x07text');
    expect(session.snapshot().toString()).toBe('\x1b[?1000h\x1b]0;done\x07text\x1b[?1000h');
  });
});

describe('PtySession transport titles', () => {
  it('applies a title the transport reports, once per change', () => {
    const { transport, title } = mockTransport({ reportsTitles: true });
    const session = new PtySession({ transport, cols: 80, rows: 24 });
    const titled = vi.fn();
    session.onTitle(titled);
    title('host');
    title('host');
    expect(session.title).toBe('host');
    expect(titled.mock.calls).toEqual([['host']]);
  });

  it.each([
    ['cuts a long one', 'x'.repeat(1024), 'x'.repeat(1023)],
    ['drops control characters', 'a\tb', 'ab'],
  ])('announces a title once when the transport %s', (_name, printed, reported) => {
    const { transport, emit, title } = mockTransport({ reportsTitles: true });
    const session = new PtySession({ transport, cols: 80, rows: 24 });
    const titled = vi.fn();
    session.onTitle(titled);
    emit(`\x1b]0;${printed}\x07`);
    title(reported);
    emit('more output');
    expect(session.title).toBe(reported);
    expect(titled.mock.calls).toEqual([[reported]]);
  });
});

describe('PtySession that has ended', () => {
  it('tells a client that attaches afterwards', () => {
    const { transport, emit, exit } = mockTransport();
    const session = new PtySession({ transport, cols: 80, rows: 24 });
    emit('bye');
    exit();
    const told = vi.fn();
    session.attach({}, '', vi.fn(), told, vi.fn());
    expect(told.mock.calls).toEqual([[0, null]]);
  });
});

describe('PtySession dispose', () => {
  it.each([false, true])('goes deaf and leaves the shell running (titles: %s)', (reportsTitles) => {
    vi.useFakeTimers();
    try {
      const { transport, emit, exit, title } = mockTransport({ reportsTitles });
      const session = new PtySession({
        transport,
        cols: 80,
        rows: 24,
        restoreCommand: 'echo never',
        answerDa1: true,
      });
      const onData = vi.fn();
      const onExit = vi.fn();
      const exited = vi.fn();
      const titled = vi.fn();
      session.attach({}, 'k', onData, onExit, () => {});
      session.onExit(exited);
      session.onTitle(titled);

      session.dispose();
      emit(`\x1b]0;late\x07\x1b[?1000h${DA1}`);
      title('later');
      exit();
      vi.advanceTimersByTime(400);

      for (const listener of [onData, onExit, exited, titled]) {
        expect(listener).not.toHaveBeenCalled();
      }
      expect(session.ringBytes()).toHaveLength(0);
      expect(session.snapshot()).toHaveLength(0);
      expect(session.title).toBe('');
      expect(session.alive).toBe(true);
      // Neither the restore command nor a DA1 answer.
      expect(transport.write).not.toHaveBeenCalled();
      expect(transport.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing more with a chunk whose title made a listener drop it', () => {
    const { transport, emit } = mockTransport();
    const session = new PtySession({ transport, cols: 80, rows: 24, answerDa1: true });
    const onData = vi.fn();
    const nextTitled = vi.fn();
    session.attach(
      {},
      'k',
      onData,
      () => {},
      () => {},
    );
    let atDispose: Buffer | undefined;
    session.onTitle(() => {
      session.dispose();
      atDispose = session.snapshot();
    });
    session.onTitle(nextTitled);

    emit(`\x1b]0;bye\x07\x1b[?1000h${DA1}`);

    expect(session.title).toBe('bye');
    expect(session.snapshot()).toEqual(atDispose);
    for (const listener of [onData, nextTitled, transport.write]) {
      expect(listener).not.toHaveBeenCalled();
    }
  });

  it('announces an exit to nobody else once a listener drops it', () => {
    const { transport, exit } = mockTransport();
    const session = new PtySession({ transport, cols: 80, rows: 24 });
    const nextExited = vi.fn();
    session.attach(
      {},
      'k',
      () => {},
      () => session.dispose(),
      () => {},
    );
    session.onExit(nextExited);
    exit();
    expect(nextExited).not.toHaveBeenCalled();
  });
});

describe('PtyTransport unsubscribe', () => {
  it('stops calling a listener of a spawned shell', async () => {
    const transport = spawnTransport('/bin/sh', [], {
      cols: 80,
      rows: 24,
      cwd: homedir(),
      env: buildShellEnv(),
    });
    try {
      const gone = vi.fn();
      const goneExit = vi.fn();
      transport.onData(gone)();
      transport.onExit(goneExit)();
      let seen = '';
      transport.onData((chunk) => {
        seen += chunk;
      });
      const exited = new Promise<void>((resolve) => {
        transport.onExit(() => resolve());
      });
      transport.write('exit\n');
      await exited;
      expect(seen).toContain('exit');
      expect(gone).not.toHaveBeenCalled();
      expect(goneExit).not.toHaveBeenCalled();
    } finally {
      transport.kill();
    }
  }, 5000);
});

const restored = (text: string): Buffer => prepareRestoreRing(Buffer.from(text));

describe('prepareRestoreRing with a byte limit', () => {
  it('leaves a ring that fits as it is', () => {
    const ring = Buffer.from('one\r\ntwo\r\n');
    const whole = prepareRestoreRing(ring);
    expect(prepareRestoreRing(ring, whole.length)).toEqual(whole);
  });

  it('keeps the newest bytes from a line boundary, marker included in the limit', () => {
    const ring = Buffer.from('first line\nsecond line\nthird line\n');
    const newest = restored('third line\n');
    // Three bytes to spare hold only a fragment of the second line.
    expect(prepareRestoreRing(ring, newest.length + 3)).toEqual(newest);
  });

  it('keeps a line the cut falls exactly on', () => {
    const newest = restored('second line\n');
    const ring = Buffer.from('first line\nsecond line\n');
    expect(prepareRestoreRing(ring, newest.length)).toEqual(newest);
  });

  it('keeps the newest bytes of a line longer than the limit', () => {
    const newest = restored('xxxxxxxend');
    const ring = Buffer.from(`${'x'.repeat(100)}end`);
    expect(prepareRestoreRing(ring, newest.length)).toEqual(newest);
  });

  it('is empty when the limit leaves no room beside the marker', () => {
    expect(prepareRestoreRing(Buffer.from('text\n'), 4)).toHaveLength(0);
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

  it('names the terminal by its tab id and its generation', () => {
    const env = buildShellEnv({}, undefined, '3', '0a1b2c3d');
    expect(env['PALMUX_TAB_ID']).toBe('3');
    expect(env['PALMUX_TAB_GEN']).toBe('0a1b2c3d');
  });

  it('never passes on the terminal a server was itself started from', () => {
    const inherited = { PALMUX_TAB_ID: '7', PALMUX_TAB_GEN: 'ffffffff' };
    const unnamed = buildShellEnv(inherited);
    expect(unnamed).not.toHaveProperty('PALMUX_TAB_ID');
    expect(unnamed).not.toHaveProperty('PALMUX_TAB_GEN');
    const named = buildShellEnv(inherited, undefined, '3');
    expect(named['PALMUX_TAB_ID']).toBe('3');
    expect(named).not.toHaveProperty('PALMUX_TAB_GEN');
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

      session.attach(
        {},
        'k1',
        (d) => first.push(d),
        noop,
        () => {
          evictedFirst = true;
        },
      );
      const sawOutput = new Promise<void>((resolve) => {
        session.attach(
          {},
          'k2',
          () => resolve(),
          noop,
          () => {
            evictedSecond = true;
          },
        );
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
