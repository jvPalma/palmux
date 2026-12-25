// ── Terminals this window has asked for ───────────────────────────────────────
//
// The window names a new terminal itself (`TabMeta.nonce`) and asks for it by that name. So asking again
// after a lost connection never makes a second one, and the answer can say that it has another id than
// the one asked for, which another window can have taken meanwhile. The connection is made with the tab
// and not by a pane, because the tab can be left, shown again and closed before the answer, or be on no
// screen at all. A pane that shows it until then takes the connection over.

import { WsClient } from '../lib/ws';
import { wsUrlFor } from '../session/session-url';

interface Request {
  /** The id it is to have where that is free. */
  id: string;
  /** The tmux session to open in it: a name, or null for a new one. */
  tmux?: string | null | undefined;
  /** The detached window it is for. */
  window?: string | undefined;
}

type OnOpened = (id: string, nonce: string) => void;

interface Creation {
  readonly request: Request;
  readonly ws: WsClient;
  /** Hears the connection while no pane has it. */
  readonly hear: () => void;
}

/** By the terminal's nonce, until the server has answered. */
const creations = new Map<string, Creation>();
/** The answered ones that no pane has shown yet. */
const unshown = new Map<string, OnOpened>();
/** What a server that names no terminals took without a word: it can be on another tab. */
const unconfirmed = new Map<string, Request>();

const newNonce = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

/** Keeps the connection, and what is typed on it, until the server has said which terminal it is on. */
function holdCreation(nonce: string, request: Request, ws: WsClient, onOpened: OnOpened): Creation {
  const end = (): void => {
    creations.delete(nonce);
    ws.destroy();
  };
  const hear = (): void => {
    ws.onOpen(() => {});
    ws.onClose(() => {});
    ws.onBinary(() => {});
    ws.onMessage((msg) => {
      if (msg.type === 'opened') {
        ws.nameTerminal(msg.id, msg.nonce);
        end();
        unshown.set(nonce, onOpened);
        onOpened(msg.id, msg.nonce);
      } else if (msg.type === 'ready') {
        // A server from before 2.0, which says no more than this.
        ws.nameTerminal(request.id, undefined);
        unconfirmed.set(nonce, request);
        end();
      } else if (msg.type === 'exit') end();
    });
  };
  const creation = { request, ws, hear };
  creations.set(nonce, creation);
  ws.holdInput();
  return creation;
}

/** Asks for a new terminal and returns its nonce. `onOpened` says which id it has, where no pane has
 *  taken the connection over by then. */
export function startCreation(request: Request, onOpened: OnOpened): string {
  const { id, tmux, window } = request;
  const nonce = newNonce();
  const ws = new WsClient(`${wsUrlFor(id, 'terminal', nonce, tmux, window)}&new=${nonce}`);
  holdCreation(nonce, request, ws, onOpened).hear();
  ws.connect();
  return nonce;
}

/** The connection that asks for the terminal, until it is answered. */
export const creationOf = (nonce: string | undefined): WsClient | undefined =>
  creations.get(nonce ?? '')?.ws;

/** It is answered, and the connection the pane's like any other. */
export function endCreation(nonce: string, isNamed: boolean): void {
  const request = creations.get(nonce)?.request;
  if (request && !isNamed) unconfirmed.set(nonce, request);
  creations.delete(nonce);
}

/**
 * Takes the request back from a server that names no terminals: another window has the id it asks for
 * now, and there the connection would be on that window's tab. Returns what it asked for.
 */
export function cancelCreation(nonce: string): Request | undefined {
  const creation = creations.get(nonce);
  creations.delete(nonce);
  creation?.ws.destroy();
  const request = creation?.request ?? unconfirmed.get(nonce);
  unconfirmed.delete(nonce);
  return request;
}

/** The connection of the first pane to show the terminal since it was made takes the place of the one that
 *  asked: what is typed until it has its answer waits for it, also when the pane leaves before. */
export function continueCreation(nonce: string, id: string, ws: WsClient): void {
  const onOpened = unshown.get(nonce);
  if (!onOpened) return;
  unshown.delete(nonce);
  holdCreation(nonce, { id }, ws, onOpened);
}

/** No pane shows the tab any more: the connection is heard here again until it is answered. */
export function leaveCreation(nonce: string): void {
  creations.get(nonce)?.hear();
}

/** Forgets what is kept for terminals that no list has any more. */
export function pruneCreations(has: (nonce: string) => boolean): void {
  for (const nonce of unshown.keys()) if (!has(nonce)) unshown.delete(nonce);
}

/** A list has the terminal: nothing is left to ask for. */
export function confirmCreation(nonce: string): void {
  unconfirmed.delete(nonce);
}

/** Test seam: the module holds window-wide state by design. */
export function resetCreations(): void {
  creations.clear();
  unshown.clear();
  unconfirmed.clear();
}
