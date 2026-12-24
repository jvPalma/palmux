// The two metadata files the registry keeps. The stores are exercised on real
// files: a write is made to fail by putting a directory where the file goes,
// which refuses the rename for every user, root included.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createGroupsStore,
  createTabsStore,
  memoryGroupsStore,
  memoryTabsStore,
  type PersistedTab,
} from './tabs-store';

const dirs: string[] = [];
let exitListeners = process.listeners('exit');

/** The exit listeners the stores of the running test have added. */
const added = () => process.listeners('exit').filter((l) => !exitListeners.includes(l));

beforeEach(() => {
  exitListeners = process.listeners('exit');
});

afterEach(() => {
  // A store left with a pending list would write it at process exit and
  // recreate the directory removed here.
  for (const listener of added()) process.removeListener('exit', listener);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

function open() {
  const dir = mkdtempSync(join(tmpdir(), 'pmx-tabs-'));
  dirs.push(dir);
  const store = createTabsStore(dir);
  const [flushOnExit] = added();
  const file = join(dir, 'tabs.json');
  return {
    dir,
    file,
    store,
    exit: () => flushOnExit!(0),
    written: () => JSON.parse(readFileSync(file, 'utf8')) as PersistedTab[],
  };
}

const tab = (id: string): PersistedTab => ({ id, kind: 'web', url: 'https://a' });

describe('session identity in tabs.json', () => {
  const load = (records: unknown[]) => {
    const { file, store } = open();
    writeFileSync(file, JSON.stringify(records));
    return store.load();
  };

  it('keeps a gen of 8 lowercase hex and drops any other', () => {
    expect(
      load([
        { id: '0', kind: 'terminal', gen: '0a1b2c3d' },
        { id: '1', kind: 'terminal', gen: '0A1B2C3D' },
        { id: '2', kind: 'terminal', gen: '0a1b2c3' },
        { id: '3', kind: 'terminal', gen: '0a1b2c3d4' },
        { id: '4', kind: 'terminal', gen: 12345678 },
        { id: '5', kind: 'terminal', gen: '0a1b2c3g' },
      ]).map((t) => t.gen),
    ).toEqual(['0a1b2c3d', undefined, undefined, undefined, undefined, undefined]);
  });

  it('keeps closing only on a terminal that names its gen', () => {
    expect(
      load([
        { id: '0', kind: 'terminal', gen: '0a1b2c3d', closing: true },
        { id: '1', kind: 'terminal', closing: true },
        { id: '2', kind: 'terminal', gen: 'nope', closing: true },
        { id: '3', kind: 'editor', gen: '0a1b2c3d', closing: true },
        { id: '4', kind: 'terminal', gen: '0a1b2c3d', closing: 'yes' },
      ]).map((t) => t.closing),
    ).toEqual([true, undefined, undefined, undefined, undefined]);
  });

  it('round-trips both through the file', () => {
    const { dir, store } = open();
    const record: PersistedTab = { id: '0', kind: 'terminal', gen: '0a1b2c3d', closing: true };
    store.save([record]);
    store.flush();
    expect(createTabsStore(dir).load()).toEqual([record]);
  });

  // It is typed into a shell, where a control character ends the line it is in.
  it('keeps the command of a terminal while it is one line', () => {
    const commands = [
      "tmux new -A -s 'my work'",
      '',
      'a\nb',
      'a\rb',
      'a\x1b[A',
      'a\x7f',
      ['ls'],
      1,
    ];
    expect(
      load([
        ...commands.map((command, id) => ({ id: String(id), kind: 'terminal', command })),
        { id: '8', kind: 'editor', command: 'ls' },
      ]).map((t) => t.command),
    ).toEqual([commands[0], ...Array.from({ length: 8 }, () => undefined)]);
  });

  const closing: PersistedTab = { id: '0', kind: 'terminal', gen: '0a1b2c3d', closing: true };
  const next: PersistedTab = {
    id: '0',
    kind: 'terminal',
    name: 'new',
    gen: 'aaaaaaaa',
    command: 'tmux attach',
  };

  it('round-trips the new terminal that waits for the id of a closing one', () => {
    const { dir, store } = open();
    store.save([{ ...closing, next }, tab('1')]);
    store.flush();
    expect(createTabsStore(dir).load()).toEqual([{ ...closing, next }, tab('1')]);
  });

  it.each([
    ['nothing', null],
    ['a list', [next]],
    ['a tab of another id', { ...next, id: '1' }],
    ['a tab of an unknown kind', { ...next, kind: 'nope' }],
    ['a second closing terminal', { ...next, closing: true }],
  ])('keeps a closing terminal alone when what waits for its id is %s', (_label, waiting) => {
    expect(load([{ ...closing, next: waiting }])).toEqual([closing]);
  });

  it('reads no waiting tab beside one that is not closing', () => {
    expect(load([{ ...next, next }])).toEqual([next]);
  });
});

describe('a file that cannot be read', () => {
  it.each([
    ['tabs.json', createTabsStore],
    ['groups.json', createGroupsStore],
  ])('is no empty list (%s)', (name, create) => {
    const { dir } = open();
    mkdirSync(join(dir, name));
    expect(() => create(dir).load()).toThrow('EISDIR');
    rmdirSync(join(dir, name));
    expect(create(dir).load()).toEqual([]);
    writeFileSync(join(dir, name), '{not json');
    expect(create(dir).load()).toEqual([]);
  });
});

describe('flush', () => {
  it('writes the pending list at once', () => {
    vi.useFakeTimers();
    const { store, written } = open();
    store.save([tab('0')]);
    expect(store.flush()).toBe(true);
    expect(written()).toEqual([tab('0')]);
  });

  it('is true with nothing pending', () => {
    const { store, file } = open();
    expect(store.flush()).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it('is false when the write fails, and keeps the list for the next flush', () => {
    const { store, file, written } = open();
    mkdirSync(file);
    store.save([tab('0')]);
    expect(store.flush()).toBe(false);
    expect(store.flush()).toBe(false);
    rmdirSync(file);
    expect(store.flush()).toBe(true);
    expect(written()).toEqual([tab('0')]);
  });

  it('lands a list whose debounced write failed', () => {
    vi.useFakeTimers();
    const { store, file, written } = open();
    mkdirSync(file);
    store.save([tab('0')]);
    vi.runAllTimers();
    rmdirSync(file);
    expect(store.flush()).toBe(true);
    expect(written()).toEqual([tab('0')]);
  });

  it('is tried again at process exit after a failed write', () => {
    vi.useFakeTimers();
    const { store, file, written, exit } = open();
    mkdirSync(file);
    store.save([tab('0')]);
    vi.runAllTimers();
    rmdirSync(file);
    exit();
    expect(written()).toEqual([tab('0')]);
  });

  it('is tried again by the next save', () => {
    vi.useFakeTimers();
    const { store, file, written } = open();
    mkdirSync(file);
    store.save([tab('0')]);
    vi.runAllTimers();
    rmdirSync(file);
    store.save([tab('1')]);
    vi.runAllTimers();
    expect(written()).toEqual([tab('1')]);
  });

  it('works on the groups sidecar too', () => {
    const { dir } = open();
    const groups = createGroupsStore(dir);
    groups.save([{ id: 'gaa11111', color: 'blue' }]);
    expect(groups.flush()).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'groups.json'), 'utf8'))).toEqual([
      { id: 'gaa11111', color: 'blue' },
    ]);
  });
});

describe('discard', () => {
  it('drops the pending list, so neither the timer, a flush nor the exit writes it', () => {
    vi.useFakeTimers();
    const { store, file, exit } = open();
    writeFileSync(file, 'kept');
    store.save([tab('0')]);
    store.discard();
    vi.runAllTimers();
    expect(store.flush()).toBe(true);
    exit();
    expect(readFileSync(file, 'utf8')).toBe('kept');
  });

  it('ignores every later save', () => {
    vi.useFakeTimers();
    const { store, file, exit } = open();
    store.discard();
    store.save([tab('0')]);
    vi.runAllTimers();
    store.flush();
    exit();
    expect(existsSync(file)).toBe(false);
  });
});

describe('hold and resume', () => {
  it('keeps the list saved just before off the disk, until resume writes it', () => {
    vi.useFakeTimers();
    const { store, file, written } = open();
    writeFileSync(file, 'kept');
    store.save([tab('0')]);
    vi.advanceTimersByTime(100);
    store.hold();
    vi.runAllTimers();
    expect(readFileSync(file, 'utf8')).toBe('kept');
    store.resume();
    vi.runAllTimers();
    expect(written()).toEqual([tab('0')]);
  });

  it('writes only the latest of the lists it was given meanwhile', () => {
    vi.useFakeTimers();
    const { store, file, written } = open();
    store.save([tab('0')]);
    store.hold();
    store.save([tab('1')]);
    store.save([tab('2')]);
    vi.runAllTimers();
    expect(existsSync(file)).toBe(false);
    store.resume();
    vi.runAllTimers();
    expect(written()).toEqual([tab('2')]);
  });

  it('writes nothing on resume when nothing was saved', () => {
    vi.useFakeTimers();
    const { store, file } = open();
    store.hold();
    store.resume();
    vi.runAllTimers();
    expect(existsSync(file)).toBe(false);
  });

  it('tries a write again on resume that failed before', () => {
    vi.useFakeTimers();
    const { store, file, written } = open();
    mkdirSync(file);
    store.save([tab('0')]);
    vi.runAllTimers();
    store.hold();
    rmdirSync(file);
    store.resume();
    vi.runAllTimers();
    expect(written()).toEqual([tab('0')]);
  });

  it('leaves a flush to write, as a clean shutdown does', () => {
    vi.useFakeTimers();
    const { store, written } = open();
    store.hold();
    store.save([tab('0')]);
    expect(store.flush()).toBe(true);
    expect(written()).toEqual([tab('0')]);
  });

  it('writes a held list at process exit', () => {
    vi.useFakeTimers();
    const { store, written, exit } = open();
    store.save([tab('0')]);
    store.hold();
    exit();
    expect(written()).toEqual([tab('0')]);
  });

  it('writes a discarded list neither on resume nor at process exit', () => {
    vi.useFakeTimers();
    const { store, file, exit } = open();
    store.save([tab('0')]);
    store.hold();
    store.discard();
    store.resume();
    vi.runAllTimers();
    exit();
    expect(existsSync(file)).toBe(false);
  });
});

describe('the memory stores', () => {
  it('take a list saved while held on resume or flush', () => {
    const store = memoryTabsStore([tab('0')]);
    store.hold();
    store.save([tab('1')]);
    expect(store.snapshot()).toEqual([tab('0')]);
    store.resume();
    expect(store.snapshot()).toEqual([tab('1')]);
    store.hold();
    store.save([tab('2')]);
    store.flush();
    expect(store.snapshot()).toEqual([tab('2')]);
  });

  it('flush is always true, and a discarded store takes no more saves', () => {
    const tabs = memoryTabsStore();
    const groups = memoryGroupsStore();
    tabs.save([tab('0')]);
    groups.save([{ id: 'gaa11111', color: 'blue' }]);
    expect(tabs.flush()).toBe(true);
    expect(groups.flush()).toBe(true);
    tabs.discard();
    groups.discard();
    tabs.save([]);
    groups.save([]);
    expect(tabs.snapshot()).toEqual([tab('0')]);
    expect(groups.snapshot()).toEqual([{ id: 'gaa11111', color: 'blue' }]);
  });
});
