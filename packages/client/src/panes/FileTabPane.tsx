// ── A file, as a TAB ──────────────────────────────────────────────────────────
//
// The Explorer used to open a file into a full-width overlay across the content
// area. That made a file modal: it covered whatever terminal was running, and
// the only way back was to close it. Reported from real use: with a terminal
// tab focused, opening a file drew it ON TOP of that terminal.
//
// A file is now an `editor` tab carrying the absolute path in `url`, so it sits
// in the strip beside the terminals, several can be open at once, and switching
// away and back costs nothing. That is the VS Code shape the file browser was
// always reaching for.
//
// This component exists for one reason: the Read/Edit toggle is per-file view
// state with nowhere else to live. It is not worth a synced setting (it is a
// glance, not a preference) and it must not be global (two open files would
// share one toggle), so it lives here, per mounted tab — which also means it
// survives switching tabs, because PaneHost keeps every pane mounted.

import { useCallback, useEffect, useState } from 'react';
import { FilePane, type FileMode } from './FilePane';
import { hasGoto, onGoto } from './editor-goto';

export interface FileTabPaneProps {
  /** Absolute path on the server. */
  path: string;
  /** Follow a relative .md link the Read view resolved. */
  onChangePath: (path: string) => void;
  /** Report the buffer's dirty state so the strip can draw its ● . */
  onDirtyChange: (dirty: boolean) => void;
  /** A save landed, or Ctrl+S on a clean buffer. */
  onSaved?: (() => void) | undefined;
  /** The tab is the focused pane's shown one: only then does Ctrl+S belong to its editor. */
  focused: boolean;
  /** The tab this file is shown in, which a focus request names. */
  tabId?: string | undefined;
  /** The server has the file viewers' routes (`ready.fileViewers`). */
  fileViewers?: boolean | undefined;
  /** The server answers ETags (`ready.fileEtags`): the file follows the disk while shown. */
  fileEtags?: boolean | undefined;
  /** The tab is on screen: a viewer loads nothing before then. */
  shown?: boolean | undefined;
  onToast?: ((message: string) => void) | undefined;
  /** Open a file picked in the header's path menus (an Explorer click, in the focused pane). */
  onOpenFile?: ((path: string) => void) | undefined;
  /** A path menu is opening: focus this pane first. */
  onFocusPane?: (() => void) | undefined;
}

export function FileTabPane({
  path,
  onChangePath,
  onDirtyChange,
  onSaved,
  focused,
  tabId,
  fileViewers,
  fileEtags,
  shown,
  onToast,
  onOpenFile,
  onFocusPane,
}: FileTabPaneProps) {
  // Read first for anything with a rendered form; FilePane downgrades to Edit
  // by itself for a file that has none, so this is a preference, not a claim.
  // A `palmux open file:line` asks for a line, which only the editor can show.
  const [mode, setMode] = useState<FileMode>(() => (hasGoto(path) ? 'edit' : 'read'));
  const onMode = useCallback((next: FileMode) => setMode(next), []);
  useEffect(() => onGoto(path, () => setMode('edit')), [path]);
  return (
    <FilePane
      path={path}
      mode={mode}
      onMode={onMode}
      onChangePath={onChangePath}
      onDirtyChange={onDirtyChange}
      onSaved={onSaved}
      focused={focused}
      tabId={tabId}
      fileViewers={fileViewers}
      fileEtags={fileEtags}
      shown={shown}
      onToast={onToast}
      onOpenFile={onOpenFile}
      onFocusPane={onFocusPane}
      // No onClose: the TAB's ✕ closes it. A second close control inside the
      // pane would leave the tab behind with nothing in it.
    />
  );
}
