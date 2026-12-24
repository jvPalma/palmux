import '@testing-library/jest-dom/vitest';

// xterm's DOM renderer measures glyphs on a 2D canvas as it opens, and happy-dom
// has none. A width per character is all it reads there.
if (
  typeof HTMLCanvasElement !== 'undefined' &&
  !document.createElement('canvas').getContext('2d')
) {
  const context = {
    font: '',
    measureText: (text: string) => ({ width: text.length * 8 }),
  };
  HTMLCanvasElement.prototype.getContext = function getContext(kind: string) {
    return kind === '2d' ? context : null;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
}
