// ── The chat's composer (desktop) ─────────────────────────────────────────────
//
// On a phone `ComposerBar` stands in for it, where the extra-keys bar was.

import { useEffect, useRef } from 'react';
import type { AgentSessionInfo } from '@palmux/shared';
import { onTabFocusRequest, takeTabFocus } from '../session/tab-focus';
import { Button } from '../ui';
import { conversationKey } from './chat-drafts';
import { ComposerNote } from './ComposerNote';
import { useComposer } from './useComposer';
import './chat.css';

interface ComposerProps {
  tabId: string;
  session: AgentSessionInfo;
  visible: boolean;
}

export const Composer = ({ tabId, session, visible }: ComposerProps) => {
  const { field, error, writable, sendable, send, stop } = useComposer(tabId, session);
  const input = useRef<HTMLTextAreaElement | null>(null);

  // The terminal under the chat stays attached and leaves the keyboard to the composer, so a tab
  // that was just chosen gives it to this field, as it would to the terminal.
  useEffect(() => {
    if (!visible) return;
    const take = (): void => {
      if (takeTabFocus(tabId)) input.current?.focus();
    };
    take();
    return onTabFocusRequest(take);
  }, [tabId, visible]);

  return (
    <div className="chat-composer" data-testid="chat-composer">
      <ComposerNote session={session} error={error} />
      <textarea ref={input} rows={2} {...field} />
      {/* Keyed, so that a press that began on one conversation's button is no click on the next one's. */}
      <div key={conversationKey(session)} className="chat-composer-actions">
        <Button disabled={!writable} onClick={stop} data-testid="chat-stop">
          Stop
        </Button>
        <Button variant="primary" disabled={!sendable} onClick={send} data-testid="chat-send">
          Send
        </Button>
      </div>
    </div>
  );
};
