// ── Terminals the server has not made yet ─────────────────────────────────────
//
// The server makes a new terminal on the connection that asks for it, and says there first which one it
// is (`opened`). In that round trip the tab can be left, shown again and closed. So a connection that
// creates one is kept here and not by the pane: a second one would be refused by the terminal the first
// one makes, and what was typed for that terminal waits on the first.

import type { WsClient } from '../lib/ws';
import type { TerminalRef } from '../session/destination';

interface Creation {
  /** What is started for the terminal meanwhile, an upload say, finds it by this object. */
  readonly terminal: TerminalRef;
  readonly ws: WsClient;
}

/** By the id of the tab. */
const creations = new Map<string, Creation>();

/** The connection that is to create the tab's terminal, until it has said which one it made. */
export const creationOf = (id: string): Creation | undefined => creations.get(id);

export function startCreation(creation: Creation): void {
  creations.set(creation.terminal.id, creation);
}

/** The terminal is made, and its connection the pane's like any other. */
export function endCreation(id: string): void {
  creations.delete(id);
}

/** The terminal is not to be made under this id any more, and what was typed for it goes with it. */
export function cancelCreation(id: string): void {
  creations.get(id)?.ws.destroy();
  creations.delete(id);
}

/** What the pane is told of a creation it has left. */
interface LeftCreation {
  /** Undefined from a server that names no terminals. */
  onNamed: (nonce: string | undefined) => void;
  /** Another tab has the id. */
  onTaken: () => void;
}

/** No pane shows the tab: hear the connection until it has said which terminal it made, or that it made
 *  none, and close it. A pane that shows the tab before that takes the connection back as it is. */
export function leaveCreation(id: string, { onNamed, onTaken }: LeftCreation): void {
  const creation = creations.get(id);
  if (!creation) return;
  const { terminal, ws } = creation;
  const named = (nonce: string | undefined): void => {
    terminal.nonce = nonce;
    ws.nameTerminal(nonce);
    cancelCreation(id);
    onNamed(nonce);
  };
  ws.onOpen(() => {});
  ws.onClose(() => {});
  ws.onBinary(() => {});
  ws.onMessage((msg) => {
    if (msg.type === 'opened') named(msg.nonce);
    else if (msg.type === 'ready') named(undefined);
    else if (msg.type === 'idTaken') {
      cancelCreation(id);
      onTaken();
    }
  });
}

/** Test seam: the module holds window-wide state by design. */
export function resetCreations(): void {
  creations.clear();
}
