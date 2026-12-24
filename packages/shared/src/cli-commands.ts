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
