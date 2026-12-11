import { useEffect, useRef } from 'react';
import { type Action, type Chord, loadBindings, matchAction } from './keybindings';

/** The handler the mounted `useKeybindings` installed, for `forwardKeydown`. */
let activeKeydown: ((e: KeyboardEvent) => void) | null = null;

/**
 * The app's keybinding handler, for a framed page's own window. A key typed inside an iframe fires
 * in the frame's window and never reaches this one, so a web pane adds this listener to a
 * same-origin frame (a proxied localhost page) and its chords run the app's actions. The identity
 * is stable, so adding it again on every load of the same window is a no-op.
 */
export const forwardKeydown = (e: KeyboardEvent): void => {
  activeKeydown?.(e);
};

// Install a capture-phase keydown handler that runs an app action for a bound
// chord and lets every unbound key fall through to xterm untouched. Only claims
// (preventDefault) a chord that BOTH matches a binding AND has a wired handler —
// so an action with no target yet (e.g. the palette before it exists) still
// passes through rather than swallowing the key.
export function useKeybindings(handlers: Partial<Record<Action, () => void>>): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const bindingsRef = useRef<Record<Action, Chord>>(loadBindings());

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const wired = handlersRef.current;
      // Unbound, or bound but not wired → xterm / default handling.
      const action = matchAction(bindingsRef.current, e, (a) => wired[a] !== undefined);
      const handler = action && wired[action];
      if (!handler) return;
      e.preventDefault();
      e.stopPropagation();
      handler();
    };
    activeKeydown = onKey;
    window.addEventListener('keydown', onKey, { capture: true });
    return () => {
      if (activeKeydown === onKey) activeKeydown = null;
      window.removeEventListener('keydown', onKey, { capture: true });
    };
  }, []);
}
