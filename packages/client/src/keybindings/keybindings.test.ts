import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIONS,
  ACTION_LABELS,
  DEFAULT_BINDINGS,
  chordEq,
  chordFromEvent,
  findConflict,
  formatChord,
  loadBindings,
  matchAction,
  REVIEW_ACTIONS,
  resetBindings,
  saveBindings,
  type Action,
  type Chord,
} from './keybindings';

const kd = (key: string, mods: Partial<KeyboardEventInit> = {}): KeyboardEvent =>
  new KeyboardEvent('keydown', { key, ...mods });

afterEach(() => localStorage.clear());

describe('chord model', () => {
  it('chordFromEvent captures key + modifiers, lowercasing single chars', () => {
    expect(chordFromEvent(kd('P', { ctrlKey: true, shiftKey: true }))).toEqual({
      key: 'p',
      ctrl: true,
      shift: true,
    });
    expect(chordFromEvent(kd('Tab', { ctrlKey: true }))).toEqual({ key: 'Tab', ctrl: true });
  });

  it('chordEq treats missing modifiers as false and is case-insensitive on key', () => {
    expect(chordEq({ key: 'p', ctrl: true }, { key: 'P', ctrl: true })).toBe(true);
    expect(chordEq({ key: 'p', ctrl: true }, { key: 'p', ctrl: true, shift: true })).toBe(false);
  });

  it('formatChord renders a readable label', () => {
    expect(formatChord({ key: 'p', ctrl: true, shift: true })).toBe('Ctrl+Shift+P');
    expect(formatChord({ key: 'Tab', ctrl: true })).toBe('Ctrl+Tab');
  });
});

describe('matchAction', () => {
  it('resolves a bound chord to its action', () => {
    expect(matchAction(DEFAULT_BINDINGS, kd('p', { ctrlKey: true, shiftKey: true }))).toBe(
      'commandPalette',
    );
    expect(matchAction(DEFAULT_BINDINGS, kd(',', { ctrlKey: true }))).toBe('settings');
  });

  it('returns null for an unbound chord (so it falls through to xterm)', () => {
    // A plain arrow key must NOT be claimed — DECCKM/app-cursor mode is preserved.
    expect(matchAction(DEFAULT_BINDINGS, kd('ArrowUp'))).toBeNull();
    expect(matchAction(DEFAULT_BINDINGS, kd('a'))).toBeNull();
    expect(matchAction(DEFAULT_BINDINGS, kd('a', { ctrlKey: true }))).toBeNull();
  });

  it('ignores bare modifier presses', () => {
    expect(matchAction(DEFAULT_BINDINGS, kd('Control', { ctrlKey: true }))).toBeNull();
  });
});

describe('Alt+letter matches the physical key', () => {
  it('reads Option+Z (key Ω) as Alt+Z', () => {
    const e = new KeyboardEvent('keydown', { key: 'Ω', code: 'KeyZ', altKey: true });
    expect(chordFromEvent(e)).toEqual({ key: 'z', alt: true });
    expect(matchAction(DEFAULT_BINDINGS, e)).toBe('toggleWrap');
  });
  it('leaves Ctrl+Alt chords on e.key', () => {
    const e = new KeyboardEvent('keydown', { key: 'g', code: 'KeyG', altKey: true, ctrlKey: true });
    expect(chordFromEvent(e)).toEqual({ key: 'g', ctrl: true, alt: true });
  });
  it('leaves AltGr characters alone', () => {
    const e = new KeyboardEvent('keydown', { key: 'Ω', code: 'KeyZ', altKey: true });
    Object.defineProperty(e, 'getModifierState', { value: (k: string) => k === 'AltGraph' });
    expect(chordFromEvent(e).key).toBe('ω');
  });
});

describe('conflict detection', () => {
  it('finds an action already bound to a chord', () => {
    // settings is Ctrl+, — binding search to it should conflict.
    expect(findConflict(DEFAULT_BINDINGS, 'search', { key: ',', ctrl: true })).toBe('settings');
    expect(findConflict(DEFAULT_BINDINGS, 'settings', { key: ',', ctrl: true })).toBeNull();
  });
});

describe('persistence', () => {
  it('loads defaults when nothing stored', () => {
    expect(loadBindings()).toEqual(DEFAULT_BINDINGS);
  });

  // `toggleSplitOrientation` rotated the old two-slot pairing; panes have no orientation to flip,
  // so the action is gone. A device that bound it keeps the blob: `loadBindings` walks `ACTIONS`,
  // so the stale id is never read and the chord is free again.
  it('ignores a persisted binding for the removed toggleSplitOrientation action', () => {
    localStorage.setItem(
      'palmux-keybindings',
      JSON.stringify({ toggleSplitOrientation: { key: 'o', ctrl: true, shift: true } }),
    );
    const loaded = loadBindings();
    expect(loaded).toEqual(DEFAULT_BINDINGS);
    expect(Object.keys(loaded)).not.toContain('toggleSplitOrientation');
    expect(ACTIONS as readonly string[]).not.toContain('toggleSplitOrientation');
    expect(matchAction(loaded, kd('o', { ctrlKey: true, shiftKey: true }))).toBeNull();
  });

  it('round-trips a custom binding merged over defaults', () => {
    const custom = { ...DEFAULT_BINDINGS, newTab: { key: 'n', ctrl: true } };
    saveBindings(custom);
    const loaded = loadBindings();
    expect(loaded.newTab).toEqual({ key: 'n', ctrl: true });
    expect(loaded.settings).toEqual(DEFAULT_BINDINGS.settings);
  });

  it('reset clears storage and returns defaults', () => {
    saveBindings({ ...DEFAULT_BINDINGS, newTab: { key: 'n', ctrl: true } });
    expect(resetBindings()).toEqual(DEFAULT_BINDINGS);
    expect(loadBindings()).toEqual(DEFAULT_BINDINGS);
  });

  it('every action has a default binding', () => {
    for (const a of ACTIONS) expect(DEFAULT_BINDINGS[a]).toBeDefined();
  });
});

// Upload and download became RAIL actions when the desktop action cluster was
// retired. The rail could be hidden then (`sidebarRail: 'hidden'`, retired in
// batch 12 — the rail is always shown now), which left them with no route at all
// until these existed. Every action in the registry is in the command palette,
// so this stays a second route.
describe('upload and download are reachable without the rail', () => {
  it('are real actions with labels and default chords', () => {
    for (const a of ['uploadFile', 'downloadFile'] as const) {
      expect(ACTIONS).toContain(a);
      expect(ACTION_LABELS[a]).toBeTruthy();
      expect(DEFAULT_BINDINGS[a]).toBeTruthy();
    }
  });

  it('do not collide with an existing default chord', () => {
    for (const a of ['uploadFile', 'downloadFile'] as const) {
      expect(findConflict(DEFAULT_BINDINGS, a, DEFAULT_BINDINGS[a]), a).toBeNull();
    }
  });
});

// ── The review keys ──────────────────────────────────────────────────────────
//
// `matchAction` answers the first WIRED action whose chord matches, so two actions of one scope
// on one chord make the later one unreachable with no error anywhere. A review action and an
// action of the rest may share one: App wires the review actions only while a review is the
// active tab, and the other acts everywhere else. VS Code's own chord
// for Source Control (Ctrl+Shift+G) is `copyLastOutput` here, which is why the
// review keys are Ctrl+Alt+letters.

const chordKey = (c: Chord): string =>
  `${c.ctrl ? 'C' : ''}${c.alt ? 'A' : ''}${c.shift ? 'S' : ''}${c.meta ? 'M' : ''}-${c.key.toLowerCase()}`;

describe('every default chord is unique within its scope', () => {
  it('gives no two actions of one scope the same chord', () => {
    const seen = new Map<string, Action>();
    for (const a of ACTIONS) {
      const key = `${REVIEW_ACTIONS.has(a) ? 'review' : 'global'}:${chordKey(DEFAULT_BINDINGS[a])}`;
      expect(seen.has(key), `${a} collides with ${seen.get(key)} on ${key}`).toBe(false);
      seen.set(key, a);
    }
  });

  it('can reach every action: matchAction answers each one from its own chord while it is wired', () => {
    for (const a of ACTIONS) {
      const c = DEFAULT_BINDINGS[a];
      const event = kd(c.shift ? c.key.toUpperCase() : c.key, {
        ctrlKey: !!c.ctrl,
        altKey: !!c.alt,
        shiftKey: !!c.shift,
        metaKey: !!c.meta,
      });
      expect(
        matchAction(DEFAULT_BINDINGS, event, (x) => x === a),
        a,
      ).toBe(a);
    }
  });
});

// Ctrl+Alt+N is next file in a review and a new editor everywhere else; Shift is previous file
// and a new terminal (owner, 2026-12-02).
describe('a chord a review action shares with a global one', () => {
  const press = (key: string, shiftKey: boolean, reviewActive: boolean) =>
    matchAction(
      DEFAULT_BINDINGS,
      kd(key, { ctrlKey: true, altKey: true, shiftKey }),
      (a) => reviewActive || !REVIEW_ACTIONS.has(a),
    );

  it('is the review action while a review is the active tab', () => {
    expect(press('n', false, true)).toBe('scmNextFile');
    expect(press('N', true, true)).toBe('scmPrevFile');
  });

  it('opens a new editor or a new terminal on any other tab', () => {
    expect(press('n', false, false)).toBe('newEditorTab');
    expect(press('N', true, false)).toBe('newTerminalTab');
  });

  it('is the review action whatever order the actions are listed in', () => {
    // A user may rebind a global action that comes BEFORE the review ones onto a review chord.
    const rebound = { ...DEFAULT_BINDINGS, newTab: DEFAULT_BINDINGS.scmNextChange };
    const e = kd('j', { ctrlKey: true, altKey: true });
    expect(matchAction(rebound, e)).toBe('scmNextChange');
    expect(matchAction(rebound, e, (a) => !REVIEW_ACTIONS.has(a))).toBe('newTab');
  });

  it('is not a conflict when rebinding, but two global actions on one chord still are', () => {
    expect(findConflict(DEFAULT_BINDINGS, 'newEditorTab', DEFAULT_BINDINGS.scmNextFile)).toBeNull();
    expect(findConflict(DEFAULT_BINDINGS, 'scmNextFile', DEFAULT_BINDINGS.newEditorTab)).toBeNull();
    expect(findConflict(DEFAULT_BINDINGS, 'newTab', DEFAULT_BINDINGS.newTerminalTab)).toBe(
      'newTerminalTab',
    );
  });
});

describe('the sidebar, chat and Quick Open keys', () => {
  const expected: [Action, Chord, string][] = [
    ['toggleSidebar', { key: 'b', ctrl: true, alt: true }, 'Ctrl+Alt+B'],
    ['toggleChat', { key: 'a', ctrl: true, alt: true }, 'Ctrl+Alt+A'],
    ['quickOpen', { key: 'p', ctrl: true, alt: true }, 'Ctrl+Alt+P'],
  ];

  it.each(expected)('%s is a real action with a label, bound to %o', (action, chord, text) => {
    expect(ACTIONS).toContain(action);
    expect(ACTION_LABELS[action]).toBeTruthy();
    expect(DEFAULT_BINDINGS[action]).toEqual(chord);
    expect(formatChord(DEFAULT_BINDINGS[action])).toBe(text);
    expect(matchAction(DEFAULT_BINDINGS, kd(chord.key, { ctrlKey: true, altKey: true }))).toBe(
      action,
    );
  });

  // They act whatever tab is active, so a clash with a global action would be a dead chord.
  it('are global actions that conflict with nothing', () => {
    for (const [action, chord] of expected) {
      expect(REVIEW_ACTIONS.has(action), action).toBe(false);
      expect(findConflict(DEFAULT_BINDINGS, action, chord), action).toBeNull();
    }
  });

  it('leaves Ctrl+Shift+P to the command palette', () => {
    expect(matchAction(DEFAULT_BINDINGS, kd('P', { ctrlKey: true, shiftKey: true }))).toBe(
      'commandPalette',
    );
  });
});

describe('the review keys', () => {
  const expected: [Action, Chord, string][] = [
    ['openSourceControl', { key: 'g', ctrl: true, alt: true }, 'Ctrl+Alt+G'],
    ['scmNextChange', { key: 'j', ctrl: true, alt: true }, 'Ctrl+Alt+J'],
    ['scmPrevChange', { key: 'j', ctrl: true, alt: true, shift: true }, 'Ctrl+Alt+Shift+J'],
    ['scmNextFile', { key: 'n', ctrl: true, alt: true }, 'Ctrl+Alt+N'],
    ['scmPrevFile', { key: 'n', ctrl: true, alt: true, shift: true }, 'Ctrl+Alt+Shift+N'],
    ['scmReviewed', { key: 'Enter', ctrl: true, alt: true }, 'Ctrl+Alt+Enter'],
  ];

  it.each(expected)('%s is a real action with a label, bound to %o', (action, chord, text) => {
    expect(ACTIONS).toContain(action);
    expect(ACTION_LABELS[action]).toBeTruthy();
    expect(DEFAULT_BINDINGS[action]).toEqual(chord);
    expect(formatChord(DEFAULT_BINDINGS[action])).toBe(text);
  });

  it('resolves a keydown to each of them, Shift told apart from no Shift', () => {
    const press = (key: string, shiftKey = false) =>
      matchAction(DEFAULT_BINDINGS, kd(key, { ctrlKey: true, altKey: true, shiftKey }));
    expect(press('g')).toBe('openSourceControl');
    expect(press('j')).toBe('scmNextChange');
    expect(press('J', true)).toBe('scmPrevChange');
    expect(press('n')).toBe('scmNextFile');
    expect(press('N', true)).toBe('scmPrevFile');
    expect(press('Enter')).toBe('scmReviewed');
  });

  it('keeps Ctrl+Shift+G for copyLastOutput and Ctrl+Alt+K for downloadFile', () => {
    expect(matchAction(DEFAULT_BINDINGS, kd('g', { ctrlKey: true, shiftKey: true }))).toBe(
      'copyLastOutput',
    );
    expect(matchAction(DEFAULT_BINDINGS, kd('k', { ctrlKey: true, altKey: true }))).toBe(
      'downloadFile',
    );
  });

  it('survives a stored binding for another action: the defaults still merge in', () => {
    saveBindings({ ...DEFAULT_BINDINGS, newTab: { key: 'n', ctrl: true } });
    const loaded = loadBindings();
    expect(loaded.scmReviewed).toEqual(DEFAULT_BINDINGS.scmReviewed);
    expect(loaded.openSourceControl).toEqual(DEFAULT_BINDINGS.openSourceControl);
  });

  it('loads an older stored blob that has none of the new actions', () => {
    localStorage.setItem(
      'palmux-keybindings',
      JSON.stringify({ newTab: { key: 'n', ctrl: true } }),
    );
    const loaded = loadBindings();
    for (const [action, chord] of expected) expect(loaded[action]).toEqual(chord);
  });
});
