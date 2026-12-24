// ── Tab metadata persistence ──────────────────────────────────────────────────
//
// <configDir>/tabs.json holds every tab's metadata so non-terminal tabs (and
// terminal names/colors) survive server restarts. PTY *processes* are never
// resurrected — a terminal entry only re-labels the slot when it respawns.
// The registry saves on every mutation (debounced); a corrupt or missing file
// restores nothing, matching the forgiving posture of extra-keys.json.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isGroupId, isTabId, isTabKind, type TabKind } from '@palmux/shared';
import { configDir } from './config';

export interface PersistedTab {
  id: string;
  kind: TabKind;
  name?: string;
  color?: string;
  url?: string;
  /** Tab-group membership (additive — an old server ignores it). */
  groupId?: string;
  /** Preview tab (review, or url-bearing editor). Additive — an old server ignores it. */
  preview?: true;
  /** Which terminal this record is: ids are recycled, a gen never. Additive. */
  gen?: string;
  /** Terminals only: what its shell starts with, until one has run. Additive. */
  command?: string;
  /** A closed terminal whose shell has not ended: unlisted, its id still taken. */
  closing?: true;
  /**
   * Beside `closing` only: the tab that has the id once the shell has ended. It is in here and not
   * a record of its own because an old server reads one record per id.
   */
  next?: PersistedTab;
}

/** Group metadata, persisted in a SIDECAR (groups.json) so tabs.json keeps its
 *  bare-array shape and an old server loads it unchanged. */
export interface PersistedGroup {
  id: string;
  name?: string;
  color: string;
}

interface ListStore<T> {
  /** Empty without a file, and for one that is not JSON. Throws for one that cannot be read. */
  load(): T[];
  /** Debounced persist; the latest snapshot wins. */
  save(list: T[]): void;
  /**
   * Write the pending list now. True when nothing is pending or it landed; a
   * list that could not be written stays pending.
   */
  flush(): boolean;
  /**
   * Keep what is pending and what is saved from here on in memory, because the file may belong to
   * another server. A flush still writes it, and so does process exit.
   */
  hold(): void;
  /** End a hold: what is pending is written on the debounce again. */
  resume(): void;
  /** Drop the pending list and write nothing from here on, process exit included. */
  discard(): void;
}

export type TabsStore = ListStore<PersistedTab>;
export type GroupsStore = ListStore<PersistedGroup>;

const SAVE_DEBOUNCE_MS = 150;

const GEN_RE = /^[0-9a-f]{8}$/;

/** Typed into a shell, where a control character ends or rewrites the line. */
const isCommandLine = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && !/[\x00-\x1f\x7f]/.test(v);

export const isGen = (v: unknown): v is string => typeof v === 'string' && GEN_RE.test(v);

function parsePersistedTab(item: unknown): PersistedTab | null {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  const id = rec['id'];
  if (!isTabId(id) || !isTabKind(rec['kind'])) return null;
  const gen = isGen(rec['gen']) ? rec['gen'] : undefined;
  // Without a gen nothing can tell which shell is being waited for.
  const closing = rec['closing'] === true && rec['kind'] === 'terminal' && gen !== undefined;
  const next = closing ? parsePersistedTab(rec['next']) : null;
  return {
    id,
    kind: rec['kind'],
    ...(typeof rec['name'] === 'string' && rec['name'] ? { name: rec['name'] } : {}),
    ...(typeof rec['color'] === 'string' && rec['color'] ? { color: rec['color'] } : {}),
    ...(typeof rec['url'] === 'string' && rec['url'] ? { url: rec['url'] } : {}),
    ...(isGroupId(rec['groupId']) ? { groupId: rec['groupId'] } : {}),
    ...(rec['preview'] === true &&
    (rec['kind'] === 'review' ||
      (rec['kind'] === 'editor' && typeof rec['url'] === 'string' && rec['url'] !== ''))
      ? { preview: true as const }
      : {}),
    ...(gen !== undefined ? { gen } : {}),
    ...(rec['kind'] === 'terminal' && isCommandLine(rec['command'])
      ? { command: rec['command'] }
      : {}),
    ...(closing ? { closing: true as const } : {}),
    ...(next && next.id === id && !next.closing ? { next } : {}),
  };
}

function parsePersistedTabs(raw: unknown): PersistedTab[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<string, PersistedTab>();
  for (const item of raw) {
    const tab = parsePersistedTab(item);
    if (tab && !out.has(tab.id)) out.set(tab.id, tab);
  }
  return [...out.values()];
}

function parsePersistedGroups(raw: unknown): PersistedGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: PersistedGroup[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!isGroupId(rec['id']) || seen.has(rec['id'])) continue;
    if (typeof rec['color'] !== 'string' || !rec['color']) continue;
    seen.add(rec['id']);
    out.push({
      id: rec['id'],
      color: rec['color'],
      ...(typeof rec['name'] === 'string' && rec['name'] ? { name: rec['name'] } : {}),
    });
  }
  return out;
}

/** A debounced, atomically-written JSON array file (temp + rename). */
function fileStore<T>(path: string, parse: (raw: unknown) => T[]): ListStore<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: T[] | null = null;
  let held = false;
  let discarded = false;

  const flush = (): boolean => {
    if (pending === null) return true;
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      // Kept pending: the next save, flush or exit tries again.
      return false;
    }
    pending = null;
    return true;
  };

  const schedule = (): void => {
    clearTimeout(timer);
    if (held || pending === null) return;
    timer = setTimeout(flush, SAVE_DEBOUNCE_MS);
    timer.unref?.();
  };

  // Best-effort flush on clean shutdown so a mutation right before exit lands.
  process.on('exit', flush);

  return {
    load(): T[] {
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
        throw error;
      }
      try {
        return parse(JSON.parse(text));
      } catch {
        return [];
      }
    },
    save(v: T[]): void {
      if (discarded) return;
      pending = v;
      schedule();
    },
    flush,
    hold(): void {
      held = true;
      clearTimeout(timer);
    },
    resume(): void {
      held = false;
      schedule();
    },
    discard(): void {
      discarded = true;
      clearTimeout(timer);
      pending = null;
    },
  };
}

/** File-backed store at <dir>/tabs.json (default: the palmux config dir). */
export function createTabsStore(dir?: string): TabsStore {
  return fileStore(join(dir ?? configDir(), 'tabs.json'), parsePersistedTabs);
}

/** Sidecar store at <dir>/groups.json — tab-group metadata. */
export function createGroupsStore(dir?: string): GroupsStore {
  return fileStore(join(dir ?? configDir(), 'groups.json'), parsePersistedGroups);
}

function memoryStore<T>(initial: T[]): ListStore<T> & { snapshot(): T[] } {
  let data = initial;
  let pending: T[] | null = null;
  let held = false;
  let discarded = false;
  const flush = (): boolean => {
    data = pending ?? data;
    pending = null;
    return true;
  };
  return {
    load: () => data,
    save: (list) => {
      if (discarded) return;
      pending = list;
      if (!held) flush();
    },
    flush,
    hold: () => {
      held = true;
    },
    resume: () => {
      held = false;
      flush();
    },
    discard: () => {
      discarded = true;
      pending = null;
    },
    snapshot: () => data,
  };
}

/** In-memory store for tests. */
export function memoryTabsStore(initial: PersistedTab[] = []): TabsStore & {
  snapshot(): PersistedTab[];
} {
  return memoryStore(initial);
}

/** In-memory groups store for tests. */
export function memoryGroupsStore(initial: PersistedGroup[] = []): GroupsStore & {
  snapshot(): PersistedGroup[];
} {
  return memoryStore(initial);
}
