// A terminal this window asks for, until the list has it: the real App, pane, creation and connection
// over a server of a few lines, which keeps the rules of `SessionRegistry.place`. What is asked is what
// the server has in the end, and what this window shows. App.test.tsx stubs the pane, the pane's own
// tests stub App, and the defects were between the two: each took a list for the other's answer.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextFreeId, type TabMeta } from '@palmux/shared';
import { App } from './App';
import { resetTabFocus } from './session/tab-focus';
import { resetCreations } from './terminal/creating';
import { loadImageModule } from './terminal/image-module';

vi.mock('./panes/PaneHost', () => ({ PaneHost: () => null }));
vi.mock('./agent/ChatView', () => ({
  ChatView: ({ tabId, nonce }: { tabId: string; nonce?: string }) => (
    <div data-testid={`chat-${tabId}`} data-nonce={nonce} />
  ),
}));
// ── The server ────────────────────────────────────────────────────────────────
const sockets: FakeSocket[] = [];
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  readonly params: URLSearchParams;
  /** What was typed into its terminal. */
  readonly typed: string[] = [];
  constructor(url: string) {
    this.params = new URL(url).searchParams;
    sockets.push(this);
  }
  send(data: string | ArrayBuffer): void {
    if (typeof data !== 'string') this.typed.push(new TextDecoder().decode(data));
    else hear(JSON.parse(data) as { type: string; id: string; nonce?: string });
  }
  close(): void {
    this.readyState = 3;
  }
}

/** The tabs the server has. */
let tabs: TabMeta[] = [];
/** The tmux session each new terminal was made for, by its nonce. */
const tmuxOf = new Map<string, string | null>();
/** A server from before 2.0 names no terminals, and makes one for whoever attaches to a free id. */
let isOld = false;

const THEIRS = 'bbbb0001';
const terminal = (id: string, nonce = `aaaa000${id}`): TabMeta => ({ id, kind: 'terminal', nonce });
const isMine = ({ nonce }: TabMeta): boolean => nonce !== THEIRS && !nonce?.startsWith('aaaa000');

/** A close is for the terminal it names, and one of 1.4 for whatever has the id. */
const hear = (msg: { type: string; id: string; nonce?: string }): void => {
  if (msg.type !== 'kill') return;
  tabs = tabs.filter((tab) => tab.id !== msg.id || (!isOld && tab.nonce !== msg.nonce));
};
const say = (socket: FakeSocket, ...messages: object[]): void => {
  for (const message of messages) socket.onmessage?.({ data: JSON.stringify(message) });
};
const accept = (socket: FakeSocket, ...messages: object[]): void =>
  act(() => {
    socket.readyState = FakeSocket.OPEN;
    socket.onopen?.();
    say(socket, ...messages);
  });
const end = (socket: FakeSocket): void =>
  act(() => {
    socket.readyState = 3;
    socket.onclose?.({ code: 1006 });
  });
const READY = { type: 'ready', cols: 80, rows: 24, detachedWindows: true, answersDa1: true };
/** What a server from before 2.0 greets with. */
const OLD_READY = { ...READY, answersDa1: false };

const control = () => sockets.find((socket) => socket.params.has('control'))!;
/** A list of the tabs reaches this window: those there are, or those of an earlier moment. */
const list = (listed = tabs) => {
  const sent = isOld ? listed.map(({ nonce: _nonce, ...tab }) => tab) : listed;
  act(() => say(control(), { type: 'sessions', ids: [], tabs: sent, groups: [] }));
};
const waiting = () => sockets.filter((s) => s.readyState === 0 && !s.params.has('control'));
/** The server takes an attach. Its answer is on the way until what this returns is called. */
const attach = (socket: FakeSocket): (() => void) => {
  const [wanted, asked] = [socket.params.get('session')!, socket.params.get('new')];
  const nonce = asked ?? socket.params.get('nonce');
  let tab = tabs.find((t) => (isOld ? t.id === wanted : t.nonce === nonce));
  if (!tab && (isOld || asked)) {
    const ids = tabs.map((t) => t.id);
    const id = ids.includes(wanted) ? nextFreeId(ids) : wanted;
    tab = { id, kind: 'terminal', nonce: asked! };
    tabs = [...tabs, tab];
    tmuxOf.set(asked!, socket.params.get('tmux'));
  }
  if (!tab) return () => end(socket);
  const opened = { type: 'opened', id: tab.id, nonce: tab.nonce };
  return () => accept(socket, ...(isOld ? [OLD_READY] : [opened, READY]));
};
/** The server takes every attach there is, the ones that follow included, and says what it has. */
const serve = () => {
  for (let next = waiting()[0]; next; next = waiting()[0]) attach(next)();
  list();
};

// ── This window ───────────────────────────────────────────────────────────────
const boot = (ids: string[], { mobileMode = 'off', path = '/' } = {}) => {
  localStorage.setItem('palmux-settings', JSON.stringify({ mobileMode }));
  history.replaceState(null, '', path);
  tabs = ids.map((id) => terminal(id));
  render(<App />);
  accept(control(), isOld ? OLD_READY : READY);
  serve();
};
/** Ctrl+Alt+Shift+N: a new terminal, no chooser. */
const create = () =>
  fireEvent.keyDown(window, { key: 'n', ctrlKey: true, altKey: true, shiftKey: true });
const toggleChat = () => fireEvent.keyDown(window, { key: 'a', ctrlKey: true, altKey: true });
const press = (testId: string) => fireEvent.pointerDown(screen.getByTestId(testId), { button: 0 });
const strip = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid^="session-tab-"]')].map((pill) =>
    pill.dataset['testid']!.slice('session-tab-'.length),
  );
/** The tab each pane shows, by pane. */
const panes = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid^="term-pane-"]')].map((pane) => [
    pane.dataset['testid']!.slice('term-pane-'.length),
    pane.dataset['terminalTab'],
  ]);
const mine = () => tabs.filter(isMine);

beforeAll(loadImageModule);
beforeEach(() => {
  sockets.length = 0;
  tmuxOf.clear();
  isOld = false;
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('', { status: 503 })),
  );
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  resetCreations();
  resetTabFocus();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a new terminal whose id another window took', () => {
  it('is made though this window shows another tab by then', () => {
    boot(['0']);
    create();
    fireEvent.click(screen.getByTestId('session-tab-0'), { button: 0 });
    tabs = [...tabs, terminal('1', THEIRS)];
    serve();
    expect(mine()).toHaveLength(1);
    expect(strip()).toEqual(['0', '1', '2']);
    expect(panes()).toEqual([['p0', '0']]);
  });

  it('is made though a phone with no other tab has heard that window close its own', () => {
    boot([], { mobileMode: 'on' });
    create();
    tabs = [terminal('0', THEIRS)];
    const answer = attach(waiting()[0]!);
    list();
    tabs = tabs.filter(isMine);
    list();
    answer();
    serve();
    expect(mine()).toHaveLength(1);
    expect(panes()).toEqual([['p0', mine()[0]!.id]]);
  });
});

it('opens the tmux session that was chosen for it, whatever id it gets', async () => {
  const sessions = { available: true, sessions: [{ name: 'build', attached: false }] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url === '/tmux-sessions' ? Response.json(sessions) : new Response('', { status: 503 }),
    ),
  );
  boot(['0']);
  press('session-new');
  const row = await screen.findByTestId('dash-tmux-build');
  fireEvent.pointerDown(row, { button: 0 });
  fireEvent.pointerUp(row, { button: 0 });
  tabs = [...tabs, terminal('1', THEIRS)];
  serve();
  expect(mine().map(({ id, nonce }) => [id, tmuxOf.get(nonce!)])).toEqual([['2', 'build']]);
  expect(panes()).toEqual([['p0', '2']]);
});

// Two connections: what the control one brings can be older than what the terminal's own has asked for.
describe('a list from before the server made the terminal', () => {
  const EDITOR: TabMeta = { id: '1', kind: 'editor' };

  it('does not end the wait of its close', () => {
    boot(['0']);
    create();
    press('tab-close-1');
    const answer = attach(waiting()[0]!);
    list([terminal('0'), EDITOR]);
    answer();
    serve();
    expect(tabs).toEqual([terminal('0')]);
  });

  it('makes this window ask for no second one', () => {
    boot(['0']);
    create();
    const answer = attach(waiting()[0]!);
    list([terminal('0'), EDITOR]);
    answer();
    serve();
    expect(mine()).toHaveLength(1);
    expect(panes()).toEqual([['p0', '1']]);
  });

  it.each(['before', 'after'])('keeps it shown as chat, heard %s its name', (when) => {
    boot(['0']);
    create();
    toggleChat();
    expect(screen.getByTestId('chat-1')).toBeTruthy();
    const answer = attach(waiting()[0]!);
    const stale = [terminal('0'), terminal('1', THEIRS)];
    if (when === 'before') list(stale);
    answer();
    if (when === 'after') list(stale);
    serve();
    expect(screen.getByTestId('chat-1').dataset['nonce']).toBe(mine()[0]!.nonce);
  });
});

// Its own connection said which id it has. The list on the other one is older, and still names the tab that
// had the id before.
it('keeps its connection, and what is typed, over a list from before it that comes after its answer', () => {
  boot(['0']);
  create();
  const asking = waiting()[0]!;
  const answer = attach(asking);
  answer();
  const before = sockets.length;
  list([terminal('0'), terminal('1', THEIRS)]);
  list();
  expect(sockets).toHaveLength(before);
  expect(asking.readyState).toBe(FakeSocket.OPEN);
  expect(panes()).toEqual([['p0', '1']]);
});

it('is not closed later when its close was confirmed while the server was out of reach', () => {
  boot(['0']);
  create();
  attach(waiting()[0]!)();
  end(control());
  press('tab-close-1');
  expect(screen.getByText('Not connected — try again')).toBeTruthy();
  act(() => void window.dispatchEvent(new Event('online')));
  const again = waiting().find((s) => s.params.has('control')) ?? sockets.at(-1)!;
  accept(again, READY);
  act(() => say(again, { type: 'sessions', ids: [], tabs, groups: [] }));
  expect(mine()).toHaveLength(1);
});

it('goes back to the detached window that made it when no list had it before the lease was over', () => {
  const wid = 'wq3k9x2m1ab';
  boot([], { path: `/window/${wid}` });
  tabs = [{ ...terminal('0'), window: wid }];
  list();
  create();
  attach(waiting()[0]!)();
  const sent = vi.spyOn(FakeSocket.prototype, 'send');
  end(control());
  act(() => void window.dispatchEvent(new Event('online')));
  const again = sockets.findLast((s) => s.params.has('control'))!;
  accept(again, READY);
  tabs = tabs.map(({ window: _window, ...tab }) => tab);
  act(() => say(again, { type: 'sessions', ids: [], tabs, groups: [] }));
  const moves = sent.mock.calls.map(([d]) => String(d)).filter((d) => d.includes('moveToWindow'));
  expect(moves.map((d) => (JSON.parse(d) as { ids: string[] }).ids)).toEqual([['0', '1']]);
});

it('goes back to that window under the id the server gave it, too', () => {
  const wid = 'wq3k9x2m1ab';
  boot([], { path: `/window/${wid}` });
  tabs = [{ ...terminal('0'), window: wid }];
  list();
  create();
  const asking = waiting()[0]!;
  // The id is a closing shell's, which no list says.
  tabs = [{ ...terminal('0') }, { id: '2', kind: 'terminal', nonce: asking.params.get('new')! }];
  const sent = vi.spyOn(FakeSocket.prototype, 'send');
  end(control());
  act(() => void window.dispatchEvent(new Event('online')));
  const again = sockets.findLast((s) => s.params.has('control'))!;
  accept(again, READY);
  act(() => say(again, { type: 'sessions', ids: [], tabs, groups: [] }));
  const moves = sent.mock.calls.map(([d]) => String(d)).filter((d) => d.includes('moveToWindow'));
  expect(moves.map((d) => (JSON.parse(d) as { ids: string[] }).ids)).toEqual([['0', '2']]);
});

it('is closed at once when its answer has come and the list has not', () => {
  boot(['0']);
  create();
  attach(waiting()[0]!)();
  press('tab-close-1');
  expect(mine()).toEqual([]);
  list();
  expect(panes()).toEqual([['p0', '0']]);
});

it('is closed when it was made after a list that comes behind its answer', () => {
  boot(['0']);
  create();
  const before = tabs;
  const answer = attach(waiting()[0]!);
  press('tab-close-1');
  answer();
  list(before);
  list();
  expect(mine()).toEqual([]);
  expect(panes()).toEqual([['p0', '0']]);
});

it('is not taken back by its detached window when its close was confirmed before the answer', () => {
  const wid = 'wq3k9x2m1ab';
  boot([], { path: `/window/${wid}` });
  tabs = [{ ...terminal('0'), window: wid }];
  list();
  create();
  const answer = attach(waiting()[0]!);
  press('tab-close-1');
  end(control());
  answer();
  const sent = vi.spyOn(FakeSocket.prototype, 'send');
  act(() => void window.dispatchEvent(new Event('online')));
  const again = sockets.findLast((s) => s.params.has('control'))!;
  accept(again, READY);
  const both = tabs.map(({ window: _window, ...tab }) => tab);
  act(() => say(again, { type: 'sessions', ids: [], tabs: both, groups: [] }));
  const moves = sent.mock.calls.map(([d]) => String(d)).filter((d) => d.includes('moveToWindow'));
  expect(moves.map((d) => (JSON.parse(d) as { ids: string[] }).ids)).toEqual([['0']]);
});

it('is on the screen of a phone under an id that another window had when the list was lost', () => {
  tabs = [];
  boot(['0'], { mobileMode: 'on' });
  tabs = [...tabs, { ...terminal('1', THEIRS), window: 'wq3k9x2m1ab' }];
  list();
  // The other window closes that one and opens an editor, which this one does not hear.
  tabs = [terminal('0'), { id: '2', kind: 'editor' }];
  create();
  const nonce = waiting()[0]!.params.get('new')!;
  tabs = [...tabs, { id: '1', kind: 'terminal', nonce }];
  attach(waiting()[0]!)();
  list();
  expect(panes().map(([, tab]) => tab)).toEqual(['1']);
});

// The windows of a device store the choice in one list, and each hears of a terminal in its own time.
it('is left as the chat another window shows it as, by one that has not heard of it', () => {
  localStorage.setItem('palmux-chat-tabs', JSON.stringify([THEIRS]));
  boot(['0']);
  expect(JSON.parse(localStorage.getItem('palmux-chat-tabs')!)).toEqual([THEIRS]);
});

it('is one terminal, though the connection ends before the server has answered it', () => {
  boot(['0']);
  create();
  const asking = waiting()[0]!;
  attach(asking);
  end(asking);
  act(() => void window.dispatchEvent(new Event('online')));
  serve();
  expect(mine()).toHaveLength(1);
  expect(panes()).toEqual([['p0', '1']]);
});

describe('on a server from before 2.0, which names no terminals', () => {
  const ids = () => tabs.map((tab) => tab.id);
  const last = () => sockets.findLast((socket) => !socket.params.has('control'))!;
  beforeEach(() => {
    isOld = true;
  });

  it('a new terminal is made, kept across a lost connection and a reload, and closed', () => {
    boot(['0']);
    create();
    serve();
    expect(ids()).toEqual(['0', '1']);
    expect(panes()).toEqual([['p0', '1']]);

    end(last());
    act(() => void window.dispatchEvent(new Event('online')));
    serve();
    expect([last().params.get('session'), last().params.has('new')]).toEqual(['1', false]);

    cleanup();
    resetCreations();
    sockets.length = 0;
    render(<App />);
    accept(control(), OLD_READY);
    list();
    serve();
    expect(ids()).toEqual(['0', '1']);
    expect(panes()).toEqual([['p0', '1']]);

    press('tab-close-1');
    list();
    expect(ids()).toEqual(['0']);
    expect(panes()).toEqual([['p0', '0']]);
  });

  it('one that was closed before it was there takes none of another window along', () => {
    boot(['0']);
    create();
    press('tab-close-1');
    tabs = [...tabs, { ...terminal('1', THEIRS), window: 'wq3k9x2m1ab' }];
    list();
    expect(ids()).toEqual(['0', '1']);
    // Another main window's, under the id that this one would have taken next.
    tabs = [...tabs, terminal('2', THEIRS)];
    list();
    expect(ids()).toEqual(['0', '1', '2']);
    expect(waiting().filter((s) => s.params.has('new'))).toEqual([]);
  });

  it.each<[string, TabMeta]>([
    ['a terminal of another window', { ...terminal('1', THEIRS), window: 'wq3k9x2m1ab' }],
    ['an editor', { id: '1', kind: 'editor' }],
  ])('one whose id %s has got meanwhile is asked for again under a free one', (_what, winner) => {
    boot(['0']);
    create();
    const first = waiting()[0]!;
    tabs = [...tabs, winner];
    list();
    expect(first.readyState).toBe(3);
    expect(waiting().map((s) => s.params.get('session'))).toEqual(['2']);
    serve();
    expect(ids()).toEqual(['0', '1', '2']);
    expect(panes()).toEqual([['p0', '2']]);
  });

  it('keeps its tmux session when it was taken on another tab before the list said so', async () => {
    const sessions = { available: true, sessions: [{ name: 'build', attached: false }] };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/tmux-sessions' ? Response.json(sessions) : new Response('', { status: 503 }),
      ),
    );
    boot(['0']);
    press('session-new');
    const row = await screen.findByTestId('dash-tmux-build');
    fireEvent.pointerDown(row, { button: 0 });
    fireEvent.pointerUp(row, { button: 0 });
    const first = waiting()[0]!;
    tabs = [...tabs, { id: '1', kind: 'editor' }];
    attach(first)();
    list();
    expect(waiting().map((s) => [s.params.get('session'), s.params.get('tmux')])).toEqual([
      ['2', 'build'],
    ]);
  });

  it('one that was closed before it was there goes as it is listed', () => {
    boot(['0']);
    create();
    press('tab-close-1');
    expect(ids()).toEqual(['0']);
    serve();
    expect(ids()).toEqual(['0']);
  });
});
