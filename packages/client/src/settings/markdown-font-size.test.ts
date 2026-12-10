// The markdown viewer's own size lives in a key of its own, and that is the whole point of
// the module: `useSettings` persists the entire `palmux-settings` object, so a window holding
// stale settings in memory would otherwise write an older copy over a size another window
// chose. These tests hold the two properties that follow from it: only an explicit write
// touches the key, and a write from another window (a `storage` event) is heard.

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FONT_SIZE_MAX, FONT_SIZE_MIN, loadSettings, notifySettingsChange, saveSettings } from './settings';
import {
  MARKDOWN_FONT_SIZE_KEY,
  onMarkdownFontSizeChange,
  readMarkdownFontSize,
  useMarkdownFontPx,
  useMarkdownFontSize,
  writeMarkdownFontSize,
} from './markdown-font-size';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** What another window's write looks like here: the key changes, then `storage` fires. */
const otherWindowWrites = (value: string | null): void => {
  if (value === null) localStorage.removeItem(MARKDOWN_FONT_SIZE_KEY);
  else localStorage.setItem(MARKDOWN_FONT_SIZE_KEY, value);
  window.dispatchEvent(new StorageEvent('storage', { key: MARKDOWN_FONT_SIZE_KEY, newValue: value }));
};

describe('the stored size', () => {
  it('is null until one is chosen', () => {
    expect(readMarkdownFontSize()).toBeNull();
  });

  it('reads back what was written, rounded and clamped to the terminal font range', () => {
    writeMarkdownFontSize(17);
    expect(readMarkdownFontSize()).toBe(17);
    writeMarkdownFontSize(16.6);
    expect(readMarkdownFontSize()).toBe(17);
    writeMarkdownFontSize(1);
    expect(readMarkdownFontSize()).toBe(FONT_SIZE_MIN);
    writeMarkdownFontSize(500);
    expect(readMarkdownFontSize()).toBe(FONT_SIZE_MAX);
  });

  it('removes the key when cleared, so "follow the terminal" is the absence of a value', () => {
    writeMarkdownFontSize(20);
    writeMarkdownFontSize(null);
    expect(localStorage.getItem(MARKDOWN_FONT_SIZE_KEY)).toBeNull();
    expect(readMarkdownFontSize()).toBeNull();
  });

  it('forgives anything that is not a number', () => {
    for (const junk of ['', '  ', 'big', 'NaN', '{"size":3}']) {
      localStorage.setItem(MARKDOWN_FONT_SIZE_KEY, junk);
      expect(readMarkdownFontSize(), JSON.stringify(junk)).toBeNull();
    }
    localStorage.setItem(MARKDOWN_FONT_SIZE_KEY, '9999');
    expect(readMarkdownFontSize()).toBe(FONT_SIZE_MAX);
  });

  it('reads as unset when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readMarkdownFontSize()).toBeNull();
  });

  it('survives a write that storage refuses, and still tells the listeners', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    const listener = vi.fn();
    const off = onMarkdownFontSizeChange(listener);
    expect(() => writeMarkdownFontSize(18)).not.toThrow();
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });
});

describe('the settings object cannot touch it', () => {
  it('keeps the size through whole-object saves of stale settings', () => {
    writeMarkdownFontSize(19);
    // A window that loaded its settings before the size was chosen saves them as they were.
    const stale = loadSettings();
    saveSettings({ ...stale, fontSize: stale.fontSize + 2 });
    saveSettings(stale);
    expect(readMarkdownFontSize()).toBe(19);
  });

  it('is not a field of the settings object, so a save never writes it', () => {
    writeMarkdownFontSize(19);
    const saved = JSON.stringify(loadSettings());
    expect(saved).not.toContain('markdown');
  });
});

describe('subscribing', () => {
  it('tells every same-window listener once per write', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = onMarkdownFontSizeChange(a);
    const offB = onMarkdownFontSizeChange(b);
    writeMarkdownFontSize(15);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    offA();
    writeMarkdownFontSize(16);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    offB();
  });

  it('hears another window through the storage event, and only for its own key', () => {
    const listener = vi.fn();
    const off = onMarkdownFontSizeChange(listener);
    window.dispatchEvent(new StorageEvent('storage', { key: 'palmux-settings', newValue: '{}' }));
    expect(listener).not.toHaveBeenCalled();
    otherWindowWrites('18');
    expect(listener).toHaveBeenCalledTimes(1);
    // localStorage.clear() reports a null key and clears this one too.
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    otherWindowWrites('19');
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('useMarkdownFontSize', () => {
  it('follows two writers: this window and another one', () => {
    const { result } = renderHook(() => useMarkdownFontSize());
    expect(result.current).toBeNull();
    act(() => writeMarkdownFontSize(16));
    expect(result.current).toBe(16);
    act(() => otherWindowWrites('21'));
    expect(result.current).toBe(21);
    // The other window cleared its choice: this one follows the terminal again.
    act(() => otherWindowWrites(null));
    expect(result.current).toBeNull();
  });
});

describe('useMarkdownFontPx', () => {
  it('follows the terminal plus one until a size is chosen', () => {
    const { result } = renderHook(() => useMarkdownFontPx());
    const terminal = loadSettings().fontSize;
    expect(result.current).toBe(terminal + 1);
    act(() => notifySettingsChange({ ...loadSettings(), fontSize: 20 }));
    expect(result.current).toBe(21);
  });

  it('stops following the terminal once chosen, and follows it again once cleared', () => {
    const { result } = renderHook(() => useMarkdownFontPx());
    act(() => writeMarkdownFontSize(12));
    expect(result.current).toBe(12);
    act(() => notifySettingsChange({ ...loadSettings(), fontSize: 30 }));
    expect(result.current).toBe(12);
    act(() => writeMarkdownFontSize(null));
    expect(result.current).toBe(31);
  });
});
