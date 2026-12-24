import { describe, expect, it } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { ImageAddon } from './vendor/addon-image/ImageAddon';
import type { IImageAddonOptions } from './vendor/addon-image/Types';
import { imageAddonOptions } from './image-support';

// The DA1 answer IS the tmux integration: tmux queries it at client attach and
// gains the `sixel` feature from the `;4;` in the reply. The server gives that
// answer; the addon's own is what a window falls back to on a server that does not
// (da1.test.tsx), so a version bump that silently reverted it would cost inline
// images there with no other symptom.
const replyTo = async (query: string, withImage: boolean): Promise<string> => {
  const term = new Terminal({ allowProposedApi: true });
  if (withImage) term.loadAddon(new ImageAddon());
  let out = '';
  term.onData((d) => {
    out += d;
  });
  await new Promise<void>((resolve) => term.write(query, resolve));
  return out;
};

describe('DA1 report (the tmux sixel handshake)', () => {
  it('is a plain VT100 without the addon', async () => {
    expect(await replyTo('\x1b[c', false)).toBe('\x1b[?1;2c');
  });

  it('advertises sixel (;4;) once the addon is loaded', async () => {
    expect(await replyTo('\x1b[c', true)).toBe('\x1b[?62;4;9;22c');
  });
});

const KNOBS = [
  'pixelLimit',
  'storageLimit',
  'sixelSizeLimit',
  'iipSizeLimit',
  'kittySizeLimit',
] as const;

describe('imageAddonOptions', () => {
  it('spells out the pinned addon defaults on the desktop', () => {
    const { _defaultOpts } = new ImageAddon() as unknown as { _defaultOpts: IImageAddonOptions };
    expect(_defaultOpts).toMatchObject(imageAddonOptions(false));
    expect(new Set(Object.keys(imageAddonOptions(false)))).toEqual(new Set(KNOBS));
  });

  it('caps every memory knob strictly tighter on mobile', () => {
    const desktop = imageAddonOptions(false);
    const mobile = imageAddonOptions(true);
    for (const knob of KNOBS) {
      expect(mobile[knob], knob).toBeGreaterThan(0);
      expect(mobile[knob], knob).toBeLessThan(desktop[knob] as number);
    }
  });

  // Pending Kitty transfers, retained Kitty files and decoded pixels are three stores, each held
  // to `storageLimit` on its own, so three times the limit is what a pane can hold.
  it('keeps the three image stores together inside a phone tab budget', () => {
    expect((imageAddonOptions(true).storageLimit as number) * 3).toBeLessThanOrEqual(30);
  });

  // The store evicts the older images and then inserts, so a single image is never refused for size
  // by the store itself: the pixel limit is what has to keep one image inside it.
  it('keeps one decoded image inside the store', () => {
    const { pixelLimit, storageLimit } = imageAddonOptions(true);
    expect((pixelLimit as number) * 4).toBeLessThanOrEqual((storageLimit as number) * 1_000_000);
  });

  // A Kitty or iTerm2 decoder reserves room for the largest file it accepts, plus two pages, before
  // the first byte, and refuses to start when that is more than `storageLimit`.
  it.each([
    ['a Kitty', 'a phone', 'kittySizeLimit', true],
    ['a Kitty', 'the desktop', 'kittySizeLimit', false],
    ['an iTerm2', 'a phone', 'iipSizeLimit', true],
    ['an iTerm2', 'the desktop', 'iipSizeLimit', false],
  ] as const)('lets %s transfer start on %s', (_protocol, _device, limit, mobile) => {
    const options = imageAddonOptions(mobile);
    const reserved = Math.ceil(((options[limit] as number) * 4) / 3) + 131_072;
    expect(reserved).toBeLessThanOrEqual((options.storageLimit as number) * 1_000_000);
  });

  it('keeps peak decode memory inside a phone tab budget', () => {
    // Two full RGBA buffers are alive at once while decoding — that product, not
    // the pixel count, is what gets the tab killed. Two panes may be decoding.
    const perPane = (imageAddonOptions(true).pixelLimit as number) * 4 * 2;
    expect(perPane).toBeLessThanOrEqual(32 * 1024 * 1024);
  });
});
