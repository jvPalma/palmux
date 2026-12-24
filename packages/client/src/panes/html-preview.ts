// ── The HTML Read view's document ─────────────────────────────────────────────
//
// A file's own markup cannot be trusted to carry a policy: it can put content before its <head>,
// or break it. So the file is shown two frames deep. The pane's frame holds this wrapper, whose
// Content-Security-Policy is parsed before any byte of the file, and the file is the wrapper's
// `srcdoc` child, which inherits its parent's policy. Both frames are sandboxed without
// `allow-same-origin`, so their origin is opaque and nothing in the file can reach palmux.
// `frame-src 'none'` is what stops the file navigating its own frame to an address.

const POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/** For a double-quoted attribute, where only these two characters are read as markup. */
const escapeAttribute = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

// `display:block` keeps the inline box's descender gap from giving the wrapper a second scrollbar.
export const htmlWrapper = (text: string): string =>
  `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${POLICY}"></head>` +
  `<body style="margin:0"><iframe sandbox="allow-scripts" srcdoc="${escapeAttribute(text)}" ` +
  `style="display:block;border:0;width:100%;height:100vh"></iframe></body></html>`;
