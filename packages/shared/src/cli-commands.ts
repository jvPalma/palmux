// The commands `POST /cli` answers. The server sends this list with every reply, and the `palmux`
// command reads a name missing from it as a server older than the command. So a command that never
// asks the server (`hooks`, `skill`, `mcp`) does not belong here.

export const CLI_COMMANDS = [
  'download',
  'open',
  'git',
  'comments',
  'web',
  'status',
  'wait',
  'notify',
  'agent-hook',
] as const;
export type CliCommand = (typeof CLI_COMMANDS)[number];

/** What `palmux notify` can say; `none` takes the mark back. */
export const NOTIFY_STATES = ['working', 'waiting', 'done', 'none'] as const;
export type NotifyState = (typeof NOTIFY_STATES)[number];

export const isNotifyState = (state: unknown): state is NotifyState =>
  NOTIFY_STATES.some((known) => known === state);
