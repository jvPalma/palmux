// ── File upload hook ──────────────────────────────────────────────────────────
//
// One flow, four entry points: clipboard paste (images, via the document paste
// event), drag-drop onto the terminal (any file), a button that opens the
// any-file picker (mobile drawer / desktop topbar), and a mobile-only IMAGE
// button that lands directly in the gallery. Picked files may be a BATCH; they
// upload one at a time so the paths are typed in pick order. The file is
// POSTed to the server, saved
// to a temp file, and the returned absolute path is written to the PTY as typed
// text — the contract path-reading CLIs (Claude Code) expect. Text paste is
// never intercepted: it falls through to xterm's native bracketed-paste.

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { DEFAULT_MAX_UPLOAD_BYTES } from '@palmux/shared';
import { sameTerminal, type Destination } from '../session/destination';
import { extractPasteImage, firstFile } from './pasteFile';

interface UseFileUploadParams {
  /**
   * Write text to the PTY exactly as if typed (binary ws frame).
   * Returns false when the socket is down and the text was dropped.
   */
  sendToPty: (text: string) => boolean;
  /**
   * Where a file given to the pane right now goes. Asked at the gesture (the paste, the drop, the click
   * that opens a picker), and again as the path arrives: the pane can be on another terminal by then.
   */
  destination: () => Destination;
  /** Server-enforced size cap (bytes); the client rejects oversize files early. */
  maxBytes: number;
  /** The `.term-wrap` element — the drop target. */
  wrapRef: RefObject<HTMLElement | null>;
  /** True while a panel/overlay owns input — paste/drop then stay native. */
  isBlocked?: () => boolean;
  /** Whether this pane is the focused slot. The document-level image-paste
   *  listener is per-pane, so a two-terminal split must route a plain Ctrl+V
   *  paste to the FOCUSED pane, not the first-registered one. Default focused. */
  getFocused?: () => boolean;
  /**
   * Called after a path is injected, while the keyboard is still where it was
   * as the upload began, or nowhere. Used to return it to the terminal —
   * otherwise the picker button keeps focus and the Enter meant to submit the
   * path re-triggers the button.
   */
  onUploaded?: () => void;
  /** Upload feedback (e.g. a toast). */
  onError?: (message: string) => void;
}

export interface UseFileUploadResult {
  /** True while a file is dragged over the terminal (drop indicator). */
  dragActive: boolean;
  /**
   * Open the ANY-file picker (topbar ⬆ / drawer ⬆ Upload). Returns whether one
   * was launched, so a caller can tell a picker that is now up from a click that
   * went nowhere. `onReturn` fires ONCE, when the picker is over: see `armReturn`.
   */
  openPicker: (onReturn?: () => void) => boolean;
  /**
   * Open the IMAGE picker. `accept="image/*"` is not cosmetic: Chrome on Android
   * builds its chooser from the accept list, and an EMPTY one accepts image and
   * video supertypes alike, so it offers "take a photo / record a video / pick a
   * file" every time. An image-only accept passes Chromium's
   * `isSupportedPhotoPickerTypes` and goes straight to the system photo picker
   * instead — the gallery, no questions. The cost is that this entry point can
   * only take images; anything else still goes through `openPicker`. Same launch
   * result and `onReturn` as `openPicker`.
   */
  openImagePicker: (onReturn?: () => void) => boolean;
  /** Upload one file and inject its path (extra entry points, e.g. Ctrl+Shift+V), at `to` when the
   *  gesture was earlier than this. */
  uploadFile: (file: File, to?: Destination) => Promise<boolean>;
}

/**
 * After the app regains focus with the picker still silent, how long a late
 * `change` gets to arrive before the return is treated as a cancel. A pick can
 * land a beat after the window's `focus`, and releasing first would report a
 * cancel for a file that is about to be uploaded.
 */
const PICKER_RETURN_GRACE_MS = 300;

const formatSize = (bytes: number): string => {
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${Math.round(mb)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

export function useFileUpload(params: UseFileUploadParams): UseFileUploadResult {
  const [dragActive, setDragActive] = useState(false);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  // Where the files of each input's picker go: where the owner was as they opened it.
  const openedForRef = useRef(new Map<HTMLInputElement, Destination>());
  // Ends the picker currently awaiting its return (calling its `onReturn`).
  const settlePickerRef = useRef<(() => void) | null>(null);

  /**
   * Upload one file and type its path. `prefix` separates it from a path
   * already typed by an earlier file in the same batch — without it two paths
   * would run together into one unusable token. `from` had the keyboard as the
   * upload, or its batch, began. Returns whether a path landed.
   */
  const upload = useCallback(
    async (
      file: File,
      to = paramsRef.current.destination(),
      prefix = '',
      from = document.activeElement,
      lost: string[] = [],
    ): Promise<boolean> => {
      const { maxBytes } = paramsRef.current;
      // One message is on screen at a time, so each names every path of the pick not inserted yet.
      const onError = (message: string) =>
        paramsRef.current.onError?.(
          lost.length === 0 ? message : `${message} — path not inserted (${lost.join(', ')})`,
        );
      // 0 is the server saying the user took the limit OFF (maxUploadBytes: 0), so
      // it must NOT fall back to the default — that would keep rejecting files the
      // server would happily accept. Only a missing value falls back.
      const cap = maxBytes === undefined || maxBytes === null ? DEFAULT_MAX_UPLOAD_BYTES : maxBytes;
      // Reject oversize files before spending the round-trip. The server enforces
      // the same cap (413) as defense-in-depth.
      if (cap > 0 && file.size > cap) {
        onError(`File too large (max ${formatSize(cap)})`);
        return false;
      }
      const query = new URLSearchParams({ session: to.terminal.id });
      if (file.name) query.set('filename', file.name);
      let res: Response;
      try {
        res = await fetch(`/upload?${query.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
          body: file,
        });
      } catch {
        onError('Upload failed — server unreachable');
        return false;
      }
      if (!res.ok) {
        onError(
          res.status === 413
            ? `File too large (max ${formatSize(cap)})`
            : res.status === 404
              ? 'Session not running'
              : `Upload failed (${res.status})`,
        );
        return false;
      }
      let path: string;
      try {
        path = ((await res.json()) as { path: string }).path;
      } catch {
        onError('Upload failed — bad server response');
        return false;
      }
      if (to.message) {
        if (to.message(prefix + path)) return true;
        lost.push(path);
        onError('No conversation');
        return false;
      }
      // Re-read params: the user may have switched sessions while the POST was in
      // flight — injecting into the *new* session's PTY would type into whatever
      // runs there, so drop with an explicit message instead. A chat that has come over
      // the terminal since is no other terminal: the path is typed under it.
      const { sendToPty, destination, onUploaded } = paramsRef.current;
      if (!sameTerminal(destination().terminal, to.terminal)) {
        lost.push(path);
        onError('Session changed');
        return false;
      }
      // No trailing newline — the user reviews and submits the path.
      if (!sendToPty(prefix + path)) {
        lost.push(path);
        onError('Terminal not ready');
        return false;
      }
      // Somewhere else, the user went there meanwhile and types there.
      const now = document.activeElement;
      if (now === null || now === document.body || now === from) onUploaded?.();
      return true;
    },
    [],
  );

  // A multi-file pick uploads STRICTLY in sequence. The paths are typed as each
  // upload lands, so the order the user picked in is the order they arrive in —
  // firing the POSTs in parallel would let a small file overtake a large one.
  const uploadAll = useCallback(
    async (files: File[], to: Destination) => {
      const from = document.activeElement;
      let typed = false;
      const lost: string[] = [];
      for (const file of files) {
        if (await upload(file, to, typed ? ' ' : '', from, lost)) typed = true;
      }
    },
    [upload],
  );

  // Clipboard paste (document-level, capture): consume ONLY image pastes.
  // stopImmediatePropagation keeps xterm's own paste listener from also pasting
  // a text representation; a text-only paste returns early so xterm's native
  // handler still owns it. While a panel/overlay is up the terminal isn't the
  // paste target — stay fully native there too.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (paramsRef.current.isBlocked?.()) return;
      // Only the focused pane's listener handles the paste (else in a split the
      // first-registered pane would grab it regardless of focus).
      const focused = paramsRef.current.getFocused;
      if (focused && !focused()) return;
      const image = extractPasteImage(e.clipboardData);
      if (!image) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      void upload(image);
    };
    document.addEventListener('paste', onPaste, true);
    return () => document.removeEventListener('paste', onPaste, true);
  }, [upload]);

  // Drag-drop on the terminal wrap (ANY file), with a visual drag-active state.
  useEffect(() => {
    const wrap = paramsRef.current.wrapRef.current;
    if (!wrap) return;

    const onDragOver = (e: DragEvent) => {
      if (!Array.from(e.dataTransfer?.items ?? []).some((item) => item.kind === 'file')) return;
      // Cancel for EVERY file drag: an uncancelled dragover makes the later drop
      // navigate the tab to the dropped file.
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      if (!paramsRef.current.isBlocked?.()) setDragActive(true);
    };
    const onDragLeave = (e: DragEvent) => {
      // Ignore leave events into our own children (term-host, overlays).
      if (e.relatedTarget && wrap.contains(e.relatedTarget as Node)) return;
      setDragActive(false);
    };
    const onDrop = (e: DragEvent) => {
      setDragActive(false);
      if (!e.dataTransfer?.files?.length) return;
      // Always cancel a file drop, or the browser replaces the page with it.
      e.preventDefault();
      if (paramsRef.current.isBlocked?.()) return;
      const file = firstFile(e.dataTransfer);
      if (!file) return;
      void upload(file);
    };

    wrap.addEventListener('dragover', onDragOver);
    wrap.addEventListener('dragleave', onDragLeave);
    wrap.addEventListener('drop', onDrop);
    return () => {
      wrap.removeEventListener('dragover', onDragOver);
      wrap.removeEventListener('dragleave', onDragLeave);
      wrap.removeEventListener('drop', onDrop);
    };
  }, [upload]);

  // Hidden file inputs for the button entry points. Created imperatively so the
  // terminal DOM stays free of React children. Two of them because `accept` is
  // what decides Android's chooser (see openImagePicker): one with none (any
  // file), one image-only (straight to the photo picker). Both take a batch —
  // the FileList order is the picker's order, and we never re-sort it.
  useEffect(() => {
    const make = (testId: string, accept?: string) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      if (accept) input.accept = accept;
      input.style.display = 'none';
      input.setAttribute('data-testid', testId);
      input.addEventListener('change', () => {
        const files = Array.from(input.files ?? []);
        input.value = ''; // allow re-picking the same file
        const to = openedForRef.current.get(input);
        if (to && files.length) void uploadAll(files, to);
      });
      document.body.appendChild(input);
      return input;
    };
    const anyInput = make('upload-input');
    const imageInput = make('upload-image-input', 'image/*');
    inputRef.current = anyInput;
    imageInputRef.current = imageInput;
    return () => {
      anyInput.remove();
      imageInput.remove();
      inputRef.current = null;
      imageInputRef.current = null;
    };
  }, [uploadAll]);

  /**
   * Tell the caller when the native picker is over, because the page gets no
   * other word of it: the OS dialog covers the app, and what it does to the soft
   * keyboard is invisible from here. Three signals, first one wins, and `onReturn`
   * runs exactly once:
   * - `change`: a pick. - `cancel`: Chrome fires it on a file input that was dismissed.
   * - the window regaining focus while the page is VISIBLE, which is the fallback
   *   for a browser that fires neither. A late `change` gets `PICKER_RETURN_GRACE_MS`
   *   first, then it counts as a cancel.
   * There is deliberately NO timeout. Choosing a file or taking a photo takes as long
   * as it takes, and a caller holding its layout still for the picker must not be let
   * go by a clock. A `focus` while hidden is not a return: the picker is still up.
   */
  const armReturn = useCallback((input: HTMLInputElement, onReturn: () => void) => {
    let returning = false;
    let timer = 0;
    const settle = () => {
      clearTimeout(timer);
      input.removeEventListener('change', settle);
      input.removeEventListener('cancel', settle);
      window.removeEventListener('focus', onFocus);
      if (settlePickerRef.current === settle) settlePickerRef.current = null;
      onReturn();
    };
    function onFocus() {
      if (returning || document.visibilityState !== 'visible') return;
      returning = true;
      // One tick first, then the grace: the focus event itself is not the pick.
      timer = window.setTimeout(() => {
        timer = window.setTimeout(settle, PICKER_RETURN_GRACE_MS);
      }, 0);
    }
    input.addEventListener('change', settle);
    input.addEventListener('cancel', settle);
    window.addEventListener('focus', onFocus);
    settlePickerRef.current = settle;
  }, []);

  const launch = useCallback(
    (input: HTMLInputElement | null, onReturn?: () => void): boolean => {
      if (!input) return false;
      openedForRef.current.set(input, paramsRef.current.destination());
      // A new launch means the user got past the previous dialog, so its return
      // is already due: settle it rather than leave a listener nobody will hear.
      settlePickerRef.current?.();
      if (onReturn) armReturn(input, onReturn);
      input.click();
      return true;
    },
    [armReturn],
  );
  const openPicker = useCallback(
    (onReturn?: () => void) => launch(inputRef.current, onReturn),
    [launch],
  );
  const openImagePicker = useCallback(
    (onReturn?: () => void) => launch(imageInputRef.current, onReturn),
    [launch],
  );
  // A pane that goes away mid-picker must not strand a caller waiting on it.
  useEffect(() => () => settlePickerRef.current?.(), []);

  return { dragActive, openPicker, openImagePicker, uploadFile: upload };
}
