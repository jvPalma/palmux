// Which terminals this device shows as chat: one stored list, shared by every window of the origin.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabMeta } from '@palmux/shared';
import {
  isChatTab,
  onChatTabsStored,
  readChatTabs,
  settleChatTabs,
  writeChatTab,
} from './chat-tabs';

const KEY = 'palmux-chat-tabs';
const stored = (): unknown => JSON.parse(localStorage.getItem(KEY) ?? 'null');
const store = (value: unknown): void => localStorage.setItem(KEY, JSON.stringify(value));
const chats = (...names: string[]) => new Set(names);
const A = 'aaaa1111';
const B = 'bbbb2222';
const C = 'cccc3333';

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the stored list', () => {
  it('is empty at first, and reads back what was written', () => {
    expect(readChatTabs()).toEqual(chats());
    writeChatTab(chats(), { id: '3', nonce: A }, true);
    writeChatTab(chats(), { id: '4' }, true);
    expect(stored()).toEqual([A, '4']);
    expect(readChatTabs()).toEqual(chats(A, '4'));
  });

  it('forgives anything that is not a list of names', () => {
    localStorage.setItem(KEY, '{oops');
    expect(readChatTabs()).toEqual(chats());
    store({ 3: true });
    expect(readChatTabs()).toEqual(chats());
    store([A, 4, null, { id: '5', nonce: B }]);
    expect(readChatTabs()).toEqual(chats(A));
  });

  it('takes one change at a time, over what another window stored meanwhile', () => {
    const held = readChatTabs();
    store([B]); // another window
    expect(writeChatTab(held, { id: '3', nonce: A }, true)).toEqual(chats(B, A));
    expect(stored()).toEqual([B, A]);
    expect(writeChatTab(held, { id: '5', nonce: B }, false)).toEqual(chats(A));
    expect(stored()).toEqual([A]);
  });

  it('works for the session when storage refuses', () => {
    const denied = () => {
      throw new Error('denied');
    };
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
    expect(writeChatTab(readChatTabs(), { id: '3' }, true)).toEqual(chats('3'));
    expect(writeChatTab(chats('3', '4'), { id: '3' }, false)).toEqual(chats('4'));
  });

  it('holds the last thousand: nobody hears of a terminal that closes while no window is open', () => {
    const names = Array.from({ length: 1000 }, (_, i) => `${i + 10_000_000}`);
    store(names);
    const held = writeChatTab(readChatTabs(), { id: '3', nonce: A }, true);
    expect(stored()).toEqual([...names.slice(1), A]);
    expect(held).toEqual(readChatTabs());
  });
});

it.each([
  ['its own', [A], A, true],
  ['any under the id, while nothing names the terminal', ['3'], undefined, true],
  ['the one of another terminal', [B, '3'], A, false],
])('a tab is shown as chat for %s', (_label, kept, nonce, isShown) => {
  const tab = nonce === undefined ? { id: '3' } : { id: '3', nonce };
  expect(isChatTab(chats(...kept), tab)).toBe(isShown);
});

describe('a new list of the tabs', () => {
  const terminal = (id: string, nonce?: string): TabMeta => ({
    id,
    kind: 'terminal',
    ...(nonce === undefined ? {} : { nonce }),
  });
  const before = [terminal('3', A), terminal('4', B)];

  it.each([
    ['a tab that has closed', [terminal('4', B)]],
    ['a tab that is no terminal now', [{ id: '3', kind: 'editor' } as const, terminal('4', B)]],
    ['a tab with another terminal', [terminal('3', C), terminal('4', B)]],
  ])('ends the chat of %s, and of no other', (_label, listed) => {
    store([A, B]);
    expect(settleChatTabs(readChatTabs(), before, listed)).toEqual(chats(B));
    expect(stored()).toEqual([B]);
  });

  // The windows share the choice and each has a list of its own, which can be from before the terminal.
  it('keeps the one of a terminal that this window has not heard of', () => {
    store([A, C]);
    const held = readChatTabs();
    const write = vi.spyOn(localStorage, 'setItem');
    expect(settleChatTabs(held, before, before)).toBe(held);
    expect(settleChatTabs(held, [], [])).toBe(held);
    expect(write).not.toHaveBeenCalled();
  });

  it('goes by the tab where the server names no terminal', () => {
    store(['3', '4']);
    const held = readChatTabs();
    expect(settleChatTabs(held, [], [terminal('3'), terminal('4')])).toBe(held);
    expect(settleChatTabs(held, [], [{ id: '3', kind: 'editor' }, terminal('4')])).toEqual(
      chats('4'),
    );
  });

  it('leaves alone what another window chose since', () => {
    store([A]);
    const held = readChatTabs();
    store([A, C]);
    expect(settleChatTabs(held, before, [terminal('4', B)])).toEqual(chats(C));
    expect(stored()).toEqual([C]);
  });
});

it('tells of a change from another window, and of a cleared storage', () => {
  const heard: unknown[] = [];
  const stop = onChatTabsStored((tabs) => heard.push(tabs));
  store(['3']);
  window.dispatchEvent(new StorageEvent('storage', { key: 'palmux-sidebar' }));
  expect(heard).toEqual([]);
  window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
  stop();
  window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
  expect(heard).toEqual([chats('3'), chats()]);
});
