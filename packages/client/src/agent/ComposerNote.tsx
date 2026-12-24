// ── Why the composer cannot send, or did not ─────────────────────────────────

import type { AgentSessionInfo } from '@palmux/shared';

interface ComposerNoteProps {
  session: AgentSessionInfo | undefined;
  /** The server's reason for refusing the last send or key. */
  error: string | null;
}

export const ComposerNote = ({ session, error }: ComposerNoteProps) => {
  if (error !== null) {
    return (
      <p className="chat-note chat-note-error" role="alert" data-testid="chat-note">
        Not sent: {error}
      </p>
    );
  }
  if (session?.canSend !== false) return null;
  return (
    <p className="chat-note" data-testid="chat-note">
      Install the hooks to send from here (<code>palmux hooks install</code>)
    </p>
  );
};
