// ── Editor pane ───────────────────────────────────────────────────────────────
//
// A Monaco editor (the actual VS Code editor component: its keybindings,
// multi-cursor, find/replace) over one of TWO sources. Monaco loads lazily on
// first editor-tab activation. The pane stays mounted across tab switches, so
// the buffer, cursor, and undo history survive; content saves on Ctrl+S, on ~2s
// idle, and when the page is hidden.
//
// The default source is the tab's own note file (GET/PUT `/pane-file?tab=`),
// which is registry-validated and carries no path. Passing `filePath` switches
// it to an arbitrary file (GET/PUT `/file?path=`) for the file browser's Edit
// mode — same editor, different endpoint, and the two differ in three details
// worth stating: the note route answers RAW text while `/file` answers JSON
// (its refusals need a message, and a bare body has nowhere to put one), a note
// is always markdown while a file's language comes from its name, and a failed
// save on a file has a reason the host must be able to show.
//
// A file is also WATCHED (see file-watch.ts): the server gives it a version (an ETag) that the load
// and every save carry back. A clean buffer follows the file when another program changes it. A dirty
// one is never replaced: the edit and the disk are both somebody's, so the host is told
// (`onConflict`) and offers Reload or Overwrite, and no save goes out until one is chosen. A save
// holds `If-Match` to the version it was read at, so a stale buffer cannot rewrite what an agent just
// wrote.
//
// A markdown file has a second editor over the same buffer, the formatted view (RichMarkdownEditor.tsx).
// This pane owns the buffer and hands it over (`onApi`); an edit made there counts as an edit here from
// its first keystroke, before its text has been written into the buffer.

import { useEffect, useRef, useState } from 'react';
import type * as Monaco from 'monaco-editor';
import { editorFontSize, loadSettings, onSettingsChange } from '../settings/settings';
import { languageOf } from '@palmux/shared';
import { Icon } from '../ui/icons';
import { editorLayoutOptions, observeEditorWidth } from './editor-layout';
import { registerEditor, unregisterEditor } from './editor-registry';
import type { EditorGoto } from './editor-goto';
import { onTabFocusRequest, takeTabFocus } from '../session/tab-focus';
import { useFileWatch } from './file-watch';

const AUTOSAVE_MS = 2000;

/** How long after the last edit of the formatted view its text is written into the buffer. */
const LAND_MS = 300;

/**
 * The terminal's own family, and it must be set explicitly. Monaco's default
 * stack is `Menlo, Monaco, 'Courier New', monospace`, and on a Linux host with
 * none of those installed it lands on the generic fallback — which rendered as a
 * PROPORTIONAL SERIF with the per-character advances Monaco had measured for a
 * monospace, so digits and code came out visibly letter-spaced. Palmux already
 * ships JetBrains Mono NF at /webfonts/ and that string is what the setting
 * holds, so the editor and the terminal read as one program.
 */
const editorFontFamily = (): string => loadSettings().fontFamily;

/** The server's own message for a failed request, or a status the user can quote. */
const errorOf = async (res: Response): Promise<string> => {
  try {
    const body = (await res.json()) as { error?: string } | null;
    if (body?.error) return body.error;
  } catch {
    /* not JSON, or an empty body: the status is all there is to report */
  }
  return `HTTP ${res.status}`;
};

/** ONE strong entity tag, as the server writes them: quoted, holding nothing an opaque tag cannot. */
const STRONG_TAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/;
const strongTag = (value: unknown): string | null =>
  typeof value === 'string' && STRONG_TAG.test(value) ? value : null;

/**
 * The version a `/file` answer names, from its parsed JSON `body` and its headers: the body's first,
 * where a proxy cannot weaken it, else the ETag header. Either counts only as ONE strong tag: a weak one
 * never matches an If-Match, so every save would be refused, and a list or `*` names no version. Every
 * answer that becomes the pane's version (the load, a check, a Reload, a save and a 412) is read here;
 * `null` when it names none.
 */
const versionOf = (res: Response, body: unknown): string | null =>
  strongTag((body as { etag?: unknown } | null)?.etag) ?? strongTag(res.headers.get('etag'));

/** The version a save's answer (its 200, or the 412's current one) names; a body that cannot be read leaves the header. */
const etagOfAnswer = async (res: Response): Promise<string | null> =>
  versionOf(res, await res.json().catch(() => null));

/** Monaco gives every line the ending most of them have, so a save of such a text changes the rest. */
function hasMixedEndings(text: string): boolean {
  const endings = new Set(text.match(/\r\n?|\n/g));
  return endings.size > 1 || endings.has('\r');
}

/**
 * The file changed on disk under unsaved edits, or a save found it changed. The buffer is left as it
 * is and nothing is saved until the person picks: `reload` discards the edits and shows the disk,
 * `overwrite` saves the buffer over it. A failure of either is reported through `onSaveError`.
 * One runs at a time: `pending` is true while one is out, and the other does nothing until it lands.
 */
export interface EditorConflict {
  reload: () => void;
  overwrite: () => void;
  pending: boolean;
}

/**
 * This pane's buffer, for the formatted view of the same file. The view writes its text into the model
 * itself, when this pane tells it to: `setView` hands over how.
 */
export interface RichBufferApi {
  model: () => Monaco.editor.ITextModel;
  /** The file has line endings the model has not kept: an edit of one line would change others. */
  mixedEndings: () => boolean;
  /**
   * Told of every change of the text, the formatted view's own and a reload from disk included, and of
   * a save that ends `mixedEndings`.
   */
  onModelContentChange: (cb: () => void) => () => void;
  hasTextFocus: () => boolean;
  /**
   * The formatted view was edited. The buffer is unsaved from now on, as after a key typed in Monaco,
   * although its text is written later: once the typing pauses, or before anything that saves, replaces
   * or shows the buffer.
   */
  noteEdit: () => void;
  /**
   * Write that text now. False when markdown has none for the edit (a list in a table's cell, say): the
   * view keeps it, and the host is told (`onUnwritable`).
   */
  land: () => boolean;
  /**
   * Throw away the edit `land` answered false for, and what was typed after it. What was typed before it
   * is an edit of the buffer like any other, and the view shows the buffer again.
   */
  discardEdit: () => void;
  /** The buffer changed under an edit markdown has no text for, and the view let that edit go. */
  editLost: () => void;
  /** Ctrl+S. */
  save: () => void;
  setView: (view: RichView | null) => void;
}

/** What the formatted view does with an edit the model does not have yet. */
interface RichView {
  /** Write it. False when markdown has no text for it, and then nothing was written. */
  flush: () => boolean;
  /** Let one go that was refused, and write what there was a text for before it. */
  discard: () => void;
}

interface EditorPaneProps {
  tabId: string;
  active: boolean;
  onDirtyChange: (id: string, dirty: boolean) => void;
  onMenu?: (() => void) | undefined;
  /** Edit this absolute path instead of the tab's note. */
  filePath?: string | undefined;
  /**
   * Save outcome, for a host that draws its own state and would otherwise
   * report "saved" over a write the server refused. `null` clears it.
   */
  onSaveError?: ((message: string | null) => void) | undefined;
  /**
   * True while the formatted view has, or has just lost, an edit markdown has no text for. A state of
   * its own: the file can be in a conflict, or its last save have failed, at the same time.
   */
  onUnwritable?: ((unwritable: boolean) => void) | undefined;
  /**
   * A save landed (2xx, autosave included), or Ctrl+S was pressed on a clean
   * buffer. A host that previews the tab pins it on this.
   */
  onSaved?: (() => void) | undefined;
  /** The tab a focus request or a key of the bar names, when `tabId` is not it (a file's is its path). */
  focusKey?: string | undefined;
  /**
   * `/file` refused to hand this file over as text (413 too large, 415 binary or not UTF-8) and
   * says why. A host that can say something better than an empty editor box (FilePane's "cannot
   * show this file" panel) takes it; the pane still reports its own load failure.
   */
  onUnreadable?: ((reason: string) => void) | undefined;
  /**
   * The file's tab is on screen, in Edit or in a Read view that shows this buffer. A file is watched
   * only then (and the window is visible), and a check runs at once when it becomes shown.
   */
  watching?: boolean | undefined;
  /** The server answers ETags (`ready.fileEtags`): the file is watched and saves are held to its version. */
  fileEtags?: boolean | undefined;
  /** A conflict began (with what resolves it) or ended (`null`). Cleared when the source changes. */
  onConflict?: ((conflict: EditorConflict | null) => void) | undefined;
  /** The buffer once it holds the text, and `null` when it goes (an unmount, another file). */
  onApi?: ((api: RichBufferApi | null) => void) | undefined;
  /** Put the cursor here, once for each object: now, or when the text is there. */
  goTo?: EditorGoto | null | undefined;
}

/** `clean`: nothing to write. `started`: a PUT began. `queued`: one is in flight, re-run after it. */
type SaveResult = 'clean' | 'started' | 'queued';

export const EditorPane = ({
  tabId,
  active,
  onDirtyChange,
  onMenu,
  filePath,
  onSaveError,
  onSaved,
  focusKey = tabId,
  onUnreadable,
  watching = true,
  fileEtags = false,
  onConflict,
  onUnwritable,
  onApi,
  goTo = null,
}: EditorPaneProps) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [failure, setFailure] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const saveRef = useRef<() => SaveResult>(() => 'queued');
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  const onSaveErrorRef = useRef(onSaveError);
  onSaveErrorRef.current = onSaveError;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onUnreadableRef = useRef(onUnreadable);
  onUnreadableRef.current = onUnreadable;
  const onConflictRef = useRef(onConflict);
  onConflictRef.current = onConflict;
  const onUnwritableRef = useRef(onUnwritable);
  onUnwritableRef.current = onUnwritable;
  const onApiRef = useRef(onApi);
  onApiRef.current = onApi;
  // Read at load: a file loaded before the server's `ready` said it has versions is not conditional.
  const fileEtagsRef = useRef(fileEtags);
  fileEtagsRef.current = fileEtags;
  // The check of the file the effect below opened: it owns the buffer and the version.
  const pollRef = useRef<(signal?: AbortSignal) => Promise<void>>(async () => {});
  // Read by a save that ends with its version unknown: only a pane on screen asks at once.
  const watchingRef = useRef(watching);
  watchingRef.current = watching;

  const src = filePath
    ? `/file?path=${encodeURIComponent(filePath)}`
    : `/pane-file?tab=${encodeURIComponent(tabId)}`;

  useEffect(() => {
    let disposed = false;
    let stopWidthWatch: (() => void) | null = null;
    let instance: Monaco.editor.IStandaloneCodeEditor | undefined;
    let autosave: ReturnType<typeof setTimeout> | undefined;
    let landing: ReturnType<typeof setTimeout> | undefined;
    // A new source starts from scratch: the previous file's error must not
    // caption this one, and a previously-loaded editor is about to be replaced.
    // The HOST is told too — it keeps its own copy of both, so without this a
    // file opened after an edited one reads "unsaved" before it even loads.
    setState('loading');
    setFailure(null);
    setDirty(false);
    onDirtyRef.current(tabId, false);
    onSaveErrorRef.current?.(null);
    onConflictRef.current?.(null);
    onUnwritableRef.current?.(false);

    void (async () => {
      try {
        // The chunk loads beside the file, but only an accepted answer waits for it: a 413 or 415 is
        // the file's own answer, and a chunk that fails to load (a deploy replaced it) must not keep
        // it from the host, whose panel offers the Download.
        const loading = import('./monaco-loader');
        // A refusal returns without awaiting it; an accepted answer awaits it below and fails there.
        loading.catch(() => {});
        const res = await fetch(src);
        // A never-written note is an empty 200. A NON-ok response (auth expiry,
        // 5xx, server restart mid-load, or a file that is too big / unreadable)
        // must NOT open an empty editable buffer — the first edit would autosave
        // and destroy what is on disk. Fail loud, and say why.
        if (!res.ok) {
          const message = await errorOf(res);
          if (!disposed) {
            setFailure(message);
            setState('error');
            if (filePath && (res.status === 413 || res.status === 415)) {
              onUnreadableRef.current?.(message);
            }
          }
          return;
        }
        // `/file` answers JSON so its refusals can carry a message; the note
        // route answers the note itself. The version is read from the body, where a proxy cannot
        // weaken it. A server without versions sends none, and then nothing below is conditional.
        let content: string;
        let baseline: string | null = null;
        if (filePath) {
          const body = (await res.json()) as { text: string };
          content = body.text;
          baseline = fileEtagsRef.current ? versionOf(res, body) : null;
          // A server with versions that names none for this load leaves nothing to hold a save to: a
          // buffer opened anyway would autosave over whatever another program wrote since.
          if (fileEtagsRef.current && baseline === null) {
            if (!disposed) {
              setFailure('the server sent no file version; reopen the tab');
              setState('error');
            }
            return;
          }
        } else {
          content = await res.text();
        }
        const { getMonaco } = await loading;
        if (disposed || !hostRef.current) return;
        const monaco = getMonaco();
        const editor = monaco.editor.create(hostRef.current, {
          value: content,
          language: filePath ? languageOf(filePath) : 'markdown',
          theme: 'palmux',
          automaticLayout: true, // handles pane show/hide + window resizes
          minimap: { enabled: false },
          fontSize: editorFontSize(loadSettings()),
          wordWrap: loadSettings().editorWrap ? 'on' : 'off',
          fontFamily: editorFontFamily(),
          padding: { top: 8 },
          // Gutter chrome is affordable on a desktop pane and not on a 390px
          // phone or a 300px dock — see editor-layout.ts for the measurement.
          ...editorLayoutOptions(hostRef.current.getBoundingClientRect().width),
        });
        instance = editor;
        editorRef.current = editor;
        // Re-apply when the pane crosses the narrow threshold: a phone rotating,
        // the dock opening beside a split, a window resize. Only the crossing
        // fires, so a drag does not re-lay-out the editor on every frame.
        stopWidthWatch = observeEditorWidth(hostRef.current, (opts) => editor.updateOptions(opts));
        const model = editor.getModel();
        if (!model) return;
        let savedVersion = model.getAlternativeVersionId();
        let saving = false;
        let saveAgain = false; // an edit arrived mid-flight — re-run after
        // The newest version of the file known to be on disk: the one the buffer was read at, then
        // each save's answer, then any change a check found.
        let etag = baseline;
        let conflict = false;
        // Which conflict this is: a Reload's answer is applied only to the conflict it was asked in.
        let conflictId = 0;
        // The Reload or Overwrite that is out: the other one does nothing until it lands.
        let action: 'reload' | 'overwrite' | null = null;
        // A save that went through but whose answer named no version: the text it wrote. Until a
        // check answers, the old version is kept and no other save goes out.
        let unconfirmed: { text: string } | null = null;
        // The one check that is out, whoever asked for it (the watch, or a save whose version is not
        // known), and the signal of the watch's run it belongs to: one whose run was aborted is over.
        let checking: { done: Promise<void>; signal: AbortSignal | undefined } | null = null;
        // Bumped by every edit and by the start and end of a save. A check answers for the state it
        // was SENT in, and an answer for an older one is dropped.
        let generation = 0;
        // A reload from disk writes the model, which is not an edit.
        let applying = false;
        // The formatted view, and whether it holds an edit the model does not have yet.
        let richView: RichView | null = null;
        let pending = false;
        // That edit has no text in markdown, and the host was told. Still true once the edit was lost to
        // a change of the buffer, until the next edit: nothing else would say that it is gone.
        let unwritable = false;
        // Of the file as last read or written, which the model alone cannot tell.
        let mixedEndings = hasMixedEndings(content);
        let reread: (() => void) | null = null;

        const isClean = () => !pending && model.getAlternativeVersionId() === savedVersion;

        const markDirty = () => {
          const isDirty = !isClean();
          setDirty(isDirty);
          onDirtyRef.current(tabId, isDirty);
        };

        const setUnwritable = (next: boolean) => {
          if (unwritable === next) return;
          unwritable = next;
          onUnwritableRef.current?.(next);
        };

        // An edit, wherever it was made.
        const edited = () => {
          generation += 1;
          markDirty();
          clearTimeout(autosave);
          autosave = setTimeout(save, AUTOSAVE_MS);
        };

        // Write the formatted view's edit into the model now. One that came to nothing (typed and
        // taken back) leaves the model alone, and the buffer is as clean as it was. False when it
        // cannot be written: the buffer lacks what is on screen, so it stays unsaved and nothing may
        // save it.
        const land = (): boolean => {
          clearTimeout(landing);
          if (!pending) return true;
          if (richView?.flush() === false) {
            setUnwritable(true);
            return false;
          }
          pending = false;
          setUnwritable(false);
          markDirty();
          return true;
        };

        // Tell the host the conflict as it stands, or that there is none.
        const publish = () =>
          onConflictRef.current?.(
            conflict ? { reload, overwrite, pending: action !== null } : null,
          );

        // Whatever an action reported while the conflict stood (a Reload that failed) ends with it,
        // however it ends: a button, a save, or a check that found the buffer back to what was saved.
        const leaveConflict = () => {
          if (!conflict) return;
          conflict = false;
          action = null;
          onSaveErrorRef.current?.(null);
          publish();
        };

        // The Reload or Overwrite that was out has landed and left the conflict standing.
        const settle = () => {
          if (action === null) return;
          action = null;
          publish();
        };

        // Put the file's text into the buffer, as the new saved state. The view (cursor, selection,
        // scroll) is kept: a reload that threw it away would move the person every time an agent
        // saved. Not an edit: nothing is marked, armed or sent, and nothing that tracks edits hears it.
        const applyDisk = (text: string, next: string | null) => {
          etag = next;
          const wereMixed = mixedEndings;
          mixedEndings = hasMixedEndings(text);
          // An edit that could not be written is thrown away with the others, and only the formatted
          // view has it: a change of the model, to the same text too, is what makes it read again. So
          // does a file whose endings alone became what the model has.
          if (pending || mixedEndings !== wereMixed || model.getValue(undefined, true) !== text) {
            const view = editor.saveViewState();
            applying = true;
            try {
              model.setValue(text);
            } finally {
              applying = false;
            }
            editor.restoreViewState(view);
          }
          pending = false;
          setUnwritable(false);
          savedVersion = model.getAlternativeVersionId();
          generation += 1;
          markDirty();
        };

        // Throw the edits away for the file as it is now. The answer is applied only if the person
        // has not typed since and the conflict is the one Reload was chosen in: an edit made while
        // the file was read is not what was asked to be thrown away.
        const reload = () => {
          if (disposed || !conflict || action !== null) return;
          action = 'reload';
          publish();
          const at = conflictId;
          // What was typed before the click is among the edits it throws away, also in the formatted
          // view; landing it now is what tells it from an edit made while the file is read.
          land();
          const sent = generation;
          // A failure is said only while the conflict it was chosen in stands: one a check ended, or a
          // newer one with its own "Changed on disk", is not this Reload's to caption.
          const owns = () => conflict && conflictId === at;
          void (async () => {
            try {
              const r = await fetch(src);
              if (disposed) return;
              if (!r.ok) {
                const message = await errorOf(r);
                if (!disposed && owns()) onSaveErrorRef.current?.(message);
                return;
              }
              const body = (await r.json()) as { text?: unknown } | null;
              if (disposed) return;
              if (!conflict || conflictId !== at || generation !== sent || saving) return;
              // Only the file's text AND one version of it may replace the buffer: without the version,
              // the next save would be held to one the file no longer has, or to nothing.
              const next = versionOf(r, body);
              if (typeof body?.text !== 'string' || next === null) {
                onSaveErrorRef.current?.('could not reload the file');
                return;
              }
              applyDisk(body.text, next);
              leaveConflict();
            } catch {
              if (!disposed && owns()) onSaveErrorRef.current?.('could not reload the file');
            } finally {
              if (!disposed && conflictId === at) settle();
            }
          })();
        };

        const overwrite = () => {
          if (disposed || !conflict || action !== null) return;
          action = 'overwrite';
          publish();
          if (save(true) !== 'started') settle();
        };

        const enterConflict = () => {
          if (conflict) return;
          conflict = true;
          conflictId += 1;
          action = null;
          clearTimeout(autosave);
          onSaveErrorRef.current?.(null);
          publish();
        };

        // `overwrite` is the one save that goes out in a conflict, and it saves even a buffer that
        // reads clean, since it was asked for.
        const save = (overwrite = false): SaveResult => {
          if (disposed || !land()) return 'queued';
          if (conflict && !overwrite) {
            // An edit made while an Overwrite is out goes after it if it lands; a conflict that still
            // stands (refused again, failed) holds it, as it holds every save.
            if (saving) saveAgain = true;
            return 'queued';
          }
          if (saving || unconfirmed !== null) {
            // Nothing typed since the save whose version is unknown: nothing to queue or to ask (an
            // autosave or a hide flush coming due after Ctrl+S).
            if (!saving && !overwrite && isClean()) {
              return 'clean';
            }
            // Don't drop this edit: flush it after the in-flight PUT, or once the check has told
            // which version the last one left on disk. A check that could not be sent is asked
            // again here, because a hidden pane runs none on a timer.
            saveAgain = true;
            if (!saving) confirm();
            return 'queued';
          }
          const version = model.getAlternativeVersionId();
          if (version === savedVersion && !overwrite) return 'clean';
          saving = true;
          saveAgain = false;
          generation += 1;
          // Monaco keeps a leading BOM apart from the buffer and drops it from a plain getValue(),
          // so the first save of a BOM file rewrote every byte of it without one.
          const text = model.getValue(undefined, true);
          void fetch(src, {
            method: 'PUT',
            headers: {
              'content-type': 'text/plain;charset=utf-8',
              // The version this buffer was read at: a file that is another one by now is refused
              // (412) and not rewritten with what an agent's edit was written over.
              ...(etag === null ? {} : { 'if-match': etag }),
            },
            body: text,
          })
            .then(async (r) => {
              // A pane that moved to another file, or unmounted, owns nothing this answer is about.
              if (disposed) return;
              if (r.ok) {
                // The answer names the file this save made, so the next check finds nothing new. One
                // that names none keeps the old version, never none: a null would stop the checks and
                // make every later save unconditional. The check after this save finds out.
                if (etag !== null) {
                  const made = await etagOfAnswer(r);
                  if (disposed) return;
                  if (made !== null) etag = made;
                  else unconfirmed = { text };
                }
                savedVersion = version;
                if (mixedEndings) {
                  mixedEndings = false;
                  reread?.();
                }
                leaveConflict();
                markDirty();
                onSaveErrorRef.current?.(null);
                onSavedRef.current?.();
                return;
              }
              if (r.status === 412 && etag !== null) {
                const current = await etagOfAnswer(r);
                if (disposed) return;
                etag = current ?? etag;
                enterConflict();
                return;
              }
              // A refused write is the one failure the user cannot infer: the
              // text is still on screen and the buffer stays dirty, which on its
              // own is indistinguishable from "not saved yet".
              const message = await errorOf(r);
              if (!disposed) onSaveErrorRef.current?.(message);
            })
            .catch(() => {
              // Offline: a save is retried on the next edit or the mid-flight re-run. An Overwrite was
              // asked for, so its failure is said; the conflict stays, with both actions back.
              if (overwrite && !disposed) onSaveErrorRef.current?.('could not overwrite the file');
            })
            .finally(() => {
              saving = false;
              generation += 1;
              if (disposed) return;
              // An Overwrite that did not end the conflict (refused again, failed) gives both
              // actions back.
              if (overwrite && action === 'overwrite') settle();
              // The version on disk is not known: a queued save waits for the answer, and asks now
              // whether or not the pane is on screen. With nothing queued, a pane on screen asks now
              // and a hidden one leaves it to the watch, once it is shown, or to the next save.
              if (unconfirmed !== null) {
                if (saveAgain || (watchingRef.current && document.visibilityState === 'visible')) {
                  confirm();
                }
                return;
              }
              // Only re-run for edits that arrived DURING this PUT. A failed save
              // leaves dirty set and is retried on the next edit / Ctrl+S / idle
              // tick — re-running on failure here would hot-loop the server.
              if (saveAgain) save();
            });
          return 'started';
        };
        saveRef.current = save;

        // The check, through its one owner: a check already out is the answer to anyone who asks,
        // unless the watch's run it belongs to was aborted (that one is over, and a new one goes out).
        const ask = (signal?: AbortSignal): Promise<void> => {
          if (checking !== null && !checking.signal?.aborted) return checking.done;
          const mine: { done: Promise<void>; signal: AbortSignal | undefined } = {
            done: Promise.resolve(),
            signal,
          };
          mine.done = (async () => {
            try {
              await poll(signal);
            } finally {
              if (checking === mine) checking = null;
            }
          })();
          checking = mine;
          return mine.done;
        };

        // Find out which version the last save left on disk. A check already out may have been sent
        // before that save ended, and cannot tell: one more goes out once it has landed, never beside
        // it, unless that one settled it.
        const confirm = () => {
          const out =
            checking !== null && !checking.signal?.aborted ? checking.done : Promise.resolve();
          void out
            .catch(() => {})
            .then(() => (disposed || unconfirmed === null ? undefined : ask()))
            .catch(() => {});
        };

        // One check of the file against the version known. A 304 is "unchanged", and anything that
        // is not a 200 (gone, too big, no longer text, a proxy's error) is left alone: a check
        // failing is not the file failing, and the screen shows only what the file says. A check
        // whose `signal` was aborted (the pane was hidden meanwhile) applies nothing.
        const poll = async (signal?: AbortSignal): Promise<void> => {
          if (disposed || etag === null) return;
          const sent = generation;
          // The save whose version this check can settle: one that ended before it was sent.
          const confirming = unconfirmed;
          // A buffer that is clean again inside a conflict has nothing left to protect: ask for the
          // file whole, so it is shown as it is.
          const resolving = conflict && isClean();
          const reply = await fetch(
            src,
            resolving
              ? { signal: signal ?? null }
              : { headers: { 'if-none-match': etag }, signal: signal ?? null },
          );
          if (disposed || signal?.aborted) return;
          const body = reply.ok
            ? ((await reply.json().catch(() => null)) as { text?: unknown } | null)
            : null;
          if (disposed || signal?.aborted) return;
          const text = typeof body?.text === 'string' ? body.text : null;
          const next = text === null ? null : versionOf(reply, body);
          // Any answer settles a save whose version was not known, and the save that waited goes
          // out. Only a file holding what that save wrote gives this pane a new version, taken
          // quietly whatever was typed since. Any other answer keeps the old one: the save is held
          // to it and the server decides, a 412 at worst, never a save held to nothing.
          const settling = confirming !== null && confirming === unconfirmed;
          if (settling) unconfirmed = null;
          try {
            if (text === null || next === null) return;
            if (settling && text === confirming?.text) {
              etag = next;
              return;
            }
            // An edit or a save began after this was sent. Its answer describes a buffer that is
            // gone, and a save in flight may be the very write that changed the file: the PUT's own
            // answer (or its 412) decides that, and the next check starts from what it leaves.
            if (generation !== sent || saving) return;
            if (!isClean()) {
              if (next === etag) return;
              etag = next;
              enterConflict();
              return;
            }
            if (next === etag && !conflict) return;
            applyDisk(text, next);
            leaveConflict();
          } finally {
            if (settling && saveAgain) save();
          }
        };
        pollRef.current = ask;

        model.onDidChangeContent(() => {
          if (applying) return;
          if (!pending) setUnwritable(false);
          edited();
        });
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
          if (save() === 'clean') onSavedRef.current?.();
        });
        setState('ready');
        onApiRef.current?.({
          model: () => model,
          mixedEndings: () => mixedEndings,
          onModelContentChange: (cb) => {
            const sub = model.onDidChangeContent(cb);
            reread = cb;
            return () => {
              sub.dispose();
              reread = null;
            };
          },
          hasTextFocus: () => editor.hasTextFocus(),
          noteEdit: () => {
            if (disposed) return;
            pending = true;
            edited();
            clearTimeout(landing);
            landing = setTimeout(land, LAND_MS);
          },
          land,
          discardEdit: () => {
            clearTimeout(landing);
            pending = false;
            richView?.discard();
            setUnwritable(false);
            // The autosave of an earlier edit may have come due while this one held every save up.
            if (isClean()) markDirty();
            else edited();
          },
          editLost: () => {
            // Thrown away because somebody asked: a Reload.
            if (applying) return;
            clearTimeout(landing);
            pending = false;
            setUnwritable(true);
            markDirty();
          },
          save: () => {
            if (save() === 'clean') onSavedRef.current?.();
          },
          setView: (next) => {
            richView = next;
          },
        });
      } catch (e) {
        if (!disposed) {
          setFailure(e instanceof Error ? e.message : String(e));
          setState('error');
        }
      }
    })();

    // Flush unsaved edits when the page is being hidden/closed.
    const onHide = () => {
      if (document.visibilityState === 'hidden') saveRef.current();
    };
    document.addEventListener('visibilitychange', onHide);

    return () => {
      disposed = true;
      clearTimeout(autosave);
      clearTimeout(landing);
      onApiRef.current?.(null);
      document.removeEventListener('visibilitychange', onHide);
      stopWidthWatch?.();
      pollRef.current = async () => {};
      saveRef.current = () => 'queued';
      editorRef.current = null;
      instance?.dispose();
    };
  }, [src, filePath, tabId]);

  // Follow the file on disk while its tab is shown. The check lives in the effect above, which owns
  // the buffer; `ready` is when it exists. A note has no version and is not watched.
  useFileWatch(
    Boolean(filePath) && fileEtags && watching && state === 'ready',
    (signal) => pollRef.current(signal),
    src,
  );

  useEffect(() => {
    const editor = editorRef.current;
    if (goTo === null || state !== 'ready' || !editor) return;
    const position = { lineNumber: goTo.line, column: goTo.column ?? 1 };
    editor.setPosition(position);
    if (editor.getLayoutInfo().height > 0) {
      editor.revealPositionInCenter(position);
      return;
    }
    // A hidden pane has no height to centre in, so it scrolls when it is first laid out.
    const sub = editor.onDidLayoutChange((info) => {
      if (info.height <= 0) return;
      sub.dispose();
      editor.revealPositionInCenter(position);
    });
    return () => sub.dispose();
  }, [goTo, state]);

  // Follow the code size (the terminal's, until one is set) live: settings pub/sub
  // → updateOptions.
  useEffect(
    () =>
      onSettingsChange((settings) => {
        editorRef.current?.updateOptions({
          fontSize: editorFontSize(settings),
          fontFamily: settings.fontFamily,
          wordWrap: settings.editorWrap ? 'on' : 'off',
        });
      }),
    [],
  );

  // Monaco swallows Ctrl+S only while focused; catch it pane-wide so the
  // browser's save dialog never appears while an editor tab is active.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        if (saveRef.current() === 'clean') onSavedRef.current?.();
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [active]);

  // Reachable by the extra-keys bar, which on a phone is the only source of ESC / arrows / HOME / END /
  // TAB there is. Not from behind the Read view: a key would change a text nobody sees there.
  useEffect(() => {
    const editor = editorRef.current;
    if (!active || state !== 'ready' || !editor) return;
    registerEditor(focusKey, {
      run: (handlerId) => editor.trigger('extra-keys', handlerId, null),
      type: (text) => editor.trigger('extra-keys', 'type', { text }),
      focus: () => editor.focus(),
    });
    return () => unregisterEditor(focusKey);
    // `src`: another file in this tab ends the editor before `state` says so.
  }, [active, state, focusKey, src]);

  // The tab was just chosen or created: take the keyboard once Monaco exists, which for a new
  // editor is after the fetch and the lazy chunk. `active` is false while hidden and in Read view.
  useEffect(() => {
    const editor = editorRef.current;
    if (!active || state !== 'ready' || !editor) return;
    const take = () => {
      if (takeTabFocus(focusKey)) editor.focus();
    };
    take();
    return onTabFocusRequest(take);
  }, [active, state, focusKey]);

  return (
    <div className="pane-frame" data-testid={`editor-pane-${tabId}`}>
      <div className="pane-header">
        {onMenu && (
          <button
            className="pane-btn"
            aria-label="Open drawer"
            onPointerDown={(e) => {
              e.preventDefault();
              onMenu();
            }}
          >
            <Icon name="menu" />
          </button>
        )}
        <span className="pane-title">notes</span>
        <span className="spacer" />
        <span className="pane-save-state" data-testid="editor-save-state">
          {state === 'error' ? (
            'failed to load'
          ) : dirty ? (
            <>
              <Icon name="dot" /> unsaved
            </>
          ) : (
            <>
              <Icon name="check" /> saved
            </>
          )}
        </span>
      </div>
      {state === 'loading' && <div className="pane-loading">loading editor…</div>}
      {/* In the BODY, not the header: a host can hide the nested header (FilePane
          draws its own), and a load failure there would leave an empty editor
          box — the exact blank surface that reads as a broken feature. */}
      {state === 'error' && (
        <div className="pane-loading" data-testid="editor-load-error">
          {failure ?? 'failed to load'}
        </div>
      )}
      <div className="pane-editor-host" ref={hostRef} />
    </div>
  );
};
