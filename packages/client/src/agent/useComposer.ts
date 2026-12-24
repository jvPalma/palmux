// ── What the two composers share ──────────────────────────────────────────────
//
// The chat's own composer and the phone's bar are the same field and the same two actions; only the
// pointer handling and the place differ. The text is the draft store's (chat-drafts.ts).

import { useCallback, useRef, type ChangeEvent, type FocusEvent, type KeyboardEvent } from 'react';
import type { AgentSessionInfo } from '@palmux/shared';
import { noteEdit, sendDraft, sendKey, setDraftText, useDraft } from './chat-drafts';
import { useShownSession } from './shown-session';

/**
 * Where in its field the edit begins that a `beforeinput` announces. 0 for any kind that does not
 * change the text at the selection alone: an undo, a correction, and a composition, which rewrites
 * the word it is on.
 */
function editStart(e: InputEvent, { selectionStart, selectionEnd }: HTMLTextAreaElement): number {
  if (e.isComposing) return 0;
  switch (e.inputType) {
    case 'insertText':
    case 'insertLineBreak':
    case 'insertFromPaste':
      return selectionStart;
    case 'deleteContentBackward':
      return selectionStart === selectionEnd ? selectionStart - 1 : selectionStart;
    default:
      return 0;
  }
}

/** Write to `session`, as `tabId` shows it. With no session there is nothing to write to. */
export function useComposer(tabId: string, session: AgentSessionInfo | undefined) {
  const shown = useShownSession(tabId);
  const target = session
    ? { tab: tabId, reg: session.reg, id: session.id, nonce: shown?.nonce }
    : null;
  const draft = useDraft(target);
  const typeable = session?.canSend === true;
  // The server takes a write that names no terminal for whichever has the tab.
  const writable = typeable && shown?.nonce !== undefined;
  const targetRef = useRef(target);
  targetRef.current = target;

  // `beforeinput` is the last moment the selection an edit replaces can be read, and React has no
  // event for it (its `onBeforeInput` is another one).
  const editFrom = useRef(0);
  const onNativeBeforeInput = useCallback((e: InputEvent): void => {
    editFrom.current = editStart(e, e.currentTarget as HTMLTextAreaElement);
    if (targetRef.current) noteEdit(targetRef.current, editFrom.current);
  }, []);

  const send = (): void => {
    if (target && writable) void sendDraft(target);
  };
  const stop = (): void => {
    if (target && writable) void sendKey(target, 'Escape');
  };

  const field = {
    className: 'chat-input',
    value: draft.text,
    // What is written stays, and stays the conversation's, also where it cannot go out.
    disabled: !typeable,
    placeholder: 'Message Claude Code',
    'aria-label': 'Message Claude Code',
    'data-testid': 'chat-input',
    enterKeyHint: 'send' as const,
    // Nothing is edited without the focus. The same listener again is no second one.
    onFocus: (e: FocusEvent<HTMLTextAreaElement>): void => {
      e.currentTarget.addEventListener('beforeinput', onNativeBeforeInput);
    },
    onChange: (e: ChangeEvent<HTMLTextAreaElement>): void => {
      if (target) setDraftText(target, e.target.value, editFrom.current);
      editFrom.current = 0;
    },
    onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>): void => {
      // The Enter that accepts an IME's word is the word's, not the message's.
      if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
      e.preventDefault();
      send();
    },
  };

  return {
    field,
    error: draft.error,
    writable,
    sendable: writable && !draft.sending && draft.text.trim() !== '',
    send,
    stop,
  };
}
