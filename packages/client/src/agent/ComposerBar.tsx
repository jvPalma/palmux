// ── The composer bar (phone) ──────────────────────────────────────────────────
//
// In the extra-keys bar's slot while the active tab is shown as chat: Stop, the message, Send. It
// writes to the session the chat shows (shown-session.ts), and it keeps the one thing the bar in
// that slot must never lose, the right-to-left swipe that opens the drawer.
//
// ONE pointer machine, at release, for taps and swipes, as in mobile/ReviewBar.tsx and for its
// reasons: a swipe that began on Send must not have sent anything by the time it is known to be a
// swipe, and a button must not take the focus, which here holds the soft keyboard up. It differs in
// two things. The bar itself hears the press, because this bar is mostly field and gap, and a drawer
// that opens from the buttons alone could hardly be reached. And a press on the field is left to the
// browser, which places the cursor and raises the keyboard; only its travel is read. A mouse drags
// across a field to select text, so there it is no swipe.

import {
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
} from 'react';
import { consumeGesture } from '../panes/press';
import { IconButton } from '../ui';
import { Icon } from '../ui/icons';
import { conversationKey } from './chat-drafts';
import { ComposerNote } from './ComposerNote';
import { useShownSession } from './shown-session';
import { useComposer } from './useComposer';
import './chat.css';

// Copies of the extra-keys bar's two thresholds (`MOVE_CANCEL_PX`, `DRAWER_SWIPE_PX`), as the
// review bar's are. ComposerBar.test.tsx fails if they drift.
const SLOP_PX = 10;
const SWIPE_PX = 60;

type Action = 'stop' | 'send';

interface Gesture {
  pointerId: number;
  /** The button it began on; none for the field and the space around it. */
  action: Action | undefined;
  /** What the button was on as it was pressed: another one by the release is not what was meant. */
  on: string | undefined;
  startX: number;
  startY: number;
  /** Past the slop: no tap, whatever happens next. */
  moved: boolean;
}

export interface ComposerBarProps {
  /** The active tab, shown as chat. */
  tabId: string;
  /** A horizontal swipe across the bar, by gesture direction ('left' = right→left). */
  onSwipe: (dir: 'left' | 'right') => void;
  /** The message field, for the host: it is where this view's soft keyboard types. */
  fieldRef?: Ref<HTMLTextAreaElement> | undefined;
}

export const ComposerBar = ({ tabId, onSwipe, fieldRef }: ComposerBarProps) => {
  const session = useShownSession(tabId)?.session;
  const { field, error, writable, sendable, send, stop } = useComposer(tabId, session);
  const bar = useRef<HTMLDivElement | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const actions: Record<Action, () => void> = { stop, send };
  const on = session && `${tabId}:${conversationKey(session)}`;

  const down = (e: ReactPointerEvent): void => {
    const pressed = e.target as HTMLElement;
    const action = pressed.closest<HTMLElement>('[data-action]')?.dataset['action'];
    if (e.button !== 0) return;
    if (pressed.closest('textarea') && e.pointerType === 'mouse') return;
    // One finger at a time: a second one landing ends the first, which acts on nothing.
    gesture.current = {
      pointerId: e.pointerId,
      action: action as Action | undefined,
      on,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
    };
    if (action === undefined) return;
    e.preventDefault(); // never take focus from the field: that puts the keyboard down
    try {
      bar.current?.setPointerCapture?.(e.pointerId);
    } catch {
      // No capture: move and up still bubble to the bar from the button.
    }
  };

  const travelled = (g: Gesture, e: ReactPointerEvent): boolean =>
    Math.hypot(e.clientX - g.startX, e.clientY - g.startY) > SLOP_PX;

  const move = (e: ReactPointerEvent): void => {
    const g = gesture.current;
    if (g?.pointerId === e.pointerId && travelled(g, e)) g.moved = true;
  };

  const up = (e: ReactPointerEvent): void => {
    const g = gesture.current;
    if (g?.pointerId !== e.pointerId) return;
    gesture.current = null;
    // Judged on where the finger lifted too: a fast slide can end before a move event says it
    // left the slop.
    if (g.moved || travelled(g, e)) {
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > SWIPE_PX)
        onSwipe(dx > 0 ? 'right' : 'left');
      return;
    }
    if (g.action !== undefined && g.on === on) consumeGesture(e, actions[g.action]);
  };

  const cancel = (e: ReactPointerEvent): void => {
    if (gesture.current?.pointerId === e.pointerId) gesture.current = null;
  };

  /** Only a click no pointer made acts (Enter, assistive tech); a press's own click is its tail. */
  const click = (e: ReactMouseEvent, action: Action): void => {
    if (e.detail === 0) actions[action]();
  };

  return (
    <div
      ref={bar}
      className="composer-bar"
      role="group"
      aria-label="Message Claude Code"
      data-testid="composer-bar"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={cancel}
    >
      <ComposerNote session={session} error={error} />
      <div className="composer-bar-row">
        <IconButton
          label="Stop"
          size="sm"
          disabled={!writable}
          data-action="stop"
          data-testid="chat-stop"
          onClick={(e) => click(e, 'stop')}
        >
          <Icon name="stop" size={16} />
        </IconButton>
        <textarea ref={fieldRef} rows={1} {...field} />
        <IconButton
          label="Send"
          size="sm"
          variant="primary"
          disabled={!sendable}
          data-action="send"
          data-testid="chat-send"
          onClick={(e) => click(e, 'send')}
        >
          <Icon name="arrow-up" size={16} />
        </IconButton>
      </div>
    </div>
  );
};
