// ── Discovered web-font registration ──────────────────────────────────────────
//
// The server streams the user's ~/.fonts faces (see server/fonts.ts). We
// register each as a FontFace with its real weight/style so xterm's bold/italic
// rendering maps to the right file, and return the unique family names for the
// settings picker. Registering fetches nothing: a face is downloaded only when
// something draws with it, and loadFontStack fetches the faces the terminal
// uses. Loading every face at boot cost 112 requests and 273 MB per app load
// on the owner's host (measured 2026-12-04, ficha 2834).

import type { FontInfo } from '@palmux/shared';

const registered = new Set<string>();

// Programming fonts (Nerd Fonts included) lack many symbol codepoints (⏵ U+23F5,
// media keys, arrows…). Desktop browsers silently fill those from system fonts,
// but Android's canvas fallback stack has no such font — the result is tofu.
// We serve this family from the server (~/.fonts/symbols-fallback) and append
// it to every terminal font stack; it never appears in the picker.
export const SYMBOL_FALLBACK_FAMILY = 'Noto Sans Symbols2';

// Color-emoji families MUST come before the symbols fallback: Symbols2 carries
// monochrome glyphs for many emoji codepoints (🔵🟡⚫ …) and would otherwise
// hijack them into gray circles. These resolve to the platform emoji font
// (Android/Linux: Noto, iOS/macOS: Apple); unknown names are skipped by CSS.
const EMOJI_FAMILIES = '"Apple Color Emoji", "Noto Color Emoji"';

/** Terminal font stack with emoji + symbols fallbacks as last-resort glyph sources. */
export function withSymbolFallback(family: string): string {
  if (family.includes(SYMBOL_FALLBACK_FAMILY)) return family;
  return `${family}, ${EMOJI_FAMILIES}, "${SYMBOL_FALLBACK_FAMILY}"`;
}

let emojiPromise: Promise<void> | null = null;

/**
 * Register the BUNDLED color-emoji font once. The terminal stack already lists
 * "Noto Color Emoji" ahead of the mono symbols fallback; on mobile the platform
 * emoji font isn't resolved for the WebGL/canvas glyph atlas, so those glyphs
 * fall through to the monochrome symbols font (gray circles). Shipping + adding
 * our own FontFace under that exact name makes the color emoji resolve. Loaded
 * lazily (it's ~2 MB) — callers should refresh the terminal atlas once it lands.
 */
export function ensureColorEmojiFont(): Promise<void> {
  if (emojiPromise) return emojiPromise;
  if (typeof FontFace === 'undefined' || typeof document === 'undefined') {
    emojiPromise = Promise.resolve();
    return emojiPromise;
  }
  const face = new FontFace('Noto Color Emoji', 'url("/webfonts/noto-color-emoji.woff2")', {
    style: 'normal',
    weight: '400',
  });
  emojiPromise = face
    .load()
    .then((loaded) => {
      document.fonts.add(loaded);
    })
    .catch(() => {
      /* blocked/unsupported — the platform fallback remains */
    });
  return emojiPromise;
}

/** Adds every face to document.fonts without fetching it; returns the picker's family names. */
export function registerFonts(fonts: FontInfo[]): string[] {
  if (typeof FontFace !== 'undefined' && typeof document !== 'undefined' && document.fonts) {
    for (const f of fonts) {
      const key = `${f.family}|${f.weight}|${f.style}|${f.url}`;
      if (registered.has(key)) continue;
      registered.add(key);
      try {
        document.fonts.add(
          new FontFace(f.family, `url("${f.url}")`, {
            weight: String(f.weight),
            style: f.style,
          }),
        );
      } catch {
        /* invalid descriptor — ignore */
      }
    }
  }
  return [...new Set(fonts.map((f) => f.family))]
    .filter((f) => f !== SYMBOL_FALLBACK_FAMILY)
    .sort((a, b) => a.localeCompare(b));
}

// What the terminal draws with: regular and bold (useTerminal's fontWeightBold
// is '700'), upright and italic. The size only completes the CSS font shorthand.
const TERMINAL_FACES = ['400', '700', 'italic 400', 'italic 700'];

/**
 * Fetch the faces a font stack needs for the terminal and resolve once they are
 * in (a failed or unknown face is skipped). The canvas rasterizes with whatever
 * is loaded when it draws, so the caller re-rasterizes after this resolves.
 */
export function loadFontStack(stack: string): Promise<void> {
  const set = typeof document === 'undefined' ? undefined : document.fonts;
  if (!set) return Promise.resolve();
  return Promise.all(
    TERMINAL_FACES.map((face) => set.load(`${face} 16px ${stack}`).catch(() => [])),
  ).then(() => undefined);
}
