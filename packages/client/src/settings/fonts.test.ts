import type { FontInfo } from '@palmux/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A FontFace that records what was created and whether anything fetched it.
class FakeFontFace {
  static created: FakeFontFace[] = [];
  loads = 0;
  constructor(
    readonly family: string,
    readonly source: string,
    readonly descriptors: { weight: string; style: string },
  ) {
    FakeFontFace.created.push(this);
  }
  load(): Promise<this> {
    this.loads += 1;
    return Promise.resolve(this);
  }
}

const face = (
  family: string,
  weight: number,
  style: 'normal' | 'italic',
  id: string,
): FontInfo => ({
  family,
  weight,
  style,
  url: `/fonts/${id}`,
});

let fontSet: { add: ReturnType<typeof vi.fn>; load: ReturnType<typeof vi.fn> } | undefined;

// fonts.ts remembers what it registered; a fresh module per test keeps tests apart.
const loadModule = async () => {
  vi.resetModules();
  return await import('./fonts');
};

beforeEach(() => {
  FakeFontFace.created = [];
  fontSet = { add: vi.fn(), load: vi.fn().mockResolvedValue([]) };
  vi.stubGlobal('FontFace', FakeFontFace);
  Object.defineProperty(document, 'fonts', { configurable: true, get: () => fontSet });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('registerFonts', () => {
  const faces = [
    face('JetBrains Mono', 400, 'normal', 'a.ttf'),
    face('JetBrains Mono', 700, 'normal', 'b.ttf'),
    face('Iosevka', 400, 'italic', 'c.ttf'),
    face('Noto Sans Symbols2', 400, 'normal', 'd.ttf'),
  ];

  it('adds every face to document.fonts and fetches none of them', async () => {
    const { registerFonts } = await loadModule();
    registerFonts(faces);
    expect(fontSet?.add).toHaveBeenCalledTimes(4);
    expect(FakeFontFace.created.map((f) => f.source)).toEqual([
      'url("/fonts/a.ttf")',
      'url("/fonts/b.ttf")',
      'url("/fonts/c.ttf")',
      'url("/fonts/d.ttf")',
    ]);
    expect(FakeFontFace.created[1]?.descriptors).toEqual({ weight: '700', style: 'normal' });
    expect(FakeFontFace.created.every((f) => f.loads === 0)).toBe(true);
  });

  it('returns the picker families sorted, once each, without the symbols fallback', async () => {
    const { registerFonts } = await loadModule();
    expect(registerFonts(faces)).toEqual(['Iosevka', 'JetBrains Mono']);
  });

  it('adds a face once when the server sends the list again', async () => {
    const { registerFonts } = await loadModule();
    registerFonts(faces);
    registerFonts(faces);
    expect(fontSet?.add).toHaveBeenCalledTimes(4);
  });
});

describe('loadFontStack', () => {
  const stack = '"JetBrains Mono", ui-monospace, monospace';

  it('fetches the regular, bold and italic faces of the stack', async () => {
    const { loadFontStack } = await loadModule();
    await loadFontStack(stack);
    expect(fontSet?.load.mock.calls.map(([font]) => font)).toEqual([
      `400 16px ${stack}`,
      `700 16px ${stack}`,
      `italic 400 16px ${stack}`,
      `italic 700 16px ${stack}`,
    ]);
  });

  it('resolves when a face fails to load', async () => {
    fontSet?.load.mockRejectedValueOnce(new Error('network'));
    const { loadFontStack } = await loadModule();
    await expect(loadFontStack(stack)).resolves.toBeUndefined();
  });

  it('resolves when the browser has no font set', async () => {
    fontSet = undefined;
    const { loadFontStack } = await loadModule();
    await expect(loadFontStack(stack)).resolves.toBeUndefined();
  });
});
