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
/** What is held for these: a tab with no nonce is one nothing has named the terminal of. */
const chats = (...tabs: Array<{ id: string; nonce?: string }>) =>
  new Map(tabs.map(({ id, nonce }) => [id, nonce]));
const A = 'aaaa1111';
const B = 'bbbb2222';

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
    expect(stored()).toEqual([{ id: '3', nonce: A }, '4']);
    expect(readChatTabs()).toEqual(chats({ id: '3', nonce: A }, { id: '4' }));
  });

  it('forgives anything that is not a list of tabs', () => {
    localStorage.setItem(KEY, '{oops');
    expect(readChatTabs()).toEqual(chats());
    store({ 3: true });
    expect(readChatTabs()).toEqual(chats());
    store(['3', 4, 'x', null, { id: 'x', nonce: A }, { id: '5', nonce: 7 }, { nonce: A }]);
    expect(readChatTabs()).toEqual(chats({ id: '3' }));
  });

  it('takes one change at a time, over what another window stored meanwhile', () => {
    const held = readChatTabs();
    store(['5']); // another window
    expect(writeChatTab(held, { id: '3' }, true)).toEqual(chats({ id: '5' }, { id: '3' }));
    expect(stored()).toEqual(['5', '3']);
    expect(writeChatTab(held, { id: '5' }, false)).toEqual(chats({ id: '3' }));
    expect(stored()).toEqual(['3']);
  });

  it('works for the session when storage refuses', () => {
    const denied = () => {
      throw new Error('denied');
    };
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
    expect(writeChatTab(readChatTabs(), { id: '3' }, true)).toEqual(chats({ id: '3' }));
    expect(writeChatTab(chats({ id: '3' }, { id: '4' }), { id: '3' }, false)).toEqual(
      chats({ id: '4' }),
    );
  });
});

it.each([
  ['its own', A, A, true],
  ['one stored before the terminal had a name', undefined, A, true],
  ['any, while nothing names the terminal', A, undefined, true],
  ['the one of another terminal', A, B, false],
])('a tab is shown as chat for %s', (_label, kept, nonce, isShown) => {
  const tab = nonce === undefined ? { id: '3' } : { id: '3', nonce };
  expect(isChatTab(new Map([['3', kept]]), tab)).toBe(isShown);
  expect(isChatTab(chats({ id: '4', nonce: A }), tab)).toBe(false);
});

describe('a new list of the tabs', () => {
  const terminal = (id: string, nonce?: string): TabMeta => ({
    id,
    kind: 'terminal',
    ...(nonce === undefined ? {} : { nonce }),
  });
  const none = () => false;

  it.each([
    ['a tab that has closed', [terminal('4', A)]],
    ['a tab that is no terminal now', [{ id: '3', kind: 'editor' } as const, terminal('4', A)]],
    ['a tab with another terminal', [terminal('3', B), terminal('4', A)]],
  ])('ends the chat of %s, and of no other', (_label, listed) => {
    store([
      { id: '3', nonce: A },
      { id: '4', nonce: A },
    ]);
    expect(settleChatTabs(readChatTabs(), listed, none)).toEqual(chats({ id: '4', nonce: A }));
    expect(stored()).toEqual([{ id: '4', nonce: A }]);
  });

  it('gives a chat of no named terminal the one under its tab, once', () => {
    store(['3']);
    const held = settleChatTabs(readChatTabs(), [terminal('3', A)], none);
    expect(held).toEqual(chats({ id: '3', nonce: A }));
    expect(stored()).toEqual([{ id: '3', nonce: A }]);
    expect(settleChatTabs(held, [terminal('3', B)], none)).toEqual(chats());
  });

  it('keeps the one of a terminal that is not listed yet', () => {
    store(['3', '4']);
    expect(settleChatTabs(readChatTabs(), [], (id) => id === '3')).toEqual(chats({ id: '3' }));
  });

  it.each([
    ['the same terminals', [terminal('3', A)], { id: '3', nonce: A }],
    ['a server that names none', [terminal('3')], { id: '3' }],
    ['one that names none any more', [terminal('3')], { id: '3', nonce: A }],
  ])('writes nothing, and changes nothing, with %s', (_label, listed, chat) => {
    writeChatTab(chats(), chat, true);
    const held = readChatTabs();
    const write = vi.spyOn(localStorage, 'setItem');
    expect(settleChatTabs(held, listed, none)).toBe(held);
    expect(write).not.toHaveBeenCalled();
  });

  it('leaves alone what another window chose since', () => {
    store([
      { id: '3', nonce: A },
      { id: '4', nonce: A },
    ]);
    const held = readChatTabs();
    store([
      { id: '3', nonce: B },
      { id: '5', nonce: A },
    ]);
    // The new terminal under 3 is a chat there already, and 5 is not in this window's list yet.
    expect(settleChatTabs(held, [terminal('3', B)], none)).toEqual(
      chats({ id: '3', nonce: B }, { id: '5', nonce: A }),
    );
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
  expect(heard).toEqual([chats({ id: '3' }), chats()]);
});
