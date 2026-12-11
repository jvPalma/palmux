// ── Markdown font size stepper ────────────────────────────────────────────────
//
// A minus, the size and a plus, for the header of whatever surface shows a rendered
// document: the markdown tab's own and FilePane's while its Read view is up. Both write
// the same per-device value (settings/markdown-font-size.ts), so a step in one shows in the
// other and in Settings. A first step from "follow the terminal" starts from the size the
// viewer is drawn at, so it moves by one and does not jump to an unrelated number.

import { IconButton } from '../ui';
import { FONT_SIZE_MAX, FONT_SIZE_MIN } from '../settings/settings';
import { useMarkdownFontPx, writeMarkdownFontSize } from '../settings/markdown-font-size';

export const MarkdownFontStepper = () => {
  const px = useMarkdownFontPx();
  return (
    <span className="md-size" role="group" aria-label="Markdown font size">
      <IconButton
        label="Smaller text"
        size="sm"
        disabled={px <= FONT_SIZE_MIN}
        data-testid="md-size-smaller"
        onClick={() => writeMarkdownFontSize(px - 1)}
      >
        −
      </IconButton>
      <span className="md-size-value" aria-live="polite" aria-atomic="true" data-testid="md-size">
        {px}
      </span>
      <IconButton
        label="Larger text"
        size="sm"
        disabled={px >= FONT_SIZE_MAX}
        data-testid="md-size-larger"
        onClick={() => writeMarkdownFontSize(px + 1)}
      >
        +
      </IconButton>
    </span>
  );
};
