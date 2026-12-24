// ── A Claude Code session as a chat ───────────────────────────────────────────
//
// Over the terminal it runs in, which stays mounted and attached under it. What it shows is Claude's
// own transcript, and what it sends is typed into the pane Claude runs in, so nothing here is a
// second Claude. It asks for the terminal's sessions once a second, which is where a question that
// waits for the owner shows up, and for what was added to the transcript of the one it is on.
//
// The host gives it a box to fill and the terminal's tab id. On a phone the composer is not in here:
// App draws `ComposerBar` in the slot of the extra-keys bar.

import { useEffect, useRef, useState } from 'react';
import { AGENT_KEYS, type AgentKey, type AgentSessionInfo } from '@palmux/shared';
import { pressMove } from '../panes/press';
import { useMobileLayer } from '../review/review-density';
import { Button, IconButton, Select } from '../ui';
import { Icon } from '../ui/icons';
import { ANOTHER_TERMINAL, fetchAgentSessions } from './agent-api';
import { conversationKey, sendKey } from './chat-drafts';
import { Composer } from './Composer';
import { MessageList } from './MessageList';
import {
  followSessions,
  leaveChat,
  leaveSessions,
  pickSession,
  useListed,
  useShownSession,
} from './shown-session';
import { NO_TRANSCRIPT, useAgentTranscript, type TranscriptView } from './useAgentTranscript';
import { usePoll } from './usePoll';
import './chat.css';

export interface ChatViewProps {
  /** The terminal's tab. */
  tabId: string;
  /** Which terminal that is (`TabMeta.nonce`). None while this window's own is still to come: until the
   *  server names it, what runs under the id can be another window's. */
  nonce: string | undefined;
  /** Hidden, it asks the server for nothing. */
  visible: boolean;
  /** Show this tab as a terminal again. */
  onOpenTerminal: () => void;
}

/** Every terminal's chat is its own: what is known of one says nothing about another. */
export const ChatView = (props: ChatViewProps) => <TabChat key={props.tabId} {...props} />;

const TabChat = ({ tabId, nonce, visible, onOpenTerminal }: ChatViewProps) => {
  const listed = useListed(tabId);
  const [listError, setListError] = useState<string | null>(null);
  const shown = useShownSession(tabId);
  useEffect(() => () => leaveChat(tabId), [tabId]);
  const mobile = useMobileLayer();

  // A key hides the question at once, and the list decides again only when it was asked for after
  // the key was taken: one that was already on its way still says waiting.
  const [answered, setAnswered] = useState<string | null>(null);
  const keyTaken = useRef(false);

  const refresh = usePoll(
    visible && nonce !== undefined,
    async (signal) => {
      if (nonce === undefined) return false;
      const afterKey = keyTaken.current;
      const result = await fetchAgentSessions(tabId, nonce, signal);
      if (signal.aborted) return false;
      const isAnother = !result.ok && result.message === ANOTHER_TERMINAL;
      setListError(result.ok || isAnother ? null : result.message);
      if (isAnother) leaveSessions(tabId, !listed);
      if (!result.ok) return false;
      if (afterKey) {
        keyTaken.current = false;
        setAnswered(null);
      }
      followSessions(tabId, result.value, !listed, nonce);
      return false;
    },
    `${tabId}:${nonce}`,
  );

  const session = shown?.session;
  const target = session
    ? { tab: tabId, reg: session.reg, id: session.id, nonce: shown.nonce }
    : null;
  const gone = shown?.gone === true;
  const transcript = useAgentTranscript(target, visible && !gone);

  const answer = async (key: AgentKey): Promise<void> => {
    if (target?.nonce === undefined) return;
    keyTaken.current = false;
    setAnswered(conversationKey(target));
    if (await sendKey(target, key)) keyTaken.current = true;
    else setAnswered(null);
    refresh();
  };

  if (!shown || !session) {
    return (
      <section className="chat" aria-label="Claude Code chat" data-testid="chat-view">
        {/* A terminal that is still to come is named in a moment. A server from before they had names
            never does it, so there is always the way back to the terminal under this. */}
        {nonce === undefined ? (
          <div className="chat-message" data-testid="chat-unnamed">
            <p>The server has not said which terminal this is, so its chat cannot be shown</p>
            <Button onClick={onOpenTerminal}>Open terminal</Button>
          </div>
        ) : listed ? (
          <div className="chat-message" data-testid="chat-none">
            <p>No Claude Code session in this terminal</p>
            <Button onClick={onOpenTerminal}>Open terminal</Button>
          </div>
        ) : (
          listError !== null && <Failure reason={listError} />
        )}
      </section>
    );
  }

  return (
    <section className="chat" aria-label="Claude Code chat" data-testid="chat-view">
      <header className="pane-header" data-testid="chat-head">
        <SessionPicker
          shown={session}
          sessions={[...shown.kept, ...shown.sessions]}
          onPick={(picked) => pickSession(tabId, picked)}
        />
        <IconButton
          label="Open terminal"
          size="sm"
          onClick={onOpenTerminal}
          data-testid="chat-open-terminal"
        >
          <Icon name="terminal" size={16} />
        </IconButton>
      </header>
      <Transcript view={transcript} />
      {gone && (
        <p className="chat-note chat-aside" role="status" data-testid="chat-gone">
          This session is no longer in this terminal
        </p>
      )}
      {!gone &&
        session.state === 'waiting' &&
        answered !== conversationKey(session) && (
          // Keyed, so that a press that began on one conversation's keys cannot end as a click on the
          // next one's.
          <div key={conversationKey(session)} className="chat-waiting" data-testid="chat-waiting">
            <p className="chat-waiting-message" role="status">
              {session.message ?? 'Claude is waiting for an answer'}
            </p>
            {/* pressMove: a plain click moves the focus to the button, and on a phone that takes the
                soft keyboard from the composer's field. */}
            {AGENT_KEYS.map((key) => (
              <Button
                key={key}
                {...pressMove(() => void answer(key))}
                data-testid={`chat-key-${key}`}
              >
                {key === 'Escape' ? 'Esc' : key}
              </Button>
            ))}
            <Button {...pressMove(onOpenTerminal)} data-testid="chat-waiting-terminal">
              Open terminal
            </Button>
          </div>
        )}
      {!mobile && <Composer tabId={tabId} session={session} visible={visible} />}
    </section>
  );
};

const Failure = ({ reason }: { reason: string }) => (
  <div className="chat-message">
    <p role="alert">Could not read the chat: {reason}</p>
  </div>
);

const Transcript = ({ view }: { view: TranscriptView }) => {
  if (view.rows.length > 0) {
    return (
      <>
        <MessageList key={view.load} rows={view.rows} />
        {/* Any other failure is one question that went wrong, and the next is a second away. */}
        {view.error === NO_TRANSCRIPT && (
          <p className="chat-note chat-aside" role="status" data-testid="chat-lost">
            This transcript can no longer be read: these are the messages up to then
          </p>
        )}
      </>
    );
  }
  if (view.error !== null) return <Failure reason={view.error} />;
  return (
    <div className="chat-message" data-testid="chat-empty">
      {view.loaded && <p>Nothing in this conversation yet</p>}
    </div>
  );
};

interface SessionPickerProps {
  shown: AgentSessionInfo;
  sessions: readonly AgentSessionInfo[];
  onPick: (session: AgentSessionInfo) => void;
}

const SessionPicker = ({ shown, sessions, onPick }: SessionPickerProps) => {
  if (sessions.length < 2) {
    return (
      <span className="chat-session-title" title={shown.title}>
        {shown.title}
      </span>
    );
  }
  return (
    <div className="chat-session-picker">
      <Select
        aria-label="Claude Code session"
        value={conversationKey(shown)}
        options={sessions.map((session) => ({
          value: conversationKey(session),
          label: session.pane === null ? session.title : `${session.pane} ${session.title}`,
        }))}
        onChange={(key) => {
          const picked = sessions.find((session) => conversationKey(session) === key);
          if (picked) onPick(picked);
        }}
        data-testid="chat-session"
      />
    </div>
  );
};
