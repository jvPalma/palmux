// ── Reconnecting WebSocket client ─────────────────────────────────────────────
//
// Binary frames carry raw PTY bytes; text frames carry the JSON protocol.
// Trimmed from the original client: full-jitter backoff, fast reconnect on
// network/visibility regain. No session/claude/workstation handling.

import {
  parseServerMessage,
  type ClientMessage,
  type CliResultMessage,
  type ServerMessage,
  type ShownTab,
  type JsonObject,
  type TabKind,
} from '@palmux/shared';

type BinaryHandler = (data: ArrayBuffer) => void;
type MessageHandler = (msg: ServerMessage) => void;
type VoidHandler = () => void;

const RECONNECT_BASE_MS = 150;
const RECONNECT_CAP_MS = 4000;
// Heartbeat: a zombie socket (mobile background / network switch) keeps
// readyState OPEN while being dead, so `send` silently voids and no `close`
// fires — the terminal freezes. We ping periodically and on foreground; if no
// frame comes back within the window, the socket is dead → close → reconnect.
const HEARTBEAT_MS = 15000;
const PONG_TIMEOUT_MS = 4000;
/** What the server keeps of the same input while the shell starts (`EARLY_INPUT_MAX`). */
const HELD_INPUT_MAX = 64 * 1024;

export class WsClient {
  private ws: WebSocket | null = null;
  private reconnectDelay = RECONNECT_BASE_MS;
  private destroyed = false;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private pongTimer: ReturnType<typeof setTimeout> | undefined;

  // One of each: a connection has one owner at a time, and the next one's take the place of its own.
  private binaryHandler: BinaryHandler | undefined;
  private messageHandler: MessageHandler | undefined;
  private openHandler: VoidHandler | undefined;
  private closeHandler: VoidHandler | undefined;

  /** What was typed for the terminal this connection is to create, until the server has named it. */
  private held: ArrayBuffer[] | null = null;
  private heldRoom = 0;

  private readonly onOnline = () => this.reconnectNow();
  private readonly onVisible = () => {
    if (document.visibilityState !== 'visible') return;
    // On return to foreground, a still-OPEN socket may be a zombie: probe it
    // (a healthy one pongs immediately and is untouched; a dead one is closed
    // by the watchdog → reconnect). A non-open socket reconnects right away.
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.probe();
    else this.reconnectNow();
  };

  constructor(private url: string) {
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVisible);
  }

  /** The connection there is now: another one after each reconnect. */
  get link(): WebSocket | null {
    return this.ws;
  }

  connect(): void {
    if (this.destroyed) return;
    // Cut the previous socket loose FIRST. A socket we gave up on (the pong
    // watchdog fired) may still be alive and slow rather than truly dead, and
    // anything it delivers now speaks for a connection we have already replaced
    // — including the server's takeover notice, which would otherwise surface as
    // "opened somewhere else" for a session this client never lost. That it is over is said here
    // when the browser has not: a closing handshake can wait long after the network came back.
    if (this.abandon()) {
      this.closeHandler?.();
      if (this.destroyed || this.stopped) return;
    }
    try {
      this.ws = new WebSocket(this.url);
      this.ws.binaryType = 'arraybuffer';

      this.ws.onopen = () => {
        this.reconnectDelay = RECONNECT_BASE_MS;
        this.startHeartbeat();
        this.openHandler?.();
      };

      this.ws.onmessage = (ev) => {
        this.markAlive(); // any inbound frame proves the socket is alive
        if (ev.data instanceof ArrayBuffer) {
          this.binaryHandler?.(ev.data);
        } else if (typeof ev.data === 'string') {
          const msg = parseServerMessage(ev.data);
          if (!msg || msg.type === 'pong') return; // pong is an internal liveness reply
          this.messageHandler?.(msg);
        }
      };

      this.ws.onclose = () => {
        this.ws = null;
        this.stopHeartbeat();
        this.closeHandler?.();
        if (!this.destroyed && !this.stopped) {
          const wait = Math.random() * this.reconnectDelay;
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => this.connect(), wait);
          this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_CAP_MS);
        }
      };

      this.ws.onerror = () => this.ws?.close();
    } catch {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelay);
    }
  }

  /**
   * Detach and close the current socket so nothing it emits from here on can
   * reach the app. Silencing `onclose` too is deliberate: the caller is already
   * making the replacement, so the abandoned socket must not also schedule one.
   * True when it was one whose close the browser has not reported.
   */
  private abandon(): boolean {
    const ws = this.ws;
    if (!ws) return false;
    this.silence();
    this.ws = null;
    try {
      ws.close();
    } catch {
      /* already closing */
    }
    return true;
  }

  /** Nothing the current socket emits from here on reaches anyone. */
  private silence(): void {
    if (!this.ws) return;
    this.ws.onopen = null;
    this.ws.onmessage = null;
    this.ws.onclose = null;
    this.ws.onerror = null;
  }

  /** What is typed waits until `nameTerminal`, through a reconnect as well: the server has not said yet
   *  that it has the terminal. */
  holdInput(): void {
    this.held = [];
    this.heldRoom = HELD_INPUT_MAX;
  }

  /**
   * The server has said which terminal this is, with no nonce where it names none. Later reconnects ask
   * for that one, and no more for a new one or what that was to run, which is the server's to keep from
   * here on. What was typed for it goes out.
   */
  nameTerminal(id: string, nonce: string | undefined): void {
    const url = this.url
      .replace(/&(?:new|tmux|nonce)=[^&]*/g, '')
      .replace(/session=[^&]*/, `session=${id}`);
    this.url = nonce === undefined ? url : `${url}&nonce=${nonce}`;
    const held = this.held ?? [];
    this.held = null;
    for (const data of held) this.sendBinary(data);
  }

  /** Halt auto-reconnect (e.g. after the PTY exits). A full reload restarts it. */
  stopReconnect(): void {
    this.stopped = true;
    this.held = null;
    this.stopHeartbeat();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => this.probe(), HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.markAlive();
  }

  /** A frame arrived → cancel the pending pong watchdog (the socket is alive). */
  private markAlive(): void {
    clearTimeout(this.pongTimer);
    this.pongTimer = undefined;
  }

  /** Ping and arm a watchdog; no reply within the window ⇒ zombie ⇒ close it. */
  private probe(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    if (this.pongTimer) return; // already awaiting a pong
    if (!this.sendMessage({ type: 'ping' })) return;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = undefined;
      // Dead connection masquerading as OPEN — force it closed so onclose
      // schedules a reconnect (the server keeps the PTY alive and replays).
      // Deafen it first: we have judged it dead, so nothing it says from now on
      // should reach the app. `onclose` stays wired — it is what reconnects.
      try {
        if (this.ws) this.ws.onmessage = null;
        this.ws?.close();
      } catch {
        /* already closing */
      }
    }, PONG_TIMEOUT_MS);
  }

  private reconnectNow(): void {
    if (this.destroyed || this.stopped) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.reconnectDelay = RECONNECT_BASE_MS;
    this.connect();
  }

  onBinary(h: BinaryHandler): void {
    this.binaryHandler = h;
  }
  onMessage(h: MessageHandler): void {
    this.messageHandler = h;
  }
  onOpen(h: VoidHandler): void {
    this.openHandler = h;
  }
  onClose(h: VoidHandler): void {
    this.closeHandler = h;
  }

  /** Whether a frame sent now would go out (the socket is open). */
  isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Send a UTF-8 string as raw PTY input (binary frame). False = dropped. */
  sendInput(text: string): boolean {
    return this.sendBinary(new TextEncoder().encode(text).buffer);
  }

  /** Returns false when the frame was dropped: the socket isn't open, or what is held is full. */
  sendBinary(data: ArrayBuffer): boolean {
    if (this.held) {
      // Once a frame does not fit, none after it does either: without the paste before it, a command
      // would be another one.
      this.heldRoom -= data.byteLength;
      if (this.heldRoom < 0) return false;
      this.held.push(data);
      return true;
    }
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(data);
    return true;
  }

  /** Returns false when the socket isn't open and the frame was dropped. */
  private sendMessage(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  sendResize(cols: number, rows: number): void {
    this.sendMessage({ type: 'resize', cols, rows });
  }
  sendSettings(settings: JsonObject): void {
    this.sendMessage({ type: 'settings', settings });
  }
  sendExtraKeys(extraKeys: JsonObject): void {
    this.sendMessage({ type: 'extraKeys', extraKeys });
  }
  /** Close tab `id`; with a `nonce`, only while it is that terminal (`TabMeta.nonce`). */
  sendKill(id: string, nonce?: string): boolean {
    return this.sendMessage({ type: 'kill', id, ...(nonce !== undefined ? { nonce } : {}) });
  }
  /** `content` is the text of a pasted theme file, which has no `source` to fetch it from. */
  sendImportTheme(source: string, content?: string): boolean {
    return this.sendMessage({
      type: 'importTheme',
      source,
      ...(content !== undefined ? { content } : {}),
    });
  }
  /** The tabs this window shows, one per pane, and whether the user is looking at them. */
  sendViewing(tabs: ShownTab[], visible: boolean): boolean {
    return this.sendMessage({ type: 'viewing', tabs, visible });
  }
  /** The user pressed a key or the pointer in the pane showing `id`, the terminal `nonce` names. */
  sendInteract(id: string, nonce?: string): boolean {
    return this.sendMessage({ type: 'interact', id, ...(nonce !== undefined ? { nonce } : {}) });
  }
  sendCreateTab(spec: {
    kind: TabKind;
    url?: string;
    name?: string;
    color?: string;
    /** The detached window to create the tab in; absent = the main window. */
    window?: string;
    /** Open as a preview tab (sent only to a server whose `ready` carries `previewTabs`). */
    preview?: true;
  }): boolean {
    return this.sendMessage({ type: 'createTab', ...spec });
  }
  sendUpdateTab(patch: {
    id: string;
    name?: string;
    color?: string;
    url?: string;
    /** `false` pins a preview tab. */
    preview?: false;
  }): boolean {
    return this.sendMessage({ type: 'updateTab', ...patch });
  }
  /** Replace the preview tab `id` in place with `kind`/`url` (one server operation, one broadcast). */
  sendReplaceTab(id: string, kind: 'editor' | 'review', url: string): boolean {
    return this.sendMessage({ type: 'replaceTab', id, kind, url });
  }
  /** Hand `ids` to a detached window (`window` = its id), or back to the main window (`null`). */
  sendMoveToWindow(ids: string[], window: string | null): boolean {
    return this.sendMessage({ type: 'moveToWindow', ids, window });
  }
  /** The answer to a `cliOpen` / `cliGit`, on the data socket the request came on. */
  sendCliResult(msg: CliResultMessage): boolean {
    return this.sendMessage(msg);
  }
  /** A detached window is going away (`pagehide`): its release grace is the short one. */
  sendWindowClosing(): boolean {
    return this.sendMessage({ type: 'windowClosing' });
  }
  /** Full desired tab order; the server rebroadcasts the applied order. */
  sendReorderTabs(ids: string[]): boolean {
    return this.sendMessage({ type: 'reorderTabs', ids });
  }
  /** Create a tab group from `ids` (server assigns the id + a default color). */
  sendGroupCreate(ids: string[], meta: { name?: string; color?: string } = {}): boolean {
    return this.sendMessage({ type: 'groupCreate', ids, ...meta });
  }
  /** Mutate a group: rename/recolor/add/remove/dissolve and/or set strip order. */
  sendGroupUpdate(patch: {
    id: string;
    name?: string;
    color?: string;
    addIds?: string[];
    removeIds?: string[];
    dissolve?: boolean;
    order?: string[];
  }): boolean {
    return this.sendMessage({ type: 'groupUpdate', ...patch });
  }

  /**
   * The owner is done with this connection but may still have something to send on it: nothing is heard
   * from it any more and it does not come back, but an open socket takes frames until `destroy`. One
   * that is not open yet is closed here, before the server hears of it.
   */
  retire(): void {
    this.destroyed = true;
    this.held = null;
    this.stopHeartbeat();
    clearTimeout(this.reconnectTimer);
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVisible);
    if (this.isOpen()) this.silence();
    else this.abandon();
  }

  destroy(): void {
    this.retire();
    // Detached before it is closed: a frame arriving after the owner unmounted would
    // otherwise still run its handlers.
    this.abandon();
  }
}
