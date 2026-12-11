// ── Color themes (client) ─────────────────────────────────────────────────────
//
// Client-only theme application: the xterm.js ITheme (canvas) and the app-wide
// CSS token/accent vars. The palette DATA + all colour math live in
// @palmux/shared (theme-colors) so the SERVER resolves the identical palette for
// the theme.sh export (shell/tmux/delta unification). This module re-exports the
// shared API unchanged, so existing `./themes` importers keep working.

import type { ITheme } from '@xterm/xterm';
import {
  deriveTabColors,
  deriveUiTokens,
  hex,
  isLightBg,
  luminance,
  mix,
  type ColorProfile,
} from '@palmux/shared';
import { setEditorProfile } from '../panes/monaco-theme';

export {
  ACCENT_NAMES,
  allProfiles,
  COLOR_PROFILES,
  DEFAULT_THEME_ID,
  deriveAccents,
  deriveUiTokens,
  getProfile,
  hex,
  isLightBg,
  luminance,
  mix,
  nearest256,
  registerDynamicThemes,
  resolveThemePalette,
} from '@palmux/shared';
export type { AccentName, ColorProfile, ThemeColor, ThemePalette, UiTokens } from '@palmux/shared';

export function toXtermTheme(profile: ColorProfile): ITheme {
  const a = profile.ansi16;
  return {
    foreground: hex(profile.fg),
    background: hex(profile.bg),
    cursor: hex(profile.cursor ?? profile.fg),
    cursorAccent: hex(profile.bg),
    selectionBackground: hex(a[7] ?? profile.fg) + '66',
    // xterm 6's scrollbar is VS Code's slider widget, whose default grey ignores
    // the palette. Tint it with the theme's own colors instead, at the three
    // opacities the widget distinguishes (rest / hover / drag). Kept although
    // index.css now hides the slider on every device: the keys cost nothing, and
    // deleting them would make un-hiding it silently ship VS Code's grey.
    scrollbarSliderBackground: hex(a[8] ?? profile.fg) + '55',
    scrollbarSliderHoverBackground: hex(a[8] ?? profile.fg) + '88',
    scrollbarSliderActiveBackground: hex(a[7] ?? profile.fg) + 'bb',
    black: hex(a[0]!),
    red: hex(a[1]!),
    green: hex(a[2]!),
    yellow: hex(a[3]!),
    blue: hex(a[4]!),
    magenta: hex(a[5]!),
    cyan: hex(a[6]!),
    white: hex(a[7]!),
    brightBlack: hex(a[8]!),
    brightRed: hex(a[9]!),
    brightGreen: hex(a[10]!),
    brightYellow: hex(a[11]!),
    brightBlue: hex(a[12]!),
    brightMagenta: hex(a[13]!),
    brightCyan: hex(a[14]!),
    brightWhite: hex(a[15]!),
  };
}

const INK_DARK = '#10101a';
const INK_LIGHT = '#f2f2f8';

/** Ink (text) color for a background of the given luminance — WCAG-ish. */
const inkFor = (n: number): string => (luminance(n) > 0.5 ? INK_DARK : INK_LIGHT);

/** WCAG 2 relative luminance, sRGB-linearised; the shared `luminance` is a plain weighted sum. */
const wcagLuminance = (n: number): number => {
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
};
const contrastRatio = (a: number, b: number): number => {
  const [la, lb] = [wcagLuminance(a), wcagLuminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

/** WCAG AA for body text. */
const CODE_MIN_CONTRAST = 4.5;

/**
 * Inline code in the markdown viewer: the theme's red, mixed 40% toward its text (the look the
 * chip had), then stepped toward black or white, whichever the chip contrasts with more, until it
 * reads at 4.5:1 on the chip (`--t-surface`). The mix alone measured as low as 2.8:1 over the
 * built-in themes, and no token pair passes everywhere: the text itself is 3.3:1 on Solarized
 * Light's surface. A theme where the mix already passes keeps it unchanged. Black or white reaches
 * at least 4.58:1 against any colour, so the loop always ends on a passing step.
 */
function inlineCodeColor(profile: ColorProfile): number {
  const t = deriveUiTokens(profile);
  const start = mix(profile.ansi16[1] ?? t.text, t.text, 0.4);
  const extreme =
    contrastRatio(0x000000, t.surface) > contrastRatio(0xffffff, t.surface) ? 0x000000 : 0xffffff;
  for (let step = 0; step <= 20; step += 1) {
    const c = mix(start, extreme, step / 20);
    if (contrastRatio(c, t.surface) >= CODE_MIN_CONTRAST) return c;
  }
  return extreme;
}

/**
 * Skin the WHOLE app to a theme: all seven `--t-*` UI tokens plus the sixteen
 * `--tab-c-ansi*` slot vars and the fifteen named tab colours `--tab-c-<name>`
 * (each with an `-ink` text colour), so the topbar/
 * panels/drawer/controls follow the terminal palette — not just the xterm
 * canvas. `color-scheme` follows the background so native scrollbars/
 * controls match. Called at boot (main.tsx, pre-paint) and on every theme
 * change (App).
 */
/** Set (or create) a `<meta name>` content — used to sync browser/PWA chrome. */
function setMetaContent(name: string, content: string): void {
  if (typeof document === 'undefined') return;
  let el = document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute('name', name);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

export function applyThemeTokens(profile: ColorProfile): void {
  const root = document.documentElement;
  const t = deriveUiTokens(profile);
  root.style.setProperty('--t-base', hex(t.base));
  root.style.setProperty('--t-mantle', hex(t.mantle));
  root.style.setProperty('--t-surface', hex(t.surface));
  root.style.setProperty('--t-text', hex(t.text));
  root.style.setProperty('--t-subtext', hex(t.subtext));
  root.style.setProperty('--t-accent', hex(t.accent));
  root.style.setProperty('--t-accent-ink', inkFor(t.accent));
  root.style.setProperty('--t-accent-alt', hex(t.accentAlt));
  // The TERMINAL's own background, distinct from --t-base (which is derived for
  // the UI chrome). Anything that has to sit flush against the grid — the
  // wrapper behind the sub-cell remainder — needs this one, not the derived one.
  root.style.setProperty('--t-term-bg', hex(profile.bg));
  const scheme = isLightBg(profile) ? 'light' : 'dark';
  root.style.setProperty('color-scheme', scheme);
  // The ANSI slots stay published: Source Control, dictation and the config
  // editor colour their text from them. Tabs and groups read the named set.
  profile.ansi16.forEach((c, n) => {
    root.style.setProperty(`--tab-c-ansi${n}`, hex(c));
    root.style.setProperty(`--tab-c-ansi${n}-ink`, inkFor(c));
  });
  for (const [name, c] of Object.entries(deriveTabColors(profile))) {
    root.style.setProperty(`--tab-c-${name}`, hex(c));
    root.style.setProperty(`--tab-c-${name}-ink`, inkFor(c));
  }
  // Not a ninth `--t-*` token: one colour for one element, derived for contrast (see the function).
  root.style.setProperty('--md-code-fg', hex(inlineCodeColor(profile)));
  // Sync the browser/PWA chrome color to the active theme (was hardcoded Mocha
  // in index.html). Runs pre-paint in main.tsx and on every live theme change.
  setMetaContent('theme-color', hex(profile.bg));
  setMetaContent('color-scheme', scheme);
  // Monaco does not read CSS variables — it has its own theme registry — so the
  // editor is skinned HERE rather than at each of this function's callers. Three
  // of them exist (boot, a change of the resolved theme id, a `themes` broadcast) and an editor
  // that followed only some of them is the bug this replaced: the theme was
  // built once at first load and every later change moved the whole app EXCEPT
  // the editor. One owner for "skin the app" cannot drift that way. The bridge
  // does not import monaco, so this costs a terminal-only session nothing.
  setEditorProfile(profile);
}
