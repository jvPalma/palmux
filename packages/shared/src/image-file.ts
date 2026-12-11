// ── Files a browser can show, told apart by extension ───────────────────────
//
// One list, two consumers: the client uses it to decide whether a file tab shows
// a viewer (an <img>, a PDF, a media element) instead of the editor, and the
// server gates /file-image and /file-raw on the same list. A path one side
// treats as viewable is always viewable to the other — a text file opened as an
// image is the exact garbage this exists to avoid.
//
// The table is a Map, not an object literal: `notes.constructor` and
// `notes.toString` found Object.prototype members through a plain lookup and read
// as images.

export type ViewableKind = 'image' | 'pdf' | 'audio' | 'video';

interface Viewable {
  kind: ViewableKind;
  type: string;
}

const entry = (kind: ViewableKind, type: string): Viewable => ({ kind, type });

const VIEWABLE = new Map<string, Viewable>([
  ['png', entry('image', 'image/png')],
  ['apng', entry('image', 'image/apng')],
  ['jpg', entry('image', 'image/jpeg')],
  ['jpeg', entry('image', 'image/jpeg')],
  ['jpe', entry('image', 'image/jpeg')],
  ['jfif', entry('image', 'image/jpeg')],
  ['gif', entry('image', 'image/gif')],
  ['webp', entry('image', 'image/webp')],
  ['svg', entry('image', 'image/svg+xml')],
  ['ico', entry('image', 'image/x-icon')],
  ['avif', entry('image', 'image/avif')],
  ['bmp', entry('image', 'image/bmp')],
  ['pdf', entry('pdf', 'application/pdf')],
  ['mp3', entry('audio', 'audio/mpeg')],
  ['m4a', entry('audio', 'audio/mp4')],
  ['aac', entry('audio', 'audio/aac')],
  ['wav', entry('audio', 'audio/wav')],
  ['ogg', entry('audio', 'audio/ogg')],
  ['oga', entry('audio', 'audio/ogg')],
  ['opus', entry('audio', 'audio/ogg')],
  ['flac', entry('audio', 'audio/flac')],
  ['weba', entry('audio', 'audio/webm')],
  ['mp4', entry('video', 'video/mp4')],
  ['m4v', entry('video', 'video/mp4')],
  ['webm', entry('video', 'video/webm')],
  ['ogv', entry('video', 'video/ogg')],
  ['mov', entry('video', 'video/quicktime')],
]);

// The extension of the file's own name: a dot in a folder (`v1.2/README`) is not one, and neither is
// the leading dot of a dotfile (`.pdf` is a file named so, which the editor opens).
const lookup = (path: string): Viewable | null => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return VIEWABLE.get(name.slice(dot + 1).toLowerCase()) ?? null;
};

/** What a browser can show this path as, or null when the name is not a viewable file. */
export function viewableKind(path: string): ViewableKind | null {
  return lookup(path)?.kind ?? null;
}

/** The content type for a viewable path (any kind), or null. */
export function viewableContentType(path: string): string | null {
  return lookup(path)?.type ?? null;
}

/** The content type for an image path, or null when the name is not an image. */
export function imageContentType(path: string): string | null {
  const found = lookup(path);
  return found?.kind === 'image' ? found.type : null;
}

/** True when the file is one the pane should render as an image. */
export function isImageFile(path: string): boolean {
  return viewableKind(path) === 'image';
}
