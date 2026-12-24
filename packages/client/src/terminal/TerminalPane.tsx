// ── Terminal pane ─────────────────────────────────────────────────────────────
//
// A self-contained terminal instance: its own xterm (via useTerminal), its own
// per-session data WsClient (binary/snapshot/exit only — the app's control
// channel is a separate socket in App), its own replay-suppression and DA/DSR
// report-gating (per-document hasFocus, unchanged from the single-terminal app),
// its own fit/resize, exit overlay (per-pane reconnect, never a full reload),
// file upload, and mobile gestures. App renders one (single slot) or two (split)
// of these; the mobile input surfaces route to the focused one via the registry.

import { useCallback, useEffect, useRef, useState, type CSSProperties, type Ref } from 'react';
import type { CliGoto, CliResultEntry } from '@palmux/shared';
import type { ClientSettings } from '../settings/settings';
import { resolveMobileMode } from '../settings/settings';
import { useTerminal } from './useTerminal';
import { SearchBar } from './SearchBar';
import { useFileUpload } from './useFileUpload';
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
import { downloadFromServer } from './download';
import { wsUrlFor } from '../session/session-url';
import type { PaneApi, SplitRegistry } from '../session/SplitFocusContext';
import { onTabFocusRequest, takeTabFocus } from '../session/tab-focus';

/** How long a pane evicted by a move waits for the broadcast that moves its tab away before it
 *  offers Take back: App's hold on an unconfirmed move (`OPTIMISTIC_MOVE_MS`) has the same bound. */
const MOVED_TAKEOVER_MS = 2000;
/** A spawn error can be one long path, which would otherwise widen past the exit card. */
const WRAP_ANYWHERE: CSSProperties = { overflowWrap: 'anywhere' };

/** Reads the tmux session a freshly chosen terminal should open in. App owns the pending map.
 *  `'peek'` reads the target and leaves it pending, so that a spawn that fails can be tried again
 *  with it; without `'peek'` the target is taken, once the shell has shown that it started. */
export type TakeSpawnTmux = (id: string, peek?: 'peek') => string | null | undefined;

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
  takeSpawnTmux?: TakeSpawnTmux | undefined;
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
  style,
  maxUploadBytes,
  isBlocked,
  onAutoCopy,
  onTransferError,
  onCliOpen,
  onCliGit,
  onCliWeb,
  onFocusRequest,
  takeSpawnTmux,
  window: windowId,
  gestures,
}: TerminalPaneProps) => {
  const wsRef = useRef<WsClient | null>(null);
  const wsGenRef = useRef(0);
  const suppressInputRef = useRef(false);
  // Held in a ref so a new callback identity from App cannot re-open the socket.
  const takeSpawnTmuxRef = useRef(takeSpawnTmux);
  takeSpawnTmuxRef.current = takeSpawnTmux;
  const replayPendingRef = useRef(false);
  // Replay chunks xterm is parsing right now, counted by write-queue position (see the OSC 52 guard
  // below), so it is deliberately not tied to a socket generation.
  const replayDepthRef = useRef(0);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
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

  // One card at a time. A failed spawn outranks the others: a server that drops what it built for a
  // shell that never started may end or evict this socket too, and the reason is what matters.
  const endCard =
    spawnError !== null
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

  // Move focus onto the overlay's action as it appears — and only then, so a
  // healthy pane never has focus stolen from the terminal.
  useEffect(() => {
    if (ended) exitButtonRef.current?.focus();
  }, [ended]);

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

  // DA/DSR REPORTS ARE NO LONGER GATED ON FOCUS. They used to be dropped while
  // the document was unfocused and for a second after it regained focus, as a
  // proxy for "these are answers to REPLAYED queries, not live ones". That proxy
  // is obsolete — `suppressInputRef` above covers the replay exactly: the server
  // sends the ring as ONE binary frame after the `snapshot` marker, and the flag
  // is held across that whole `write()` until its completion callback fires.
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
  const onData = useCallback((d: string) => {
    if (suppressInputRef.current) return;
    if (isBlockedRef.current()) return; // a panel/chooser is up — no terminal to type into
    if (mouseGateRef.current?.feed(d)) return; // motion frame: dropped or queued
    // A live trzsz transfer owns the input stream (its own control protocol).
    if (trzszRef.current?.processInput(d)) return;
    if (settingsRef.current.latencyOverlay) latencyRef.current.markInput(performance.now());
    wsRef.current?.sendInput(d);
  }, []);

  const getFocused = useCallback(() => focusedRef.current, []);

  // File upload: paste / drop / picker → POST /upload → inject the temp path.
  const uploadPasteRef = useRef<(file: File) => void>(() => {});
  const onPasteImage = useCallback((file: File) => uploadPasteRef.current(file), []);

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
  } = useTerminal({
    settings,
    onData,
    onResize,
    onAutoCopy,
    onPasteImage,
    getFocused,
    onSearch: () => setSearchOpen(true),
  });

  // A block cursor fills only while this slot is the focused one — re-evaluate
  // whenever slot focus changes (window focus/visibility is handled internally).
  useEffect(() => {
    syncCursor();
  }, [focused, syncCursor]);

  const instanceRef = useRef(instance);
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
  // this one, in the same commit that hands the pane its instance. A live OSC 52 is not a replay and
  // reaches the addon untouched.
  useEffect(() => {
    if (!instance) return;
    // A new instance has an empty write queue, so no pending callback can undo this.
    replayDepthRef.current = 0;
    const handler = instance.parser.registerOscHandler(52, () => replayDepthRef.current > 0);
    return () => handler.dispose();
  }, [instance]);

  // The tab was just chosen (a pill, a chord): take the keyboard. A switch between two terminals of
  // this pane keeps the same xterm, so nothing else would move focus off the pill that was clicked.
  // The exit overlay's button keeps focus while it is up: it is the only way out of that state.
  useEffect(() => {
    if (!instance || ended) return;
    const take = () => {
      if (takeTabFocus(sessionId)) instance.focus();
    };
    take();
    return onTabFocusRequest(take);
  }, [instance, sessionId, ended]);

  const onUploaded = useCallback(() => {
    if (!resolveMobileMode(settingsRef.current.mobileMode)) instanceRef.current?.focus();
  }, []);
  const { dragActive, openPicker, openImagePicker, uploadFile } = useFileUpload({
    sendToPty: sendInput,
    sessionId,
    maxBytes: maxUploadBytes,
    wrapRef,
    isBlocked,
    getFocused,
    onUploaded,
    onError: onTransferError,
  });
  uploadPasteRef.current = (file) => void uploadFile(file);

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
    if (!instance) return;
    const gen = ++wsGenRef.current;
    replayPendingRef.current = false;
    suppressInputRef.current = false;
    // The pane is keyed by SLOT, so a tab switch swaps sessionId in place: a
    // motion frame queued for the old session must never fire into the new
    // session's PTY (dispose clears pending + timer; the gate stays usable).
    mouseGateRef.current?.dispose();
    setExited(false);
    setDetached(false);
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
        instance.reset();
        // A reset restarts absolute buffer coordinates, and the OSC 8 ranges and the
        // OSC 133 output range are keyed by them — without this a link from the
        // previous tab survives and attaches to whatever the new session draws in the
        // same cells, and its last command's output is read from the new rows.
        clearLinks();
        clearOutputZone();
      });
    };
    queueReset();

    // Read HERE, not at mount: the pane is keyed by slot, so one instance
    // serves many tabs. Baking it into the socket URL (rather than sending it
    // after connect) is what makes it race-free — this attach is what spawns the
    // shell, so there is no window in which the shell exists without it.
    const tmux = takeSpawnTmuxRef.current?.(sessionId, 'peek');
    const ws = new WsClient(wsUrlFor(sessionId, 'terminal', clientKeyRef.current, tmux, windowId));
    wsRef.current = ws;
    // The target stays pending until this shell prints or exits: before that a spawn may still fail,
    // and the Reconnect button, or a dropped socket's retry, has to ask for the session again.
    let targetPending = tmux !== undefined;
    const spendTarget = () => {
      if (!targetPending) return;
      targetPending = false;
      takeSpawnTmuxRef.current?.(sessionId);
      ws.dropTmuxTarget();
    };
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    // Which replay the input gate waits for: a reconnect can queue one while the last is unparsed.
    let lastReplay = 0;

    // Server bytes pass through the trzsz bridge, which is a no-op memcpy until a
    // handshake shows up. Latin-1 keeps the round-trip byte-identical.
    const bridge = createTrzszBridge({
      writeToTerminal: (data) => {
        writeMixed((d) => instance.write(d as string), data);
        if (settingsRef.current.latencyOverlay) {
          requestAnimationFrame(() => latencyRef.current.markPaint(performance.now()));
        }
      },
      sendToServer: (data) => void wsRef.current?.sendInput(data),
      getColumns: () => instance.cols,
    });
    trzszRef.current = bridge;

    ws.onBinary((buf) => {
      spendTarget();
      try {
        if (replayPendingRef.current) {
          replayPendingRef.current = false;
          suppressInputRef.current = true;
          const thisReplay = ++lastReplay;
          // A replay is the whole terminal, not an addition to it, and an automatic reconnect gets
          // one while this xterm still shows what the last connection drew. The reset is queued here
          // and not when the socket closes, so the old screen stays until its replacement is parsed,
          // and stays for good when the server has nothing to replay.
          queueReset();
          // Replay must clear the suppression flag on completion, so it bypasses
          // the bridge — a handshake can't be mid-replay anyway (it is history).
          //
          // It also bypasses the DECODE. This branch writes the bytes directly,
          // so the latin1Decode that used to run before the `if` was building a
          // string of up to 512 KB, character by character, purely to discard
          // it — once per tab switch, on the path the user is waiting on.
          //
          // The empty write marks where the replay starts in xterm's queue: its callback runs once
          // everything queued before it is parsed, and the replay's own callback runs once the replay
          // is, so the OSC 52 guard is up for exactly the replay's bytes whatever a reset, a session
          // switch or a live frame has queued around them.
          instance.write('', () => {
            replayDepthRef.current += 1;
          });
          instance.write(new Uint8Array(buf), () => {
            replayDepthRef.current -= 1;
            if (wsGenRef.current === gen && thisReplay === lastReplay) {
              suppressInputRef.current = false;
            }
          });
        } else {
          bridge.processOutput(latin1Decode(new Uint8Array(buf)));
        }
      } catch {
        /* terminal disposed */
      }
    });
    ws.onMessage((msg) => {
      if (msg.type === 'snapshot') replayPendingRef.current = true;
      else if (msg.type === 'exit') {
        ws.stopReconnect();
        spendTarget();
        // A closed ACTIVE tab navigates to its strip neighbor within a frame or
        // two (App's sessions handler) and unmounts this pane — delaying the
        // overlay means the user never sees a Reconnect flash mid-navigation.
        // A pane that STAYS (a no-neighbor race) still gets it.
        exitTimer = setTimeout(() => setExited(true), 250);
      } else if (msg.type === 'spawnFailed') {
        // Nothing is coming from a shell that never started, and reconnecting by itself would try
        // the same spawn in a loop. No delay: the tab stays, so nothing navigates away from it.
        ws.stopReconnect();
        // The target is for the retry: whatever else this socket still delivers must not spend it.
        targetPending = false;
        setSpawnError(msg.error);
      } else if (msg.type === 'detached') {
        // Another client took the session over. The shell is fine — we just
        // don't own it. Suppress the auto-reconnect (it would fight the new
        // owner forever) and offer to take it back on purpose. No delay for a
        // rival: the screen is stale immediately.
        ws.stopReconnect();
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
      // sessions / settings / extraKeys / fonts / ready / tabCreated arrive here
      // too (broadcasts go to every socket) but are the control socket's job.
    });
    ws.onOpen(() => {
      // What the last connection left half-received ended with it: a marker whose replay never came
      // would take this connection's live output for one, and an escape sequence would swallow it.
      replayPendingRef.current = false;
      abortSequence();
      setExited(false);
      setDetached(false);
      setSpawnError(null);
      ws.sendResize(instance.cols, instance.rows);
    });
    ws.connect();

    return () => {
      clearTimeout(exitTimer);
      if (wsRef.current === ws) wsRef.current = null;
      bridge.dispose();
      if (trzszRef.current === bridge) trzszRef.current = null;
      ws.destroy();
    };
  }, [instance, sessionId, reconnectNonce, clearLinks, clearOutputZone, windowId]);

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
      // NOT instance.paste(): xterm silently drops ALL input (triggerDataEvent)
      // while options.disableStdin is set — which the mobile layer does above.
      // A programmatic paste (dictation) must reach the PTY on both layouts, so
      // mirror xterm's paste transform (\n → \r, bracket while the app has
      // bracketed paste on) over sendInput directly.
      paste: (t) => {
        const text = t.replace(/\r?\n/g, '\r');
        return sendInput(instance.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text);
      },
      pasteImage: (file) => void uploadFile(file),
      openPicker,
      openImagePicker,
      focus: () => instance.focus(),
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
      style={style}
      ref={wrapRef}
      onMouseDown={focusThisSlot}
      data-testid={`term-pane-${slot}`}
    >
      <div className="term-host" ref={ref as Ref<HTMLDivElement>} />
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
