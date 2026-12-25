// Heartbeat / zombie-socket detection: a mobile socket that dies on background
// keeps readyState OPEN, so `send` voids silently and no `close` fires (the
// terminal freezes). The client pings; a missed pong within the window must
// force the socket closed so the existing reconnect fires.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WsClient } from './ws';

const PING = JSON.stringify({ type: 'ping' });
const PONG = JSON.stringify({ type: 'pong' });

class MockWS {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static last: MockWS | null = null;
  static count = 0;

  readyState = MockWS.CONNECTING;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev?: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: unknown[] = [];

  constructor(public url: string) {
    MockWS.last = this;
    MockWS.count += 1;
  }
  send(data: unknown): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.readyState === MockWS.CLOSED) return;
    this.readyState = MockWS.CLOSED;
    this.onclose?.();
  }
  // test helpers
  accept(): void {
    this.readyState = MockWS.OPEN;
    this.onopen?.();
  }
  deliver(data: unknown): void {
    this.onmessage?.({ data });
  }
}

const openClient = () => {
  const c = new WsClient('ws://x/ws');
  c.connect();
  MockWS.last!.accept();
  return c;
};

describe('WsClient heartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWS.last = null;
    MockWS.count = 0;
    vi.stubGlobal('WebSocket', MockWS);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('pings after the heartbeat interval', () => {
    const c = openClient();
    const ws = MockWS.last!;
    expect(ws.sent).not.toContain(PING);
    vi.advanceTimersByTime(15000);
    expect(ws.sent).toContain(PING);
    c.destroy();
  });

  it('closes a zombie (no pong within the window) so reconnect fires', () => {
    const c = openClient();
    const ws = MockWS.last!;
    vi.advanceTimersByTime(15000); // ping sent
    vi.advanceTimersByTime(4000); // pong watchdog elapses with no reply
    expect(ws.readyState).toBe(MockWS.CLOSED);
    // onclose scheduled a reconnect → a new socket is created.
    vi.advanceTimersByTime(5000);
    expect(MockWS.count).toBeGreaterThan(1);
    c.destroy();
  });

  it('a pong keeps the socket alive (no close)', () => {
    const c = openClient();
    const ws = MockWS.last!;
    vi.advanceTimersByTime(15000); // ping
    ws.deliver(PONG); // liveness reply clears the watchdog
    vi.advanceTimersByTime(4000);
    expect(ws.readyState).toBe(MockWS.OPEN);
    c.destroy();
  });

  it('any inbound frame counts as liveness (not just pong)', () => {
    const c = openClient();
    const ws = MockWS.last!;
    vi.advanceTimersByTime(15000); // ping
    ws.deliver(new ArrayBuffer(4)); // a PTY data frame proves the socket is live
    vi.advanceTimersByTime(4000);
    expect(ws.readyState).toBe(MockWS.OPEN);
    c.destroy();
  });

  it('probes an OPEN socket when returning to the foreground', () => {
    const c = openClient();
    const ws = MockWS.last!;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(ws.sent).toContain(PING);
    c.destroy();
  });
});

describe('WsClient window messages', () => {
  beforeEach(() => {
    MockWS.last = null;
    MockWS.count = 0;
    vi.stubGlobal('WebSocket', MockWS);
  });
  afterEach(() => vi.unstubAllGlobals());

  const lastSent = (): unknown => JSON.parse(String(MockWS.last!.sent.at(-1)));

  it('sendCreateTab carries the window of a detached window', () => {
    const c = openClient();
    expect(c.sendCreateTab({ kind: 'editor', window: 'wq3k9x2m1a' })).toBe(true);
    expect(lastSent()).toEqual({ type: 'createTab', kind: 'editor', window: 'wq3k9x2m1a' });
    c.destroy();
  });

  it('sendCreateTab sends no window key for the main window', () => {
    const c = openClient();
    c.sendCreateTab({ kind: 'editor' });
    expect(lastSent()).toEqual({ type: 'createTab', kind: 'editor' });
    c.destroy();
  });

  it('sendMoveToWindow names the ids and the window, null being the main window', () => {
    const c = openClient();
    expect(c.sendMoveToWindow(['1', '3'], 'wq3k9x2m1a')).toBe(true);
    expect(lastSent()).toEqual({ type: 'moveToWindow', ids: ['1', '3'], window: 'wq3k9x2m1a' });
    c.sendMoveToWindow(['2'], null);
    expect(lastSent()).toEqual({ type: 'moveToWindow', ids: ['2'], window: null });
    c.destroy();
  });

  it('sendWindowClosing sends the bare message', () => {
    const c = openClient();
    expect(c.sendWindowClosing()).toBe(true);
    expect(lastSent()).toEqual({ type: 'windowClosing' });
    c.destroy();
  });

  // A theme named or linked travels as its source; the text of a pasted file has a field of its own.
  it('sendImportTheme carries the text of a pasted theme file, and no content key without one', () => {
    const c = openClient();
    expect(c.sendImportTheme('', 'palette = 0=#111111\n')).toBe(true);
    expect(lastSent()).toEqual({
      type: 'importTheme',
      source: '',
      content: 'palette = 0=#111111\n',
    });
    c.sendImportTheme('Dracula');
    expect(lastSent()).toEqual({ type: 'importTheme', source: 'Dracula' });
    c.destroy();
  });

  it('sendViewing and sendInteract say what the user looks at and touches', () => {
    const c = openClient();
    const tabs = [{ id: '1', nonce: '0a1b2c3d' }, { id: '3' }];
    expect(c.sendViewing(tabs, true)).toBe(true);
    expect(lastSent()).toStrictEqual({ type: 'viewing', tabs, visible: true });
    expect(c.sendInteract('1', '0a1b2c3d')).toBe(true);
    expect(lastSent()).toStrictEqual({ type: 'interact', id: '1', nonce: '0a1b2c3d' });
    expect(c.sendInteract('3')).toBe(true);
    expect(lastSent()).toStrictEqual({ type: 'interact', id: '3' });
    c.destroy();
  });

  it('sendKill names the terminal it is for, or the id alone when that is not known', () => {
    const c = openClient();
    expect(c.sendKill('3', '0a1b2c3d')).toBe(true);
    expect(lastSent()).toStrictEqual({ type: 'kill', id: '3', nonce: '0a1b2c3d' });
    expect(c.sendKill('3')).toBe(true);
    expect(lastSent()).toStrictEqual({ type: 'kill', id: '3' });
    c.destroy();
  });

  // A frame the socket could not take must say so: `pagehide` and a move both need to know.
  it('answers false when the socket is not open', () => {
    const c = new WsClient('ws://x/ws');
    c.connect(); // never accepted: still CONNECTING
    expect(c.sendMoveToWindow(['1'], null)).toBe(false);
    expect(c.sendWindowClosing()).toBe(false);
    expect(MockWS.last!.sent).toEqual([]);
    c.destroy();
  });
});

describe('WsClient reconnecting', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWS.last = null;
    MockWS.count = 0;
    vi.stubGlobal('WebSocket', MockWS);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** The server ends the connection; the client's backoff then runs out. */
  const serverCloses = (code: number) => {
    const ws = MockWS.last!;
    ws.readyState = MockWS.CLOSED;
    ws.onclose?.({ code });
    vi.advanceTimersByTime(5000);
  };

  // 1012 is a restarting server, 1013 one that is not ready yet: both come back.
  it.each([1012, 1013])('reconnects after a close with code %i', (code) => {
    const c = openClient();
    serverCloses(code);
    expect(MockWS.count).toBe(2);
    c.destroy();
  });

  // A closing handshake with a network that is gone can wait for many seconds. The connection is over
  // for whoever listens as soon as another one takes its place, and what it says later is not the new one's.
  it('says a connection has closed that it replaces before the browser said so, and says it once', () => {
    const c = openClient();
    const closed = vi.fn();
    c.onClose(closed);
    const old = MockWS.last!;
    old.readyState = MockWS.CLOSING;
    window.dispatchEvent(new Event('online'));
    expect(MockWS.count).toBe(2);
    expect(closed).toHaveBeenCalledTimes(1);
    MockWS.last!.accept();
    old.onclose?.({ code: 1006 });
    expect(closed).toHaveBeenCalledTimes(1);
    c.destroy();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('makes no other when the listener it tells of the close has had enough', () => {
    const c = openClient();
    c.onClose(() => c.stopReconnect());
    MockWS.last!.readyState = MockWS.CLOSING;
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(5000);
    expect(MockWS.count).toBe(1);
  });

  it('says a close once that the browser did report, however it reconnects', () => {
    const c = openClient();
    const closed = vi.fn();
    c.onClose(closed);
    MockWS.last!.close();
    window.dispatchEvent(new Event('online'));
    expect(MockWS.count).toBe(2);
    expect(closed).toHaveBeenCalledTimes(1);
    MockWS.last!.accept();
    serverCloses(1012);
    expect(MockWS.count).toBe(3);
    expect(closed).toHaveBeenCalledTimes(2);
    c.destroy();
  });

  // What the terminal is to run is asked for by the attach that creates it, and by no other: run once
  // more, it would open over whatever the terminal holds by then.
  it.each([
    ['&tmux=my%20notes', 'a named session'],
    ['&tmux=', 'a new session'],
    ['', 'nothing'],
  ])('asks for the terminal the server has made, and for %s no more', (tmux) => {
    const asked = `ws://x/ws?session=1&client=k${tmux}&window=wabc&new=0a1b2c3d`;
    const c = new WsClient(asked);
    c.connect();
    MockWS.last!.accept();
    serverCloses(1012);
    expect(MockWS.last!.url).toBe(asked);
    MockWS.last!.accept();
    c.nameTerminal('2', '0a1b2c3d');
    expect(MockWS.count).toBe(2);
    serverCloses(1012);
    expect(MockWS.last!.url).toBe('ws://x/ws?session=2&client=k&window=wabc&nonce=0a1b2c3d');
    c.nameTerminal('2', 'ffffffff');
    serverCloses(1012);
    expect(MockWS.last!.url).toBe('ws://x/ws?session=2&client=k&window=wabc&nonce=ffffffff');
    c.destroy();
  });

  // Asked for again as a new one, a server that is 2.0 by then would make a second.
  it('asks for no new terminal once it has one that the server does not name', () => {
    const c = new WsClient('ws://x/ws?session=1&client=k&tmux=notes&new=0a1b2c3d');
    c.connect();
    MockWS.last!.accept();
    c.nameTerminal('1', undefined);
    serverCloses(1012);
    expect(MockWS.last!.url).toBe('ws://x/ws?session=1&client=k');
    c.destroy();
  });
});

describe('WsClient input for a terminal that is being created', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWS.last = null;
    MockWS.count = 0;
    vi.stubGlobal('WebSocket', MockWS);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const typed = (ws = MockWS.last!) =>
    ws.sent.map((data) => new TextDecoder().decode(data as ArrayBuffer));
  const creating = () => {
    const c = new WsClient('ws://x/ws?session=1&new=0a1b2c3d');
    c.holdInput();
    c.connect();
    return c;
  };

  it('goes out once the terminal has a name, in the order it was typed', () => {
    const c = creating();
    expect(c.sendInput('ec')).toBe(true);
    MockWS.last!.accept();
    expect(c.sendInput('ho')).toBe(true);
    expect(typed()).toEqual([]);
    c.nameTerminal('1', '0a1b2c3d');
    c.sendInput('\r');
    expect(typed()).toEqual(['ec', 'ho', '\r']);
    c.destroy();
  });

  it('outlives a connection that ends before the server has answered', () => {
    const c = creating();
    MockWS.last!.accept();
    c.sendInput('a');
    MockWS.last!.close();
    c.sendInput('b');
    vi.advanceTimersByTime(5000);
    MockWS.last!.accept();
    c.nameTerminal('1', '0a1b2c3d');
    expect(MockWS.count).toBe(2);
    expect(typed()).toEqual(['a', 'b']);
    c.destroy();
  });

  // Without what is missing before it, a command would be another one.
  it('is refused from the first frame on that does not fit', () => {
    const c = creating();
    MockWS.last!.accept();
    const most = 'x'.repeat(64 * 1024 - 1);
    expect(c.sendInput(most)).toBe(true);
    expect(c.sendInput('rm')).toBe(false);
    expect(c.sendInput('y')).toBe(false);
    c.nameTerminal('1', '0a1b2c3d');
    expect(typed()).toEqual([most]);
    c.destroy();
  });

  it('is dropped with a terminal that had ended by then', () => {
    const c = creating();
    MockWS.last!.accept();
    c.sendInput('a');
    c.stopReconnect();
    c.nameTerminal('1', '0a1b2c3d');
    expect(typed()).toEqual([]);
    c.destroy();
  });

  // Typed at a screen whose shell went on without it, it would run in whatever that shell shows by now.
  it('is kept for the creation alone: a later connection that is down takes none', () => {
    const c = creating();
    MockWS.last!.accept();
    c.nameTerminal('1', '0a1b2c3d');
    MockWS.last!.close();
    expect(c.sendInput('a')).toBe(false);
    c.destroy();
  });
});
