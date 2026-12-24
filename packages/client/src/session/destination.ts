// ── Where something the owner enters goes ─────────────────────────────────────
//
// A paste waits for the clipboard, an upload for its POST, a picker for the owner, and one pane shows
// many terminals in turn, under ids that are given out again. So each of them takes its destination at
// the gesture that starts it, and asks before it takes effect whether that is still there.

/** The terminal a pane is on, as one object for as long as it is that one. */
export interface TerminalRef {
  readonly id: string;
  /** `TabMeta.nonce`. None while the pane is creating the terminal, until its own connection names it,
   *  and with a server that names none. */
  nonce: string | undefined;
}

export interface Destination {
  readonly terminal: TerminalRef;
  /** Adds to the message being written in the chat over the terminal, and stays on the conversation it
   *  was asked for. Null for the terminal's own input. */
  readonly message: ((text: string) => boolean) | null;
}

/** Two without a name are the same only when they are one object: the id alone says nothing. */
export const sameTerminal = (one: TerminalRef, other: TerminalRef): boolean =>
  one === other || (one.nonce !== undefined && one.nonce === other.nonce && one.id === other.id);

/** Whether `one` is still what `other` was, the terminal or the chat over it included. */
export const sameDestination = (one: Destination, other: Destination): boolean =>
  sameTerminal(one.terminal, other.terminal) && (one.message === null) === (other.message === null);
