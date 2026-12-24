import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientMessage, ServerMessage } from '@palmux/shared';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { DEFAULT_APP_CONFIG, type AppConfig } from './app-config';
import { createShutdown, linkPtyHost } from './boot';
import type { PtySession } from './pty';
import {
  heldEvent,
  keyOf,
  SessionChannel,
  type HostedSession,
  type PtyHostClient,
  type PtyHostConnection,
  type RenameResult,
  type SessionExit,
  type SessionKey,
  type SpawnRequest,
} from './pty-host-client';
import { localPtyHost } from './pty-host-local';
import { spawnTransport, type PtyTransport } from './pty-transport';
import {
  createServer,
  createSessionRegistry,
  WINDOW_GRACE_MS,
  type ServerOptions,
  type SessionRegistry,
} from './server';
import {
  createGroupsStore,
  createTabsStore,
  memoryGroupsStore,
  memoryTabsStore,
  type GroupsStore,
  type PersistedTab,
  type TabsStore,
} from './tabs-store';
import {
  createHintStore,
  createRestoreStore,
  memoryRestoreStore,
  ttyOf,
  type HintStore,
  type RestoreStore,
  type SessionSnapshot,
} from './session-restore';

const cfg: AppConfig = { ...DEFAULT_APP_CONFIG, fontDirs: [] };

// PTYs spawned here are real shells — track registries so afterAll reaps them.
const registries: SessionRegistry[] = [];
let hintStore: HintStore | undefined;
// Isolate both snapshots and tty hints: registry startup reads the former
// and sweeps the latter under the real config directory if left to defaults.
const make = (store: TabsStore = memoryTabsStore(), groupsStore = memoryGroupsStore()) => {
  const hints = (hintStore ??= createHintStore(mkdtempSync(join(tmpdir(), 'palmux-tabs-hints-'))));
  const r = createSessionRegistry(cfg, store, groupsStore, undefined, memoryRestoreStore(), hints);
  registries.push(r);
  return r;
};
afterAll(() => {
  try {
    for (const r of registries) for (const id of r.ids()) r.kill(id);
  } finally {
    if (hintStore) rmSync(hintStore.dir(), { recursive: true, force: true });
  }
});

describe('tab registry — kinds and metadata', () => {
  it('createTab assigns the lowest free id and broadcasts', () => {
    const reg = make();
    let broadcasts = 0;
    reg.onListChanged(() => broadcasts++);
    expect(reg.createTab({ kind: 'web', url: 'https://sb.local' })).toBe('0');
    expect(reg.createTab({ kind: 'editor' })).toBe('1');
    expect(broadcasts).toBe(2);
    expect(reg.tabs()).toEqual([
      { id: '0', kind: 'web', url: 'https://sb.local' },
      { id: '1', kind: 'editor' },
    ]);
    expect(reg.kindOf('0')).toBe('web');
    expect(reg.has('0')).toBe(true);
  });

  it('rejects a web tab without a url', () => {
    const reg = make();
    expect(reg.createTab({ kind: 'web' })).toBeNull();
    expect(reg.tabs()).toEqual([]);
  });

  it('rejects a web tab with a non-embeddable url (javascript:/data:/protocol-relative)', () => {
    const reg = make();
    expect(reg.createTab({ kind: 'web', url: 'javascript:alert(1)' })).toBeNull();
    expect(reg.createTab({ kind: 'web', url: '//evil.com' })).toBeNull();
    expect(reg.createTab({ kind: 'web', url: 'data:text/html,x' })).toBeNull();
    expect(reg.tabs()).toEqual([]);
    // A good one still works.
    expect(reg.createTab({ kind: 'web', url: 'https://ok.dev' })).toBe('0');
  });

  it('ignores a non-embeddable url on updateTab', () => {
    const reg = make();
    reg.createTab({ kind: 'web', url: 'https://ok.dev' }); // 0
    reg.updateTab('0', { url: 'javascript:alert(1)' });
    expect(reg.tabs()[0]).toMatchObject({ url: 'https://ok.dev' });
    reg.updateTab('0', { url: '/artifacts/a.html' });
    expect(reg.tabs()[0]).toMatchObject({ url: '/artifacts/a.html' });
  });

  it('fills the lowest gap after a kill', () => {
    const reg = make();
    reg.createTab({ kind: 'dashboard' }); // 0
    reg.createTab({ kind: 'editor' }); // 1
    reg.kill('0');
    expect(reg.has('0')).toBe(false);
    expect(reg.createTab({ kind: 'editor' })).toBe('0');
  });

  it('updateTab renames/recolors, empty string clears, url only applies to web', () => {
    const reg = make();
    reg.createTab({ kind: 'web', url: 'https://a' }); // 0
    reg.createTab({ kind: 'editor' }); // 1
    expect(reg.updateTab('0', { name: 'notes', color: 'blue' })).toBe(true);
    expect(reg.tabs()[0]).toEqual({
      id: '0',
      kind: 'web',
      url: 'https://a',
      name: 'notes',
      color: 'blue',
    });
    reg.updateTab('0', { name: '', url: 'https://b' });
    expect(reg.tabs()[0]).toEqual({ id: '0', kind: 'web', url: 'https://b', color: 'blue' });
    reg.updateTab('1', { url: 'https://nope' }); // ignored on non-web
    expect(reg.tabs()[1]).toEqual({ id: '1', kind: 'editor' });
    expect(reg.updateTab('9', { name: 'x' })).toBe(false);
  });

  it('killing a non-terminal tab removes it without touching any process', () => {
    const reg = make();
    reg.createTab({ kind: 'web', url: 'https://a' });
    reg.kill('0');
    expect(reg.ids()).toEqual([]);
  });

  it('get() refuses a non-terminal id (bridge routes those away)', () => {
    const reg = make();
    reg.createTab({ kind: 'web', url: 'https://a' });
    expect(() => reg.get('0')).toThrow(/not terminal/);
  });
});

describe('tab registry — persistence', () => {
  it('restores non-terminal tabs fully; terminal entries re-label on respawn', () => {
    const store = memoryTabsStore([
      { id: '1', kind: 'web', url: 'https://sb.local', name: 'SB', color: 'teal' },
      { id: '2', kind: 'terminal', name: 'api', color: 'red' },
      { id: '3', kind: 'editor' },
      { id: '4', kind: 'terminal' }, // bare terminal: nothing to remember → dropped
    ]);
    const reg = make(store);
    // Web + editor come back fully; the NAMED terminal comes back as a dormant
    // tab (listed, switchable) but the bare terminal 4 is dropped.
    expect(reg.tabs()).toEqual([
      { id: '1', kind: 'web', url: 'https://sb.local', name: 'SB', color: 'teal' },
      { id: '2', kind: 'terminal', name: 'api', color: 'red', nonce: expect.any(String) },
      { id: '3', kind: 'editor' },
    ]);
    reg.get('2'); // attach → spawn → the dormant slot keeps its identity
    const tab2 = reg.tabs().find((t) => t.id === '2');
    expect(tab2).toMatchObject({ kind: 'terminal', name: 'api', color: 'red' });
  });

  it('a dormant terminal is listable, renamable, and killable without attaching', () => {
    const store = memoryTabsStore([{ id: '2', kind: 'terminal', name: 'api', color: 'red' }]);
    const reg = make(store);
    expect(reg.ids()).toEqual(['2']);
    expect(reg.updateTab('2', { name: 'prod' })).toBe(true);
    expect(reg.tabs()[0]).toMatchObject({ id: '2', name: 'prod' });
    reg.kill('2'); // no live PTY — removes it directly
    expect(reg.ids()).toEqual([]);
    expect(reg.tabs()).toEqual([]);
  });

  it('createTab skips a dormant terminal id instead of silently reusing it', () => {
    const store = memoryTabsStore([{ id: '0', kind: 'terminal', name: 'prod-db' }]);
    const reg = make(store);
    // Old behavior silently handed out id 0 and inherited "prod-db"; now the
    // dormant slot is a real tab, so the new tab takes the next free id.
    expect(reg.createTab({ kind: 'dashboard' })).toBe('1');
    expect(reg.tabs()).toEqual([
      { id: '0', kind: 'terminal', name: 'prod-db', nonce: expect.any(String) },
      { id: '1', kind: 'dashboard' },
    ]);
  });
});

describe('tabs-store (file-backed)', () => {
  it('writes debounced and loads back what it wrote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'palmux-tabs-'));
    const store = createTabsStore(dir);
    store.save([{ id: '0', kind: 'web', url: 'https://a' }]);
    await new Promise((r) => setTimeout(r, 250));
    expect(JSON.parse(readFileSync(join(dir, 'tabs.json'), 'utf8'))).toEqual([
      { id: '0', kind: 'web', url: 'https://a' },
    ]);
    expect(createTabsStore(dir).load()).toEqual([{ id: '0', kind: 'web', url: 'https://a' }]);
  });

  it('returns an empty list for a corrupt or missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'palmux-tabs-'));
    expect(createTabsStore(dir).load()).toEqual([]);
    writeFileSync(join(dir, 'tabs.json'), '{not json');
    expect(createTabsStore(dir).load()).toEqual([]);
  });

  it('drops malformed and duplicate entries on load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'palmux-tabs-'));
    writeFileSync(
      join(dir, 'tabs.json'),
      JSON.stringify([
        { id: '0', kind: 'web', url: 'https://a' },
        { id: '0', kind: 'editor' }, // duplicate id
        { id: 'abc', kind: 'web', url: 'https://b' }, // non-numeric id
        { id: '1', kind: 'popup' }, // unknown kind
        'junk',
      ]),
    );
    expect(createTabsStore(dir).load()).toEqual([{ id: '0', kind: 'web', url: 'https://a' }]);
  });
});

describe('tab registry — display order (tab-reorder)', () => {
  it('new tabs append even when they recycle a lower id', () => {
    const reg = make();
    reg.createTab({ kind: 'editor' }); // 0
    reg.createTab({ kind: 'editor' }); // 1
    reg.createTab({ kind: 'editor' }); // 2
    reg.kill('1');
    expect(reg.ids()).toEqual(['0', '2']);
    expect(reg.createTab({ kind: 'editor' })).toBe('1'); // lowest free id…
    expect(reg.ids()).toEqual(['0', '2', '1']); // …but appended, not sorted in
  });

  it('reorder applies a permutation, persists it, and broadcasts', () => {
    const store = memoryTabsStore();
    const reg = make(store);
    reg.createTab({ kind: 'editor' });
    reg.createTab({ kind: 'editor' });
    reg.createTab({ kind: 'editor' });
    let broadcasts = 0;
    reg.onListChanged(() => broadcasts++);
    expect(reg.reorder(['2', '0', '1'])).toBe(true);
    expect(reg.ids()).toEqual(['2', '0', '1']);
    expect(reg.tabs().map((t) => t.id)).toEqual(['2', '0', '1']);
    expect(broadcasts).toBe(1);
    expect(store.snapshot().map((t) => t.id)).toEqual(['2', '0', '1']);
  });

  it('a no-op reorder returns false and does not broadcast', () => {
    const reg = make();
    reg.createTab({ kind: 'editor' });
    reg.createTab({ kind: 'editor' });
    let broadcasts = 0;
    reg.onListChanged(() => broadcasts++);
    expect(reg.reorder(['0', '1'])).toBe(false);
    expect(broadcasts).toBe(0);
  });

  it('a malformed reorder never loses or duplicates a tab', () => {
    const reg = make();
    reg.createTab({ kind: 'editor' }); // 0
    reg.createTab({ kind: 'editor' }); // 1
    reg.createTab({ kind: 'editor' }); // 2
    // Unknown id, duplicate, and omitted '1': knowns dedup to [2,0]; the
    // omitted '1' keeps its prior relative position at the end.
    expect(reg.reorder(['9', '2', '2', '0'])).toBe(true);
    expect(reg.ids()).toEqual(['2', '0', '1']);
  });

  it('order survives a store round-trip (tabs.json array order)', () => {
    const store = memoryTabsStore();
    const a = make(store);
    a.createTab({ kind: 'editor' });
    a.createTab({ kind: 'web', url: 'https://sb.local' });
    a.createTab({ kind: 'editor' });
    a.reorder(['1', '2', '0']);
    const b = make(store); // fresh registry, same store
    expect(b.ids()).toEqual(['1', '2', '0']);
  });
});

// An `editor` tab is TWO things, told apart by `url`. Without one it is the
// tab's own note at /pane-file?tab=<id>, exactly as before. WITH an absolute
// path it is a file on disk, which is how the Explorer opens a file as a tab
// instead of an overlay covering the terminal.
describe('editor tab kind', () => {
  it('carries an absolute file path, or none at all', () => {
    const reg = make();
    expect(reg.createTab({ kind: 'editor', url: '/home/user/.claude.json' })).toBe('0');
    expect(reg.createTab({ kind: 'editor' })).toBe('1'); // the tab's own note
    expect(reg.tabs()[0]).toMatchObject({ kind: 'editor', url: '/home/user/.claude.json' });
    expect(reg.tabs()[1]!.url).toBeUndefined();
  });

  // Same gate as markdown: a relative path would be resolved against whatever
  // the server's cwd happens to be, which is not a thing the client can know.
  it('rejects a relative path outright', () => {
    const reg = make();
    expect(reg.createTab({ kind: 'editor', url: 'relative/a.ts' })).toBeNull();
  });

  it('updateTab moves the path only to another absolute path', () => {
    const reg = make();
    reg.createTab({ kind: 'editor', url: '/a/b.ts' });
    expect(reg.updateTab('0', { url: '/a/c.ts' })).toBe(true);
    expect(reg.tabs()[0]!.url).toBe('/a/c.ts');
    reg.updateTab('0', { url: 'nope.ts' });
    expect(reg.tabs()[0]!.url).toBe('/a/c.ts');
  });
});

describe('markdown tab kind', () => {
  it('creates with an absolute path, path-less, and rejects a relative path', () => {
    const reg = make();
    expect(reg.createTab({ kind: 'markdown', url: '/home/user/notes/a.md' })).toBe('0');
    expect(reg.createTab({ kind: 'markdown' })).toBe('1'); // browser view
    expect(reg.createTab({ kind: 'markdown', url: 'relative/a.md' })).toBeNull();
    expect(reg.tabs()[0]).toMatchObject({ kind: 'markdown', url: '/home/user/notes/a.md' });
    expect(reg.tabs()[1]).toMatchObject({ kind: 'markdown' });
  });

  it('updateTab moves the path only to another absolute path', () => {
    const reg = make();
    reg.createTab({ kind: 'markdown', url: '/a/b.md' });
    expect(reg.updateTab('0', { url: '/a/c.md' })).toBe(true);
    expect(reg.tabs()[0]!.url).toBe('/a/c.md');
    reg.updateTab('0', { url: 'not-absolute.md' }); // silently ignored
    expect(reg.tabs()[0]!.url).toBe('/a/c.md');
  });

  it('markdown tabs persist through the store round-trip', () => {
    const store = memoryTabsStore();
    const a = make(store);
    a.createTab({ kind: 'markdown', url: '/docs/readme.md' });
    const b = make(store);
    expect(b.tabs()[0]).toMatchObject({ kind: 'markdown', url: '/docs/readme.md' });
  });
});

describe('tab groups', () => {
  const editors = (reg: SessionRegistry, n: number) => {
    for (let i = 0; i < n; i++) reg.createTab({ kind: 'editor' });
  };

  it('normalizeOrder: grouping scattered tabs pulls them contiguous', () => {
    const reg = make();
    editors(reg, 4); // 0,1,2,3
    const gid = reg.groupCreate(['0', '3'], { name: 'proj', color: 'blue' });
    expect(gid).toMatch(/^g[0-9a-z]{5,12}$/);
    expect(reg.ids()).toEqual(['0', '3', '1', '2']); // block at 0's slot, 3 pulled up
    expect(reg.groups()).toEqual([{ id: gid, name: 'proj', color: 'blue' }]);
    expect(reg.tabs().find((t) => t.id === '3')!.groupId).toBe(gid);
  });

  it('a reorder that would fragment a group is normalized back', () => {
    const reg = make();
    editors(reg, 3);
    reg.groupCreate(['0', '2'], { color: 'green' });
    // Try to interleave t1 between the members:
    reg.reorder(['0', '1', '2']);
    expect(reg.ids()).toEqual(['0', '2', '1']); // t1 pushed out of the span
  });

  it('a group of one is valid; grows via addIds; empty group dissolves', () => {
    const reg = make();
    editors(reg, 2);
    const gid = reg.groupCreate(['0'], { color: 'red' })!;
    expect(reg.groups()).toHaveLength(1); // group-of-one is legal
    expect(reg.groupUpdate(gid, { addIds: ['1'] })).toBe(true);
    expect(reg.tabs().map((t) => t.groupId)).toEqual([gid, gid]);
    // remove both → group auto-dissolves
    reg.groupUpdate(gid, { removeIds: ['0', '1'] });
    expect(reg.groups()).toEqual([]);
    expect(reg.tabs().every((t) => t.groupId === undefined)).toBe(true);
  });

  it('joining a second group steals the tab (at most one group)', () => {
    const reg = make();
    editors(reg, 3);
    const g1 = reg.groupCreate(['0', '1'], { color: 'blue' })!;
    const g2 = reg.groupCreate(['2'], { color: 'green' })!;
    reg.groupUpdate(g2, { addIds: ['1'] }); // steal t1 from g1
    expect(reg.tabs().find((t) => t.id === '1')!.groupId).toBe(g2);
    expect(reg.groups().map((g) => g.id)).toEqual(expect.arrayContaining([g1, g2]));
  });

  it('killing the last member dissolves the group', () => {
    const reg = make();
    editors(reg, 2);
    reg.groupCreate(['1'], { color: 'teal' });
    expect(reg.groups()).toHaveLength(1);
    reg.kill('1');
    expect(reg.groups()).toEqual([]);
  });

  it('groupCreate with no known ids is a no-op (null)', () => {
    const reg = make();
    editors(reg, 1);
    expect(reg.groupCreate([], { color: 'red' })).toBeNull();
    expect(reg.groupCreate(['999'], { color: 'red' })).toBeNull();
    expect(reg.groups()).toEqual([]);
  });

  it('groupUpdate on an unknown group is inert', () => {
    const reg = make();
    editors(reg, 1);
    expect(reg.groupUpdate('gdead00', { name: 'x' })).toBe(false);
  });

  it('assigns a default palette color when none given', () => {
    const reg = make();
    editors(reg, 1);
    reg.groupCreate(['0'], {});
    expect(reg.groups()[0]!.color).toBe('blue'); // first of GROUP_DEFAULT_COLORS
  });

  it('a join carries the order so the member lands where dropped', () => {
    const reg = make();
    editors(reg, 4); // 0,1,2,3
    const gid = reg.groupCreate(['0', '1'], { color: 'blue' })!; // [0,1,2,3]
    // drop t3 between 0 and 1: order says [0,3,1,2] + add 3 to the group
    reg.groupUpdate(gid, { addIds: ['3'], order: ['0', '3', '1', '2'] });
    expect(reg.ids()).toEqual(['0', '3', '1', '2']); // stable → 3 lands where dropped
    expect(reg.tabs().find((t) => t.id === '3')!.groupId).toBe(gid);
  });

  it('dissolve ungroups all members, keeping their own colors', () => {
    const store = memoryTabsStore();
    const reg = make(store);
    reg.createTab({ kind: 'editor', color: 'peach' }); // t0 with its OWN color
    reg.createTab({ kind: 'editor' });
    const gid = reg.groupCreate(['0', '1'], { color: 'blue' })!;
    reg.groupUpdate(gid, { dissolve: true });
    expect(reg.groups()).toEqual([]);
    expect(reg.tabs().every((t) => t.groupId === undefined)).toBe(true);
    expect(reg.tabs().find((t) => t.id === '0')!.color).toBe('peach'); // own color intact
  });

  it('groups + memberships survive a store round-trip (sidecar)', () => {
    const store = memoryTabsStore();
    const gstore = memoryGroupsStore();
    const a = make(store, gstore);
    a.createTab({ kind: 'editor', name: 'x' });
    a.createTab({ kind: 'editor', name: 'y' });
    const gid = a.groupCreate(['0', '1'], { name: 'proj', color: 'mauve' })!;
    const b = make(store, gstore); // fresh registry, same stores
    expect(b.groups()).toEqual([{ id: gid, name: 'proj', color: 'mauve' }]);
    expect(b.tabs().map((t) => t.groupId)).toEqual([gid, gid]);
  });

  it('a BARE grouped terminal survives a restart with its membership (no name/color)', () => {
    // A terminal with no name/color is normally dropped on restore (its process
    // is gone). Group membership makes it worth keeping — else a restart would
    // silently fragment the group by losing bare members.
    const store = memoryTabsStore([
      { id: '0', kind: 'terminal', groupId: 'gaa11111' },
      { id: '1', kind: 'terminal', name: 'api', groupId: 'gaa11111' },
    ]);
    const gstore = memoryGroupsStore([{ id: 'gaa11111', color: 'blue', name: 'svc' }]);
    const reg = make(store, gstore);
    expect(reg.tabs().map((t) => t.id)).toEqual(['0', '1']); // bare member kept
    expect(reg.tabs().map((t) => t.groupId)).toEqual(['gaa11111', 'gaa11111']);
    expect(reg.groups()).toEqual([{ id: 'gaa11111', color: 'blue', name: 'svc' }]);
  });

  it('a bare terminal whose group is ABSENT is still dropped (no orphan)', () => {
    // groupId present but the sidecar has no such group → membership is void, so
    // the bare terminal has nothing worth remembering and is dropped as usual.
    const store = memoryTabsStore([{ id: '0', kind: 'terminal', groupId: 'gghost1' }]);
    const reg = make(store, memoryGroupsStore());
    expect(reg.tabs()).toEqual([]);
  });

  it('restore drops a groupId whose group is absent from the sidecar', () => {
    const store = memoryTabsStore([
      { id: '0', kind: 'editor', name: 'a', groupId: 'gghost1' },
      { id: '1', kind: 'editor', name: 'b' },
    ]);
    const reg = make(store, memoryGroupsStore()); // no groups in the sidecar
    expect(reg.tabs().every((t) => t.groupId === undefined)).toBe(true);
    expect(reg.groups()).toEqual([]);
  });
});

describe('tab registry — review tabs', () => {
  it('creates a review tab for changes:/staged: plus an absolute path, and persists it', () => {
    const store = memoryTabsStore();
    const reg = make(store);
    let broadcasts = 0;
    reg.onListChanged(() => broadcasts++);

    expect(reg.createTab({ kind: 'review', url: 'changes:/work/palmux' })).toBe('0');
    expect(reg.createTab({ kind: 'review', url: 'staged:/work/palmux' })).toBe('1');
    expect(broadcasts).toBe(2);
    expect(reg.tabs()).toEqual([
      { id: '0', kind: 'review', url: 'changes:/work/palmux' },
      { id: '1', kind: 'review', url: 'staged:/work/palmux' },
    ]);
    expect(reg.kindOf('0')).toBe('review');
    expect(store.snapshot()).toEqual([
      { id: '0', kind: 'review', url: 'changes:/work/palmux' },
      { id: '1', kind: 'review', url: 'staged:/work/palmux' },
    ]);
  });

  it.each([
    ['no url', undefined],
    ['an empty url', ''],
    ['no group prefix', '/work/palmux'],
    ['an unknown group', 'unstaged:/work/palmux'],
    ['a relative path', 'changes:work/palmux'],
    ['an empty path', 'changes:'],
    ['a url scheme instead of a path', 'changes:https://x.dev'],
    ['a NUL in the path', 'changes:/work/pal\0mux'],
    ['a web url', 'https://sb.local'],
    ['a group prefix with different case', 'Changes:/work/palmux'],
    ['a lone surrogate in a per-file path', 'changes-file:%2Fwork:x\ud800'],
    ['a lone surrogate in a per-file top', 'changes-file:%2Fwork\udc00:x.ts'],
  ])('refuses a review tab with %s', (_label, url) => {
    const reg = make();
    expect(reg.createTab({ kind: 'review', ...(url !== undefined ? { url } : {}) })).toBeNull();
    expect(reg.tabs()).toEqual([]);
  });

  it('answers the existing tab for a review whose canonical url is already open', () => {
    const reg = make();
    let broadcasts = 0;
    expect(reg.createTab({ kind: 'review', url: 'changes:/work/palmux' })).toBe('0');
    reg.onListChanged(() => broadcasts++);

    expect(reg.createTab({ kind: 'review', url: 'changes:/work/palmux' })).toBe('0');
    // Other spellings of the same project are the same review.
    expect(reg.createTab({ kind: 'review', url: 'changes:/work/palmux/' })).toBe('0');
    expect(reg.createTab({ kind: 'review', url: 'changes:/work//palmux' })).toBe('0');
    expect(reg.createTab({ kind: 'review', url: 'changes:/work/./other/../palmux' })).toBe('0');
    expect(reg.tabs()).toEqual([{ id: '0', kind: 'review', url: 'changes:/work/palmux' }]);
    expect(broadcasts).toBe(0);
  });

  it('stores the canonical spelling', () => {
    const reg = make();
    expect(reg.createTab({ kind: 'review', url: 'staged:/work//palmux/' })).toBe('0');
    expect(reg.tabs()[0]).toMatchObject({ url: 'staged:/work/palmux' });
  });

  it('two creates in a row for one review yield one tab', () => {
    const reg = make();
    const ids = [
      reg.createTab({ kind: 'review', url: 'changes:/work/palmux' }),
      reg.createTab({ kind: 'review', url: 'changes:/work/palmux' }),
    ];
    expect(ids).toEqual(['0', '0']);
    expect(reg.ids()).toEqual(['0']);
  });

  it('keeps Changes and Staged of one project, and two projects, apart', () => {
    const reg = make();
    reg.createTab({ kind: 'review', url: 'changes:/work/palmux' });
    reg.createTab({ kind: 'review', url: 'staged:/work/palmux' });
    reg.createTab({ kind: 'review', url: 'changes:/work/other' });
    expect(reg.ids()).toEqual(['0', '1', '2']);
  });

  it('does not let another kind answer for a review url', () => {
    const reg = make();
    reg.createTab({ kind: 'web', url: '/changes:/work/palmux' });
    expect(reg.createTab({ kind: 'review', url: 'changes:/work/palmux' })).toBe('1');
  });

  it('reuses the id of a closed review, as every other kind does', () => {
    const reg = make();
    reg.createTab({ kind: 'review', url: 'changes:/work/palmux' }); // 0
    reg.createTab({ kind: 'editor' }); // 1
    reg.kill('0');
    expect(reg.createTab({ kind: 'review', url: 'changes:/work/palmux' })).toBe('0');
    expect(reg.ids()).toEqual(['1', '0']);
  });

  it('updateTab refuses a review url another tab holds, and still applies the rest', () => {
    const reg = make();
    reg.createTab({ kind: 'review', url: 'changes:/work/one' }); // 0
    reg.createTab({ kind: 'review', url: 'changes:/work/two' }); // 1
    expect(reg.updateTab('1', { url: 'changes:/work/one', name: 'second' })).toBe(true);
    expect(reg.tabs()[1]).toMatchObject({ url: 'changes:/work/two', name: 'second' });
    // The same project spelled differently is held too.
    reg.updateTab('1', { url: 'changes:/work/one/' });
    expect(reg.tabs()[1]).toMatchObject({ url: 'changes:/work/two' });
  });

  it('updateTab accepts a free review url, and a tab keeping its own', () => {
    const reg = make();
    reg.createTab({ kind: 'review', url: 'changes:/work/one' }); // 0
    reg.updateTab('0', { url: 'changes:/work/one' });
    expect(reg.tabs()[0]).toMatchObject({ url: 'changes:/work/one' });
    reg.updateTab('0', { url: 'staged:/work//one/' });
    expect(reg.tabs()[0]).toMatchObject({ url: 'staged:/work/one' });
  });

  it.each([
    'javascript:alert(1)',
    'changes:relative/path',
    '/work/palmux',
    'https://sb.local',
    'changes:',
    'changes:/work/pal\0mux',
  ])('updateTab ignores an invalid review url: %s', (url) => {
    const reg = make();
    reg.createTab({ kind: 'review', url: 'changes:/work/one' });
    reg.updateTab('0', { url });
    expect(reg.tabs()[0]).toMatchObject({ url: 'changes:/work/one' });
  });

  it('updateTab does not turn another kind into a review url', () => {
    const reg = make();
    reg.createTab({ kind: 'editor', url: '/work/a.ts' }); // 0
    reg.createTab({ kind: 'web', url: 'https://a.dev' }); // 1
    reg.updateTab('0', { url: 'changes:/work/palmux' });
    reg.updateTab('1', { url: 'changes:/work/palmux' });
    expect(reg.tabs()).toEqual([
      { id: '0', kind: 'editor', url: '/work/a.ts' },
      { id: '1', kind: 'web', url: 'https://a.dev' },
    ]);
  });

  it('a review tab survives a registry restore, url and name included', () => {
    const store = memoryTabsStore();
    const first = make(store);
    first.createTab({ kind: 'review', url: 'changes:/work/palmux', name: 'my review' });
    first.createTab({ kind: 'terminal' });
    first.createTab({ kind: 'review', url: 'staged:/work/palmux' });

    const restored = make(store);
    expect(restored.tabs().filter((t) => t.kind === 'review')).toEqual([
      { id: '0', kind: 'review', url: 'changes:/work/palmux', name: 'my review' },
      { id: '2', kind: 'review', url: 'staged:/work/palmux' },
    ]);
    // The idempotency rule holds across the restart too.
    expect(restored.createTab({ kind: 'review', url: 'changes:/work/palmux' })).toBe('0');
  });

  it('a review tab survives the file-backed store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'palmux-tabs-'));
    const fileStore = createTabsStore(dir);
    const reg = make(fileStore);
    reg.createTab({ kind: 'review', url: 'changes:/work/palmux' });
    await new Promise((r) => setTimeout(r, 250));
    expect(JSON.parse(readFileSync(join(dir, 'tabs.json'), 'utf8'))).toEqual([
      { id: '0', kind: 'review', url: 'changes:/work/palmux' },
    ]);
    expect(make(createTabsStore(dir)).tabs()).toEqual([
      { id: '0', kind: 'review', url: 'changes:/work/palmux' },
    ]);
  });
});

describe('tab registry — detached window ownership', () => {
  const W = 'wq3k9x2m1a';
  const W2 = 'wabcdef1234';

  it('tabs() carries window, and only for tabs that have one', () => {
    const reg = make();
    reg.createTab({ kind: 'editor' }); // 0
    reg.createTab({ kind: 'editor' }); // 1
    expect(reg.setWindow(['1'], W)).toBe(true);
    expect(reg.tabs()).toEqual([
      { id: '0', kind: 'editor' },
      { id: '1', kind: 'editor', window: W },
    ]);
  });

  it('setWindow sets, moves, and clears on null; it reports whether anything changed', () => {
    const reg = make();
    reg.createTab({ kind: 'editor' }); // 0
    reg.createTab({ kind: 'editor' }); // 1
    expect(reg.setWindow(['0', '1'], W)).toBe(true);
    expect(reg.setWindow(['0', '1'], W)).toBe(false); // already there
    expect(reg.setWindow(['0'], W2)).toBe(true);
    expect(reg.tabs().map((t) => t.window)).toEqual([W2, W]);
    expect(reg.setWindow(['0', '1'], null)).toBe(true);
    expect(reg.tabs()).toEqual([
      { id: '0', kind: 'editor' },
      { id: '1', kind: 'editor' },
    ]);
    expect(reg.setWindow(['0', '1'], null)).toBe(false); // already main
  });

  it('setWindow ignores unknown ids and does not broadcast by itself', () => {
    const reg = make();
    reg.createTab({ kind: 'editor' }); // 0
    let broadcasts = 0;
    reg.onListChanged(() => broadcasts++);
    expect(reg.setWindow(['0', '9'], W)).toBe(true);
    expect(reg.setWindow(['9'], W)).toBe(false);
    expect(reg.has('9')).toBe(false);
    expect(reg.tabs()).toEqual([{ id: '0', kind: 'editor', window: W }]);
    expect(broadcasts).toBe(0); // the caller broadcasts once, after the whole move
  });

  it('tabsOfWindow lists the ids of one window, in strip order', () => {
    const reg = make();
    for (let i = 0; i < 4; i++) reg.createTab({ kind: 'editor' }); // 0..3
    reg.setWindow(['3', '1'], W);
    reg.setWindow(['2'], W2);
    expect(reg.tabsOfWindow(W)).toEqual(['1', '3']);
    expect(reg.tabsOfWindow(W2)).toEqual(['2']);
    expect(reg.tabsOfWindow('wnoneatall')).toEqual([]);
  });

  it('never writes window to tabs.json, not even when another change persists', () => {
    const store = memoryTabsStore();
    const saves: unknown[] = [];
    const reg = make({
      ...store,
      save: (tabs) => {
        saves.push(JSON.parse(JSON.stringify(tabs)));
        store.save(tabs);
      },
    });
    reg.createTab({ kind: 'editor' }); // 0
    const before = saves.length;
    reg.setWindow(['0'], W);
    expect(saves.length).toBe(before); // setWindow itself persists nothing
    reg.updateTab('0', { name: 'notes' }); // a persist while the window is set
    expect(saves.length).toBe(before + 1);
    expect(store.snapshot()).toEqual([{ id: '0', kind: 'editor', name: 'notes' }]);
    expect(JSON.stringify(store.snapshot())).not.toContain('window');
  });

  it('a registry rebuilt from the store has no owners (a restart releases everything)', () => {
    const store = memoryTabsStore();
    const first = make(store);
    first.createTab({ kind: 'editor' });
    first.setWindow(['0'], W);
    first.updateTab('0', { name: 'x' });
    expect(make(store).tabs()).toEqual([{ id: '0', kind: 'editor', name: 'x' }]);
  });

  it('createTab with a window sets it before the first broadcast that lists the tab', () => {
    const reg = make();
    const seen: unknown[] = [];
    reg.onListChanged(() => seen.push(reg.tabs()));
    expect(reg.createTab({ kind: 'editor', window: W })).toBe('0');
    expect(reg.tabs()).toEqual([{ id: '0', kind: 'editor', window: W }]);
    expect(seen).toEqual([[{ id: '0', kind: 'editor', window: W }]]);
    // Without one the tab belongs to the main window.
    reg.createTab({ kind: 'editor' });
    expect(reg.tabs()[1]).toEqual({ id: '1', kind: 'editor' });
  });

  it('get with a window on a NEW id sets it before the first broadcast that lists it', () => {
    const reg = make();
    const seen: { id: string; window?: string }[][] = [];
    reg.onListChanged(() => seen.push(reg.tabs()));
    reg.get('0', { window: W });
    expect(reg.tabs()[0]).toMatchObject({ id: '0', kind: 'terminal', window: W });
    // Every broadcast that lists the tab names its window, the first included.
    const listing = seen.filter((tabs) => tabs.some((t) => t.id === '0'));
    expect(listing.length).toBeGreaterThan(0);
    expect(listing.every((tabs) => tabs.find((t) => t.id === '0')?.window === W)).toBe(true);
  });

  it('get with a command and a window applies both on a new id', () => {
    const reg = make();
    reg.get('0', { command: 'true', window: W });
    expect(reg.tabs()[0]).toMatchObject({ id: '0', window: W });
  });

  it('get on a LIVE id leaves its window alone', () => {
    const reg = make();
    reg.get('0'); // main window's terminal
    reg.get('0', { window: W }); // a later attach that names a window claims nothing
    expect(reg.tabs()[0]).not.toHaveProperty('window');
    // And it does not take a tab away from the window that holds it.
    reg.setWindow(['0'], W2);
    reg.get('0', { window: W });
    expect(reg.tabs()[0]).toMatchObject({ window: W2 });
    reg.get('0');
    expect(reg.tabs()[0]).toMatchObject({ window: W2 });
  });

  it('get on a DORMANT restored record leaves its window alone while it respawns', () => {
    const reg = make(memoryTabsStore([{ id: '2', kind: 'terminal', name: 'api' }]));
    expect(reg.tabs()[0]).not.toHaveProperty('window');
    reg.get('2', { window: W }); // respawns the dormant slot
    expect(reg.tabs()[0]).toMatchObject({ id: '2', name: 'api' });
    expect(reg.tabs()[0]).not.toHaveProperty('window');
  });

  it('ownership dies with the record: a recycled id starts in the main window', () => {
    const reg = make();
    reg.createTab({ kind: 'editor', window: W }); // 0
    reg.kill('0');
    expect(reg.createTab({ kind: 'editor' })).toBe('0');
    expect(reg.tabs()[0]).toEqual({ id: '0', kind: 'editor' });
  });
});

describe('tab registry — preview tabs', () => {
  const W = 'wpreview0001';
  const rev = (reg: SessionRegistry, id: string) => reg.tabs().find((x) => x.id === id);

  it('createTab sets preview only for a review and a url-bearing editor', () => {
    const reg = make();
    const ed = reg.createTab({ kind: 'editor', url: '/a/b.ts', preview: true })!;
    const rv = reg.createTab({ kind: 'review', url: 'changes:/a', preview: true })!;
    const note = reg.createTab({ kind: 'editor', preview: true })!;
    const web = reg.createTab({ kind: 'web', url: 'https://sb.local', preview: true })!;
    const md = reg.createTab({ kind: 'markdown', url: '/a/b.md', preview: true })!;
    expect(rev(reg, ed)).toMatchObject({ preview: true });
    expect(rev(reg, rv)).toMatchObject({ preview: true });
    for (const id of [note, web, md]) expect(rev(reg, id)).not.toHaveProperty('preview');
    expect(rev(reg, reg.createTab({ kind: 'editor', url: '/a/c.ts' })!)).not.toHaveProperty('preview');
  });

  it('updateTab pins one way; link-following keeps working on a pinned editor', () => {
    const reg = make();
    const id = reg.createTab({ kind: 'editor', url: '/a/b.ts', preview: true })!;
    reg.updateTab(id, { preview: true as unknown as false });
    expect(rev(reg, id)).toMatchObject({ preview: true });
    reg.updateTab(id, { url: '/a/c.ts' });
    expect(rev(reg, id)).toMatchObject({ preview: true, url: '/a/c.ts' });
    reg.updateTab(id, { preview: false });
    expect(rev(reg, id)).not.toHaveProperty('preview');
    reg.updateTab(id, { url: '/a/d.ts' });
    expect(rev(reg, id)).toMatchObject({ url: '/a/d.ts' });
  });

  it.each([
    ['name', { name: 'x' }],
    ['empty name', { name: '' }],
    ['color', { color: 'red' }],
    ['empty color', { color: '' }],
  ])('a carried %s pins', (_n, patch) => {
    const reg = make();
    const id = reg.createTab({ kind: 'editor', url: '/a/b.ts', preview: true })!;
    reg.updateTab(id, patch);
    expect(rev(reg, id)).not.toHaveProperty('preview');
  });

  it('groupCreate and a groupUpdate join pin; moveToWindow keeps the preview', () => {
    const reg = make();
    const a = reg.createTab({ kind: 'editor', url: '/a/a.ts', preview: true })!;
    const b = reg.createTab({ kind: 'editor', url: '/a/b.ts', preview: true })!;
    const c = reg.createTab({ kind: 'editor', url: '/a/c.ts', preview: true })!;
    reg.setWindow([c], W);
    expect(rev(reg, c)).toMatchObject({ preview: true, window: W });
    const gid = reg.groupCreate([a], {})!;
    expect(rev(reg, a)).not.toHaveProperty('preview');
    expect(rev(reg, b)).toMatchObject({ preview: true });
    reg.groupUpdate(gid, { addIds: [b] });
    expect(rev(reg, b)).not.toHaveProperty('preview');
    expect(rev(reg, c)).toMatchObject({ preview: true });
  });

  it('replaceTab of the same kind keeps the id and changes the url', () => {
    const reg = make();
    const id = reg.createTab({ kind: 'editor', url: '/a/b.ts', preview: true })!;
    let n = 0;
    reg.onListChanged(() => n++);
    expect(reg.replaceTab(id, { kind: 'editor', url: '/a/c.ts' }, undefined)).toBe(id);
    expect(n).toBe(1);
    expect(rev(reg, id)).toMatchObject({ url: '/a/c.ts', preview: true });
  });

  it('replaceTab of another kind swaps in place with one broadcast and persists no `replaces`', () => {
    const store = memoryTabsStore();
    const reg = make(store);
    reg.createTab({ kind: 'dashboard' }); // 0
    const p = reg.createTab({ kind: 'editor', url: '/a/b.ts', preview: true })!; // 1
    reg.createTab({ kind: 'dashboard' }); // 2
    reg.reorder(['0', p, '2']);
    let n = 0;
    let broadcast: ReturnType<SessionRegistry['tabs']> = [];
    reg.onListChanged(() => {
      n++;
      broadcast = reg.tabs();
    });
    const next = reg.replaceTab(p, { kind: 'review', url: 'changes:/a' }, undefined)!;
    expect(next).not.toBe(p);
    expect(n).toBe(1);
    expect(reg.ids()).toEqual(['0', next, '2']);
    expect(rev(reg, p)).toBeUndefined();
    expect(broadcast.find((x) => x.id === next)).toMatchObject({
      kind: 'review',
      url: 'changes:/a',
      preview: true,
      replaces: p,
    });
    // The hint rides the swap's own broadcast only.
    expect(rev(reg, next)).not.toHaveProperty('replaces');
    const saved = store.snapshot().find((t) => t.id === next)!;
    expect(saved).toMatchObject({ preview: true });
    expect(saved).not.toHaveProperty('replaces');
    expect(store.snapshot().some((t) => t.id === p)).toBe(false);
  });

  it('replaceTab on a pinned, absent or other-window tab opens a new preview and leaves it', () => {
    const reg = make();
    const pinned = reg.createTab({ kind: 'editor', url: '/a/b.ts' })!;
    const n1 = reg.replaceTab(pinned, { kind: 'editor', url: '/a/c.ts' }, undefined)!;
    expect(n1).not.toBe(pinned);
    expect(rev(reg, pinned)).toMatchObject({ url: '/a/b.ts' });
    expect(rev(reg, n1)).toMatchObject({ url: '/a/c.ts', preview: true });
    const n2 = reg.replaceTab('99', { kind: 'editor', url: '/a/d.ts' }, undefined)!;
    expect(rev(reg, n2)).toMatchObject({ url: '/a/d.ts', preview: true });
    const prev = reg.createTab({ kind: 'editor', url: '/a/e.ts', preview: true })!;
    const n3 = reg.replaceTab(prev, { kind: 'editor', url: '/a/f.ts' }, W)!;
    expect(n3).not.toBe(prev);
    expect(rev(reg, prev)).toMatchObject({ url: '/a/e.ts' });
    expect(rev(reg, n3)).toMatchObject({ url: '/a/f.ts', window: W, preview: true });
  });

  it('replaceTab answers the holder of a review url, and refuses a bad spec', () => {
    const reg = make();
    const held = reg.createTab({ kind: 'review', url: 'changes:/a' })!;
    const p = reg.createTab({ kind: 'editor', url: '/a/b.ts', preview: true })!;
    let n = 0;
    reg.onListChanged(() => n++);
    expect(reg.replaceTab(p, { kind: 'review', url: 'changes:/a' }, undefined)).toBe(held);
    expect(n).toBe(0);
    expect(rev(reg, p)).toBeDefined();
    expect(reg.replaceTab(p, { kind: 'editor', url: 'relative.ts' }, undefined)).toBeNull();
    expect(reg.replaceTab(p, { kind: 'review', url: 'nope' }, undefined)).toBeNull();
    expect(
      reg.replaceTab(p, { kind: 'review', url: 'changes-file:%2Fa:x\ud800' }, undefined),
    ).toBeNull();
  });

  it('updateTab ignores a per-file review url with a lone surrogate', () => {
    const reg = make();
    const id = reg.createTab({ kind: 'review', url: 'changes:/a' })!;
    expect(reg.updateTab(id, { url: 'changes-file:%2Fa:x\ud800' })).toBe(true);
    expect(rev(reg, id)).toMatchObject({ url: 'changes:/a' });
  });

  it('a window-owned preview of another kind keeps its window', () => {
    const reg = make();
    const p = reg.createTab({ kind: 'editor', url: '/a/b.ts', preview: true, window: W })!;
    let broadcast: ReturnType<SessionRegistry['tabs']> = [];
    reg.onListChanged(() => {
      broadcast = reg.tabs();
    });
    const next = reg.replaceTab(p, { kind: 'review', url: 'staged:/a' }, W)!;
    expect(broadcast.find((x) => x.id === next)).toMatchObject({ window: W, replaces: p });
    expect(rev(reg, next)).toMatchObject({ window: W });
  });

  it('restores a persisted preview, and drops the flag on a web entry', () => {
    const reg = make(
      memoryTabsStore([
        { id: '0', kind: 'editor', url: '/a/b.ts', preview: true },
        { id: '1', kind: 'web', url: 'https://sb.local' },
      ]),
    );
    expect(rev(reg, '0')).toMatchObject({ preview: true });
    expect(rev(reg, '1')).not.toHaveProperty('preview');
  });

  it('the file store keeps preview only on a review and a url-bearing editor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'palmux-preview-'));
    writeFileSync(
      join(dir, 'tabs.json'),
      JSON.stringify([
        { id: '0', kind: 'web', url: 'https://sb.local', preview: true },
        { id: '1', kind: 'editor', preview: true },
        { id: '2', kind: 'editor', url: '/a/b.ts', preview: true },
        { id: '3', kind: 'review', url: 'changes:/a', preview: 'yes' },
        { id: '4', kind: 'review', url: 'changes:/a', preview: true },
      ]),
    );
    const loaded = createTabsStore(dir).load();
    expect(loaded.map((t) => [t.id, t.preview === true])).toEqual([
      ['0', false],
      ['1', false],
      ['2', true],
      ['3', false],
      ['4', true],
    ]);
  });
});

// ── Terminals over a PTY host ─────────────────────────────────────────────────

const GEN_A = 'aaaaaaaa';
const GEN_B = 'bbbbbbbb';
const GEN_C = 'cccccccc';

const name = ({ id, gen }: SessionKey): string => `${id}/${gen}`;

/** A host the test answers for: it records what it is asked and does nothing by itself. */
function fakeHost(listed: (SessionKey & Partial<HostedSession>)[] = []) {
  const sent: string[] = [];
  const requests: SpawnRequest[] = [];
  const channels = new Map<string, SessionChannel>();
  const renames = new Map<string, (result: RenameResult) => void>();
  const exits = heldEvent<[SessionKey, SessionExit]>();
  const lost = heldEvent<[]>();
  const taken = heldEvent<[]>();
  const open = (key: SessionKey): SessionChannel => {
    const channel = new SessionChannel(
      {
        write: (data) => sent.push(`write ${name(key)} ${data}`),
        resize: (cols, rows) => sent.push(`resize ${name(key)} ${cols}x${rows}`),
        kill: () => {},
      },
      { titles: true },
    );
    channels.set(keyOf(key), channel);
    return channel;
  };
  const sessions: HostedSession[] = listed.map((session) => ({
    pid: process.pid,
    cols: 80,
    rows: 24,
    ring: Buffer.alloc(0),
    trimmed: false,
    modes: [],
    title: '',
    closing: false,
    ...session,
  }));
  for (const session of sessions) {
    open(session).started({ pid: session.pid, fresh: false, cwdFallback: false });
  }
  const client: PtyHostClient = {
    mode: { type: 'process', pid: 4242 },
    hostScrollbackBytes: 512 * 1024,
    sessions,
    spawn(request) {
      sent.push(`spawn ${name(request)}`);
      requests.push(request);
      return open(request);
    },
    transport: (key) => channels.get(keyOf(key)),
    ring: () => undefined,
    close: (key) => void sent.push(`close ${name(key)}`),
    forget: (key) => void sent.push(`forget ${name(key)}`),
    rename(key, newId) {
      sent.push(`rename ${name(key)} ${newId}`);
      return new Promise((done) => {
        renames.set(name(key), (result) => {
          if (result.ok) channels.set(keyOf({ ...key, id: newId }), channels.get(keyOf(key))!);
          done(result);
        });
      });
    },
    onSessionExit: (cb) => exits.on(cb),
    onClose: (cb) => lost.on(cb),
    onSuperseded: (cb) => taken.on(cb),
    detach: () => void sent.push('detach'),
  };
  return {
    client,
    sent,
    requests,
    started: (key: SessionKey, pid = process.pid) =>
      channels.get(keyOf(key))!.started({ pid, fresh: true, cwdFallback: false }),
    failed: (key: SessionKey, error: string) => channels.get(keyOf(key))!.failed.emit(error),
    output: (key: SessionKey, data: string) =>
      channels.get(keyOf(key))!.deliver({ type: 'data', data }),
    title: (key: SessionKey, title: string) =>
      channels.get(keyOf(key))!.deliver({ type: 'title', title }),
    exit(key: SessionKey, exit: SessionExit = { exitCode: 0, signal: null }) {
      const info = sessions.find((session) => session.gen === key.gen);
      if (info) info.exit = exit;
      channels.get(keyOf(key))?.deliver({ type: 'exit', exit });
      exits.emit({ id: key.id, gen: key.gen }, exit);
    },
    renamed: (key: SessionKey, result: RenameResult) => renames.get(name(key))!(result),
    lose: () => lost.emit(),
    supersede: () => taken.emit(),
  };
}

const scratchDirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pmx-reg-'));
  scratchDirs.push(dir);
  return dir;
};
const shells: PtyTransport[] = [];
const servers: FastifyInstance[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const app of servers.splice(0)) {
    app.closeSockets();
    await app.close();
  }
  for (const shell of shells.splice(0)) shell.kill('SIGKILL');
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Stores {
  tabs?: TabsStore;
  groups?: GroupsStore;
  restore?: RestoreStore;
  hints?: HintStore;
  config?: Partial<AppConfig>;
}
const over = (host: PtyHostClient | null, stores: Stores = {}): SessionRegistry =>
  createSessionRegistry(
    { ...cfg, shell: '/bin/sh', ...stores.config },
    stores.tabs ?? memoryTabsStore(),
    stores.groups ?? memoryGroupsStore(),
    host,
    stores.restore ?? memoryRestoreStore(),
    stores.hints ?? createHintStore(scratch()),
  );

/** The files of a server in `dir`, opened again by each one that runs there. */
const filesIn = (dir: string) => ({
  tabs: createTabsStore(dir),
  groups: createGroupsStore(dir),
  restore: createRestoreStore(join(dir, 'sessions')),
});
const tabsIn = (dir: string): unknown => JSON.parse(readFileSync(join(dir, 'tabs.json'), 'utf8'));

/** Lets every promise and held event settle, on a fake clock too. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn++) await new Promise((done) => setImmediate(done));
};
const realTimeout = globalThis.setTimeout;
/** Waits for something another process or a socket does, whatever the test's clock is. */
const until = async (done: () => boolean): Promise<void> => {
  const limit = performance.now() + 5000;
  while (!done() && performance.now() < limit) await new Promise((next) => realTimeout(next, 5));
  expect(done()).toBe(true);
};
const fakeClock = (): void => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
};
const snap = (command: string, gen?: string): SessionSnapshot => ({
  at: Date.now(),
  cwd: '/tmp',
  command,
  ...(gen ? { gen } : {}),
});
const terminal = (id: string, gen: string, more: Partial<PersistedTab> = {}): PersistedTab => ({
  id,
  kind: 'terminal',
  gen,
  ...more,
});
const genOf = (host: ReturnType<typeof fakeHost>, at = 0): SessionKey => {
  const { id, gen } = host.requests[at]!;
  return { id, gen };
};
/** Opens a terminal whose shell the host starts at once. */
const openStarted = async (
  registry: SessionRegistry,
  host: ReturnType<typeof fakeHost>,
  id: string,
): Promise<{ key: SessionKey; pty: PtySession }> => {
  const opening = registry.open(id);
  const key = genOf(host, host.requests.length - 1);
  host.started(key);
  const opened = await opening;
  if ('error' in opened) throw new Error(opened.error);
  return { key, pty: opened.pty };
};
/** A shell on a real tty, for what is read from /proc. */
const realShell = async (): Promise<{ pid: number; tty: string }> => {
  const shell = spawnTransport('/bin/sh', [], {
    cols: 80,
    rows: 24,
    cwd: '/tmp',
    env: { PATH: process.env['PATH'] },
  });
  shells.push(shell);
  await until(() => ttyOf(shell.pid) !== null);
  return { pid: shell.pid, tty: ttyOf(shell.pid)! };
};
const hintFile = (hints: HintStore, tty: string): string =>
  join(hints.dir(), `${tty.replace('/', '-')}.restore`);

describe('tab registry — reconcile with a PTY host', () => {
  it('reattaches a session with the gen of its record, ring included, and spawns nothing', async () => {
    const tabs = memoryTabsStore([terminal('0', GEN_A, { name: 'work' })]);
    const host = fakeHost([
      { id: '0', gen: GEN_A, ring: Buffer.from('before\r\n'), title: 'vim', cols: 100, rows: 30 },
    ]);
    const registry = over(host.client, { tabs });
    expect(registry.ready()).toBe(true);
    const opened = await registry.open('0');
    if ('error' in opened) throw new Error(opened.error);
    expect(opened.pty.snapshot().toString()).toContain('before');
    expect([opened.pty.cols, opened.pty.rows]).toEqual([100, 30]);
    expect(registry.tabs()).toEqual([
      { id: '0', kind: 'terminal', name: 'work', title: 'vim', nonce: GEN_A },
    ]);
    expect(host.sent).toEqual([]);
  });

  it('recovers a shell no saved tab knows, persists it, and does not end it', () => {
    const tabs = memoryTabsStore();
    const host = fakeHost([{ id: '4', gen: GEN_A }]);
    const registry = over(host.client, { tabs, config: { restoreSessions: false } });
    expect(registry.ids()).toEqual(['4']);
    expect(tabs.snapshot()).toEqual([terminal('4', GEN_A)]);
    expect(host.sent).toEqual([]);
  });

  it.each([
    ['0 first', ['0', '1']],
    ['1 first', ['1', '0']],
  ])('recovery reserves the ids of live shells (%s)', async (_order, ids) => {
    const gens: Record<string, string> = { '0': GEN_A, '1': GEN_B };
    const tabs = memoryTabsStore([{ id: '0', kind: 'editor', url: '/a.ts' }]);
    const host = fakeHost(
      ids.map((id) => ({ id, gen: gens[id]!, pid: 100 + Number(id), ring: Buffer.from(id) })),
    );
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const registry = over(null, { tabs });
    const adopting = registry.adopt(host.client);
    expect(host.sent).toEqual([`rename 0/${GEN_A} 2`]);
    await settle();
    // Nothing is published or saved before the host agreed.
    expect(registry.ready()).toBe(false);
    expect(tabs.snapshot()).toEqual([{ id: '0', kind: 'editor', url: '/a.ts' }]);
    host.renamed({ id: '0', gen: GEN_A }, { ok: true });
    expect(await adopting).toBe(true);
    expect(registry.kindOf('0')).toBe('editor');
    expect([registry.get('1').pid, registry.get('1').ringBytes().toString()]).toEqual([101, '1']);
    expect([registry.get('2').pid, registry.get('2').ringBytes().toString()]).toEqual([100, '0']);
    expect(host.sent).toHaveLength(1);
    expect(info).toHaveBeenCalledWith('palmux: pty-host recovered session 0 as tab 2');
  });

  it('keeps pending destinations and closing ids reserved while it renames', async () => {
    const tabs = memoryTabsStore([
      { id: '0', kind: 'editor' },
      { id: '1', kind: 'editor' },
      { ...terminal('3', 'dddddddd'), closing: true },
    ]);
    const host = fakeHost([
      { id: '0', gen: GEN_A },
      { id: '1', gen: GEN_B },
      { id: '2', gen: GEN_C, closing: true },
    ]);
    const registry = over(null, { tabs });
    const adopting = registry.adopt(host.client);
    host.renamed({ id: '0', gen: GEN_A }, { ok: true });
    await settle();
    host.renamed({ id: '1', gen: GEN_B }, { ok: true });
    expect(await adopting).toBe(true);
    expect(host.sent).toEqual([`rename 0/${GEN_A} 4`, `rename 1/${GEN_B} 5`]);
    expect(registry.ids()).toEqual(['0', '1', '4', '5']);
    // Only the shell that is still closing keeps its id now: the host has none at 3.
    expect(registry.createTab({ kind: 'dashboard' })).toBe('3');
    expect(registry.createTab({ kind: 'dashboard' })).toBe('6');
  });

  it('publishes nothing after a refused rename and takes the next inventory as it is', async () => {
    const saved: PersistedTab[] = [{ id: '0', kind: 'editor' }];
    const tabs = memoryTabsStore(saved);
    const registry = over(null, { tabs });
    const refused = fakeHost([{ id: '0', gen: GEN_A }]);
    const adopting = registry.adopt(refused.client);
    refused.renamed({ id: '0', gen: GEN_A }, { ok: false, error: 'id in use' });
    expect(await adopting).toBe(false);
    expect(registry.ready()).toBe(false);
    expect(tabs.snapshot()).toBe(saved);
    // The reply was lost, the rename was not: the host lists the new id now.
    const again = fakeHost([{ id: '1', gen: GEN_A }]);
    expect(await registry.adopt(again.client)).toBe(true);
    expect(registry.ids()).toEqual(['0', '1']);
    expect(again.sent).toEqual([]);
  });

  it('takes no inventory over whose connection was lost as its last rename was agreed', async () => {
    const saved: PersistedTab[] = [{ id: '0', kind: 'editor' }];
    const tabs = memoryTabsStore(saved);
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    const registry = over(null, { tabs });
    const adopting = registry.adopt(host.client);
    host.renamed({ id: '0', gen: GEN_A }, { ok: true });
    registry.suspend();
    expect(await adopting).toBe(false);
    expect([registry.ready(), tabs.snapshot()]).toEqual([false, saved]);
  });

  it('a terminal the server created has the same shell after a restart', async () => {
    const tabs = memoryTabsStore();
    const host = fakeHost();
    const registry = over(host.client, { tabs });
    const id = registry.createTab({ kind: 'terminal' })!;
    const saved = tabs.snapshot();
    const { key } = await openStarted(registry, host, id);
    // The server died before anything after the creation was saved.
    const again = fakeHost([key]);
    const next = over(again.client, { tabs: memoryTabsStore(saved) });
    expect(next.ids()).toEqual([id]);
    expect(next.get(id).pid).toBe(process.pid);
    expect(again.sent).toEqual([]);
  });

  it('does not recover a session that is closing', () => {
    const tabs = memoryTabsStore([terminal('1', GEN_B, { name: 'closed' })]);
    const host = fakeHost([
      { id: '0', gen: GEN_A, closing: true },
      { id: '1', gen: GEN_B, closing: true },
    ]);
    const registry = over(host.client, { tabs });
    expect(registry.ids()).toEqual([]);
    expect(host.sent).toEqual([]);
    host.exit({ id: '0', gen: GEN_A });
    host.exit({ id: '1', gen: GEN_B });
    return settle().then(() => {
      expect(host.sent).toEqual([`forget 0/${GEN_A}`, `forget 1/${GEN_B}`]);
      expect(tabs.snapshot()).toEqual([]);
    });
  });

  it('an exit the host kept closes that tab once, however often it is listed', async () => {
    const tabs = memoryTabsStore([
      terminal('0', GEN_A, { name: 'gone' }),
      terminal('1', GEN_B, { name: 'here' }),
    ]);
    const restore = memoryRestoreStore({ '0': snap('vim', GEN_A) });
    const exited = { id: '0', gen: GEN_A, exit: { exitCode: 0, signal: null } };
    const first = fakeHost([exited, { id: '1', gen: GEN_B }]);
    expect(over(first.client, { tabs, restore }).ids()).toEqual(['1']);
    expect(first.sent).toEqual([`forget 0/${GEN_A}`]);
    expect(restore.ids()).toEqual([]);
    // That server died before its forget arrived, and the id has a new tab since.
    tabs.save([...tabs.snapshot(), terminal('0', GEN_C, { name: 'new' })]);
    const second = fakeHost([exited, { id: '1', gen: GEN_B }]);
    const registry = over(second.client, { tabs, restore });
    await settle();
    expect(registry.ids()).toEqual(['1', '0']);
    expect(second.sent).toEqual([`forget 0/${GEN_A}`]);
  });

  it('handles once an exit that arrives during the pass and shows in both places', async () => {
    const tabs = memoryTabsStore([{ id: '0', kind: 'editor' }]);
    const host = fakeHost([
      { id: '0', gen: GEN_A },
      { id: '1', gen: GEN_B },
    ]);
    const registry = over(null, { tabs });
    const adopting = registry.adopt(host.client);
    host.exit({ id: '1', gen: GEN_B });
    host.renamed({ id: '0', gen: GEN_A }, { ok: true });
    expect(await adopting).toBe(true);
    await settle();
    expect(registry.ids()).toEqual(['0', '2']);
    expect(host.sent.filter((line) => line.startsWith('forget'))).toEqual([`forget 1/${GEN_B}`]);
  });

  it('keeps the tty hint of a reattached shell and clears it for a fresh one', async () => {
    const [kept, fresh] = [await realShell(), await realShell()];
    const hints = createHintStore(scratch());
    for (const { tty } of [kept, fresh]) writeFileSync(hintFile(hints, tty), 'tmux a');
    const host = fakeHost([{ id: '0', gen: GEN_A, pid: kept.pid }]);
    const registry = over(host.client, { hints, tabs: memoryTabsStore([terminal('0', GEN_A)]) });
    expect(hints.read(kept.tty)).not.toBeNull();
    // The boot sweep took the other one: no terminal was on that tty.
    writeFileSync(hintFile(hints, fresh.tty), 'tmux a');
    const opening = registry.open('1');
    host.started(genOf(host), fresh.pid);
    await opening;
    expect(hints.read(fresh.tty)).toBeNull();
    expect(hints.read(kept.tty)).not.toBeNull();
  });
});

describe('tab registry — spawn over a PTY host', () => {
  it('gives the shell the saved cwd, screen and command, and the mirror the same screen', async () => {
    const ring = Buffer.from('old screen\r\n').toString('base64');
    const restore = memoryRestoreStore({ '0': { ...snap('htop', GEN_A), ring } });
    const host = fakeHost();
    const registry = over(host.client, { restore, tabs: memoryTabsStore([terminal('0', GEN_A)]) });
    const { pty } = await openStarted(registry, host, '0');
    const request = host.requests[0]!;
    expect(request).toMatchObject({
      id: '0',
      gen: GEN_A,
      shell: '/bin/sh',
      cwd: '/tmp',
      restoreCommand: 'htop',
    });
    expect(request.restoreRing!.toString()).toContain('old screen');
    expect(pty.ringBytes()).toEqual(request.restoreRing);
    // The host types the command: the mirror writes nothing.
    expect(host.sent).toEqual([`spawn 0/${GEN_A}`]);
  });

  it('answers an attach only once the shell runs, and a second one as well', async () => {
    const host = fakeHost();
    const registry = over(host.client);
    const answered: string[] = [];
    const first = registry.open('0').then(() => answered.push('first'));
    const second = registry.open('0').then(() => answered.push('second'));
    await settle();
    expect(answered).toEqual([]);
    expect(host.requests).toHaveLength(1);
    host.started(genOf(host));
    await Promise.all([first, second]);
    expect(answered).toEqual(['first', 'second']);
  });

  it('a spawn that fails keeps the tab and its snapshot, and the next attach tries again', async () => {
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
    const tabs = memoryTabsStore([terminal('0', GEN_A)]);
    const host = fakeHost();
    const registry = over(host.client, { restore, tabs });
    const opening = registry.open('0');
    registry.snapshotForRestore(); // a tick before the answer captures nothing
    host.failed(genOf(host), 'no such shell');
    expect(await opening).toEqual({ error: 'no such shell' });
    expect(registry.tabs()).toEqual([{ id: '0', kind: 'terminal', nonce: GEN_A }]);
    expect(tabs.snapshot()).toEqual([terminal('0', GEN_A)]);
    expect(restore.load('0')).toMatchObject({ command: 'htop' });
    await openStarted(registry, host, '0');
    expect(host.requests[1]).toMatchObject({ id: '0', gen: GEN_A, restoreCommand: 'htop' });
  });

  it('keeps the command a terminal was made with until a shell of it runs', async () => {
    fakeClock();
    const restore = memoryRestoreStore();
    const host = fakeHost();
    const registry = over(host.client, { restore });
    const { key: old } = await openStarted(registry, host, '0');
    registry.kill('0');
    const opening = registry.open('0', { command: 'tmux attach' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await opening).toEqual({ error: 'the previous shell is still closing' });
    host.exit(old);
    await settle();
    void registry.open('0');
    const key = genOf(host, 1);
    expect(host.requests[1]?.restoreCommand).toBe('tmux attach');
    // The connection is lost before the answer, and the next host never heard of it.
    registry.suspend();
    const next = fakeHost();
    registry.adopt(next.client);
    void registry.open('0');
    expect([genOf(next), next.requests[0]?.restoreCommand]).toEqual([key, 'tmux attach']);
    // This time the shell had started.
    registry.suspend();
    registry.adopt(fakeHost([key]).client);
    restore.save('0', snap('htop', key.gen));
    registry.suspend();
    const last = fakeHost();
    registry.adopt(last.client);
    void registry.open('0');
    expect([genOf(last), last.requests[0]?.restoreCommand]).toEqual([key, 'htop']);
  });

  it('keeps that command for the next server as well, until a shell has run', async () => {
    const dir = scratch();
    /** A server of its own in `dir`, asked for the shell of terminal 0. */
    const serverIn = (command?: string) => {
      const stores = filesIn(dir);
      const host = fakeHost();
      const registry = over(host.client, stores);
      const opening = registry.open('0', command ? { command } : undefined);
      return { stores, host, registry, opening, typed: host.requests[0]!.restoreCommand };
    };
    const first = serverIn('tmux attach');
    const key = genOf(first.host);
    first.host.failed(key, 'no such shell');
    await first.opening;
    first.registry.updateTab('0', { name: 'work' });
    first.stores.tabs.flush();

    const second = serverIn();
    expect([genOf(second.host), second.typed]).toEqual([key, 'tmux attach']);
    second.host.started(key);
    await second.opening;
    second.stores.tabs.flush();
    expect(tabsIn(dir)).toEqual([terminal('0', key.gen, { name: 'work' })]);

    const third = serverIn();
    expect([genOf(third.host), third.typed]).toEqual([key, undefined]);
  });

  it('types what the last shell of a terminal ran, where the tab was not saved since', () => {
    const tabs = memoryTabsStore([terminal('0', GEN_A, { command: 'tmux attach' })]);
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
    const host = fakeHost();
    void over(host.client, { tabs, restore }).open('0');
    expect(host.requests[0]?.restoreCommand).toBe('htop');
  });

  it('keeps the snapshot of a shell that started less than 5 s ago, then replaces it', async () => {
    fakeClock();
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
    const host = fakeHost();
    const registry = over(host.client, { restore, tabs: memoryTabsStore([terminal('0', GEN_A)]) });
    await openStarted(registry, host, '0');
    // A fresh shell with nothing saved is captured at once.
    const { key } = await openStarted(registry, host, '1');
    vi.advanceTimersByTime(4900);
    registry.snapshotForRestore();
    expect(restore.load('0')).toMatchObject({ cwd: '/tmp', command: 'htop' });
    expect(restore.load('1')).toMatchObject({ gen: key.gen, cwd: process.cwd() });
    vi.advanceTimersByTime(200);
    registry.snapshotForRestore();
    expect(restore.load('0')).toMatchObject({ gen: GEN_A, cwd: process.cwd() });
    expect(restore.load('0')).not.toHaveProperty('command');
  });

  it('a capture whose process is gone leaves the saved snapshot', () => {
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
    const host = fakeHost([{ id: '0', gen: GEN_A, pid: 2 ** 22 + 1 }]);
    const registry = over(host.client, { restore, tabs: memoryTabsStore([terminal('0', GEN_A)]) });
    registry.snapshotForRestore();
    expect(restore.load('0')).toMatchObject({ command: 'htop' });
  });

  it('never uses a snapshot of another gen, and deletes it', async () => {
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_B) });
    const tabs = memoryTabsStore([terminal('0', GEN_A, { name: 'x' })]);
    const host = fakeHost();
    const registry = over(host.client, { restore, tabs });
    await openStarted(registry, host, '0');
    expect(host.requests[0]).not.toHaveProperty('restoreCommand');
    expect(restore.ids()).toEqual([]);
  });

  it.each([
    ['of 1.4 as it was', { tagged: false, record: false }],
    ['whose upgrade stopped after the snapshot', { tagged: true, record: false }],
    ['whose upgrade stopped after the tab', { tagged: true, record: true }],
  ])('uses once the snapshot %s', async (_name, { tagged, record }) => {
    const restore = memoryRestoreStore({ '0': snap('htop', tagged ? GEN_A : undefined) });
    const tabs = memoryTabsStore([
      record ? terminal('0', GEN_A) : { id: '0', kind: 'terminal' as const },
    ]);
    const host = fakeHost();
    const registry = over(host.client, { restore, tabs });
    const { key } = await openStarted(registry, host, '0');
    expect(host.requests[0]).toMatchObject({ restoreCommand: 'htop' });
    if (tagged) expect(key.gen).toBe(GEN_A);
    expect(tabs.snapshot()).toEqual([terminal('0', key.gen)]);
    expect(restore.load('0')).toMatchObject({ gen: key.gen });
    host.exit(key);
    await settle();
    await openStarted(registry, host, '0');
    expect(host.requests[1]).not.toHaveProperty('restoreCommand');
  });

  it('leaves a snapshot of 1.4 as it is until an inventory is taken over', async () => {
    const restore = memoryRestoreStore({ '0': snap('htop') });
    const registry = over(null, {
      restore,
      tabs: memoryTabsStore([
        { id: '0', kind: 'terminal' },
        { id: '1', kind: 'editor' },
      ]),
    });
    const refused = fakeHost([{ id: '1', gen: GEN_A }]);
    const adopting = registry.adopt(refused.client);
    refused.renamed({ id: '1', gen: GEN_A }, { ok: false, error: 'timeout' });
    expect(await adopting).toBe(false);
    expect(restore.load('0')).not.toHaveProperty('gen');
    const host = fakeHost();
    registry.adopt(host.client);
    const { key } = await openStarted(registry, host, '0');
    expect(host.requests[0]).toMatchObject({ restoreCommand: 'htop' });
    expect(restore.load('0')).toMatchObject({ gen: key.gen });
  });

  it('goes on with the upgrade from 1.4 on a later tick when a snapshot could not be written', () => {
    fakeClock();
    const files = memoryRestoreStore({ '0': snap('htop') });
    let full = true;
    const restore: RestoreStore = {
      ...files,
      save: (id, snapshot) => !full && files.save(id, snapshot),
    };
    const tabs = memoryTabsStore([{ id: '0', kind: 'terminal' }]);
    const registry = over(fakeHost().client, { restore, tabs });
    registry.snapshotForRestore();
    // The upgrade is not done, and the files say so.
    expect(tabs.snapshot()).toEqual([{ id: '0', kind: 'terminal' }]);
    expect(files.load('0')).toEqual(snap('htop'));
    full = false;
    registry.snapshotForRestore();
    const gen = registry.tabs()[0]!.nonce!;
    expect(files.load('0')).toEqual(snap('htop', gen));
    expect(tabs.snapshot()).toEqual([terminal('0', gen)]);
  });

  it('keeps what a terminal of 1.4 was doing over a restart while its snapshot cannot be written', async () => {
    fakeClock();
    const dir = scratch();
    const old = { ...snap('echo hi'), ring: Buffer.from('old screen\r\n').toString('base64') };
    // A directory where the snapshot's temporary file goes refuses the write for every user.
    const obstacle = join(dir, 'sessions', '0.json.tmp');
    mkdirSync(obstacle, { recursive: true });
    writeFileSync(join(dir, 'sessions', '0.json'), JSON.stringify(old));
    writeFileSync(join(dir, 'tabs.json'), JSON.stringify([{ id: '0', kind: 'terminal' }]));
    const stores = filesIn(dir);
    const first = over(localPtyHost(), stores);
    registries.push(first);
    // Nothing on disk could say that its command was typed already.
    expect(await first.open('0')).toEqual({ error: 'the tab could not be saved' });
    vi.advanceTimersByTime(2000);
    first.beginShutdown();
    first.snapshotForRestore(true);
    expect([stores.groups.flush(), stores.tabs.flush()]).toEqual([true, true]);
    expect(tabsIn(dir)).toEqual([{ id: '0', kind: 'terminal' }]);
    expect(stores.restore.load('0')).toEqual(old);

    const host = fakeHost();
    const second = over(host.client, filesIn(dir));
    expect(second.ids()).toEqual(['0']);
    rmdirSync(obstacle);
    const { key } = await openStarted(second, host, '0');
    expect(host.requests[0]).toMatchObject({ cwd: '/tmp', restoreCommand: 'echo hi' });
    expect(host.requests[0]!.restoreRing!.toString()).toContain('old screen');
    expect(stores.restore.load('0')).toEqual({ ...old, gen: key.gen });
    expect(tabsIn(dir)).toEqual([terminal('0', key.gen)]);
  });

  it.each([
    ['that had no snapshot', undefined, undefined],
    ['whose snapshot went with the command it was opened for', snap('htop', GEN_A), 'tmux attach'],
  ])(
    'a server that dies right after it started the shell of a terminal of 1.4 %s finds it again',
    async (_name, snapshot, command) => {
      fakeClock();
      const dir = scratch();
      const saved = { id: '0', kind: 'terminal', name: 'old' };
      writeFileSync(join(dir, 'tabs.json'), JSON.stringify([saved]));
      if (snapshot) filesIn(dir).restore.save('0', snapshot);
      const host = fakeHost();
      const opening = over(host.client, filesIn(dir)).open('0', command ? { command } : undefined);
      const key = genOf(host);
      // The host has the request, so from here on the shell may run.
      expect(tabsIn(dir)).toEqual([{ ...saved, gen: key.gen }]);
      host.started(key);
      await opening;
      const again = fakeHost([key]);
      const next = over(again.client, filesIn(dir));
      expect(again.sent).toEqual([]);
      expect(next.tabs()).toEqual([{ ...saved, nonce: key.gen }]);
      expect(await next.open('0')).toHaveProperty('pty');
      expect(again.requests).toEqual([]);
    },
  );

  it.each([
    ['snapshot', 'in a host'],
    ['tab', 'in a host'],
    ['snapshot', 'without one'],
    ['tab', 'without one'],
  ])(
    'starts no shell for a terminal of 1.4 while its %s cannot be written, %s',
    async (blocked, where) => {
      fakeClock();
      const dir = scratch();
      const saved = { id: '0', kind: 'terminal' };
      writeFileSync(join(dir, 'tabs.json'), JSON.stringify([saved]));
      const { tabs, groups, restore } = filesIn(dir);
      restore.save('0', snap('htop'));
      let full = true;
      const works = (what: string): boolean => !full || what !== blocked;
      const host = fakeHost();
      const client: PtyHostClient =
        where === 'in a host' ? host.client : { ...host.client, mode: { type: 'in-process' } };
      const registry = over(client, {
        groups,
        tabs: { ...tabs, flush: () => works('tab') && tabs.flush() },
        restore: { ...restore, save: (id, s) => works('snapshot') && restore.save(id, s) },
      });
      expect(await registry.open('0')).toEqual({ error: 'the tab could not be saved' });
      expect(host.requests).toEqual([]);
      expect(tabsIn(dir)).toEqual([saved]);
      expect(registry.tabs()).toEqual([{ ...saved, nonce: expect.any(String) }]);
      expect(restore.load('0')).toMatchObject({ command: 'htop' });
      full = false;
      const { key } = await openStarted(registry, host, '0'); // Reconnect
      expect(host.requests[0]).toMatchObject({ restoreCommand: 'htop' });
      expect(restore.load('0')).toMatchObject({ gen: key.gen });
      expect(tabsIn(dir)).toEqual([{ ...saved, gen: key.gen }]);
    },
  );

  it.each([
    ['of 1.4 as it was', undefined],
    ['whose upgrade stopped after the snapshot', GEN_A],
  ])('waits for the snapshot %s while it cannot be read, and then uses it', async (_name, gen) => {
    const dir = scratch();
    const saved = { id: '0', kind: 'terminal' };
    writeFileSync(join(dir, 'tabs.json'), JSON.stringify([saved]));
    const { tabs, groups, restore } = filesIn(dir);
    const old = snap('htop', gen);
    restore.save('0', old);
    let broken = true;
    const load = (id: string) => {
      if (broken) throw new Error('EIO: i/o error, read');
      return restore.load(id);
    };
    const host = fakeHost();
    const registry = over(host.client, { tabs, groups, restore: { ...restore, load } });
    registry.snapshotForRestore();
    expect(registry.tabs()).toEqual([{ ...saved, nonce: expect.any(String) }]);
    expect(await registry.open('0')).toEqual({ error: 'the tab could not be saved' });
    expect(host.requests).toEqual([]);
    expect(tabsIn(dir)).toEqual([saved]);
    expect(restore.load('0')).toEqual(old);

    broken = false;
    const { key } = await openStarted(registry, host, '0'); // Reconnect
    if (gen) expect(key.gen).toBe(gen);
    expect(host.requests[0]).toMatchObject({ restoreCommand: 'htop' });
    expect(restore.load('0')).toMatchObject({ command: 'htop', gen: key.gen });
    expect(tabsIn(dir)).toEqual([{ ...saved, gen: key.gen }]);
  });

  it('goes on with a stopped upgrade whose snapshot could only be read after the tabs', async () => {
    const dir = scratch();
    writeFileSync(join(dir, 'tabs.json'), JSON.stringify([{ id: '0', kind: 'terminal' }]));
    const stores = filesIn(dir);
    const file = join(dir, 'sessions', '0.json');
    mkdirSync(file, { recursive: true });
    const registry = over(null, stores);
    await registry.load();
    rmdirSync(file);
    stores.restore.save('0', snap('htop', GEN_A));
    const host = fakeHost();
    registry.adopt(host.client);
    await openStarted(registry, host, '0'); // Reconnect
    expect(host.requests).toMatchObject([{ gen: GEN_A, restoreCommand: 'htop' }]);
    expect(tabsIn(dir)).toMatchObject([{ gen: GEN_A }]);
  });

  it('an untagged snapshot left while restore was off is not used for a later terminal', async () => {
    const restore = memoryRestoreStore({ '0': snap('htop') });
    const tabs = memoryTabsStore([{ id: '0', kind: 'terminal', name: 'old' }]);
    const off = fakeHost();
    const registry = over(off.client, { restore, tabs, config: { restoreSessions: false } });
    const { key } = await openStarted(registry, off, '0');
    off.exit(key);
    await settle();
    const reused = await openStarted(registry, off, '0');
    expect(off.requests[1]).not.toHaveProperty('restoreCommand');
    const on = fakeHost();
    tabs.save([terminal('0', reused.key.gen, { name: 'new' })]);
    await openStarted(over(on.client, { restore, tabs }), on, '0');
    expect(on.requests[0]).not.toHaveProperty('restoreCommand');
    expect(restore.ids()).toEqual([]);
  });

  it('a terminal opened just before a clean shutdown comes back without a host', () => {
    fakeClock();
    const tabs = memoryTabsStore();
    const restore = memoryRestoreStore();
    const first = over(localPtyHost(), { tabs, restore });
    registries.push(first);
    first.get('0');
    vi.advanceTimersByTime(2000);
    first.beginShutdown();
    expect(first.snapshotForRestore(true)).toBe(1);
    const second = over(localPtyHost(), { tabs, restore });
    const { gen } = tabs.snapshot()[0]!;
    expect(second.tabs()).toEqual([{ id: '0', kind: 'terminal', nonce: gen }]);
    expect(restore.load('0')).toMatchObject({ gen });
  });

  it('a missing shell without a host fails the attach and keeps the tab and its snapshot', async () => {
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
    const tabs = memoryTabsStore([terminal('0', GEN_A)]);
    const registry = over(localPtyHost(), { restore, tabs, config: { shell: '/no/such/shell' } });
    expect(await registry.open('0')).toEqual({ error: 'no such shell: /no/such/shell' });
    expect(registry.ids()).toEqual(['0']);
    expect(restore.ids()).toEqual(['0']);
  });
});

describe('tab registry — a snapshot that cannot be read', () => {
  /** A store whose files are all there and cannot be read until `mend`. */
  const brokenStore = (seed: Record<string, SessionSnapshot>) => {
    const restore = memoryRestoreStore(seed);
    let broken = true;
    const load = vi.fn((id: string) => {
      if (broken && restore.ids().includes(id)) throw new Error('EIO: i/o error, read');
      return restore.load(id);
    });
    return { restore, store: { ...restore, load }, mend: () => (broken = false) };
  };
  const refused = { error: 'its saved state cannot be read' };

  it('fails the attach, keeps the file, and starts the shell once it can be read', async () => {
    fakeClock();
    const saved = snap('htop', GEN_A);
    const { restore, store, mend } = brokenStore({ '0': saved });
    const tabs = memoryTabsStore([terminal('0', GEN_A)]);
    const host = fakeHost();
    const registry = over(host.client, { restore: store, tabs });
    expect(await registry.open('0')).toEqual(refused);
    vi.advanceTimersByTime(10_000);
    registry.snapshotForRestore();
    expect(host.sent).toEqual([]);
    expect(restore.load('0')).toEqual(saved);
    expect(tabs.snapshot()).toEqual([terminal('0', GEN_A)]);
    mend();
    await openStarted(registry, host, '0');
    expect(host.requests).toMatchObject([{ gen: GEN_A, cwd: '/tmp', restoreCommand: 'htop' }]);
  });

  it.each([
    ['a terminal', terminal('0', GEN_A), snap('htop', GEN_A), refused],
    [
      'a terminal of 1.4',
      { id: '0', kind: 'terminal' } as const,
      snap('htop'),
      { error: 'the tab could not be saved' },
    ],
  ])('fails the attach of %s without a host as well', async (_name, saved, kept, why) => {
    fakeClock();
    const { restore, store, mend } = brokenStore({ '0': kept });
    const registry = over(localPtyHost(), { restore: store, tabs: memoryTabsStore([saved]) });
    registries.push(registry);
    expect(await registry.open('0')).toEqual(why);
    vi.advanceTimersByTime(10_000);
    registry.snapshotForRestore();
    expect(restore.load('0')).toEqual(kept);
    mend();
    expect(await registry.open('0')).toHaveProperty('pty');
    expect(restore.load('0')).toMatchObject({ command: 'htop' });
  });

  it('is not replaced by a capture of the shell that has run since before it broke', () => {
    const { restore, store, mend } = brokenStore({ '0': snap('htop', GEN_A) });
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    const tabs = memoryTabsStore([terminal('0', GEN_A)]);
    const registry = over(host.client, { restore: store, tabs });
    registry.snapshotForRestore(true);
    expect(restore.load('0')).toMatchObject({ command: 'htop' });
    mend();
    registry.snapshotForRestore(true);
    expect(restore.load('0')).toMatchObject({ gen: GEN_A, cwd: process.cwd() });
  });

  it('left by a terminal that is gone does not stop a new one on its id', async () => {
    const { restore, store } = brokenStore({ '0': snap('htop', GEN_A) });
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    const registry = over(host.client, {
      restore: store,
      tabs: memoryTabsStore([terminal('0', GEN_A)]),
    });
    host.exit({ id: '0', gen: GEN_A });
    await settle();
    expect(restore.ids()).toEqual(['0']);
    const { key } = await openStarted(registry, host, '0');
    expect(host.requests[0]).not.toHaveProperty('restoreCommand');
    registry.snapshotForRestore();
    expect(restore.load('0')).toMatchObject({ gen: key.gen });
  });
});

describe('tab registry — which terminal a tab is', () => {
  it('names each terminal, and no other kind, by the gen that outlives a restart', () => {
    const saved = [terminal('0', GEN_A, { name: 'work' }), { id: '1', kind: 'dashboard' as const }];
    const registry = over(fakeHost([{ id: '0', gen: GEN_A }]).client, {
      tabs: memoryTabsStore(saved),
    });
    expect(registry.tabs()).toEqual([
      { id: '0', kind: 'terminal', name: 'work', nonce: GEN_A },
      { id: '1', kind: 'dashboard' },
    ]);
  });

  it('gives the terminal that takes a closed one its id another name', async () => {
    const host = fakeHost();
    const registry = over(host.client);
    const { key } = await openStarted(registry, host, '0');
    expect(registry.tabs()).toMatchObject([{ id: '0', nonce: key.gen }]);
    host.exit(key);
    await settle();
    const { key: next } = await openStarted(registry, host, '0');
    expect(registry.tabs()).toMatchObject([{ id: '0', nonce: next.gen }]);
    expect(next.gen).not.toBe(key.gen);
  });

  it('announces the gen a terminal of 1.4 turns out to have', async () => {
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
    let broken = true;
    const load = (id: string) => {
      if (broken) throw new Error('EIO: i/o error, read');
      return restore.load(id);
    };
    const registry = over(fakeHost().client, {
      restore: { ...restore, load },
      tabs: memoryTabsStore([{ id: '0', kind: 'terminal' }]),
    });
    const listed: unknown[] = [];
    registry.onListChanged(() => listed.push(registry.tabs()[0]?.nonce));
    expect(registry.tabs()[0]?.nonce).not.toBe(GEN_A);
    broken = false;
    registry.snapshotForRestore();
    expect(listed).toEqual([GEN_A]);
  });

  it('tells the shell its tab and its gen', async () => {
    const host = fakeHost();
    const { key } = await openStarted(over(host.client), host, '3');
    // Only these two: a failure must not print the environment.
    const { PALMUX_TAB_ID, PALMUX_TAB_GEN } = host.requests[0]!.env;
    expect([PALMUX_TAB_ID, PALMUX_TAB_GEN]).toEqual(['3', key.gen]);
  });

  it('finds a terminal only while its shell runs, and starts none', async () => {
    const shell = await realShell();
    const tabs = memoryTabsStore([
      terminal('0', GEN_A, { name: 'dormant' }),
      { id: '1', kind: 'dashboard' },
    ]);
    const host = fakeHost();
    const registry = over(host.client, { tabs });
    for (const id of ['0', '1', '7']) expect(registry.terminal(id)).toBeUndefined();
    expect(host.sent).toEqual([]);

    const opening = registry.open('0');
    expect(registry.terminal('0')).toBeUndefined();
    const key = genOf(host);
    host.started(key, shell.pid);
    await opening;
    expect(registry.terminal('0')).toMatchObject({ pid: shell.pid, tty: shell.tty });
    registry.terminal('0')!.write('ls\r');
    expect(host.sent.at(-1)).toBe(`write 0/${GEN_A} ls\r`);

    registry.suspend();
    expect(registry.terminal('0')).toBeUndefined();
    registry.adopt(fakeHost([{ ...key, pid: shell.pid }]).client);
    expect(registry.terminal('0')).toMatchObject({ pid: shell.pid, tty: shell.tty });
    registry.kill('0');
    expect(registry.terminal('0')).toBeUndefined();
  });

  it('answers a device query once, for a new shell and for one it takes over', async () => {
    const host = fakeHost([{ id: '1', gen: GEN_B, ring: Buffer.from('\x1b[c') }]);
    const registry = over(host.client, { tabs: memoryTabsStore([terminal('1', GEN_B)]) });
    const { key } = await openStarted(registry, host, '0');
    host.output(key, '\x1b[c');
    host.output({ id: '1', gen: GEN_B }, 'x');
    host.output({ id: '1', gen: GEN_B }, '\x1b[0c');
    await settle();
    expect(host.sent.filter((line) => line.startsWith('write'))).toEqual([
      `write 0/${key.gen} \x1b[?62;4;9;22c`,
      `write 1/${GEN_B} \x1b[?62;4;9;22c`,
    ]);
  });

  it('reports what a shell calls for as it prints, never what its ring holds', async () => {
    const host = fakeHost([{ id: '1', gen: GEN_B, ring: Buffer.from('\x07\x1b]9;old\x07') }]);
    const registry = over(host.client, { tabs: memoryTabsStore([terminal('1', GEN_B)]) });
    const signals: unknown[] = [];
    registry.onOutputSignal((id, signal) => signals.push([id, signal]));
    const { key } = await openStarted(registry, host, '0');
    host.output({ id: '1', gen: GEN_B }, 'x');
    host.output(key, '\x1b]9;bui');
    host.output({ id: '1', gen: GEN_B }, '\x07');
    host.output(key, 'lt\x07');
    await settle();
    expect(signals).toEqual([
      ['1', { state: 'bell' }],
      ['0', { state: 'done', message: 'built' }],
    ]);
    registry.kill('0');
    host.output(key, '\x07'); // still closing
    await settle();
    expect(signals).toHaveLength(2);
  });

  it('goes on with the notification a shell it takes over is in the middle of', async () => {
    const [notifies, titled] = [
      { id: '0', gen: GEN_A },
      { id: '1', gen: GEN_B },
    ];
    const host = fakeHost([
      { ...notifies, ring: Buffer.from('$ \x1b]9;Build') },
      { ...titled, ring: Buffer.from('$ \x1b]0;ti') },
    ]);
    const registry = over(host.client, {
      tabs: memoryTabsStore([terminal('0', GEN_A), terminal('1', GEN_B)]),
    });
    const signals: unknown[] = [];
    registry.onOutputSignal((id, signal) => signals.push([id, signal]));
    host.output(titled, 'tle\x07');
    host.output(notifies, ' finished\x07');
    await settle();
    expect(signals).toEqual([['0', { state: 'done', message: 'Build finished' }]]);
  });

  it('says once which terminal is gone and which tty it had, before the list without it', async () => {
    const shell = await realShell();
    const host = fakeHost([
      { id: '0', gen: GEN_A, pid: shell.pid },
      { id: '1', gen: GEN_B, pid: shell.pid },
    ]);
    const registry = over(host.client, {
      tabs: memoryTabsStore([
        terminal('0', GEN_A),
        terminal('1', GEN_B),
        { id: '2', kind: 'dashboard' },
      ]),
    });
    const told: unknown[] = [];
    registry.onTerminalRemoved((id, tty) => told.push([id, tty]));
    registry.onListChanged(() => told.push(registry.ids()));
    registry.kill('0');
    registry.kill('2');
    host.exit({ id: '1', gen: GEN_B });
    await settle();
    expect(told).toEqual([['0', shell.tty], ['1', '2'], ['1'], ['1', shell.tty], []]);
  });
});

describe('tab registry — closing over a PTY host', () => {
  it('a closed tab leaves the list at once and stays on disk until its shell is gone', async () => {
    const tabs = memoryTabsStore();
    const groups = memoryGroupsStore();
    const host = fakeHost();
    const registry = over(host.client, { tabs, groups });
    const { key } = await openStarted(registry, host, '0');
    registry.groupCreate(['0'], { name: 'g' });
    registry.kill('0');
    expect([registry.ids(), registry.groups()]).toEqual([[], []]);
    expect(tabs.snapshot()).toEqual([terminal('0', key.gen, { closing: true })]);
    expect(host.sent).toContain(`close 0/${key.gen}`);
    expect(registry.createTab({ kind: 'dashboard' })).toBe('1');
    registry.kill('1');
    host.exit(key);
    await settle();
    expect(tabs.snapshot()).toEqual([]);
    expect(host.sent.at(-1)).toBe(`forget 0/${key.gen}`);
    expect(registry.createTab({ kind: 'dashboard' })).toBe('0');
  });

  it('closing a dormant terminal sends nothing and frees its id at once', () => {
    const tabs = memoryTabsStore([terminal('0', GEN_A, { name: 'x' })]);
    const host = fakeHost();
    const registry = over(host.client, { tabs });
    registry.kill('0');
    expect(tabs.snapshot()).toEqual([]);
    expect(host.sent).toEqual([]);
    expect(registry.createTab({ kind: 'dashboard' })).toBe('0');
  });

  it('a close sent before the spawn failed frees the id at once', async () => {
    const tabs = memoryTabsStore();
    const host = fakeHost();
    const registry = over(host.client, { tabs });
    const opening = registry.open('0');
    registry.kill('0');
    host.failed(genOf(host), 'no such shell');
    expect(await opening).toEqual({ error: 'no such shell' });
    expect(tabs.snapshot()).toEqual([]);
    expect(registry.createTab({ kind: 'dashboard' })).toBe('0');
  });

  it('a new terminal on the id waits for the old shell, whose late exit leaves it alone', async () => {
    fakeClock();
    const restore = memoryRestoreStore();
    const hints = createHintStore(scratch());
    const host = fakeHost();
    const registry = over(host.client, { restore, hints });
    const [oldShell, newShell] = [await realShell(), await realShell()];
    const first = registry.open('0');
    host.started(genOf(host), oldShell.pid);
    await first;
    const old = genOf(host);
    registry.kill('0');
    const opening = registry.open('0');
    await vi.advanceTimersByTimeAsync(4900);
    expect(host.requests).toHaveLength(1);
    expect(registry.ids()).toEqual(['0']);
    host.exit(old);
    await settle();
    expect(host.sent.slice(-2)).toEqual([
      `forget 0/${old.gen}`,
      `spawn 0/${host.requests[1]!.gen}`,
    ]);
    host.started(genOf(host, 1), newShell.pid);
    await opening;
    writeFileSync(hintFile(hints, newShell.tty), 'tmux a');
    registry.snapshotForRestore();
    host.exit(old); // told twice, the pair is still not the new terminal's
    await settle();
    expect(registry.ids()).toEqual(['0']);
    expect(restore.load('0')).toMatchObject({ gen: host.requests[1]!.gen });
    expect(hints.read(newShell.tty)).not.toBeNull();
  });

  it('gives up on an id whose shell has not ended after 5 s, and keeps the new tab', async () => {
    fakeClock();
    const host = fakeHost();
    const registry = over(host.client);
    const { key } = await openStarted(registry, host, '0');
    registry.kill('0');
    const opening = registry.open('0');
    await vi.advanceTimersByTimeAsync(5000);
    expect(await opening).toEqual({ error: 'the previous shell is still closing' });
    expect(host.requests).toHaveLength(1);
    host.exit(key);
    await settle();
    expect(registry.ids()).toEqual(['0']);
    await openStarted(registry, host, '0'); // Reconnect
  });

  it('leaves the wait for a closing shell to the next inventory when the connection is lost', async () => {
    fakeClock();
    const host = fakeHost();
    const registry = over(host.client);
    const { key } = await openStarted(registry, host, '0');
    registry.kill('0');
    const answered = vi.fn();
    void registry.open('0').then(answered);
    registry.suspend();
    await vi.advanceTimersByTimeAsync(5000);
    expect(answered).not.toHaveBeenCalled();
    const again = fakeHost([{ ...key, closing: true }]);
    registry.adopt(again.client);
    const opening = registry.open('0');
    again.exit(key);
    await settle();
    again.started(genOf(again));
    expect(await opening).toHaveProperty('pty');
  });

  it('does not start a shell for a tab that was closed while it waited', async () => {
    const host = fakeHost();
    const registry = over(host.client);
    const { key } = await openStarted(registry, host, '0');
    registry.kill('0');
    const opening = registry.open('0');
    registry.kill('0');
    host.exit(key);
    expect(await opening).toEqual({ error: 'the terminal was closed' });
    expect(host.requests).toHaveLength(1);
    expect(registry.ids()).toEqual([]);
  });

  it.each([
    ['a lost connection', false],
    ['a server death', true],
  ])('sends the close again after %s, and the tab does not come back', async (_name, died) => {
    const tabs = memoryTabsStore();
    const host = fakeHost();
    const registry = over(host.client, { tabs });
    const { key } = await openStarted(registry, host, '0');
    registry.kill('0');
    registry.suspend();
    const again = fakeHost([key]); // the close never arrived
    const next = died ? over(again.client, { tabs }) : registry;
    if (!died) expect(registry.adopt(again.client)).toBe(true);
    expect(again.sent).toEqual([`close 0/${key.gen}`]);
    expect(next.ids()).toEqual([]);
    expect(next.createTab({ kind: 'dashboard' })).toBe('1');
    // No mirror was made for it. Its exit is processed all the same.
    again.exit(key);
    await settle();
    expect(again.sent.at(-1)).toBe(`forget 0/${key.gen}`);
    expect(tabs.snapshot()).toEqual([{ id: '1', kind: 'dashboard' }]);
  });

  it.each([
    ['whose close never arrived', false],
    ['that is still closing', true],
  ])(
    'a server that dies with the id reopened keeps the new tab beside a shell %s',
    async (_name, closing) => {
      const dir = scratch();
      const stores = filesIn(dir);
      const host = fakeHost();
      const registry = over(host.client, stores);
      const { key } = await openStarted(registry, host, '0');
      registry.createTab({ kind: 'dashboard' });
      registry.kill('0');
      void registry.open('0');
      registry.updateTab('0', { name: 'new', color: 'red' });
      registry.reorder(['0', '1']);
      expect(stores.tabs.flush()).toBe(true);
      // 1.4 reads the first record of an id and no field it does not know: the old shell's.
      const other = { id: '1', kind: 'dashboard' };
      expect(tabsIn(dir)).toMatchObject([
        { id: '0', kind: 'terminal', gen: key.gen, closing: true },
        other,
      ]);

      const again = fakeHost([{ ...key, closing }]);
      const next = over(again.client, filesIn(dir));
      expect(again.sent).toEqual(closing ? [] : [`close 0/${key.gen}`]);
      const renamed = { id: '0', kind: 'terminal', name: 'new', color: 'red' };
      const { nonce } = next.tabs()[0]!;
      expect(next.tabs()).toEqual([{ ...renamed, nonce }, other]);
      const opening = next.open('0');
      await settle();
      expect(again.requests).toEqual([]);
      again.exit(key);
      await settle();
      again.started(genOf(again));
      expect(await opening).toHaveProperty('pty');
      expect(next.tabs()).toEqual([{ ...renamed, nonce }, other]);
      expect(genOf(again).gen).toBe(nonce);
      expect(nonce).not.toBe(key.gen);
      expect(filesIn(dir).tabs.load()).toEqual([{ ...renamed, gen: genOf(again).gen }, other]);
    },
  );

  it.each([
    ['is still closing', [{ id: '0', gen: GEN_A, closing: true }]],
    ['ended meanwhile', [{ id: '0', gen: GEN_A, exit: { exitCode: 0, signal: null } }]],
    ['is gone', []],
  ])('keeps a reopened tab that has only its id when the old shell %s', (_name, listed) => {
    const tabs = memoryTabsStore([
      { ...terminal('0', GEN_A, { closing: true }), next: terminal('0', GEN_B) },
    ]);
    const registry = over(fakeHost(listed).client, { tabs });
    expect(registry.tabs()).toEqual([{ id: '0', kind: 'terminal', nonce: GEN_B }]);
  });

  it('gives a reopened tab its id at once when the next inventory has no old shell', async () => {
    const tabs = memoryTabsStore([
      { ...terminal('0', GEN_A, { closing: true }), next: terminal('0', GEN_B, { name: 'new' }) },
    ]);
    const host = fakeHost();
    const registry = over(host.client, { tabs });
    expect(tabs.snapshot()).toEqual([terminal('0', GEN_B, { name: 'new' })]);
    const { key } = await openStarted(registry, host, '0');
    expect(key).toEqual({ id: '0', gen: GEN_B });
  });

  it('has the close on disk before the tab leaves the list', async () => {
    const dir = scratch();
    const host = fakeHost();
    const registry = over(host.client, {
      tabs: createTabsStore(dir),
      groups: createGroupsStore(dir),
    });
    const { key } = await openStarted(registry, host, '0');
    const seen: unknown[] = [];
    const look = () => seen.push(JSON.parse(readFileSync(join(dir, 'tabs.json'), 'utf8')));
    host.client.close = look;
    registry.onListChanged(look);
    registry.kill('0');
    const closing = [terminal('0', key.gen, { closing: true })];
    expect(seen).toEqual([closing, closing]);
  });

  it('has the close of a tab that waits for its id on disk before the tab leaves the list', async () => {
    const dir = scratch();
    const stores = filesIn(dir);
    const host = fakeHost();
    const registry = over(host.client, stores);
    const { key } = await openStarted(registry, host, '0');
    registry.kill('0');
    void registry.open('0');
    expect(stores.tabs.flush()).toBe(true);
    expect(tabsIn(dir)).toMatchObject([{ gen: key.gen, closing: true, next: { id: '0' } }]);
    const seen: unknown[] = [];
    registry.onListChanged(() => seen.push(tabsIn(dir)));
    registry.kill('0');
    expect(seen).toEqual([[terminal('0', key.gen, { closing: true })]]);
  });

  it('closes a tab whose close could not be saved, and saves it once that works', async () => {
    fakeClock();
    const dir = join(scratch(), 'cfg');
    const host = fakeHost();
    const registry = over(host.client, {
      tabs: createTabsStore(dir),
      groups: createGroupsStore(dir),
    });
    writeFileSync(dir, ''); // a file where the directory belongs: every write fails
    const { key } = await openStarted(registry, host, '0');
    registry.kill('0');
    expect(registry.ids()).toEqual([]);
    expect(host.sent).toContain(`close 0/${key.gen}`);
    await vi.advanceTimersByTimeAsync(1000);
    rmSync(dir);
    await vi.advanceTimersByTimeAsync(1000);
    expect(JSON.parse(readFileSync(join(dir, 'tabs.json'), 'utf8'))).toEqual([
      terminal('0', key.gen, { closing: true }),
    ]);
  });

  it('frees a closing id once an inventory no longer lists its shell', async () => {
    const tabs = memoryTabsStore();
    const host = fakeHost();
    const registry = over(host.client, { tabs });
    await openStarted(registry, host, '0');
    registry.kill('0');
    registry.suspend();
    registry.adopt(fakeHost().client);
    expect(tabs.snapshot()).toEqual([]);
    expect(registry.createTab({ kind: 'dashboard' })).toBe('0');
  });

  it('forgets an exit only after tabs.json has lost the tab', async () => {
    const dir = scratch();
    const host = fakeHost();
    const registry = over(host.client, {
      tabs: createTabsStore(dir),
      groups: createGroupsStore(dir),
    });
    const { key } = await openStarted(registry, host, '0');
    await until(() => existsSync(join(dir, 'tabs.json')));
    let onDisk: unknown;
    const forget = host.client.forget;
    host.client.forget = (gone) => {
      onDisk = JSON.parse(readFileSync(join(dir, 'tabs.json'), 'utf8'));
      forget(gone);
    };
    host.exit(key);
    await settle();
    expect(onDisk).toEqual([]);
    expect(host.sent.at(-1)).toBe(`forget 0/${key.gen}`);
  });

  it('keeps the id and the exit until a failed write lands, without a reconnect', async () => {
    fakeClock();
    const dir = join(scratch(), 'cfg');
    const host = fakeHost();
    const registry = over(host.client, {
      tabs: createTabsStore(dir),
      groups: createGroupsStore(dir),
    });
    writeFileSync(dir, ''); // a file where the directory belongs: every write fails
    const { key } = await openStarted(registry, host, '0');
    host.exit(key);
    await settle();
    expect(registry.ids()).toEqual([]);
    expect(registry.createTab({ kind: 'dashboard' })).toBe('1');
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.sent.some((line) => line.startsWith('forget'))).toBe(false);
    rmSync(dir);
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.sent.at(-1)).toBe(`forget 0/${key.gen}`);
    expect(registry.createTab({ kind: 'dashboard' })).toBe('0');
  });

  it('leaves a failed write alone while the connection to the host is lost', async () => {
    fakeClock();
    const dir = join(scratch(), 'cfg');
    const host = fakeHost();
    const registry = over(host.client, {
      tabs: createTabsStore(dir),
      groups: createGroupsStore(dir),
    });
    writeFileSync(dir, '');
    const { key } = await openStarted(registry, host, '0');
    host.exit(key);
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    registry.suspend();
    rmSync(dir);
    await vi.advanceTimersByTimeAsync(10_000);
    // The files may be another server's by now.
    expect(existsSync(dir)).toBe(false);
    const again = fakeHost([{ ...key, exit: { exitCode: 0, signal: null } }]);
    registry.adopt(again.client);
    expect(again.sent).toEqual([`forget 0/${key.gen}`]);
    expect(JSON.parse(readFileSync(join(dir, 'tabs.json'), 'utf8'))).toEqual([]);
  });
});

describe('tab registry — the connection to the PTY host', () => {
  const link = (registry: SessionRegistry, answers: PtyHostConnection[]) => {
    const connect = vi.fn(async (): Promise<PtyHostConnection> => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('one connection too many');
      return answer;
    });
    const onSuperseded = vi.fn();
    return { connect, onSuperseded, ...linkPtyHost({ registry, connect, onSuperseded }) };
  };

  it('restores a terminal from its snapshot after a host of another protocol left', async () => {
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
    const registry = over(null, { restore, tabs: memoryTabsStore([terminal('0', GEN_A)]) });
    const host = fakeHost();
    const { connect } = link(registry, [{ incompatible: true }, host.client]);
    await settle();
    expect(connect).toHaveBeenCalledTimes(2);
    await openStarted(registry, host, '0');
    expect(host.requests[0]).toMatchObject({ restoreCommand: 'htop', cwd: '/tmp' });
  });

  it('follows a client that has a field named like another answer', async () => {
    const registry = over(null);
    const { client } = fakeHost();
    const { onSuperseded } = link(registry, [Object.assign(client, { superseded: false })]);
    await settle();
    expect(onSuperseded).not.toHaveBeenCalled();
    expect(registry.hostMode()).toEqual(client.mode);
  });

  it('waits for a host that does not answer, says so once, and starts nothing beside it', async () => {
    fakeClock();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registry = over(null, { tabs: memoryTabsStore([terminal('0', GEN_A)]) });
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    const suspended = { unreachable: { pid: 77 } };
    const { connect } = link(registry, [suspended, suspended, host.client]);
    await settle();
    expect(registry.ready()).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1001);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(registry.ready()).toBe(true);
    expect(warn.mock.calls).toEqual([['palmux: pty-host 77 is not answering']]);
  });

  it.each([
    [undefined, 'pty-host binary not found, PTYs run in-process'],
    ['off', 'PALMUX_PTY_HOST=off, PTYs run in-process'],
  ])('runs shells itself without a host, and says why (PALMUX_PTY_HOST=%s)', async (env, why) => {
    vi.stubEnv('PALMUX_PTY_HOST', env);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registry = over(null);
    link(registry, [null]);
    await settle();
    expect(registry.hostMode()).toEqual({ type: 'in-process' });
    expect(warn.mock.calls).toEqual([[`palmux: ${why} (shells end with the server)`]]);
  });

  it('logs the host it is attached to, each loss, and what came of it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const lines = (): string[] => {
      const said = info.mock.calls.map(([line]) => String(line).replace('palmux: pty-host ', ''));
      info.mockClear();
      return said;
    };
    const shell = { id: '0', gen: GEN_A };
    const ended = { id: '1', gen: GEN_B, exit: { exitCode: 0, signal: null } };
    const [first, again] = [fakeHost([shell, ended]), fakeHost([shell])];
    const other = fakeHost();
    const second = { ...other.client, mode: { type: 'process' as const, pid: 4343 } };
    link(over(null), [first.client, again.client, second, null]);
    await settle();
    expect(lines()).toEqual(['recovered session 0 as tab 0', 'attached protocol=1 sessions=1']);
    first.lose();
    expect(lines()).toEqual(['connection lost, reconnecting']);
    await settle();
    expect(lines()).toEqual(['reconnected sessions=1']);
    again.lose();
    await settle();
    expect(lines()).toEqual([
      'connection lost, reconnecting',
      'gone, cold restore',
      'attached protocol=1 sessions=0',
    ]);
    other.lose();
    await settle();
    expect(lines()).toEqual(['connection lost, reconnecting', 'gone, cold restore']);
  });

  it('takes the exits of a host that is switched off, leaves it, and runs shells itself', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tabs = memoryTabsStore([terminal('0', GEN_A, { name: 'x' })]);
    const host = fakeHost([{ id: '0', gen: GEN_A, exit: { exitCode: 0, signal: null } }]);
    const registry = over(null, { tabs });
    link(registry, [{ exited: host.client }]);
    await settle();
    expect(host.sent).toEqual([`forget 0/${GEN_A}`, 'detach']);
    expect(registry.hostMode()).toEqual({ type: 'in-process' });
    expect(registry.ids()).toEqual([]);
  });

  it('stays with a host that is switched off until the end of its shells is on disk', async () => {
    fakeClock();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let full = true;
    const tabs = {
      ...memoryTabsStore([terminal('0', GEN_A, { name: 'x' })]),
      flush: () => !full,
    };
    const host = fakeHost([{ id: '0', gen: GEN_A, exit: { exitCode: 0, signal: null } }]);
    const registry = over(null, { tabs });
    link(registry, [{ exited: host.client }]);
    await settle();
    expect(registry.hostMode()).toEqual({ type: 'in-process' });
    expect(host.sent).toEqual([]);
    full = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.sent).toEqual([`forget 0/${GEN_A}`, 'detach']);
  });

  it.each(['tabs.json', 'groups.json'])(
    'changes nothing while %s cannot be read, says so once, and goes on once it can',
    async (unreadable) => {
      fakeClock();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const dir = scratch();
      const group = { id: 'gaa11111', color: 'blue' };
      const files: Record<string, string> = {
        'tabs.json': JSON.stringify([
          terminal('0', GEN_A, { name: 'x', groupId: group.id }),
          terminal('1', GEN_B),
        ]),
        'groups.json': JSON.stringify([group]),
      };
      for (const [file, text] of Object.entries(files)) {
        if (file === unreadable) mkdirSync(join(dir, file));
        else writeFileSync(join(dir, file), text);
      }
      const stores = { tabs: createTabsStore(dir), groups: createGroupsStore(dir) };
      const restore = memoryRestoreStore({ '1': snap('htop', GEN_B) });
      const ended = { id: '2', gen: GEN_C, exit: { exitCode: 0, signal: null } };
      const host = fakeHost([{ id: '0', gen: GEN_A }, ended]);
      const registry = over(null, { ...stores, restore });
      const { connect } = link(registry, [host.client]);
      await settle();
      await vi.advanceTimersByTimeAsync(2500);
      registry.snapshotForRestore(true);
      expect(registry.ready()).toBe(false);
      // Nobody could take what the shells print meanwhile.
      expect(connect).not.toHaveBeenCalled();
      expect(host.sent).toEqual([]);
      expect(restore.ids()).toEqual(['1']);
      expect([stores.groups.flush(), stores.tabs.flush()]).toEqual([true, true]);
      for (const [file, text] of Object.entries(files)) {
        if (file !== unreadable) expect(readFileSync(join(dir, file), 'utf8')).toBe(text);
      }
      expect(warn.mock.calls).toEqual([
        [expect.stringMatching(/^palmux: the tabs cannot be read, trying again: .*EISDIR/)],
      ]);

      rmdirSync(join(dir, unreadable));
      writeFileSync(join(dir, unreadable), files[unreadable]!);
      await vi.advanceTimersByTimeAsync(500);
      expect(registry.tabs()).toEqual([
        { id: '0', kind: 'terminal', name: 'x', groupId: group.id, nonce: GEN_A },
        { id: '1', kind: 'terminal', nonce: GEN_B },
      ]);
      expect(registry.groups()).toEqual([group]);
      expect(host.sent).toEqual([`forget 2/${GEN_C}`]);
    },
  );

  it('takes an inventory over once the tabs can be read, but not one lost meanwhile', async () => {
    fakeClock();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const files = memoryTabsStore([terminal('0', GEN_A, { name: 'x' })]);
    let readable = false;
    const tabs: TabsStore = {
      ...files,
      load: () => {
        if (!readable) throw new Error('EIO');
        return files.load();
      },
    };
    const registry = over(null, { tabs });
    const [lost, kept] = [fakeHost(), fakeHost([{ id: '0', gen: GEN_A }])];
    const first = registry.adopt(lost.client);
    registry.suspend();
    const second = registry.adopt(kept.client);
    await vi.advanceTimersByTimeAsync(1000);
    expect(registry.ready()).toBe(false);
    readable = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await Promise.all([first, second])).toEqual([false, true]);
    expect(registry.hostMode()).toBe(kept.client.mode);
    expect(registry.get('0').pid).toBe(process.pid);
  });

  it.each([
    ['a server that ends', (registry: SessionRegistry) => registry.beginShutdown()],
    ['one that lost its host', (registry: SessionRegistry) => registry.suspend()],
  ])('%s stops trying to read the tabs', async (_name, stop) => {
    fakeClock();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = vi.fn((): PersistedTab[] => {
      throw new Error('EIO');
    });
    const registry = over(null, { tabs: { ...memoryTabsStore(), load } });
    const loading = registry.load();
    const adopting = registry.adopt(fakeHost().client);
    await vi.advanceTimersByTimeAsync(2500);
    const tried = load.mock.calls.length;
    expect(tried).toBeGreaterThan(2);
    stop(registry);
    await loading;
    expect(await adopting).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(tried);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows no saved tab before the first inventory is taken over', async () => {
    const group = { id: 'gaa11111', color: 'blue' };
    const registry = over(null, {
      tabs: memoryTabsStore([
        { id: '0', kind: 'editor', groupId: group.id },
        terminal('1', GEN_B, { name: 'x' }),
      ]),
      groups: memoryGroupsStore([group]),
    });
    const shown = () => [
      registry.ids(),
      registry.tabs(),
      registry.groups(),
      registry.has('1'),
      registry.kindOf('0'),
    ];
    const nothing = [[], [], [], false, undefined];
    await registry.load();
    expect(shown()).toEqual(nothing);
    const ended = { id: '1', gen: GEN_B, exit: { exitCode: 0, signal: null } };
    const host = fakeHost([{ id: '0', gen: GEN_A }, ended]);
    const adopting = registry.adopt(host.client);
    expect(shown()).toEqual(nothing);
    host.renamed({ id: '0', gen: GEN_A }, { ok: true });
    expect(await adopting).toBe(true);
    const taken = [['0', '2'], registry.tabs(), [group], false, 'editor'];
    expect(shown()).toEqual(taken);
    // What was shown last stays while the server connects again.
    registry.suspend();
    expect(shown()).toEqual(taken);
  });

  it('asks the same host again after a refused rename', async () => {
    fakeClock();
    const registry = over(null, { tabs: memoryTabsStore([{ id: '0', kind: 'editor' }]) });
    const refused = fakeHost([{ id: '0', gen: GEN_A }]);
    const again = fakeHost([{ id: '1', gen: GEN_A }]);
    link(registry, [refused.client, again.client]);
    await settle();
    refused.renamed({ id: '0', gen: GEN_A }, { ok: false, error: 'timeout' });
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(refused.sent.at(-1)).toBe('detach');
    expect(registry.ids()).toEqual(['0', '1']);
  });

  it('rebuilds the mirrors from the same host after a lost connection and spawns nothing', async () => {
    const registry = over(null, { tabs: memoryTabsStore([terminal('0', GEN_A, { name: 'x' })]) });
    const first = fakeHost([{ id: '0', gen: GEN_A, ring: Buffer.from('one') }]);
    const second = fakeHost([{ id: '0', gen: GEN_A, ring: Buffer.from('one two') }]);
    const { detach } = link(registry, [first.client, second.client]);
    await settle();
    const lost = registry.get('0');
    registry.setWindow(['0'], 'wabcdef');
    first.lose();
    expect(registry.ready()).toBe(false);
    await settle();
    expect(registry.get('0')).not.toBe(lost);
    expect(registry.get('0').ringBytes().toString()).toBe('one two');
    expect(registry.tabs()).toEqual([
      { id: '0', kind: 'terminal', name: 'x', window: 'wabcdef', nonce: GEN_A },
    ]);
    expect([...first.sent, ...second.sent]).toEqual([]);
    // The mirror that was dropped follows its shell no more.
    first.output({ id: '0', gen: GEN_A }, 'late');
    expect(lost.ringBytes().toString()).toBe('one');
    detach();
    expect(second.sent).toEqual(['detach']);
  });

  it('keeps every tab when the host died and restores its shells on a new one', async () => {
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
    const registry = over(null, {
      restore,
      tabs: memoryTabsStore([terminal('0', GEN_A), { id: '1', kind: 'editor' }]),
    });
    const first = fakeHost();
    const second = fakeHost();
    link(registry, [first.client, second.client]);
    await settle();
    // Lost before the first capture: the snapshot it came from is still there.
    await openStarted(registry, first, '0');
    first.lose();
    await settle();
    expect(registry.ids()).toEqual(['0', '1']);
    await openStarted(registry, second, '0');
    expect(second.requests[0]).toMatchObject({ gen: GEN_A, cwd: '/tmp', restoreCommand: 'htop' });
  });

  it('switches to its own shells when no new host starts after a loss', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registry = over(null, { tabs: memoryTabsStore([terminal('0', GEN_A, { name: 'x' })]) });
    registries.push(registry);
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    link(registry, [host.client, null]);
    await settle();
    host.lose();
    await settle();
    expect(registry.hostMode()).toEqual({ type: 'in-process' });
    expect(registry.get('0').pid).toBeGreaterThan(0);
  });

  it('saves no snapshot and sweeps no hint while it reconnects', async () => {
    const shell = await realShell();
    const hints = createHintStore(scratch());
    const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
    const host = fakeHost([{ id: '0', gen: GEN_A, pid: shell.pid }]);
    const registry = over(host.client, {
      hints,
      restore,
      tabs: memoryTabsStore([terminal('0', GEN_A)]),
    });
    writeFileSync(join(hints.dir(), 'pts-99999.restore'), 'tmux a');
    registry.suspend();
    expect(registry.snapshotForRestore(true)).toBe(0);
    expect(restore.load('0')).toMatchObject({ command: 'htop' });
    expect(readdirSync(hints.dir())).toEqual(['pts-99999.restore']);
  });

  it('reaps no idle terminal while it reconnects, nor one whose shell has not started', async () => {
    fakeClock();
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    const registry = over(host.client, {
      tabs: memoryTabsStore([terminal('0', GEN_A)]),
      config: { idleTimeoutMs: 60_000 },
    });
    void registry.open('1');
    registry.suspend();
    vi.advanceTimersByTime(120_000);
    expect(registry.ids()).toEqual(['0', '1']);
    const again = fakeHost([{ id: '0', gen: GEN_A }]);
    registry.adopt(again.client);
    void registry.open('1');
    vi.advanceTimersByTime(120_000);
    expect(registry.ids()).toEqual(['1']);
    expect(again.sent).toContain(`close 0/${GEN_A}`);
  });

  it('a server that was taken over leaves its files byte for byte as they were', async () => {
    const dir = scratch();
    writeFileSync(join(dir, 'tabs.json'), JSON.stringify([terminal('0', GEN_A, { name: 'x' })]));
    writeFileSync(join(dir, 'groups.json'), '[]');
    const before = ['tabs.json', 'groups.json'].map((file) => readFileSync(join(dir, file)));
    const stores = { tabs: createTabsStore(dir), groups: createGroupsStore(dir) };
    const registry = over(null, stores);
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    const { connect, onSuperseded } = link(registry, [host.client]);
    onSuperseded.mockImplementation(() => {
      stores.tabs.discard();
      stores.groups.discard();
    });
    await settle();
    registry.updateTab('0', { name: 'renamed' });
    registry.groupCreate(['0'], { name: 'g' });
    host.supersede();
    await settle();
    expect(onSuperseded).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    expect([stores.tabs.flush(), stores.groups.flush()]).toEqual([true, true]);
    expect(['tabs.json', 'groups.json'].map((file) => readFileSync(join(dir, file)))).toEqual(
      before,
    );
  });

  /**
   * A tab and a group renamed 50 ms before the connection to their host is lost, and a second
   * without an answer from it: long after the stores would have written them.
   */
  const renamedAndLost = async (next: PtyHostConnection) => {
    fakeClock();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = scratch();
    const files = () =>
      ['tabs.json', 'groups.json'].map((file) => readFileSync(join(dir, file), 'utf8'));
    const stores = { tabs: createTabsStore(dir), groups: createGroupsStore(dir) };
    const registry = over(null, stores);
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    const { onSuperseded } = link(registry, [host.client, { unreachable: { pid: 77 } }, next]);
    onSuperseded.mockImplementation(() => {
      stores.tabs.discard();
      stores.groups.discard();
    });
    await settle();
    registry.updateTab('0', { name: 'old' });
    const group = registry.groupCreate(['0'], { name: 'old' })!;
    await vi.advanceTimersByTimeAsync(150);
    const before = files();
    registry.updateTab('0', { name: 'new' });
    registry.groupUpdate(group, { name: 'new' });
    await vi.advanceTimersByTimeAsync(50);
    host.lose();
    await vi.advanceTimersByTimeAsync(999);
    expect(files()).toEqual(before);
    return { registry, stores, files, before, onSuperseded };
  };

  it('holds a change made just before the connection was lost until it is ready again', async () => {
    const { registry, files, before } = await renamedAndLost(
      fakeHost([{ id: '0', gen: GEN_A }]).client,
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.ready()).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    expect(files()).toEqual(before.map((text) => text.replace('"old"', '"new"')));
  });

  it('never writes that change when another server has taken the host over', async () => {
    const { stores, files, before, onSuperseded } = await renamedAndLost({ superseded: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(onSuperseded).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([stores.tabs.flush(), stores.groups.flush()]).toEqual([true, true]);
    expect(files()).toEqual(before);
  });

  it('does not finish taking over an inventory once another server has the host', async () => {
    const tabs = memoryTabsStore([{ id: '0', kind: 'editor' }]);
    const registry = over(null, { tabs });
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    const { connect, onSuperseded } = link(registry, [host.client]);
    await settle();
    host.supersede();
    host.renamed({ id: '0', gen: GEN_A }, { ok: true });
    await settle();
    expect(onSuperseded).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(registry.ready()).toBe(false);
    expect(tabs.snapshot()).toEqual([{ id: '0', kind: 'editor' }]);
  });

  it('reports a server that found itself replaced', async () => {
    const registry = over(null);
    const { onSuperseded } = link(registry, [{ superseded: true }]);
    await settle();
    expect(onSuperseded).toHaveBeenCalledTimes(1);
    expect(registry.ready()).toBe(false);
  });

  it('leaves a host that answers after the server began to stop', async () => {
    const registry = over(null);
    const host = fakeHost();
    const { connect, detach } = link(registry, []);
    connect.mockImplementationOnce(async () => {
      detach();
      return host.client;
    });
    await settle();
    expect(host.sent).toEqual(['detach']);
    expect(registry.ready()).toBe(false);
  });
});

describe('sockets over a PTY host', () => {
  const W = 'wabcdef';
  const KEY = { id: '0', gen: GEN_A };
  /** What the pane of that terminal asks for. */
  const OWN = `session=0&nonce=${GEN_A}`;
  const saved = () => memoryTabsStore([terminal('0', GEN_A, { name: 'x' })]);

  const serve = async (registry: SessionRegistry, options: ServerOptions = {}): Promise<number> => {
    const app = await createServer({ ...cfg, auth: false }, 'a'.repeat(64), registry, options);
    servers.push(app);
    for (;;) {
      const port = 45_000 + Math.floor(Math.random() * 1000);
      try {
        await app.listen({ host: '127.0.0.1', port });
        return port;
      } catch (error) {
        if (!String(error).includes('EADDRINUSE')) throw error;
      }
    }
  };

  /** A browser's socket, with a line for each frame it got and for its close. */
  const dial = async (port: number, query: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
    const heard: string[] = [];
    const names: string[] = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        heard.push(`data ${String(data)}`);
        return;
      }
      const message = JSON.parse(String(data)) as ServerMessage;
      heard.push(message.type);
      if (message.type === 'opened') names.push(message.nonce);
    });
    ws.on('close', (code) => heard.push(`closed ${code}`));
    await new Promise((done) => ws.once('open', done));
    const send = (message: ClientMessage) => ws.send(JSON.stringify(message));
    /** Everything sent before this was read by the server, and its answers are here. */
    const settled = async () => {
      const pongs = heard.filter((line) => line === 'pong').length;
      send({ type: 'ping' });
      await until(() => heard.filter((line) => line === 'pong').length > pongs);
    };
    /** The same for the server alone, by WebSocket's own ping: palmux answers a waiting pane's later. */
    const read = async () => {
      const answered = new Promise((done) => ws.once('pong', done));
      ws.ping();
      await answered;
    };
    const has = (line: string) => until(() => heard.includes(line));
    /** The terminal the server said it is on. */
    const named = async () => {
      await has('opened');
      return names[0]!;
    };
    return { ws, heard, send, settled, read, has, named };
  };

  it('a control socket hears nothing before the reconcile, and then its handshake first', async () => {
    const registry = over(null, { tabs: saved() });
    const control = await dial(await serve(registry), 'control=1');
    await control.settled();
    expect(control.heard).toEqual(['pong']);
    registry.adopt(fakeHost([KEY]).client);
    await control.has('sessions');
    expect(control.heard[1]).toBe('ready');
    expect(control.heard.filter((line) => line === 'sessions')).toHaveLength(1);
  });

  it('a control socket hears nothing of an inventory that was lost at once', async () => {
    const registry = over(null, { tabs: saved() });
    const control = await dial(await serve(registry), 'control=1');
    await control.settled();
    registry.adopt(fakeHost([KEY]).client);
    registry.suspend();
    await control.settled();
    expect(control.heard).toEqual(['pong', 'pong']);
    registry.adopt(fakeHost([KEY]).client);
    await control.has('sessions');
  });

  it('asks a socket that waited too long for the reconcile to come back', async () => {
    const registry = over(null, { tabs: saved() });
    const port = await serve(registry, { readyWaitMs: 50 });
    const [control, pane] = [await dial(port, 'control=1'), await dial(port, 'session=0')];
    await Promise.all([control.has('closed 1013'), pane.has('closed 1013')]);
    expect([control.heard, pane.heard]).toEqual([['closed 1013'], ['closed 1013']]);
    expect(registry.ids()).toEqual([]);
  });

  it('opens nothing for a browser that left while its attach waited', async () => {
    const registry = over(null, { tabs: saved() });
    const pane = await dial(await serve(registry), 'session=5&nonce=&tmux=build');
    await pane.read();
    pane.ws.close();
    await pane.has('closed 1005');
    await settle();
    const host = fakeHost([KEY]);
    registry.adopt(host.client);
    await settle();
    expect(registry.ids()).toEqual(['0']);
    expect(host.sent).toEqual([]);
  });

  it('changes no tab while the connection to the host is lost', async () => {
    const tabs = saved();
    const registry = over(fakeHost([KEY]).client, { tabs });
    const port = await serve(registry);
    const [control, pane] = [await dial(port, 'control=1'), await dial(port, 'session=0')];
    await Promise.all([control.has('sessions'), pane.has('sessions')]);
    const before = [registry.tabs(), tabs.snapshot()];
    registry.suspend();
    pane.send({ type: 'kill', id: '0' });
    pane.send({ type: 'createTab', kind: 'dashboard' });
    pane.send({ type: 'moveToWindow', ids: ['0'], window: W });
    await pane.settled();
    control.send({ type: 'createTab', kind: 'dashboard' });
    await control.has('closed 1013');
    expect(pane.heard.at(-1)).toBe('pong');
    expect([registry.tabs(), tabs.snapshot()]).toEqual(before);
  });

  it('no timer publishes a tab list while the connection to the host is lost', async () => {
    const host = fakeHost([KEY]);
    const registry = over(host.client, { tabs: saved() });
    const control = await dial(await serve(registry), 'control=1');
    await control.has('sessions');
    fakeClock();
    // The window never opens, so its grace runs from here.
    control.send({ type: 'moveToWindow', ids: ['0'], window: W });
    await control.settled();
    host.title(KEY, 'vim');
    registry.suspend();
    const heard = control.heard.length;
    vi.advanceTimersByTime(WINDOW_GRACE_MS);
    await control.settled();
    expect(control.heard.slice(heard)).toEqual(['pong']);
    expect(registry.windowOf('0')).toBe(W);
    registry.adopt(fakeHost([{ ...KEY, title: 'vim' }]).client);
    vi.advanceTimersByTime(WINDOW_GRACE_MS);
    await control.settled();
    expect(control.heard.slice(heard + 1)).toEqual(['sessions', 'sessions', 'pong']);
    expect(registry.windowOf('0')).toBeUndefined();
  });

  describe('tells a pane which terminal it is on', () => {
    it('before it answers a ping that came while the attach waited', async () => {
      const tabs = memoryTabsStore([
        terminal('0', GEN_A, { name: 'x' }),
        { id: '1', kind: 'editor' },
      ]);
      const registry = over(null, { tabs });
      const port = await serve(registry);
      const own = await dial(port, OWN);
      const refused = await dial(port, 'session=0&nonce=');
      const editor = await dial(port, 'session=1');
      const panes = [own, refused, editor];
      for (const pane of panes) pane.send({ type: 'ping' });
      await Promise.all(panes.map((pane) => pane.read()));
      expect(panes.flatMap(({ heard }) => heard)).toEqual([]);
      registry.adopt(fakeHost([KEY]).client);
      await Promise.all([own.has('snapshot'), refused.has('closed 1005'), editor.has('sessions')]);
      expect(own.heard.slice(0, 3)).toEqual(['opened', 'pong', 'ready']);
      expect(refused.heard).toEqual(['idTaken', 'closed 1005']);
      expect(editor.heard.slice(0, 2)).toEqual(['pong', 'ready']);
    });

    it('before anything else and before the shell runs, each time it attaches', async () => {
      const host = fakeHost();
      const registry = over(host.client);
      const port = await serve(registry);
      const pane = await dial(port, 'session=0&nonce=');
      const gen = await pane.named();
      expect([pane.heard, genOf(host)]).toEqual([['opened'], { id: '0', gen }]);
      const again = await dial(port, `session=0&nonce=${gen}`);
      expect(await again.named()).toBe(gen);
      host.started({ id: '0', gen });
      await again.has('snapshot');
      expect(again.heard.slice(0, 2)).toEqual(['opened', 'ready']);
      again.ws.close();
      await until(() => registry.running('0')?.emptySince() !== null);
      // A window from before 2.0 gets it as well, and drops it.
      const old = await dial(port, 'session=0');
      await old.has('snapshot');
      expect([old.heard[0], await old.named()]).toEqual(['opened', gen]);
    });

    it('and says it to no socket that is on none', async () => {
      const registry = over(fakeHost().client, {
        tabs: memoryTabsStore([{ id: '0', kind: 'editor' }]),
      });
      const port = await serve(registry);
      for (const query of ['control=1', 'session=0', 'session=5&kind=web']) {
        const socket = await dial(port, query);
        await socket.has('sessions');
        expect(socket.heard).not.toContain('opened');
      }
    });

    it.each(['starts', 'fails to start', 'is still waited for'])(
      'and only that it is gone where another has its id by the time its shell %s',
      async (how) => {
        const waits = how === 'is still waited for';
        const host = fakeHost(waits ? [KEY] : []);
        const registry = over(host.client, waits ? { tabs: saved() } : {});
        const port = await serve(registry);
        if (waits) registry.kill('0');
        const pane = await dial(port, 'session=0&nonce=');
        const gone = { id: '0', gen: await pane.named() };
        registry.kill('0');
        const other = await dial(port, 'session=0&nonce=');
        const next = await other.named();
        expect(next).not.toBe(gone.gen);
        if (how === 'starts') host.started(gone);
        else if (how === 'fails to start') host.failed(gone, 'no such shell');
        else host.exit(KEY);
        await pane.has('closed 1005');
        expect(pane.heard).toEqual(['opened', 'exit', 'closed 1005']);
        expect(other.heard).toEqual(['opened']);
        expect(registry.tabs()).toMatchObject([{ id: '0', nonce: next }]);
      },
    );
  });

  describe('the tmux session a terminal is made in', () => {
    /** The terminal of each shell that was asked for, and what is typed into it as it starts. */
    const typedInto = (host: ReturnType<typeof fakeHost>) =>
      host.requests.map(({ gen, restoreCommand }) => `${gen} ${restoreCommand}`);

    it('is entered by the first shell that starts, though only the first attach names it', async () => {
      const host = fakeHost();
      const port = await serve(over(host.client));
      const pane = await dial(port, 'session=0&nonce=&tmux=build');
      const key = { id: '0', gen: await pane.named() };
      host.failed(key, 'no such shell');
      await pane.has('spawnFailed');
      const again = await dial(port, `session=0&nonce=${key.gen}`);
      await until(() => host.requests.length === 2);
      host.started(key);
      await again.has('snapshot');
      const tmux = 'tmux new-session -A -D -s build';
      expect(typedInto(host)).toEqual([`${key.gen} ${tmux}`, `${key.gen} ${tmux}`]);
    });

    it('is not entered by a terminal that is there already, whatever the attach names', async () => {
      const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
      const host = fakeHost();
      const port = await serve(over(host.client, { restore, tabs: saved() }));
      await (await dial(port, `${OWN}&tmux=build`)).named();
      expect(typedInto(host)).toEqual([`${GEN_A} htop`]);
    });

    it('is not entered again once a shell has run, though no pane was there to see it', async () => {
      const restore = memoryRestoreStore();
      const host = fakeHost();
      const registry = over(host.client, { restore });
      const port = await serve(registry);
      const pane = await dial(port, 'session=0&nonce=&tmux=build');
      const gen = await pane.named();
      pane.ws.close();
      await pane.has('closed 1005');
      host.started({ id: '0', gen });
      restore.save('0', snap('htop', gen));
      registry.suspend();
      const next = fakeHost();
      registry.adopt(next.client);
      await (await dial(port, `session=0&nonce=${gen}&tmux=build`)).named();
      expect(typedInto(next)).toEqual([`${gen} htop`]);
    });
  });

  it('starts no shell for a pane that creates a terminal under the id of a dormant one', async () => {
    const host = fakeHost();
    const pane = await dial(await serve(over(host.client, { tabs: saved() })), 'session=0&nonce=');
    await until(() => pane.heard.some((line) => line.startsWith('closed')));
    expect(pane.heard).toEqual(['idTaken', 'closed 1005']);
    expect(host.sent).toEqual([]);
  });

  // A window from before 2.0. It cannot say that the id is still its own terminal's.
  describe('for a pane that names no terminal', () => {
    it.each(['', '&tmux=build'])(
      'starts no shell for a dormant one, and keeps what it was doing, with "%s"',
      async (target) => {
        const restore = memoryRestoreStore({ '0': snap('htop', GEN_A) });
        const host = fakeHost();
        const registry = over(host.client, { restore, tabs: saved() });
        const pane = await dial(await serve(registry), `session=0&kind=terminal${target}`);
        await until(() => pane.heard.some((line) => line.startsWith('closed')));
        expect(pane.heard).toEqual(['exit', 'closed 1005']);
        expect(host.sent).toEqual([]);
        expect(restore.load('0')).toMatchObject({ command: 'htop' });
        expect(registry.ids()).toEqual(['0']);
      },
    );

    it('gives nothing of a shell that has not started, and leaves it to the pane that asked', async () => {
      const host = fakeHost();
      const port = await serve(over(host.client, { tabs: saved() }));
      const pane = await dial(port, OWN);
      await until(() => host.requests.length === 1);
      const old = await dial(port, 'session=0&kind=terminal');
      await until(() => old.heard.some((line) => line.startsWith('closed')));
      expect(old.heard).toEqual(['exit', 'closed 1005']);
      host.started(KEY);
      await pane.has('snapshot');
      expect(host.requests).toHaveLength(1);
    });

    it('does not try a shell again that could not start', async () => {
      const host = fakeHost();
      const port = await serve(over(host.client, { tabs: saved() }));
      const pane = await dial(port, OWN);
      await until(() => host.requests.length === 1);
      host.failed(KEY, 'no such shell');
      await pane.has('spawnFailed');
      const old = await dial(port, 'session=0&kind=terminal');
      await until(() => old.heard.some((line) => line.startsWith('closed')));
      expect(old.heard).toEqual(['exit', 'closed 1005']);
      expect(host.requests).toHaveLength(1);
    });
  });

  describe('a kill that names its terminal', () => {
    it('closes that one, and not another that got its id, whose list the window gets', async () => {
      const host = fakeHost([KEY]);
      const registry = over(host.client, { tabs: saved() });
      const port = await serve(registry);
      const [control, other] = [await dial(port, 'control=1'), await dial(port, 'control=1')];
      await Promise.all([control.has('sessions'), other.has('sessions')]);
      const heard = control.heard.length;
      control.send({ type: 'kill', id: '0', nonce: GEN_B });
      await Promise.all([control.settled(), other.settled()]);
      expect(control.heard.slice(heard)).toEqual(['sessions', 'pong']);
      expect(other.heard.filter((line) => line === 'sessions')).toHaveLength(1);
      expect([registry.ids(), host.sent]).toEqual([['0'], []]);
      control.send({ type: 'kill', id: '0', nonce: GEN_A });
      await control.settled();
      expect([registry.ids(), host.sent]).toEqual([[], [`close 0/${GEN_A}`]]);
    });

    it('sends no list to a pane that waits for its shell, whose first one says it is attached', async () => {
      const host = fakeHost();
      const pane = await dial(await serve(over(host.client, { tabs: saved() })), OWN);
      await until(() => host.requests.length === 1);
      pane.send({ type: 'kill', id: '0', nonce: GEN_B });
      await pane.settled();
      expect(pane.heard).toEqual(['opened', 'pong']);
    });

    it('leaves a tab of another kind that got its id', async () => {
      const registry = over(fakeHost().client, {
        tabs: memoryTabsStore([{ id: '0', kind: 'editor' }]),
      });
      const control = await dial(await serve(registry), 'control=1');
      control.send({ type: 'kill', id: '0', nonce: GEN_A });
      await control.settled();
      expect(registry.ids()).toEqual(['0']);
      control.send({ type: 'kill', id: '0' });
      await control.settled();
      expect(registry.ids()).toEqual([]);
    });

    it('closes no terminal for a window that names none, which gets the list', async () => {
      const host = fakeHost([KEY]);
      const registry = over(host.client, { tabs: saved() });
      const control = await dial(await serve(registry), 'control=1');
      await control.has('sessions');
      const heard = control.heard.length;
      control.send({ type: 'kill', id: '0' });
      await control.settled();
      expect(control.heard.slice(heard)).toEqual(['sessions', 'pong']);
      expect([registry.ids(), host.sent]).toEqual([['0'], []]);
    });

    it('leaves the terminal that got the id of an editor while its window asked', async () => {
      const host = fakeHost();
      const registry = over(host.client, { tabs: memoryTabsStore([{ id: '0', kind: 'editor' }]) });
      const port = await serve(registry);
      const [asking, other] = [await dial(port, 'control=1'), await dial(port, 'control=1')];
      await Promise.all([asking.has('sessions'), other.has('sessions')]);
      other.send({ type: 'kill', id: '0' });
      await other.settled();
      const pane = await dial(port, 'session=0&nonce=');
      await until(() => host.requests.length === 1);
      host.started(genOf(host));
      await pane.has('snapshot');
      const started = [...host.sent];
      asking.send({ type: 'kill', id: '0' });
      await asking.settled();
      expect(registry.kindOf('0')).toBe('terminal');
      expect(host.sent).toEqual(started);
    });
  });

  describe('what a pane types before its shell runs', () => {
    /** A pane whose shell the host was asked for and has not started. */
    const starting = async () => {
      const host = fakeHost();
      const registry = over(host.client, { tabs: saved() });
      const port = await serve(registry);
      const pane = await dial(port, OWN);
      await until(() => host.requests.length === 1);
      const type = (input: string) => pane.ws.send(Buffer.from(input));
      const written = () => host.sent.filter((line) => line.startsWith('write'));
      return { host, registry, port, pane, type, written };
    };

    it('reaches the shell once, in order and before what comes later', async () => {
      const { host, pane, type } = await starting();
      type('ls');
      pane.send({ type: 'resize', cols: 100, rows: 30 });
      type('\x1b[?62;4;9;22c');
      type(' -l\r');
      await pane.settled();
      expect(host.sent).toEqual([`spawn 0/${GEN_A}`]);
      host.started(KEY);
      await pane.has('snapshot');
      type('x');
      await pane.settled();
      expect(host.sent.slice(1)).toEqual([
        `write 0/${GEN_A} ls -l\r`,
        `resize 0/${GEN_A} 100x30`,
        `write 0/${GEN_A} x`,
      ]);
    });

    it('waits for the closed shell that still has the id, and goes to the new one', async () => {
      const host = fakeHost([KEY]);
      const registry = over(host.client, { tabs: saved() });
      const port = await serve(registry);
      registry.kill('0');
      const pane = await dial(port, 'session=0&nonce=');
      pane.ws.send(Buffer.from('make\r'));
      await pane.settled();
      expect(host.requests).toEqual([]);
      host.exit(KEY);
      await until(() => host.requests.length === 1);
      const next = genOf(host);
      host.started(next);
      await pane.has('snapshot');
      expect(host.sent.filter((line) => line.startsWith('write'))).toEqual([
        `write 0/${next.gen} make\r`,
      ]);
    });

    it('is dropped when the shell does not start, and Reconnect types nothing of it', async () => {
      const { host, port, pane, type, written } = await starting();
      type('rm -r build\r');
      await pane.settled();
      host.failed(KEY, 'no such shell');
      await pane.has('spawnFailed');
      const again = await dial(port, OWN);
      await until(() => host.requests.length === 2);
      host.started(KEY);
      await again.has('snapshot');
      expect(written()).toEqual([]);
    });

    /** Has the pane show another tab, which ends its socket. */
    const leave = async (pane: Awaited<ReturnType<typeof dial>>) => {
      await pane.settled();
      pane.ws.close();
      await pane.has('closed 1005');
    };

    it('is the terminal’s: the shell gets it from a pane that left, and only once', async () => {
      const { host, port, pane, type, written } = await starting();
      type('make\r');
      await leave(pane);
      host.started(KEY);
      await settle();
      expect(written()).toEqual([`write 0/${GEN_A} make\r`]);
      const again = await dial(port, OWN);
      await again.has('snapshot');
      expect(written()).toHaveLength(1);
    });

    it('waits for the closed shell that still has the id after its pane left, too', async () => {
      const host = fakeHost([KEY]);
      const registry = over(host.client, { tabs: saved() });
      const port = await serve(registry);
      registry.kill('0');
      const pane = await dial(port, 'session=0&nonce=');
      pane.ws.send(Buffer.from('make\r'));
      await leave(pane);
      host.exit(KEY);
      await until(() => host.requests.length === 1);
      const next = genOf(host);
      host.started(next);
      await settle();
      expect(host.sent.filter((line) => line.startsWith('write'))).toEqual([
        `write 0/${next.gen} make\r`,
      ]);
    });

    it('keeps its order over the panes that sent it', async () => {
      const { host, port, pane, type, written } = await starting();
      type('ma');
      await leave(pane);
      const [second, third] = [await dial(port, OWN), await dial(port, OWN)];
      for (const [from, input] of [
        [third, 'k'],
        [second, 'e'],
        [third, '\r'],
      ] as const) {
        from.ws.send(Buffer.from(input));
        await from.settled();
      }
      host.started(KEY);
      await third.has('snapshot');
      third.ws.send(Buffer.from('x'));
      await third.settled();
      expect(written()).toEqual([`write 0/${GEN_A} make\r`, `write 0/${GEN_A} x`]);
    });

    it('is joined by what the pane types that comes back while the new terminal is made', async () => {
      const host = fakeHost([KEY]);
      const registry = over(host.client, { tabs: saved() });
      const port = await serve(registry);
      registry.kill('0');
      const pane = await dial(port, 'session=0&nonce=');
      const key = { id: '0', gen: await pane.named() };
      pane.ws.send(Buffer.from('ma'));
      await leave(pane);
      const again = await dial(port, `session=0&nonce=${key.gen}`);
      again.ws.send(Buffer.from('ke'));
      await again.settled();
      host.exit(KEY);
      await until(() => host.requests.length === 1);
      again.ws.send(Buffer.from('\r'));
      await again.settled();
      host.started(key);
      await again.has('snapshot');
      expect(host.sent.filter((line) => line.startsWith('write'))).toEqual([
        `write 0/${key.gen} make\r`,
      ]);
    });

    it.each(['shows it', 'left'])(
      'is dropped when the terminal was closed meanwhile, where its pane %s',
      async (where) => {
        const { host, registry, port, pane, type, written } = await starting();
        type('rm -r build\r');
        if (where === 'left') await leave(pane);
        else await pane.settled();
        registry.kill('0');
        const other = await dial(port, 'session=0&nonce=');
        other.ws.send(Buffer.from('ls\r'));
        await other.settled();
        host.started(KEY);
        host.exit(KEY);
        await until(() => host.requests.length === 2);
        const next = genOf(host, 1);
        host.started(next);
        await other.has('snapshot');
        expect(written()).toEqual([`write 0/${next.gen} ls\r`]);
      },
    );

    describe('when the connection to the host is lost as it starts', () => {
      it('reaches the shell the host has started, once', async () => {
        const { host, registry, port, pane, type } = await starting();
        type('make\r');
        await pane.settled();
        registry.suspend();
        const next = fakeHost([KEY]);
        registry.adopt(next.client);
        const again = await dial(port, OWN);
        await again.has('snapshot');
        host.started(KEY);
        await settle();
        expect([...host.sent, ...next.sent].filter((line) => line.startsWith('write'))).toEqual([
          `write 0/${GEN_A} make\r`,
        ]);
      });

      it('is dropped where the host has none, and the shell of a later attach gets nothing of it', async () => {
        const { registry, port, pane, type } = await starting();
        type('rm -r build\r');
        await pane.settled();
        registry.suspend();
        const next = fakeHost();
        registry.adopt(next.client);
        const again = await dial(port, OWN);
        await until(() => next.requests.length === 1);
        next.started(KEY);
        await again.has('snapshot');
        expect(next.sent).toEqual([`spawn 0/${GEN_A}`]);
      });
    });

    it('ends before the frame that brings it over 64 KB, which nothing follows', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { host, pane, type, written } = await starting();
      const fits = 'a'.repeat(64 * 1024);
      for (const input of [fits, 'b', 'c']) type(input);
      await pane.settled();
      host.started(KEY);
      await pane.has('snapshot');
      type('d');
      await pane.settled();
      expect(written()).toEqual([`write 0/${GEN_A} ${fits}`, `write 0/${GEN_A} d`]);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('has those 64 KB once, however many panes send it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { host, port, pane, type, written } = await starting();
      const fits = 'a'.repeat(64 * 1024);
      type(fits);
      await leave(pane);
      const again = await dial(port, OWN);
      again.ws.send(Buffer.from('b'));
      await again.settled();
      host.started(KEY);
      await again.has('snapshot');
      expect(written()).toEqual([`write 0/${GEN_A} ${fits}`]);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  it('gives the shell the last grid sent while its attach waited', async () => {
    const registry = over(null, { tabs: saved() });
    const pane = await dial(await serve(registry), OWN);
    pane.send({ type: 'resize', cols: 100, rows: 30 });
    pane.send({ type: 'resize', cols: 120, rows: 40 });
    await pane.read();
    const host = fakeHost();
    registry.adopt(host.client);
    await until(() => host.requests.length === 1);
    host.started(KEY);
    await until(() => host.sent.length > 1);
    expect(host.sent).toEqual([`spawn 0/${GEN_A}`, `resize 0/${GEN_A} 120x40`]);
  });

  it('tells a pane why its shell did not start before anything of a shell', async () => {
    const ring = Buffer.from('old screen\r\n').toString('base64');
    const restore = memoryRestoreStore({ '0': { ...snap('htop', GEN_A), ring } });
    const host = fakeHost();
    const registry = over(host.client, { restore, tabs: saved() });
    const pane = await dial(await serve(registry), OWN);
    await until(() => host.requests.length === 1);
    host.failed(KEY, 'no such shell');
    await until(() => pane.heard.some((line) => line.startsWith('closed')));
    expect(pane.heard.at(-2)).toBe('spawnFailed');
    expect(pane.heard.filter((line) => /^(data|snapshot|exit)/.test(line))).toEqual([]);
    expect(registry.ids()).toEqual(['0']);
  });

  it('gives a pane the screen of its shell, an empty one too, so it drops the one before', async () => {
    const host = fakeHost();
    const registry = over(host.client, { tabs: saved() });
    const port = await serve(registry);
    const pane = await dial(port, OWN);
    await until(() => host.requests.length === 1);
    host.started(KEY);
    await pane.has('data ');
    expect(pane.heard.slice(-2)).toEqual(['snapshot', 'data ']);
    host.output(KEY, 'hi');
    await pane.has('data hi');
    const again = await dial(port, OWN);
    await again.has('data hi');
    expect(again.heard.slice(-2)).toEqual(['snapshot', 'data hi']);
  });

  it('sends a screen to no socket that shows no terminal', async () => {
    const registry = over(fakeHost().client, {
      tabs: memoryTabsStore([{ id: '0', kind: 'editor' }]),
    });
    const port = await serve(registry);
    for (const query of ['control=1', 'session=0', 'session=5&kind=web']) {
      const socket = await dial(port, query);
      await socket.has('sessions');
      await socket.settled();
      expect(socket.heard.filter((line) => /^(data|snapshot)/.test(line))).toEqual([]);
    }
  });

  it('types what a pane sends, but not the answer to a device query, which the server gives', async () => {
    const host = fakeHost([KEY]);
    const port = await serve(over(host.client, { tabs: saved() }));
    const pane = await dial(port, 'session=0');
    await pane.has('snapshot');
    for (const input of [
      'a',
      '\x1b[?62;4;9;22c',
      '\x1b[?1;2c',
      '\x1b[?6c!',
      '\x1b[>0;276;0c',
      'b',
    ]) {
      pane.ws.send(Buffer.from(input));
    }
    await until(() => host.sent.length >= 4);
    await pane.settled();
    expect(host.sent).toEqual(
      ['a', '\x1b[?6c!', '\x1b[>0;276;0c', 'b'].map((input) => `write 0/${GEN_A} ${input}`),
    );
  });

  it('tells a pane only that its terminal is gone when the shell ended before it was attached', async () => {
    const host = fakeHost();
    const pane = await dial(await serve(over(host.client, { tabs: saved() })), OWN);
    await until(() => host.requests.length === 1);
    host.started(KEY);
    host.output(KEY, 'bye');
    host.exit(KEY);
    await until(() => pane.heard.some((line) => line.startsWith('closed')));
    expect(pane.heard).toEqual(['opened', 'exit', 'closed 1005']);
  });

  it('shows a pane nothing of a shell whose connection was lost as it started', async () => {
    const host = fakeHost();
    const registry = over(host.client, { tabs: saved() });
    const pane = await dial(await serve(registry), OWN);
    await until(() => host.requests.length === 1);
    // One read of the host's socket brought all of this.
    host.started(KEY);
    host.output(KEY, 'stale');
    registry.suspend();
    await pane.settled();
    expect(pane.heard).toEqual(['opened', 'pong']);
    registry.adopt(fakeHost([KEY]).client);
    await pane.has('closed 1012');
    expect(pane.heard).toEqual(['opened', 'pong', 'closed 1012']);
  });

  it('makes panes attach again after a lost connection, and drops what was typed meanwhile', async () => {
    const host = fakeHost([{ ...KEY, ring: Buffer.from('one') }]);
    const registry = over(host.client, { tabs: saved() });
    const port = await serve(registry);
    const [control, pane] = [await dial(port, 'control=1'), await dial(port, 'session=0')];
    await Promise.all([control.has('sessions'), pane.has('data one')]);
    registry.suspend();
    pane.ws.send(Buffer.from('x'));
    await pane.settled();
    const late = await dial(port, 'session=0');
    await late.read();
    expect(late.heard).toEqual([]);
    const again = fakeHost([{ ...KEY, ring: Buffer.from('one two') }]);
    registry.adopt(again.client);
    await Promise.all([pane.has('closed 1012'), late.has('data one two')]);
    await control.settled();
    expect(control.heard.at(-2)).toBe('sessions');
    expect([...host.sent, ...again.sent]).toEqual([]);
    late.ws.send(Buffer.from('y'));
    await until(() => again.sent.length > 0);
    expect(again.sent).toEqual([`write 0/${GEN_A} y`]);
  });
});

describe('clean shutdown', () => {
  const stopping = (
    host: ReturnType<typeof fakeHost>,
    closed: Promise<void>,
    config: Partial<AppConfig> = {},
    landed = () => true,
  ) => {
    const events: string[] = [];
    const restore = memoryRestoreStore();
    const tabs = memoryTabsStore([terminal('0', GEN_A)]);
    const registry = over(host.client, { restore, tabs, config });
    const store = (label: string) => ({
      flush: () => {
        events.push(`flush ${label}`);
        return landed();
      },
    });
    const shutdown = createShutdown({
      registry,
      restoreSessions: true,
      detachHost: () => host.client.detach(),
      app: { closeSockets: () => events.push('sockets'), close: () => closed },
      stores: [store('groups'), store('tabs')],
      startSuccessor: () => events.push('successor'),
      exit: (code) => events.push(`exit ${code}`),
    });
    return { events, restore, shutdown, tabs };
  };

  it('saves the terminals, leaves their shells to the host, and exits once', async () => {
    const host = fakeHost([{ id: '0', gen: GEN_A, ring: Buffer.from('screen') }]);
    const { events, restore, shutdown } = stopping(host, Promise.resolve());
    shutdown('signal');
    shutdown('signal');
    // Closing a server without a host process ends its shells, which closes no tab.
    host.exit({ id: '0', gen: GEN_A });
    await settle();
    expect(host.sent).toEqual(['detach']);
    expect(Buffer.from(restore.load('0')!.ring!, 'base64').toString()).toBe('screen');
    expect(events).toEqual(['sockets', 'flush groups', 'flush tabs', 'exit 0']);
  });

  it('writes what was renamed just before', async () => {
    fakeClock();
    const dir = scratch();
    const stores = { tabs: createTabsStore(dir), groups: createGroupsStore(dir) };
    const registry = over(fakeHost([{ id: '0', gen: GEN_A }]).client, stores);
    const exit = vi.fn();
    const shutdown = createShutdown({
      registry,
      restoreSessions: true,
      detachHost: () => {},
      app: { closeSockets: () => {}, close: () => Promise.resolve() },
      stores: [stores.groups, stores.tabs],
      startSuccessor: () => {},
      exit,
    });
    registry.updateTab('0', { name: 'new' });
    shutdown('signal');
    await settle();
    expect(exit).toHaveBeenCalledWith(0);
    expect(stores.tabs.load()).toEqual([terminal('0', GEN_A, { name: 'new' })]);
  });

  it('closes no idle terminal while it stops', () => {
    fakeClock();
    const host = fakeHost([{ id: '0', gen: GEN_A }]);
    const { restore, shutdown, tabs } = stopping(host, new Promise(() => {}), {
      idleTimeoutMs: 60_000,
    });
    vi.advanceTimersByTime(59_000);
    shutdown('signal');
    vi.advanceTimersByTime(2000);
    expect(host.sent).toEqual(['detach']);
    expect(restore.ids()).toEqual(['0']);
    expect(tabs.snapshot()).toEqual([terminal('0', GEN_A)]);
  });

  it('starts one successor after an unsupervised update, even past the deadline', async () => {
    fakeClock();
    vi.stubEnv('INVOCATION_ID', undefined);
    vi.stubEnv('PALMUX_SUPERVISED', undefined);
    let finish = (): void => {};
    const held = new Promise<void>((done) => {
      finish = done;
    });
    const { events, shutdown } = stopping(fakeHost(), held);
    shutdown('update');
    await vi.advanceTimersByTimeAsync(2999);
    expect(events).toEqual(['sockets']);
    await vi.advanceTimersByTimeAsync(1);
    const ended = ['sockets', 'flush groups', 'flush tabs', 'successor', 'exit 0'];
    expect(events).toEqual(ended);
    finish();
    await settle();
    expect(events).toEqual(ended);
  });

  it('starts the successor only once the tabs are on disk', async () => {
    fakeClock();
    vi.stubEnv('INVOCATION_ID', undefined);
    vi.stubEnv('PALMUX_SUPERVISED', undefined);
    let full = true;
    const { events, shutdown } = stopping(fakeHost(), Promise.resolve(), {}, () => !full);
    shutdown('update');
    await settle();
    expect(events).toEqual(['sockets', 'flush groups']);
    full = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(events.slice(2)).toEqual(['flush groups', 'flush tabs', 'successor', 'exit 0']);
  });

  it('ends without a successor, and says why, when the tabs cannot be saved', async () => {
    fakeClock();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('INVOCATION_ID', undefined);
    vi.stubEnv('PALMUX_SUPERVISED', undefined);
    const { events, shutdown } = stopping(fakeHost(), new Promise(() => {}), {}, () => false);
    shutdown('update');
    // Before the five seconds after which the scripts give up on a server.
    await vi.advanceTimersByTimeAsync(4500);
    expect(events.filter((event) => event !== 'flush groups')).toEqual(['sockets', 'exit 1']);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it.each(['INVOCATION_ID', 'PALMUX_SUPERVISED'])(
    'leaves the restart after an update to the supervisor that sets %s',
    async (variable) => {
      vi.stubEnv('INVOCATION_ID', undefined);
      vi.stubEnv('PALMUX_SUPERVISED', undefined);
      vi.stubEnv(variable, '1');
      const { events, shutdown } = stopping(fakeHost(), Promise.resolve());
      shutdown('update');
      await settle();
      expect(events).toEqual(['sockets', 'flush groups', 'flush tabs', 'exit 0']);
    },
  );
});
