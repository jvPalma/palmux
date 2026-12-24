// ── Terminal hook ─────────────────────────────────────────────────────────────
//
// Wraps the local useXTerm host. The hook recreates the Terminal whenever the
// `options` identity changes, so we pass a STABLE options object (captured from
// the first render) and apply later setting changes imperatively. All addons —
// including WebGL, which must load after open() — are loaded in our own effect.

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useXTerm } from './useXTerm';
import type { ITerminalInitOnlyOptions, ITerminalOptions, Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { SerializeAddon } from '@xterm/addon-serialize';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { createOsc8Tracker, findRegexLinkInRow, isSafeUrl, normalizeUrl } from './links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import type { ImageAddon } from './vendor/addon-image/ImageAddon';
import { loadedImageModule, loadImageModule } from './image-module';
import { imageAddonOptions } from './image-support';
import { resolveMobileMode, type ClientSettings } from '../settings/settings';
import { getProfile, toXtermTheme } from '../settings/themes';
import { ensureColorEmojiFont, withSymbolFallback } from '../settings/fonts';
import { copyText } from '../mobile/clipboard';
import { stripTrailingSpaces } from './copy-text';

export interface UseTerminalParams {
  settings: ClientSettings;
  /** `byUser` is xterm's own word on where `data` comes from: true for a key, a paste and anything done
   *  with the mouse, its reports included, and false for what the terminal says by itself. */
  onData: (data: string, byUser: boolean) => void;
  onResize?: (cols: number, rows: number) => void;
  /** Called after copy-on-select lands text in the clipboard (e.g. show a toast). */
  onAutoCopy?: () => void;
  /** Called with a clipboard chord. What it returns takes what the clipboard held, its text or else an
   *  image, once that answers, which can take a while: the browser may ask first. */
  holdPaste?: () => (pasted: string | File) => void;
  /** Whether this instance is the focused slot. The window-level Ctrl+Shift+C/V
   *  listener is per-instance, so with two split panes it must only act for the
   *  focused one — else a paste would land in both shells. Defaults to focused. */
  getFocused?: () => boolean;
  /** Open this pane's search bar (used by the ctrlFSearch interception toggle). */
  onSearch?: () => void;
  /** Takes what the terminal answers to a Kitty command and to a primary device-attributes query. By
   *  default it goes to `onData`. */
  onReply?: (reply: string) => void;
  /** True once the server has said it answers primary device-attributes queries, which silences this
   *  side. A ref, read per query, because the server says so after the terminal exists. */
  answersDa1Ref?: { current: boolean };
}

// Ctrl+Shift+V paste: text when the clipboard has any, otherwise hand an image
// over to the upload flow. Falls back to plain readText when the clipboard-read
// permission (or the API itself) is unavailable.
async function pasteClipboard(deliver: (pasted: string | File) => void): Promise<void> {
  try {
    if (navigator.clipboard?.read) {
      const items = await navigator.clipboard.read();
      const hasText = items.some((i) => i.types.includes('text/plain'));
      if (!hasText) {
        for (const item of items) {
          const type = item.types.find((t) => t.startsWith('image/'));
          if (type) {
            const blob = await item.getType(type);
            deliver(new File([blob], `clipboard.${type.split('/')[1] ?? 'png'}`, { type }));
            return;
          }
        }
      }
    }
  } catch {
    /* clipboard.read denied — text fallback below */
  }
  try {
    const text = await navigator.clipboard?.readText();
    if (text) deliver(text);
  } catch {
    /* clipboard unavailable */
  }
}

/** Open a terminal link, but only for schemes we are willing to hand the OS.
 *  Terminal output is untrusted — a `javascript:` "link" must never be opened. */
export function openLink(url: string): void {
  const target = normalizeUrl(url);
  if (!isSafeUrl(target)) return;
  window.open(target, '_blank', 'noopener,noreferrer');
}

/** What the terminal says it is: with the image addon, one that draws SIXEL (`4`). */
const DA1_WITH_IMAGES = '\x1b[?62;4;9;22c';
const DA1_PLAIN = '\x1b[?1;2c';

/** The part of xterm's core read here, which is good for the version the client pins. */
interface TerminalWithCore {
  _core: { coreService: { onUserInput: (listener: () => void) => { dispose: () => void } } };
}

export interface UseTerminalResult {
  ref: RefObject<HTMLDivElement | null>;
  /** Null until everything that parses its output is in it. */
  instance: Terminal | null;
  fit: () => void;
  search: () => SearchAddon | null;
  /** Serialize the current buffer+scrollback to text (null before the addon loads). */
  serialize: () => string | null;
  /** The last command's output text via OSC-133 zones (null if unavailable). */
  copyLastOutput: () => string | null;
  /** The link (OSC-8 or a regex match) at an absolute buffer cell, or null. */
  linkAt: (col: number, absRow: number) => string | null;
  /** The active OSC-133 output zone in absolute rows, or null. */
  outputZone: () => { start: number; end: number } | null;
  /** Re-measure + re-rasterize after a late-loading web font becomes available. */
  refreshFont: () => void;
  /** Re-read the canvas palette after the theme registry changes (user themes). */
  refreshTheme: () => void;
  /** Re-evaluate the focus-aware cursor (call when the pane's focus changes). */
  syncCursor: () => void;
  /** Forget every tracked OSC 8 range — call alongside `Terminal.reset()`. */
  clearLinks: () => void;
  /** Forget the OSC 133 output range — call alongside `Terminal.reset()`. */
  clearOutputZone: () => void;
  /** Forget every image, drawn, kept or arriving — call alongside `Terminal.reset()`. */
  clearImages: () => void;
}

export function useTerminal(params: UseTerminalParams): UseTerminalResult {
  const initial = useRef(params.settings).current;

  const options = useMemo<ITerminalOptions & ITerminalInitOnlyOptions>(
    () => ({
      fontSize: initial.fontSize,
      fontFamily: withSymbolFallback(initial.fontFamily),
      theme: toXtermTheme(getProfile(initial.themeId)),
      scrollback: initial.scrollback,
      cursorBlink: initial.cursorBlink,
      cursorStyle: initial.cursorStyle,
      allowProposedApi: true,
      macOptionIsMeta: true,
      // macOS: xterm.js ignores Shift for the mouse-report bypass; Option+drag is the only supported gesture.
      macOptionClickForcesSelection: true,
      fontWeightBold: '700',
    }),
    [initial],
  );

  const { ref, instance } = useXTerm(options);

  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const serializeRef = useRef<SerializeAddon | null>(null);
  const instRef = useRef<Terminal | null>(null);
  const cwdRef = useRef<string | null>(null);
  const outStartRef = useRef<number | null>(null);
  const outEndRef = useRef<number | null>(null);
  const osc8Ref = useRef(createOsc8Tracker());
  const settingsRef = useRef(params.settings);
  settingsRef.current = params.settings;
  const onSearchRef = useRef(params.onSearch);
  onSearchRef.current = params.onSearch;
  const instanceRef = useRef<Terminal | null>(null);
  instanceRef.current = instance;
  const onDataRef = useRef(params.onData);
  const onReplyRef = useRef(params.onReply);
  const onResizeRef = useRef(params.onResize);
  const onAutoCopyRef = useRef(params.onAutoCopy);
  const paramsRef = useRef(params);
  const getFocusedRef = useRef(params.getFocused);
  useEffect(() => {
    onDataRef.current = params.onData;
    onReplyRef.current = params.onReply;
    onResizeRef.current = params.onResize;
    onAutoCopyRef.current = params.onAutoCopy;
    paramsRef.current = params;
    getFocusedRef.current = params.getFocused;
  });

  // xterm 5 measured its own scrollBarWidth and FitAddon fell back to a phantom
  // 15px when we hid the scrollbar, so doFit used to zero that internal first.
  // addon-fit 0.11 dropped the field: it reserves a flat
  // `overviewRuler.width || 14` and there is no way to ask for zero (a 0 hits
  // the fallback). The mobile CSS takes that gutter back by overhanging the
  // host — see `.app.mobile .term-host` in index.css.
  const doFit = useCallback(() => {
    const fit = fitRef.current;
    if (!fit) return;
    try {
      fit.fit();
    } catch {
      /* not laid out yet */
    }
    // Measure the sub-row remainder for the mobile bottom-align (see
    // `.app.mobile .term-host .xterm` in index.css). Zeroed FIRST because the
    // transform it feeds would otherwise be included in the very measurement
    // that produces it, and the value would collapse to 0 on the second fit.
    const host = ref.current;
    const screen = host?.querySelector('.xterm-screen');
    if (host && screen) {
      host.style.setProperty('--fit-rem', '0px');
      const gap = host.getBoundingClientRect().bottom - screen.getBoundingClientRect().bottom;
      host.style.setProperty('--fit-rem', `${Math.max(0, Math.round(gap))}px`);
    }
  }, [ref]);

  // Focus-aware cursor. On mobile the keystrokes go through a SEPARATE hidden
  // textarea, so xterm's own helper textarea is never focused — xterm would draw
  // the blurred (hollow) cursor forever. We instead drive `cursorInactiveStyle`
  // from real app focus: a FILLED block while the window is focused/visible and
  // this pane is the active slot, a hollow outline when backgrounded or the pane
  // is unfocused (matching desktop's focused=filled / away=hollow behaviour).
  const applyCursor = useCallback(() => {
    const term = instanceRef.current;
    if (!term) return;
    const docActive =
      typeof document === 'undefined' ||
      (document.visibilityState !== 'hidden' && document.hasFocus());
    const paneFocused = getFocusedRef.current ? getFocusedRef.current() : true;
    const active = docActive && paneFocused;
    term.options.cursorInactiveStyle = active ? (term.options.cursorStyle ?? 'block') : 'outline';
  }, []);

  // Load addons + wire I/O once the instance exists (post-open).
  useEffect(() => {
    if (!instance) return;

    const fit = new FitAddon();
    instance.loadAddon(fit);
    fitRef.current = fit;

    const search = new SearchAddon();
    instance.loadAddon(search);
    searchRef.current = search;
    const serialize = new SerializeAddon();
    instance.loadAddon(serialize);
    serializeRef.current = serialize;

    // Regex link pass. Route activation through our own scheme allowlist rather
    // than the addon's default window.open.
    instance.loadAddon(new WebLinksAddon((_e, uri) => openLink(uri)));
    // OSC-8 hyperlinks: xterm renders + clicks them, we only need the URL for the
    // right-click menu and the mobile tap resolver, so the handler RETURNS FALSE
    // and lets xterm's own OSC-8 handling run underneath.
    instance.options.linkHandler = {
      activate: (_e, text) => openLink(text),
      allowNonHttpProtocols: false,
    };
    instance.loadAddon(new ClipboardAddon());
    instance.loadAddon(new Unicode11Addon());
    instance.unicode.activeVersion = '11';
    instRef.current = instance;

    // Shell integration: OSC 7 (cwd) + OSC 133 (command zones). Additive — a
    // shell emitting none of these is unaffected.
    const absY = (): number => instance.buffer.active.baseY + instance.buffer.active.cursorY;
    instance.parser.registerOscHandler(7, (data) => {
      const path = /^file:\/\/[^/]*(\/.*)$/.exec(data)?.[1];
      if (path) {
        try {
          cwdRef.current = decodeURIComponent(path);
        } catch {
          cwdRef.current = path;
        }
      }
      return true;
    });
    instance.parser.registerOscHandler(8, (data) => {
      // `params;URI` — an empty URI closes the open link.
      const semi = data.indexOf(';');
      const uri = semi >= 0 ? data.slice(semi + 1) : '';
      const x = instance.buffer.active.cursorX;
      if (uri) osc8Ref.current.begin(uri, x, absY());
      else osc8Ref.current.end(x, absY());
      return false; // fall through to xterm's built-in OSC-8 handling
    });
    instance.parser.registerOscHandler(133, (data) => {
      const kind = data.charAt(0);
      if (kind === 'C') {
        outStartRef.current = absY();
        outEndRef.current = null;
      } else if (kind === 'D') {
        outEndRef.current = absY();
      }
      return true;
    });

    const forceRepaint = () => {
      try {
        instance.refresh(0, instance.rows - 1);
      } catch {
        /* renderer not ready */
      }
    };

    // WebGL is the GPU fast path; fall back to the default renderer if the
    // context can't be created (no WebGL2, lost context).
    // NOTE: programming-ligature shaping is NOT supported on the WebGL renderer
    // (xterm's ligatures addon only works with the DOM renderer, which would
    // give up GPU acceleration) — a documented limitation, not a regression.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        // Mobile browsers drop the GL context when the tab is backgrounded /
        // the phone is locked. Dispose → DOM renderer, then force a repaint or
        // the screen (and the cursor) stay blank on return.
        webgl.dispose();
        requestAnimationFrame(forceRepaint);
      });
      instance.loadAddon(webgl);
    } catch {
      /* canvas/DOM renderer remains */
    }

    // Returning to the foreground (app switch / unlock): re-fit, repaint so the
    // cursor and content aren't left blank, and re-evaluate the focus cursor.
    const onFocusVisibility = () => {
      applyCursor();
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      doFit();
      forceRepaint();
    };
    window.addEventListener('focus', onFocusVisibility);
    window.addEventListener('blur', applyCursor);
    document.addEventListener('visibilitychange', onFocusVisibility);
    applyCursor();

    // xterm tells the two apart itself, though its public API does not: `onUserInput` fires within the
    // same call, right before the `onData` of what the user did, and never for an answer to a query.
    const { coreService } = (instance as unknown as TerminalWithCore)._core;
    let fromUser = false;
    const userDisp = coreService.onUserInput(() => {
      fromUser = true;
    });
    const dataDisp = instance.onData((d) => {
      const byUser = fromUser;
      fromUser = false;
      onDataRef.current(d, byUser);
    });
    const resizeDisp = instance.onResize(({ cols, rows }) => onResizeRef.current?.(cols, rows));

    // Ctrl+Shift+C / Ctrl+Shift+V — the standard Linux-terminal clipboard combo.
    // ALWAYS swallowed, app-wide and even with an empty selection: muscle memory
    // fires it constantly, and any miss opens the browser's devtools inspector.
    // (DevTools stays reachable via F12 / Ctrl+Shift+I.) A window-level capture
    // listener covers the case where focus isn't inside xterm; the xterm-level
    // handler keeps Ctrl+C itself flowing to the shell as SIGINT.
    const isClipboardCombo = (e: KeyboardEvent): boolean =>
      e.ctrlKey &&
      e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      (e.code === 'KeyC' || e.code === 'KeyV');
    // Opt-in (default OFF) plain Ctrl+V, so vim/readline users keep the literal
    // control byte unless they enable it.
    const isPasteKey = (e: KeyboardEvent): boolean =>
      settingsRef.current.ctrlVPaste &&
      e.ctrlKey &&
      !e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      e.code === 'KeyV';
    // xterm has no part in what is typed in the phone keyboard's field.
    const isInPhoneField = (e: KeyboardEvent): boolean =>
      e.target instanceof Element && e.target.id === 'mobile-kbd';
    // The capture listener runs first and performs the action exactly once;
    // xterm's handler only opts out so the combo never reaches the shell.
    const pasteChord = () => {
      const deliver = paramsRef.current.holdPaste?.();
      if (deliver) void pasteClipboard(deliver);
    };
    const winCombo = (e: KeyboardEvent) => {
      if (!isClipboardCombo(e) && !(isPasteKey(e) && isInPhoneField(e))) return;
      // With two split panes each installs this listener; only the focused one
      // acts (else a paste lands in both shells). Default (no getFocused) = act.
      if (getFocusedRef.current && !getFocusedRef.current()) return;
      e.preventDefault();
      e.stopPropagation(); // the phone keyboard's field would encode it for the shell
      if (e.code === 'KeyC') {
        const sel = instance.getSelection();
        if (sel) void navigator.clipboard?.writeText(stripTrailingSpaces(sel)).catch(() => {});
      } else {
        // Text wins when present (the normal terminal paste); an image-only
        // clipboard (fresh screenshot) routes to the upload-and-inject flow —
        // preventDefault above suppressed the native paste event, so the
        // document-level image-paste listener can never see this combo.
        pasteChord();
      }
    };
    window.addEventListener('keydown', winCombo, { capture: true });
    instance.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      if (isClipboardCombo(e)) return false; // handled by the window listener above
      const s = settingsRef.current;
      const plainCtrl = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
      if (isPasteKey(e)) {
        // preventDefault stops the browser's own paste event from ALSO firing
        // (which would double-paste); stopPropagation keeps it off other handlers.
        e.preventDefault();
        e.stopPropagation();
        pasteChord();
        return false;
      }
      // Opt-in (default OFF) like the paste above.
      if (plainCtrl && s.ctrlFSearch && e.code === 'KeyF') {
        // preventDefault stops the browser's Ctrl+F find-in-page from opening too.
        e.preventDefault();
        e.stopPropagation();
        onSearchRef.current?.();
        return false;
      }
      return true;
    });

    // Copy-on-select: under mouse reporting (tmux mouse on) xterm drops the
    // shift-selection the instant the button is released, so the text must be
    // captured AT EVENT TIME — by the time a debounce fires, getSelection() is
    // already empty. copyText (not navigator.clipboard directly) so the
    // execCommand fallback covers non-secure origins like http://<lan-ip>.
    let selTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingSel = '';
    const selDisp = instance.onSelectionChange(() => {
      const sel = instance.getSelection();
      if (sel) pendingSel = sel; // remember the latest non-empty selection
      clearTimeout(selTimer);
      selTimer = setTimeout(() => {
        if (!pendingSel) return;
        const text = pendingSel;
        pendingSel = '';
        void copyText(stripTrailingSpaces(text)).then((ok) => {
          if (ok) onAutoCopyRef.current?.();
        });
      }, 120);
    });

    doFit();
    onResizeRef.current?.(instance.cols, instance.rows);

    const host = ref.current;
    const ro = new ResizeObserver(() => doFit());
    if (host) ro.observe(host);

    return () => {
      userDisp.dispose();
      dataDisp.dispose();
      resizeDisp.dispose();
      selDisp.dispose();
      clearTimeout(selTimer);
      window.removeEventListener('keydown', winCombo, { capture: true });
      window.removeEventListener('focus', onFocusVisibility);
      window.removeEventListener('blur', applyCursor);
      document.removeEventListener('visibilitychange', onFocusVisibility);
      ro.disconnect();
      fitRef.current = null;
      searchRef.current = null;
      serializeRef.current = null;
      instRef.current = null;
    };
  }, [instance, ref, doFit, applyCursor]);

  // ── Inline images (SIXEL, iTerm2 IIP, Kitty) and the DA1 answer ─────────────
  //
  // Its own effect rather than a line in the addon block above, because this one
  // is a LIVE TOGGLE and loading it is not a private decision: besides claiming
  // `DCS q`, `OSC 1337` and `APC G`, the addon answers DA1 as a sixel-capable
  // terminal and switches on the pixel-geometry window reports (CSI 14t/16t/18t).
  // Turning the setting off has to genuinely unregister them again, which only
  // `dispose()` does. Hence create-and-dispose, not a flag.
  //
  // The addon is a chunk of its own (`image-module.ts`), and the first terminal waits
  // for it: the instance is handed over once it is in, so its parsers are there before
  // the first output, or once it is known that it is not coming. Only that first time:
  // a terminal that is in use keeps running while a setting changed later loads it.
  //
  // DA1 has ONE owner, and it is the server when it says so (`answersDa1Ref`): a
  // program that asks while no window is attached, or while this one replays, still
  // gets its reply, and tmux learns `sixel` from nothing else. An older server leaves
  // it to this side. xterm asks the NEWEST handler first and the addon registers one
  // every time it loads, so the handler here is registered after it. It gives the
  // reply too, instead of letting the addon's or xterm's own run: both send it as
  // typed input, which goes nowhere while `disableStdin` is set, as it is on a phone.
  //
  // `readKittyFile` is never passed: it would let any program that prints here name
  // a file to read (vendor/addon-image/VENDOR.md).
  const { answersDa1Ref } = params;
  const { inlineImages } = params.settings;
  const [imageModule, setImageModule] = useState(loadedImageModule);
  const [settled, setSettled] = useState(!inlineImages || imageModule !== null);
  useEffect(() => {
    if (!inlineImages || imageModule) {
      setSettled(true);
      return;
    }
    let wanted = true;
    void loadImageModule().then((module) => {
      if (!wanted) return;
      setImageModule(module);
      setSettled(true);
    });
    return () => {
      wanted = false;
    };
  }, [inlineImages, imageModule]);

  const imagesRef = useRef<ImageAddon | null>(null);
  useEffect(() => {
    if (!instance) return;
    // Not through xterm, for the reason above.
    const reply = (data: string): void => {
      if (onReplyRef.current) onReplyRef.current(data);
      else onDataRef.current(data, false);
    };
    const addon =
      inlineImages && imageModule
        ? new imageModule.ImageAddon({
            ...imageAddonOptions(resolveMobileMode(params.settings.mobileMode)),
            kittySupport: true,
            showPlaceholder: false,
            onKittyReply: reply,
          })
        : null;
    try {
      if (addon) instance.loadAddon(addon);
    } catch {
      return; // terminal already disposed
    }
    imagesRef.current = addon;
    const da1 = instance.parser.registerCsiHandler({ final: 'c' }, (query) => {
      if (query.length > 1 || (query.length === 1 && query[0] !== 0)) return false;
      if (answersDa1Ref?.current !== true) reply(addon ? DA1_WITH_IMAGES : DA1_PLAIN);
      return true;
    });
    return () => {
      da1.dispose();
      imagesRef.current = null;
      try {
        addon?.dispose();
      } catch {
        /* terminal disposed first — its own disposables already ran */
      }
    };
  }, [instance, answersDa1Ref, inlineImages, imageModule, params.settings.mobileMode]);

  // Force a glyph re-measure/re-rasterize. Needed when a discovered web font
  // (settings/fonts.ts) finishes loading AFTER the terminal already measured
  // with the fallback — assigning the same fontFamily is a no-op, so bounce it.
  // Re-derive the canvas palette from the CURRENT theme registry. Needed because
  // a `user:` / emulator theme only exists after the server's `themes` broadcast
  // registers it: until then getProfile falls back to the DEFAULT profile, and
  // the settings effect below won't re-run on its own (themeId never changed —
  // only what that id resolves to did). App calls this when themes arrive.
  const refreshTheme = useCallback(() => {
    const term = instanceRef.current;
    if (!term) return;
    term.options.theme = toXtermTheme(getProfile(settingsRef.current.themeId));
  }, []);

  const refreshFont = useCallback(() => {
    const term = instanceRef.current;
    if (!term) return;
    const fam = term.options.fontFamily ?? 'monospace';
    term.options.fontFamily = fam === 'monospace' ? 'ui-monospace' : 'monospace';
    term.options.fontFamily = fam;
    try {
      term.clearTextureAtlas();
    } catch {
      /* renderer without an atlas */
    }
    doFit();
  }, [doFit]);

  // Mobile: load the bundled color-emoji font (the platform one isn't resolved
  // for the glyph atlas → gray monochrome circles) and re-rasterize once it's in.
  useEffect(() => {
    if (!instance || !resolveMobileMode(params.settings.mobileMode)) return;
    let cancelled = false;
    void ensureColorEmojiFont().then(() => {
      if (!cancelled) refreshFont();
    });
    return () => {
      cancelled = true;
    };
  }, [instance, params.settings.mobileMode, refreshFont]);

  // Apply live setting changes without recreating the terminal.
  useEffect(() => {
    if (!instance) return;
    const s = params.settings;
    instance.options.fontSize = s.fontSize;
    instance.options.fontFamily = withSymbolFallback(s.fontFamily);
    instance.options.theme = toXtermTheme(getProfile(s.themeId));
    instance.options.scrollback = s.scrollback;
    instance.options.cursorBlink = s.cursorBlink;
    instance.options.cursorStyle = s.cursorStyle;
    applyCursor(); // keep the focus-aware inactive style mirroring the new style
    // UI-token application lives in App (themes a panes-only workspace too, and
    // runs pre-paint at boot); useTerminal only owns the xterm canvas theme.
    doFit();
    // A newly-selected web font may still be loading; remeasure once it's ready.
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => doFit());
    }
  }, [instance, params.settings, doFit, applyCursor]);

  // The serialize addon reconstructs the buffer WITH escape sequences (colors,
  // cursor moves) — useless in a downloaded .txt — so strip them to plain text.
  // eslint-disable-next-line no-control-regex
  const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\x1b\[[0-9;?]*[ -/]*[@-~]/g;
  const serializeBuffer = useCallback(() => {
    const raw = serializeRef.current?.serialize();
    return raw == null ? null : raw.replace(ANSI, '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const copyLastOutput = useCallback((): string | null => {
    const inst = instRef.current;
    const start = outStartRef.current;
    if (!inst || start == null) return null;
    const buf = inst.buffer.active;
    const end = outEndRef.current ?? buf.baseY + buf.cursorY;
    const lines: string[] = [];
    for (let y = start; y < end; y++) {
      const line = buf.getLine(y);
      if (line) lines.push(line.translateToString(true));
    }
    return lines.join('\n').replace(/\s+$/, '') || null;
  }, []);

  // OSC-8 wins over the regex pass: an OSC-8 link's visible text is often a
  // label, not the URL, so the regex would find nothing (or the wrong thing).
  const linkAt = useCallback((col: number, absRow: number): string | null => {
    const inst = instRef.current;
    if (!inst) return null;
    const tagged = osc8Ref.current.at(col, absRow);
    if (tagged) return tagged;
    const text = inst.buffer.active.getLine(absRow)?.translateToString(true) ?? '';
    return findRegexLinkInRow(text, col);
  }, []);

  const outputZone = useCallback((): { start: number; end: number } | null => {
    const inst = instRef.current;
    const start = outStartRef.current;
    if (!inst || start == null) return null;
    const buf = inst.buffer.active;
    return { start, end: outEndRef.current ?? buf.baseY + buf.cursorY };
  }, []);

  // Stable: the socket effect in TerminalPane lists this as a dependency, and a
  // fresh arrow per render would reopen the WebSocket on every render.
  const clearLinks = useCallback(() => osc8Ref.current.clear(), []);
  // Stable for the same reason.
  const clearOutputZone = useCallback(() => {
    outStartRef.current = null;
    outEndRef.current = null;
  }, []);
  // Stable for the same reason.
  const clearImages = useCallback(() => void imagesRef.current?.reset(), []);

  return {
    ref,
    instance: settled ? instance : null,
    fit: doFit,
    search: () => searchRef.current,
    serialize: serializeBuffer,
    copyLastOutput,
    linkAt,
    outputZone,
    refreshFont,
    refreshTheme,
    /**
     * Forget every tracked OSC 8 range. MUST be called with `Terminal.reset()`:
     * ranges are keyed by ABSOLUTE buffer cell, and a reset restarts those
     * coordinates at zero, so a surviving range points at whatever the next
     * session happens to draw there — a link from the previous tab attached to
     * unrelated text, with no way for the user to tell.
     *
     * Known limit, not covered here: once the scrollback is FULL, xterm evicts
     * the oldest line on every new one and every absolute index shifts down by
     * one, so long-lived ranges drift. Fixing that properly needs an xterm
     * marker per range rather than a number; this only closes the reset case.
     */
    clearLinks,
    /**
     * Forget the OSC 133 output range. MUST be called with `Terminal.reset()`, for the reason above:
     * its rows are absolute too, so a range left from the previous session made Copy last command
     * output and the phone's tap resolver read the next session's rows as that session's output.
     */
    clearOutputZone,
    /**
     * Forget the images. MUST be called with `Terminal.reset()`, which disposes only the buffer
     * markers that images drawn in cells hang on (`ESC c` is what resets the addon). A Kitty file, its
     * virtual placement and an unfinished transfer have none, and are named by an id the program
     * chose: the next session's placeholder cells for that id drew the previous session's image.
     */
    clearImages,
    /** Re-evaluate the focus-aware cursor (call when the pane's focus changes). */
    syncCursor: applyCursor,
  };
}
