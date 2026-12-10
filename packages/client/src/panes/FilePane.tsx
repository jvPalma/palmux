// ── File pane (content) ───────────────────────────────────────────────────────
//
// The file pane's main area: one header carrying the path and the Read / Edit
// segmented control, and the file itself using the whole pane. It composes the
// two panes that already exist rather than rendering content of its own —
// MarkdownPane for Read, EditorPane for Edit.
//
// BOTH stay mounted, stacked, with the inactive one hidden in CSS: unmounting
// the editor on a toggle would throw away unsaved text, which is the one thing
// a Read/Edit switch must never do.
//
// Read is only offered for a file with a rendered form — .md/.markdown — so the
// option is DISABLED, not hidden, for anything else; a control that vanishes
// per-file reads as a bug.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { isImageFile, type TabMeta } from '@palmux/shared';
import { IconButton, Segmented } from '../ui';
import { Icon } from '../ui/icons';
import { EditorPane } from './EditorPane';
import { MarkdownPane } from './MarkdownPane';
import './files.css';

export type FileMode = 'read' | 'edit';

export interface FilePaneProps {
  path: string;
  mode: FileMode;
  onMode: (mode: FileMode) => void;
  /** Follow a relative .md link the Read view resolved; `path` is controlled. */
  onChangePath?: ((path: string) => void) | undefined;
  /**
   * Dismiss the pane. It belongs to the HEADER FLOW, not over it: floated in the
   * top-right corner it sat on top of the Read/Edit control at every width the
   * path was short enough to leave the segments there, and swallowed its clicks.
   */
  onClose?: (() => void) | undefined;
  /**
   * Forward the buffer's dirty state to a host that draws it — the tab strip's
   * ● . FilePane already tracks it for its own header; a host mounting this as a
   * TAB has no other way to know, and an unsaved file whose tab looks identical
   * to a saved one is the close-confirm's whole reason to exist.
   */
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  /** A save landed, or Ctrl+S on a clean buffer. */
  onSaved?: (() => void) | undefined;
  /**
   * False while the file is mounted but not the focused pane's shown tab. Its editor then leaves
   * Ctrl+S alone: a hidden one answering it would report a save nobody asked for, and a host that
   * previews the tab would pin it.
   */
  focused?: boolean | undefined;
  /** The tab this file is shown in, which a focus request names. */
  tabId?: string | undefined;
}

const READABLE_EXT = new Set(['md', 'markdown']);

const isReadable = (path: string): boolean => {
  const dot = path.lastIndexOf('.');
  return dot > 0 && READABLE_EXT.has(path.slice(dot + 1).toLowerCase());
};

const splitPath = (path: string): { dir: string; name: string } => {
  const cut = path.lastIndexOf('/');
  return cut < 0
    ? { dir: '', name: path }
    : { dir: path.slice(0, cut + 1), name: path.slice(cut + 1) };
};

const NOOP_PATH = (): void => {};

export const FilePane = ({
  path,
  mode,
  onMode,
  onChangePath,
  onClose,
  onDirtyChange,
  onSaved,
  focused = true,
  tabId,
}: FilePaneProps) => {
  const [dirty, setDirty] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [imageError, setImageError] = useState(false);
  useEffect(() => setImageError(false), [path]); // a new path is a new load
  const readable = isReadable(path);
  // An image has no editor and no rendered text form: the pane IS the viewer,
  // and the Read/Edit control would be a switch that switches nothing.
  const image = isImageFile(path);
  // A non-markdown file has no rendered form, so Read cannot be honoured even
  // if the host asks for it.
  const active: FileMode = readable && !image ? mode : 'edit';
  const { dir, name } = splitPath(path);

  const tab = useMemo<TabMeta>(() => ({ id: path, kind: 'markdown', url: path }), [path]);

  const onDirty = useCallback(
    (_id: string, next: boolean) => {
      setDirty(next);
      onDirtyChange?.(next);
    },
    [onDirtyChange],
  );

  return (
    <div className="pane-frame fp-frame" data-testid="file-pane">
      <div className="pane-header fp-head">
        <span className="fp-path" data-testid="file-pane-path" title={path}>
          {dir}
          <b className="fp-path-name">{name}</b>
        </span>
        {active === 'edit' && !image && (
          <span
            className="fp-state"
            data-tone={saveError ? 'error' : undefined}
            data-testid="file-pane-save-state"
            title={saveError ?? undefined}
          >
            {saveError ? (
              <>
                <Icon name="warning" size={12} /> {saveError}
              </>
            ) : dirty ? (
              <>
                <Icon name="dot" size={12} /> unsaved
              </>
            ) : (
              <>
                <Icon name="check" size={12} /> saved
              </>
            )}
          </span>
        )}
        {!image && (
          <Segmented
            label="File view"
            value={active}
            onValueChange={onMode}
            options={[
              { value: 'read', label: 'Read', disabled: !readable },
              { value: 'edit', label: 'Edit' },
            ]}
            data-testid="file-pane-mode"
          />
        )}
        {onClose && (
          <IconButton
            label="Close file"
            size="sm"
            className="fp-close"
            data-testid="file-overlay-close"
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </IconButton>
        )}
      </div>

      <div className="fp-body">
        {image ? (
          <div className="fp-view" data-testid="file-pane-image">
            {imageError ? (
              // An <img> reports a failed load with no reason — and a new client
              // against an old server is a REAL deployment state (the route 404s
              // while the pane renders). Name it instead of an empty box.
              <div className="fp-image-error" data-testid="file-pane-image-error" role="alert">
                <Icon name="warning" /> Could not load this image — the server may need a restart.
              </div>
            ) : (
              <img
                className="fp-image"
                src={`/file-image?path=${encodeURIComponent(path)}`}
                alt={name}
                onError={() => setImageError(true)}
              />
            )}
          </div>
        ) : (
          <>
            {readable && (
              <div className="fp-view" data-active={active === 'read'} data-testid="file-pane-read">
                <MarkdownPane tab={tab} onChangePath={onChangePath ?? NOOP_PATH} />
              </div>
            )}
            <div className="fp-view" data-active={active === 'edit'} data-testid="file-pane-edit">
              <EditorPane
                tabId={path}
                focusKey={tabId}
                filePath={path}
                active={focused && active === 'edit'}
                onDirtyChange={onDirty}
                onSaveError={setSaveError}
                onSaved={onSaved}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
};
