// ── Attention ─────────────────────────────────────────────────────────────────
// Which terminals want the owner: an agent waits, a program finished or rang.
// Held in memory only, because after a restart it would describe the past.

import type { AttentionState, TabAttention } from '@palmux/shared';

export interface Attn {
  state: AttentionState;
  message?: string;
  since: number;
  /** A visible, focused window has shown it, so no mark is drawn. */
  acked: boolean;
}

export interface PlaceView {
  /** The terminals that show the place now. */
  terminals: readonly string[];
  /** The tmux session name, which names a place that no terminal shows. */
  session?: string;
}

export interface EnteredAttention extends PlaceView {
  source: string;
  state: 'waiting' | 'done';
  message?: string;
}

export interface AttentionChange {
  /** A source that now waits or has finished while no window looks at it. */
  entered?: EnteredAttention;
  /** Sources that are gone, so whatever a listener keeps per source goes too. */
  forgotten?: readonly string[];
}

export interface AttentionDeps {
  onChange(change: AttentionChange): void;
  /** Where a `tab:`, `tty:` or `tmux:` place key shows now. */
  resolvePlace(placeKey: string): PlaceView;
  now?: () => number;
  log?: (line: string) => void;
}

export type Attention = ReturnType<typeof createAttention>;

const URGENCY: Record<AttentionState, number> = {
  none: 0,
  working: 1,
  bell: 2,
  done: 3,
  waiting: 4,
};

/** A message rides every tab-list broadcast, so a program cannot make it long. */
const MESSAGE_MAX = 500;

interface Source {
  attn: Attn;
  /** The place key; a terminal's own output has none. */
  place?: string;
}

export function createAttention({
  onChange,
  resolvePlace,
  now = Date.now,
  log = console.info,
}: AttentionDeps) {
  // Keyed `term:<id>` for a terminal's own output, by the place key for
  // `palmux notify`, and `agent:<reg>` for an agent session.
  const sources = new Map<string, Source>();
  // The ids each control socket shows, kept only while its window is visible and focused.
  const viewing = new Map<object, ReadonlySet<string>>();
  // Which terminal a `tty:` place was, because a removed terminal no longer resolves.
  const ttyOwners = new Map<string, string>();

  const viewOf = (key: string, place: string | undefined): PlaceView =>
    place === undefined ? { terminals: [key.slice('term:'.length)] } : resolvePlace(place);

  const watched = (id: string): boolean => [...viewing.values()].some((ids) => ids.has(id));

  function set(
    key: string,
    place: string | undefined,
    state: AttentionState,
    message: string | undefined,
    via: 'hook' | 'notify' | 'bel' | 'osc',
    event: boolean,
  ): void {
    const previous = sources.get(key)?.attn;
    // A tmux place names its server by the socket's path, which is the owner's own.
    const line = `palmux: attention ${key.replace(/^tmux:.*\//, 'tmux:')} ${state} via ${via}`;
    if (state === 'none') {
      if (!sources.delete(key)) return;
      log(line);
      onChange({});
      return;
    }
    const repeat = previous?.state === state;
    // An event counts again once the owner has seen the last one; anything else that
    // says the same twice says nothing new.
    if (repeat && (!event || !previous.acked)) return;
    // A bell carries no text, so it never hides a message that nobody has seen.
    if (state === 'bell' && previous?.state === 'done' && !previous.acked) return;
    const view = viewOf(key, place);
    const acked = view.terminals.some(watched);
    // A program that keeps ringing in a watched tab changes nothing anyone can see.
    if (repeat && acked) return;

    const text = message?.slice(0, MESSAGE_MAX);
    const said = text ? { message: text } : {};
    sources.set(key, {
      ...(place === undefined ? {} : { place }),
      attn: { state, ...said, since: now(), acked },
    });
    const owner = view.terminals[0];
    if (place?.startsWith('tty:') && owner !== undefined) ttyOwners.set(place, owner);
    log(line);
    onChange(
      !acked && (state === 'waiting' || state === 'done')
        ? { entered: { source: key, state, ...said, ...view } }
        : {},
    );
  }

  /** Mark as seen everything the terminals `ids` show; true when a mark went away. */
  function acknowledge(ids: readonly string[]): boolean {
    let changed = false;
    if (ids.length === 0) return changed;
    for (const [key, source] of sources) {
      if (source.attn.acked) continue;
      if (!viewOf(key, source.place).terminals.some((id) => ids.includes(id))) continue;
      sources.set(key, { ...source, attn: { ...source.attn, acked: true } });
      changed = true;
    }
    return changed;
  }

  function forget(keys: readonly string[]): void {
    const gone = new Set(keys);
    for (const [key, { place }] of sources) {
      if (place !== undefined && gone.has(place)) gone.add(key);
    }
    for (const key of gone) sources.delete(key);
    onChange({ forgotten: [...gone] });
  }

  return {
    watched,

    /** The state a terminal's own output set. */
    setTerminal(id: string, state: AttentionState, message?: string): void {
      set(`term:${id}`, undefined, state, message, state === 'bell' ? 'bel' : 'osc', true);
    },

    /** The state `palmux notify` set for a place. */
    setPlace(placeKey: string, state: AttentionState, message?: string): void {
      set(placeKey, placeKey, state, message, 'notify', true);
    },

    /**
     * An agent session's state; `reg` is its handle and `placeKey` is where it runs.
     * `asks` marks a permission request, which is a new question each time.
     */
    setAgent(
      reg: string,
      placeKey: string,
      state: AttentionState,
      message?: string,
      { asks = false }: { asks?: boolean } = {},
    ): void {
      set(`agent:${reg}`, placeKey, state, message, 'hook', asks);
    },

    /** An agent session's own state, which looking does not change. */
    agentAttention(reg: string): Attn | undefined {
      return sources.get(`agent:${reg}`)?.attn;
    },

    /** The most urgent unseen state among everything the terminal shows. */
    shownAttention(tabId: string): TabAttention | undefined {
      let top: Attn | undefined;
      for (const [key, { attn, place }] of sources) {
        if (attn.acked || !viewOf(key, place).terminals.includes(tabId)) continue;
        const rank = URGENCY[attn.state] - (top ? URGENCY[top.state] : 0);
        if (!top || rank > 0 || (rank === 0 && attn.since > top.since)) top = attn;
      }
      if (!top) return undefined;
      return { state: top.state, ...(top.message ? { message: top.message } : {}) };
    },

    /** What one control socket shows now. A closed socket reports nothing, not visible. */
    setViewing(socket: object, ids: readonly string[], visible: boolean): void {
      const before = viewing.get(socket);
      const shown = new Set(visible ? ids : []);
      if (shown.size > 0) viewing.set(socket, shown);
      else viewing.delete(socket);
      if (acknowledge([...shown].filter((id) => !before?.has(id)))) onChange({});
    },

    /** The owner typed or pressed in the pane that shows the terminal. */
    interact(tabId: string): void {
      if (acknowledge([tabId])) onChange({});
    },

    /** A place shows on other terminals than before, such as after a tmux `switch-client`. */
    placesChanged(): void {
      acknowledge([...viewing.values()].flatMap((ids) => Array.from(ids)));
      onChange({});
    },

    /** Every place that holds a state. */
    places(): string[] {
      const held = new Set<string>();
      for (const { place } of sources.values()) if (place !== undefined) held.add(place);
      return [...held];
    },

    forgetAgent(reg: string): void {
      forget([`agent:${reg}`]);
    },

    /** A pane or a tmux server is gone, with everything that ran at the place. */
    forgetPlace(placeKey: string): void {
      forget([placeKey]);
    },

    /** The terminal's record is removed; ids and ttys are recycled, so nothing stays. */
    forgetTerminal(tabId: string): void {
      // A window says what it shows only when that changes, so the next terminal with this id would
      // count as watched before any window has shown it.
      for (const [socket, ids] of viewing) {
        if (!ids.has(tabId)) continue;
        const left = new Set([...ids].filter((id) => id !== tabId));
        if (left.size > 0) viewing.set(socket, left);
        else viewing.delete(socket);
      }
      const places = [`tab:${tabId}`];
      for (const [place, id] of ttyOwners) {
        if (id !== tabId) continue;
        places.push(place);
        ttyOwners.delete(place);
      }
      forget([`term:${tabId}`, ...places]);
    },
  };
}
