// ── Inline terminal images: memory budgets ────────────────────────────────────
//
// Knobs for the vendored image addon (`vendor/addon-image`). The ones that matter are
// real memory, not preferences. A decode holds TWO full RGBA pixel buffers at once
// (`pixelLimit` × 4 bytes each), and `storageLimit` MB bounds each of three stores
// SEPARATELY, all of which can be full together: the images already drawn, the Kitty
// files kept so a program can place them again, and the images still arriving, of every
// protocol.
// The desktop numbers below ARE the pinned addon's own defaults — spelled out rather
// than omitted so the mobile deltas are legible next to what they depart from.
//
// Mobile is not a smaller desktop. A phone tab is killed outright rather than swapped,
// so the three stores together stay at 30 MB, and three of the other numbers follow from
// the 10 MB that leaves each of them:
//   • `pixelLimit`: the store makes room and then inserts, so it never refuses one
//     image for its size. 2.4 megapixels is 9.6 MB decoded, the largest that fits.
//   • `kittySizeLimit` and `iipSizeLimit`: a decoder reserves 4/3 of its limit (base64)
//     plus two pages before the first byte, and refuses to start when that is more than
//     `storageLimit`. At 8 MB it would refuse every image, however small.
// The sequence caps come down for a different reason: a 33 MB SIXEL escape has to cross
// the WebSocket in full before a single pixel is decoded, and on a phone link that is a
// freeze, not a picture.
//
// Everything else stays at the addon defaults on purpose. `sixelPaletteLimit`
// in particular: apps read it back via XTSMGRAPHICS and will happily emit more
// colours if offered, which only makes the sequence bigger for the same picture.

import type { IImageAddonOptions } from './vendor/addon-image/Types';

const DESKTOP: Partial<IImageAddonOptions> = {
  pixelLimit: 4096 * 4096,
  storageLimit: 128,
  sixelSizeLimit: 33_554_432,
  iipSizeLimit: 33_554_432,
  kittySizeLimit: 33_554_432,
};

const MOBILE: Partial<IImageAddonOptions> = {
  pixelLimit: 2_400_000,
  storageLimit: 10,
  sixelSizeLimit: 8_000_000,
  iipSizeLimit: 6_000_000,
  kittySizeLimit: 6_000_000,
};

/** Per-device image budget. One object per pane — the caps are per addon instance. */
export function imageAddonOptions(mobile: boolean): Partial<IImageAddonOptions> {
  return mobile ? MOBILE : DESKTOP;
}
