// Which terminals this device shows as chat: one stored list, shared by every window of the origin.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onChatTabsStored, pruneChatTabs, readChatTabs, writeChatTab } from './chat-tabs';

const KEY = 'palmux-chat-tabs';
const stored = (): unknown => JSON.parse(localStorage.getItem(KEY) ?? 'null');
const store = (value: unknown): void => localStorage.setItem(KEY, JSON.stringify(value));

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the stored list', () => {
  it('is empty at first, and reads back what was written', () => {
    expect(readChatTabs()).toEqual(new Set());
    writeChatTab(new Set(), '3', true);
    expect(stored()).toEqual(['3']);
    expect(readChatTabs()).toEqual(new Set(['3']));
  });

  it('forgives anything that is not a list of tab ids', () => {
    localStorage.setItem(KEY, '{oops');
    expect(readChatTabs()).toEqual(new Set());
    store({ 3: true });
    expect(readChatTabs()).toEqual(new Set());
    store(['3', 4, 'x', null]);
    expect(readChatTabs()).toEqual(new Set(['3']));
  });

  it('takes one change at a time, over what another window stored meanwhile', () => {
    const held = readChatTabs();
    store(['5']); // another window
    expect(writeChatTab(held, '3', true)).toEqual(new Set(['5', '3']));
    expect(stored()).toEqual(['5', '3']);
    expect(writeChatTab(held, '5', false)).toEqual(new Set(['3']));
    expect(stored()).toEqual(['3']);
  });

  it('works for the session when storage refuses', () => {
    const denied = () => {
      throw new Error('denied');
    };
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
    expect(writeChatTab(readChatTabs(), '3', true)).toEqual(new Set(['3']));
    expect(writeChatTab(new Set(['3', '4']), '3', false)).toEqual(new Set(['4']));
  });
});

describe('closed tabs', () => {
  it('are forgotten, and what another window added since is not', () => {
    store(['3', '4']);
    const held = readChatTabs();
    store(['3', '4', '5']);
    expect(pruneChatTabs(held, (id) => id !== '3')).toEqual(new Set(['4', '5']));
    expect(stored()).toEqual(['4', '5']);
  });

  it('write nothing, and change nothing, when none is', () => {
    store(['3']);
    const held = readChatTabs();
    const write = vi.spyOn(localStorage, 'setItem');
    expect(pruneChatTabs(held, () => true)).toBe(held);
    expect(write).not.toHaveBeenCalled();
  });
});

it('tells of a change from another window, and of a cleared storage', () => {
  const heard: Array<ReadonlySet<string>> = [];
  const stop = onChatTabsStored((ids) => heard.push(ids));
  store(['3']);
  window.dispatchEvent(new StorageEvent('storage', { key: 'palmux-sidebar' }));
  expect(heard).toEqual([]);
  window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
  stop();
  window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
  expect(heard).toEqual([new Set(['3']), new Set()]);
});
