// ── Terminal pane ─────────────────────────────────────────────────────────────
//
// A self-contained terminal instance: its own xterm (via useTerminal), its own
// per-session data WsClient (binary/snapshot/exit only — the app's control
// channel is a separate socket in App), its own replay-suppression and DA/DSR
// report-gating (per-document hasFocus, unchanged from the single-terminal app),
// its own fit/resize, exit overlay (per-pane reconnect, never a full reload),
// file upload, and mobile gestures. App renders one (single slot) or two (split)
// of these; the mobile input surfaces route to the focused one via the registry.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from 'react';
import type { Terminal } from '@xterm/xterm';
import type { CliGoto, CliResultEntry } from '@palmux/shared';
import type { ClientSettings } from '../settings/settings';
import { resolveMobileMode } from '../settings/settings';
import { useTerminal } from './useTerminal';
import { SearchBar } from './SearchBar';
import { useFileUpload, type UseFileUploadResult } from './useFileUpload';
import { createMouseGate, type MouseGate } from './mouse-frames';
import { createTrzszBridge, type TrzszBridge } from './trzsz';
import { latin1Decode, writeMixed } from './byte-codec';
import { createLatencyRecorder } from '../diagnostics/latency';
import { LatencyOverlay } from '../diagnostics/LatencyOverlay';
import { copyText } from '../mobile/clipboard';
import { LinkMenu, type LinkMenuState } from './LinkMenu';
import { Button } from '../ui/Button';
import { cell0FromClient } from './touch';
import { openLink } from './useTerminal';
import { useMobileGestures } from '../mobile/useMobileGestures';
import { WsClient } from '../lib/ws';
import { cancelCreation, creationOf, endCreation, leaveCreation, startCreation } from './creating';
import { downloadFromServer } from './download';
import { wsUrlFor } from '../session/session-url';
import {
  sameDestination,
  sameTerminal,
  type Destination,
  type TerminalRef,
} from '../session/destination';
import type { PaneApi, SplitRegistry } from '../session/SplitFocusContext';
import { onTabFocusRequest, takeTabFocus } from '../session/tab-focus';
import { messageOf } from '../agent/shown-session';

/** How long a pane evicted by a move waits for the broadcast that moves its tab away before it
 *  offers Take back: App's hold on an unconfirmed move (`OPTIMISTIC_MOVE_MS`) has the same bound. */
const MOVED_TAKEOVER_MS = 2000;
/** A spawn error can be one long path, which would otherwise widen past the exit card. */
const WRAP_ANYWHERE: CSSProperties = { overflowWrap: 'anywhere' };

/** What a program gets for a paste, as xterm would send it. xterm's own drops everything while
 *  `disableStdin` is set, as it is under the mobile layer. An ESC would let the pasted text end the
 *  brackets, and what follows would then run as if it had been typed. */
const asPasted = (text: string, bracketed: boolean): string => {
  const lines = text.replace(/\r?\n/g, '\r');
  return bracketed ? `\x1b[200~${lines.replaceAll('\x1b', '\u241b')}\x1b[201~` : lines;
};

/** A terminal this window asked for, from the choice to the first list that has it. */
export interface AskedTerminal {
  /** Which one it is (`TabMeta.nonce`), once the server has made it. */
  readonly nonce?: string | undefined;
  /** The tmux session the server is to open in it as it makes it: a name, or null for a new one. */
  readonly tmux?: string | null | undefined;
}

interface TerminalPaneProps {
  /** The pane's id; the registry and the pane's key are both this. */
  slot: string;
  sessionId: string;
  registry: SplitRegistry;
  settings: ClientSettings;
  mobileActive: boolean;
  /** True when this slot is the focused one (drives the clipboard combo + focus). */
  focused: boolean;
  /** True when a split is active — renders the slot focus ring. */
  inSplit: boolean;
  /** True during a divider drag — fit visually but defer the PTY resize until
   *  settle, so a drag doesn't storm the shell with SIGWINCH/redraws. */
  resizePaused?: boolean | undefined;
  /** The chat covers this terminal, which stays mounted and attached: the keyboard, a paste and a
   *  chosen tab's focus belong to the composer. */
  chatOn?: boolean | undefined;
  /** Which terminal `sessionId` names (`TabMeta.nonce`), so a reconnect cannot start a shell under an
   *  id whose terminal has gone. Absent while the pane is creating it. */
  nonce?: string | undefined;
  /** The terminal this pane was to create was not: something else has its id already. The pane stays as
   *  it is, on no connection, until it is given another id. */
  onIdTaken?: ((sessionId: string) => void) | undefined;
  /** Which terminal the pane is attached to (`TabMeta.nonce`), as its own connection says it, and null
   *  from the moment nothing of that one reaches the pane any more: the connection dropped, the server
   *  refused it or ended the terminal, or the pane went to another tab. The next connection names it
   *  again. A server from before the nonces names none. */
  onAttached?: ((sessionId: string, nonce: string | null) => void) | undefined;
  /** The card that ends the terminal is up over it, or is gone again: nobody sees the terminal
   *  meanwhile. */
  onEndCard?: ((sessionId: string, shown: boolean) => void) | undefined;
  /** Absolute rect (position/size) applied to the pane wrapper. */
  style?: CSSProperties | undefined;
  maxUploadBytes: number;
  /** App-level block (a panel/chooser is up) — drop terminal input while set. */
  isBlocked: () => boolean;
  onAutoCopy: () => void;
  onTransferError: (msg: string) => void;
  /** `palmux open` ran in this terminal: open the paths (at `goto`'s positions) and report each one. */
  onCliOpen: (paths: string[], goto?: CliGoto[]) => CliResultEntry[];
  /** `palmux git` ran in this terminal: add the project and report it. */
  onCliGit: (repo: string) => { results: CliResultEntry[]; note?: string };
  /** `palmux web` ran in this terminal: show the url in a web tab and report it. */
  onCliWeb: (url: string) => CliResultEntry;
  /** Tap/click focuses this slot. */
  onFocusRequest: (slot: string) => void;
  /** What App holds of the new terminal under an id. */
  askedTerminal?: ((id: string) => AskedTerminal | undefined) | undefined;
  /** The detached window this pane lives in, named on its data socket so a terminal that attach
   *  creates is born there. Absent in the main window. */
  window?: string | undefined;
  /** Mobile gesture callbacks (owned by App; the soft keyboard lives there). */
  gestures: MobileGestures;
}

export interface MobileGestures {
  getFontSize: () => number;
  setFontSize: (px: number) => void;
  focusKeyboard: () => void;
}

export const TerminalPane = ({
  slot,
  sessionId,
  registry,
  settings,
  mobileActive,
  focused,
  inSplit,
  resizePaused,
  chatOn = false,
  nonce,
  onIdTaken,
  onEndCard,
  onAttached,
  style,
  maxUploadBytes,
  isBlocked,
  onAutoCopy,
  onTransferError,
  onCliOpen,
  onCliGit,
  onCliWeb,
  onFocusRequest,
  askedTerminal,
  window: windowId,
  gestures,
}: TerminalPaneProps) => {
  const wsRef = useRef<WsClient | null>(null);
  const wsGenRef = useRef(0);
  // Held in a ref so a new callback identity from App cannot re-open the socket.
  const askedTerminalRef = useRef(askedTerminal);
  askedTerminalRef.current = askedTerminal;
  const replayPendingRef = useRef(false);
  // Replay chunks xterm is parsing right now, counted by write-queue position (see the OSC 52 guard
  // below), so it is deliberately not tied to a socket generation, and only a new xterm zeroes it.
  const replayDepthRef = useRef(0);
  // The connection whose output xterm is parsing. After a tab switch that is the old one, until all it
  // had queued is parsed.
  const parsedWsRef = useRef<WsClient | null>(null);
  // The connections of the tabs before, open until then: what they brought can hold a query, and its
  // answer is for the shell that asked.
  const retiredWsRef = useRef(new Set<WsClient>());
  // The session whose screen this xterm shows, once the reset that made room for it has run.
  const shownRef = useRef<{ instance: object; sessionId: string } | null>(null);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const chatOnRef = useRef(chatOn);
  chatOnRef.current = chatOn;
  // Read as a socket opens, for the reason `askedTerminal` is: a list that brings the nonce must not
  // re-open the socket.
  const nonceRef = useRef(nonce);
  nonceRef.current = nonce;
  const onIdTakenRef = useRef(onIdTaken);
  onIdTakenRef.current = onIdTaken;
  const onAttachedRef = useRef(onAttached);
  onAttachedRef.current = onAttached;
  // The terminal this pane is on, which the list's nonce stops being once the id is given out again.
  // None while the pane is creating one, until its own connection says which it got: another window may
  // have picked the same free id, and what the list names by then can be that window's.
  const boundRef = useRef<TerminalRef>({ id: sessionId, nonce: undefined });
  // Where what the owner enters goes. Under the chat that is the message being written there: on the
  // hidden terminal it would wait unseen on Claude's input line and go out with the next message.
  const destination = useCallback(
    (): Destination => ({
      terminal: boundRef.current,
      message: chatOnRef.current ? messageOf(boundRef.current.id) : null,
    }),
    [],
  );
  // Whether the current connection has said yet which terminal it is on: `asked` from its open on.
  const answerRef = useRef<'none' | 'asked' | 'given'>('none');
  // The list has come to name another terminal than that one, and the connection has not confirmed it.
  const disownedRef = useRef(false);
  // The server that holds this terminal answers its device-attributes queries, so xterm must not. Read
  // from this pane's own socket: after a restart the app's may still be on its way to the new server.
  const answersDa1Ref = useRef(false);
  const isBlockedRef = useRef(isBlocked);
  isBlockedRef.current = isBlocked;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const onTransferErrorRef = useRef(onTransferError);
  onTransferErrorRef.current = onTransferError;
  const onCliOpenRef = useRef(onCliOpen);
  onCliOpenRef.current = onCliOpen;
  const onCliGitRef = useRef(onCliGit);
  onCliGitRef.current = onCliGit;
  const onCliWebRef = useRef(onCliWeb);
  onCliWebRef.current = onCliWeb;
  const [exited, setExited] = useState(false);
  const [detached, setDetached] = useState(false);
  const [replaced, setReplaced] = useState(false);
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  // Focus target for the exit overlay. xterm keeps DOM focus when the socket
  // dies, so without this the only actionable control in the app is behind an
  // unknown number of Tab presses.
  const exitButtonRef = useRef<HTMLButtonElement | null>(null);
  // Stable identity for THIS pane, for the server's one-active-client rule. Held
  // in a ref so it survives reconnects AND an explicit Take-back (which builds a
  // fresh socket): both are the same logical client reclaiming its own session.
  const clientKeyRef = useRef<string>(
    globalThis.crypto?.randomUUID?.() ?? `c${Math.random().toString(36).slice(2)}`,
  );

  // One card at a time. That the tab is another terminal now outranks the rest, which are about the one
  // that has gone: its Reconnect would run what it was to run in the other. Then a failed spawn: a
  // server that drops what it built for a shell that never started may end or evict this socket too,
  // and the reason is what matters.
  const endCard = replaced
    ? {
        message: 'This tab is another terminal now.',
        hint: 'The terminal shown here has closed, and its tab was given to a new one.',
        action: 'Open it',
      }
    : spawnError !== null
      ? {
          message: `Could not start the shell: ${spawnError}`,
          hint: 'The tab keeps what it was running. Reconnecting tries again.',
          action: 'Reconnect',
        }
      : detached
        ? {
            message: 'Opened somewhere else.',
            hint: 'Another view attached to this terminal and took it over.',
            action: 'Take back',
          }
        : exited
          ? {
              message: 'Session ended.',
              hint: 'The shell exited. Reconnecting starts a new one.',
              action: 'Reconnect',
            }
          : null;
  const ended = endCard !== null;

  // Under the chat the card is not seen, and what is seen, the agent's session, has not ended.
  const endShown = ended && !chatOn;
  useEffect(() => {
    if (!endShown) return;
    onEndCard?.(sessionId, true);
    return () => onEndCard?.(sessionId, false);
  }, [endShown, sessionId, onEndCard]);

  // Move focus onto the overlay's action as it appears — and only then, so a
  // healthy pane never has focus stolen from the terminal. Under the chat it
  // waits: a button nobody can see must not take the keyboard from the composer.
  useEffect(() => {
    if (ended && !chatOn) exitButtonRef.current?.focus();
  }, [ended, chatOn]);

  const sendInput = useCallback((t: string) => wsRef.current?.sendInput(t) ?? false, []);
  // During a divider drag, fit locally but defer the PTY resize to settle.
  const resizePausedRef = useRef(resizePaused);
  resizePausedRef.current = resizePaused;
  const pendingSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const onResize = useCallback((cols: number, rows: number) => {
    if (resizePausedRef.current) {
      pendingSizeRef.current = { cols, rows };
      return;
    }
    wsRef.current?.sendResize(cols, rows);
  }, []);
  // Flush the deferred size when the drag settles.
  useEffect(() => {
    if (resizePaused) return;
    const p = pendingSizeRef.current;
    if (p) {
      pendingSizeRef.current = null;
      wsRef.current?.sendResize(p.cols, p.rows);
    }
  }, [resizePaused]);

  // SGR mouse frames get their own gate: motion is dropped while unfocused and
  // throttled while focused (see mouse-frames.ts); clicks/wheel pass through.
  const mouseGateRef = useRef<MouseGate | null>(null);
  if (mouseGateRef.current === null) {
    mouseGateRef.current = createMouseGate({ send: (b) => void wsRef.current?.sendInput(b) });
  }
  useEffect(() => () => mouseGateRef.current?.dispose(), []);

  // In-band trzsz. Inert (pure pass-through, library never downloaded) until a
  // handshake appears in the PTY output.
  const trzszRef = useRef<TrzszBridge | null>(null);
  const latencyRef = useRef(createLatencyRecorder());

  // ONLY WHAT THE USER ENTERS GOES OUT WHILE A REPLAY IS PARSED, which can take a while: an image holds
  // the parser until it is decoded. A report made meanwhile answers history, and the shell would read
  // it as typing; a key is meant for the shell. The bytes cannot tell the two apart (Shift+F3 and a
  // cursor position are both `CSI 1;2R`), so xterm says which it is: `byUser` is true for a key, a
  // paste and composed text, and false for every answer to a query and for a focus report. It is true
  // for a mouse report too, and that one is told by its form: no key sends `CSI <`. A wheel or an
  // Alt+click that xterm turns into cursor keys counts as typing, as it does at any other time. On a
  // phone xterm's input is off and nothing comes here: the keyboard and the bar use `sendInput`.
  //
  // DA/DSR REPORTS ARE NO LONGER GATED ON FOCUS. They used to be dropped while
  // the document was unfocused and for a second after it regained focus, as a
  // proxy for "these are answers to REPLAYED queries, not live ones". That proxy
  // is obsolete — `replayDepthRef` above covers the replay exactly: it is above
  // zero while xterm parses the replay's own bytes, and at no other time, whatever
  // a session switch or a live frame has queued around them.
  //
  // Keeping the proxy actively broke capability negotiation, which is the ONE
  // thing that must survive an attach. tmux queries DA1 the moment its client
  // attaches — for an auto-attached or session-restored shell that is a few
  // hundred ms after mount, i.e. inside the old grace window — so the reply was
  // swallowed and tmux concluded the terminal had no `sixel` feature, drawing its
  // "SIXEL IMAGE (WxH)" placeholder instead of passing images through. Verified
  // both ways: DA1 `?62;4;9;22c` → tmux `client_termfeatures` gains `sixel`;
  // `?1;2c` → it does not. An unfocused pane answering its own app's query is
  // correct anyway — nothing else can consume that reply.
  //
  // WHAT XTERM SAYS BY ITSELF GOES TO THE CONNECTION WHOSE OUTPUT IT IS PARSING, for the reason
  // `onReply` below gives: after a tab switch the old tab's output can still be in the queue, and the
  // shell on screen never asked. A focus report follows it too: the program that turned those on is the
  // one whose output set the mode. A mouse report is `byUser` and, like a key, for the tab on screen.
  const onData = useCallback((d: string, byUser: boolean) => {
    if (replayDepthRef.current > 0 && (!byUser || d.startsWith('\x1b[<'))) return;
    if (isBlockedRef.current()) return; // a panel/chooser is up — no terminal to type into
    if (!byUser && parsedWsRef.current !== wsRef.current) {
      // The mouse gate and the file transfer below are the current connection's.
      parsedWsRef.current?.sendInput(d);
      return;
    }
    if (mouseGateRef.current?.feed(d)) return; // motion frame: dropped or queued
    // A live trzsz transfer owns the input stream (its own control protocol).
    if (trzszRef.current?.processInput(d)) return;
    if (settingsRef.current.latencyOverlay) latencyRef.current.markInput(performance.now());
    wsRef.current?.sendInput(d);
  }, []);

  // The answer to a program (to a Kitty command, to a device-attributes query) and not typing, so
  // neither the phone's keyboard nor an open panel holds it back. One about an image is given once that
  // is decoded, and xterm parses nothing more until then: the answer belongs to the connection the
  // command came from, whichever tab the pane shows by that time.
  const onReply = useCallback((reply: string) => {
    if (replayDepthRef.current > 0) return;
    parsedWsRef.current?.sendInput(reply);
  }, []);

  // Who a clipboard chord or a pasted image is for. Under the chat it is the composer's field.
  const getFocused = useCallback(() => focusedRef.current && !chatOnRef.current, []);

  // File upload: paste / drop / picker → POST /upload → inject the temp path.
  const uploadFileRef = useRef<UseFileUploadResult['uploadFile'] | null>(null);
  const instanceRef = useRef<Terminal | null>(null);
  const holdPaste = useCallback(() => {
    const to = destination();
    return (pasted: string | File) => {
      const term = instanceRef.current;
      if (!term || !sameDestination(to, destination())) {
        onTransferErrorRef.current('Session changed — clipboard not pasted');
      } else if (typeof pasted !== 'string') {
        void uploadFileRef.current?.(pasted, to);
      } else {
        term.clearSelection();
        term.scrollToBottom();
        onData(asPasted(pasted, term.modes.bracketedPasteMode), true);
      }
    };
  }, [destination, onData]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [linkMenu, setLinkMenu] = useState<LinkMenuState | null>(null);
  const {
    ref,
    instance,
    fit,
    refreshFont,
    refreshTheme,
    syncCursor,
    serialize,
    copyLastOutput,
    search,
    linkAt,
    outputZone,
    clearLinks,
    clearOutputZone,
    clearImages,
  } = useTerminal({
    settings,
    onData,
    onReply,
    onResize,
    onAutoCopy,
    holdPaste,
    getFocused,
    onSearch: () => setSearchOpen(true),
    answersDa1Ref,
  });

  // A block cursor fills only while this slot is the focused one — re-evaluate
  // whenever slot focus changes (window focus/visibility is handled internally).
  useEffect(() => {
    syncCursor();
  }, [focused, syncCursor]);

  instanceRef.current = instance;
  const wrapRef = useRef<HTMLDivElement>(null);

  // A replay must never copy. The server's ring holds every OSC 52 the program printed, so each
  // snapshot (a tab switch, a socket reconnect, a cold-start restore) would hand the addon the same
  // text again, and on a phone the keyboard animates for each copy. The decision is made INSIDE the
  // parser so it is ordered with the writes: a byte filter cannot agree with xterm about where an
  // OSC starts or ends (`052`, U+009D, C1 ST, CAN, a frame that stops mid-sequence), and a plain flag
  // is cleared before xterm parses a replay that was queued ahead of a session switch.
  // xterm tries OSC handlers newest first and stops at the first that returns true, so this one has
  // to be registered AFTER ClipboardAddon: useTerminal loads the addon in an effect declared before
  // this one, no later than the commit that hands the pane its instance. A live OSC 52 is not a replay
  // and reaches the addon untouched.
  useEffect(() => {
    if (!instance) return;
    // A new instance has an empty write queue, so no pending callback can undo this.
    replayDepthRef.current = 0;
    const handler = instance.parser.registerOscHandler(52, () => replayDepthRef.current > 0);
    return () => handler.dispose();
  }, [instance]);

  // On a phone the composer grows a line at a time and brings the keyboard up and down, and each step
  // takes height from the terminal under the chat. The host keeps the height it had when the chat went
  // up (the pane clips it), so nothing refits: the shell would redraw for a screen nobody sees, and
  // holding back only its size would leave the grid at a height the program does not draw for.
  const covered = mobileActive && chatOn;
  const [keptHeight, setKeptHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    setKeptHeight((covered && ref.current?.getBoundingClientRect().height) || null);
  }, [covered, ref]);

  // The tab was just chosen (a pill, a chord): take the keyboard. A switch between two terminals of
  // this pane keeps the same xterm, so nothing else would move focus off the pill that was clicked.
  // The exit overlay's button keeps focus while it is up: it is the only way out of that state. Under
  // the chat the composer takes the request instead.
  useEffect(() => {
    if (!instance || ended || chatOn) return;
    const take = () => {
      if (takeTabFocus(sessionId)) instance.focus();
    };
    take();
    return onTabFocusRequest(take);
  }, [instance, sessionId, ended, chatOn]);

  const onUploaded = useCallback(() => {
    if (!getFocused() || resolveMobileMode(settingsRef.current.mobileMode)) return;
    instanceRef.current?.focus();
  }, [getFocused]);
  const { dragActive, openPicker, openImagePicker, uploadFile } = useFileUpload({
    sendToPty: sendInput,
    destination,
    maxBytes: maxUploadBytes,
    wrapRef,
    isBlocked,
    getFocused,
    onUploaded,
    onError: onTransferError,
  });
  uploadFileRef.current = uploadFile;

  // Mobile gestures bind to THIS pane's host + term (per-pane, coordinate-local).
  useMobileGestures({
    host: ref.current,
    term: instance,
    active: mobileActive,
    sendInput,
    ...gestures,
    isBlocked,
    linkAt,
    outputZone,
    nativeSelection: settings.nativeTouchSelection,
  });

  // Right-click on a link cell → our menu; anywhere else the browser's own menu
  // is left alone, so this never steals a gesture meant for something else.
  useEffect(() => {
    const host = ref.current;
    if (!instance || !host || mobileActive) return;
    const onContextMenu = (e: MouseEvent) => {
      const { col, row } = cell0FromClient(instance, host, e.clientX, e.clientY);
      const url = linkAt(col, instance.buffer.active.viewportY + row);
      if (!url) return;
      e.preventDefault();
      setLinkMenu({ url, x: e.clientX, y: e.clientY });
    };
    host.addEventListener('contextmenu', onContextMenu);
    return () => host.removeEventListener('contextmenu', onContextMenu);
  }, [instance, mobileActive, linkAt, ref]);

  // Re-fit preserving the active selection (keyboard toggle / divider resize
  // clears it otherwise). getSelectionPosition is 1-based; select() is 0-based.
  const refit = useCallback(() => {
    const inst = instanceRef.current;
    const sel = inst?.hasSelection() ? inst.getSelectionPosition() : undefined;
    // Capture the column count BEFORE the fit — the selection length is in the
    // pre-fit grid; reading inst.cols after fit() would use the new width.
    const preCols = inst?.cols ?? 0;
    fit();
    if (inst && sel) {
      const length = (sel.end.y - sel.start.y) * preCols + (sel.end.x - sel.start.x);
      if (length > 0) inst.select(sel.start.x - 1, sel.start.y - 1, length);
    }
  }, [fit]);

  // Per-session data socket: binary/snapshot/exit only. App owns the control
  // channel (tab list / settings / fonts) on a separate socket.
  useEffect(() => {
    // The name can be newer than this render: it comes on a connection of its own.
    const asked =
      nonceRef.current === undefined ? askedTerminalRef.current?.(sessionId) : undefined;
    const wanted = nonceRef.current ?? asked?.nonce;
    // The pane was here before, and left while the terminal was being made.
    const kept = wanted === undefined ? creationOf(sessionId) : undefined;
    const bound = boundRef.current;
    if (kept) boundRef.current = kept.terminal;
    else if (bound.id !== sessionId || bound.nonce !== wanted)
      boundRef.current = { id: sessionId, nonce: wanted };
    if (!instance) return;
    const gen = ++wsGenRef.current;
    replayPendingRef.current = false;
    // The pane is keyed by SLOT, so a tab switch swaps sessionId in place: a
    // motion frame queued for the old session must never fire into the new
    // session's PTY (dispose clears pending + timer; the gate stays usable).
    mouseGateRef.current?.dispose();
    setExited(false);
    setDetached(false);
    setReplaced(false);
    setSpawnError(null);
    // `reset()` keeps xterm's parser state, and a replay can stop inside an unfinished escape
    // sequence. Without this the new session's first BEL would complete the old session's OSC 52 and
    // copy its text. CAN aborts any control string and does nothing in the ground state; it goes
    // through the write queue so it lands after whatever the old session still has queued.
    const abortSequence = () => instance.write('\x18');
    // The reset waits for it too. Run at once, it cleared the screen BEFORE the old session's queued
    // bytes were parsed, and they were then drawn on the new session's screen (and their OSC 8 links
    // registered under its cells). The callback runs after the CAN is parsed and before the next
    // write, which is the new session's first; a later swap makes its own, so this one stands down.
    //
    // It is the callback of a write of its own because xterm parses the first write after a key press
    // at once: on the CAN, the reset would run then and the blank screen could be painted before the
    // replay queued behind it is parsed.
    const queueReset = () => {
      abortSequence();
      instance.write('', () => {
        if (wsGenRef.current !== gen) return;
        shownRef.current = { instance, sessionId };
        instance.reset();
        // A reset restarts absolute buffer coordinates, and the OSC 8 ranges and the
        // OSC 133 output range are keyed by them — without this a link from the
        // previous tab survives and attaches to whatever the new session draws in the
        // same cells, and its last command's output is read from the new rows.
        clearLinks();
        clearOutputZone();
        clearImages();
      });
    };
    // The tab this pane already shows (Reconnect, Take back) keeps its screen until the new connection
    // has something to put there: an attach can take a while, and one that fails has nothing.
    const shown = shownRef.current;
    let staleScreen = shown?.instance === instance && shown.sessionId === sessionId;
    if (!staleScreen) queueReset();

    answerRef.current = 'none';
    disownedRef.current = false;
    // The tmux session is in the socket's URL (rather than sent after connect) because that is
    // race-free: this attach is what makes the terminal, so there is no window in which it exists
    // without one.
    const ws =
      kept?.ws ??
      new WsClient(
        wsUrlFor(
          sessionId,
          'terminal',
          clientKeyRef.current,
          asked?.tmux,
          windowId,
          wanted ?? null,
        ),
      );
    if (!kept && wanted === undefined) {
      ws.holdInput();
      startCreation({ terminal: boundRef.current, ws });
    }
    wsRef.current = ws;
    const retired = retiredWsRef.current;
    const before = [...retired];
    instance.write('', () => {
      parsedWsRef.current = ws;
      for (const old of before) {
        old.destroy();
        retired.delete(old);
      }
    });
    // Only the pane's current connection has a say: one that a later one took the place of can still
    // close, and the pane is attached by then.
    const reportNone = () => {
      if (wsRef.current === ws) onAttachedRef.current?.(sessionId, null);
    };
    // The server took the attach, for this terminal. The attach may just have created it, or given one
    // of 1.4 the nonce it keeps.
    const opened = (own: string | undefined) => {
      endCreation(sessionId);
      if (boundRef.current.nonce === undefined) boundRef.current.nonce = own;
      else if (boundRef.current.nonce !== own) boundRef.current = { id: sessionId, nonce: own };
      answerRef.current = 'given';
      if (own === nonceRef.current) disownedRef.current = false;
      setReplaced(false);
      ws.nameTerminal(own);
      onAttachedRef.current?.(sessionId, own ?? null);
    };
    let exitTimer: ReturnType<typeof setTimeout> | undefined;

    // Server bytes pass through the trzsz bridge, which is a no-op memcpy until a
    // handshake shows up. Latin-1 keeps the round-trip byte-identical.
    const bridge = createTrzszBridge({
      writeToTerminal: (data) => {
        writeMixed((d) => instance.write(d as string), data);
        if (settingsRef.current.latencyOverlay) {
          requestAnimationFrame(() => latencyRef.current.markPaint(performance.now()));
        }
      },
      sendToServer: (data) => void ws.sendInput(data),
      getColumns: () => instance.cols,
    });
    trzszRef.current = bridge;

    ws.onBinary((buf) => {
      try {
        if (replayPendingRef.current) {
          replayPendingRef.current = false;
          staleScreen = false;
          // A replay is the whole terminal, not an addition to it, and an automatic reconnect gets
          // one while this xterm still shows what the last connection drew. An empty one says the
          // shell is new, and nothing on screen is its own. The reset is queued here and not when the
          // socket closes, so the old screen stays until its replacement is parsed.
          queueReset();
          // It bypasses the bridge — a handshake can't be mid-replay anyway (it is history).
          //
          // It also bypasses the DECODE. This branch writes the bytes directly,
          // so the latin1Decode that used to run before the `if` was building a
          // string of up to 512 KB, character by character, purely to discard
          // it — once per tab switch, on the path the user is waiting on.
          //
          // The empty write marks where the replay starts in xterm's queue: its callback runs once
          // everything queued before it is parsed, and the replay's own callback runs once the replay
          // is, so the OSC 52 guard and the report gate are up for exactly the replay's bytes whatever
          // a reset, a session switch or a live frame has queued around them.
          instance.write('', () => {
            replayDepthRef.current += 1;
          });
          instance.write(new Uint8Array(buf), () => {
            replayDepthRef.current -= 1;
          });
        } else {
          // A server that marks no empty snapshot answers a Reconnect with the new shell's output.
          if (staleScreen) {
            staleScreen = false;
            queueReset();
          }
          bridge.processOutput(latin1Decode(new Uint8Array(buf)));
        }
      } catch {
        /* terminal disposed */
      }
    });
    ws.onMessage((msg) => {
      if (msg.type === 'opened') opened(msg.nonce);
      else if (msg.type === 'ready') {
        answersDa1Ref.current = msg.answersDa1 === true;
        // A server that names no terminals took it without a word.
        if (answerRef.current !== 'given') opened(undefined);
      } else if (msg.type === 'snapshot') replayPendingRef.current = true;
      else if (msg.type === 'exit') {
        ws.stopReconnect();
        reportNone();
        // A closed ACTIVE tab navigates to its strip neighbor within a frame or
        // two (App's sessions handler) and unmounts this pane — delaying the
        // overlay means the user never sees a Reconnect flash mid-navigation.
        // A pane that STAYS (a no-neighbor race) still gets it.
        exitTimer = setTimeout(() => setExited(true), 250);
      } else if (msg.type === 'idTaken') {
        // Trying again would find the same terminal there, which is another window's.
        cancelCreation(sessionId);
        reportNone();
        onIdTakenRef.current?.(sessionId);
      } else if (msg.type === 'spawnFailed') {
        // Nothing is coming from a shell that never started, and reconnecting by itself would try
        // the same spawn in a loop. No delay: the tab stays, so nothing navigates away from it.
        ws.stopReconnect();
        reportNone();
        setSpawnError(msg.error);
      } else if (msg.type === 'detached') {
        // Another client took the session over. The shell is fine — we just
        // don't own it. Suppress the auto-reconnect (it would fight the new
        // owner forever) and offer to take it back on purpose. No delay for a
        // rival: the screen is stale immediately.
        ws.stopReconnect();
        reportNone();
        // A tab moved to another window IS a navigation race: the broadcast that
        // moved it takes this pane to another tab (or away), and it can land after
        // this frame. Nothing is shown unless the pane is still here after the
        // move's hold, which a broadcast this window never heard can cause.
        if (msg.moved) exitTimer = setTimeout(() => setDetached(true), MOVED_TAKEOVER_MS);
        else setDetached(true);
      } else if (msg.type === 'download') {
        // `palmux download` ran in this terminal. One at a time, so the browser saves the
        // files in the order they were typed.
        void (async () => {
          for (const path of msg.paths) {
            const error = await downloadFromServer(path);
            if (error) onTransferErrorRef.current(`${error}: ${path}`);
          }
        })();
      } else if (msg.type === 'cliOpen') {
        // `palmux open` ran in this terminal. The answer goes back on this same socket, which is
        // how the server knows which request it belongs to.
        ws.sendCliResult({
          type: 'cliResult',
          requestId: msg.requestId,
          results: msg.goto
            ? onCliOpenRef.current(msg.paths, msg.goto)
            : onCliOpenRef.current(msg.paths),
        });
      } else if (msg.type === 'cliWeb') {
        ws.sendCliResult({
          type: 'cliResult',
          requestId: msg.requestId,
          results: [onCliWebRef.current(msg.url)],
        });
      } else if (msg.type === 'cliGit') {
        const { results, note } = onCliGitRef.current(msg.repo);
        ws.sendCliResult({
          type: 'cliResult',
          requestId: msg.requestId,
          results,
          ...(note !== undefined ? { note } : {}),
        });
      }
      // settings / extraKeys / fonts / tabCreated / sessions arrive here too (broadcasts go
      // to every socket) but are the control socket's job.
    });
    const begin = () => {
      // What the last connection left half-received ended with it: a marker whose replay never came
      // would take this connection's live output for one, and an escape sequence would swallow it.
      replayPendingRef.current = false;
      answerRef.current = 'asked';
      abortSequence();
      setExited(false);
      setDetached(false);
      setSpawnError(null);
      ws.sendResize(instance.cols, instance.rows);
    };
    ws.onOpen(begin);
    ws.onClose(() => {
      reportNone();
      const isRefused = answerRef.current !== 'given' && disownedRef.current;
      answerRef.current = 'none';
      if (!isRefused) return;
      ws.stopReconnect();
      setReplaced(true);
    });
    if (!kept) ws.connect();
    else if (ws.isOpen()) begin();

    return () => {
      clearTimeout(exitTimer);
      reportNone();
      if (wsRef.current === ws) wsRef.current = null;
      bridge.dispose();
      if (trzszRef.current === bridge) trzszRef.current = null;
      if (creationOf(sessionId)?.ws === ws) {
        leaveCreation(sessionId, {
          onNamed: (own) => {
            onAttachedRef.current?.(sessionId, own ?? null);
            onAttachedRef.current?.(sessionId, null);
          },
          onTaken: () => onIdTakenRef.current?.(sessionId),
        });
        return;
      }
      ws.retire();
      retired.add(ws);
    };
  }, [instance, sessionId, reconnectNonce, clearLinks, clearOutputZone, clearImages, windowId]);

  // After the effect above, whose cleanup then runs first. A terminal that is gone parses nothing more.
  useEffect(() => {
    const retired = retiredWsRef.current;
    return () => {
      for (const ws of retired) ws.destroy();
      retired.clear();
    };
  }, [instance]);

  // After the effect above, so `wsRef` is this session's socket. A list that names another terminal
  // than the one this pane is on must not send its reconnects there: that one is somebody else's, and
  // attaching would take it from them. The owner can.
  //
  // An attach can also give this very terminal another name (one of 1.4 gets the one it keeps), and the
  // list is on another connection, which can bring it before the greeting of this one. So the greeting
  // has the last word: an open connection is waited for, and one still on its way takes the card back.
  // One that ends without a greeting proves the list right (`onClose` above).
  useEffect(() => {
    const bound = boundRef.current.nonce;
    disownedRef.current = nonce !== undefined && bound !== undefined && bound !== nonce;
    if (!disownedRef.current || answerRef.current === 'asked') return;
    if (answerRef.current === 'given') wsRef.current?.stopReconnect();
    onAttachedRef.current?.(sessionId, null);
    setReplaced(true);
  }, [nonce, sessionId]);

  // Neutralize xterm's own textarea on mobile so all input flows through App's
  // #mobile-kbd (incremental IME). Intact on desktop.
  useEffect(() => {
    if (!instance) return;
    instance.options.disableStdin = mobileActive;
    const xta = instance.textarea;
    if (!xta) return;
    if (mobileActive) {
      xta.setAttribute('inputmode', 'none');
      xta.readOnly = true;
      xta.tabIndex = -1;
      xta.blur();
    } else {
      xta.removeAttribute('inputmode');
      xta.readOnly = false;
      xta.tabIndex = 0;
    }
  }, [instance, mobileActive]);

  // Register this pane's API for the shared input surfaces; keep it live.
  useEffect(() => {
    if (!instance) return;
    const api: PaneApi = {
      sendInput,
      destination,
      paste: (t, to = destination()) => {
        if (to.message) return to.message(t);
        if (!sameTerminal(to.terminal, boundRef.current)) return false;
        return sendInput(asPasted(t, instance.modes.bracketedPasteMode));
      },
      pasteImage: (file) => void uploadFile(file),
      openPicker,
      openImagePicker,
      focus: () => {
        if (!chatOnRef.current) instance.focus();
      },
      blur: () => instance.blur(),
      refit,
      refreshFont,
      refreshTheme,
      exportScrollback: () => serialize(),
      copyLastOutput: () => copyLastOutput(),
      openSearch: () => setSearchOpen(true),
      term: () => instanceRef.current,
      container: () => wrapRef.current,
    };
    return registry.register(slot, api);
  }, [
    instance,
    slot,
    registry,
    sendInput,
    destination,
    openPicker,
    openImagePicker,
    uploadFile,
    refit,
    refreshFont,
    refreshTheme,
    serialize,
    copyLastOutput,
  ]);

  // Desktop focus follows a click on the pane; mobile focus is single-slot.
  const focusThisSlot = useCallback(() => onFocusRequest(slot), [onFocusRequest, slot]);

  const cls =
    `term-wrap${dragActive ? ' drag-active' : ''}` +
    (inSplit ? ' slot' : '') +
    (inSplit && focused ? ' focused' : '');

  return (
    <div
      className={cls}
      // Hidden under the chat: the overlays in here carry a z-index the chat does not outrank, and a Tab
      // would still reach their buttons and xterm's own field.
      style={chatOn ? { ...style, visibility: 'hidden' } : style}
      ref={wrapRef}
      data-terminal-tab={sessionId}
      onMouseDown={focusThisSlot}
      data-testid={`term-pane-${slot}`}
    >
      <div
        className="term-host"
        ref={ref as Ref<HTMLDivElement>}
        style={keptHeight === null ? undefined : { height: keptHeight }}
      />
      {searchOpen && <SearchBar search={search} onClose={() => setSearchOpen(false)} />}
      {linkMenu && (
        <LinkMenu
          state={linkMenu}
          onOpen={openLink}
          onCopy={(url) => void copyText(url)}
          onClose={() => setLinkMenu(null)}
        />
      )}
      {settings.latencyOverlay && <LatencyOverlay recorder={latencyRef.current} />}
      {endCard && (
        // A real dialog, not a decorated div. The pane behind it is a frozen
        // last frame and this button is the only way out, so a keyboard user
        // must not have to discover it by tabbing past a terminal that still
        // holds focus — `alertdialog` announces it, and the ref below moves
        // focus onto the action as it mounts.
        <div className="exit-overlay">
          <div
            className="exit-card"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={`exit-msg-${sessionId}`}
            aria-describedby={`exit-hint-${sessionId}`}
          >
            <p className="exit-card-msg" id={`exit-msg-${sessionId}`} style={WRAP_ANYWHERE}>
              {endCard.message}
            </p>
            <p className="exit-card-hint" id={`exit-hint-${sessionId}`}>
              {endCard.hint}
            </p>
            <Button
              ref={exitButtonRef}
              variant="primary"
              data-testid="exit-reconnect"
              onClick={() => setReconnectNonce((n) => n + 1)}
            >
              {endCard.action}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};
