// What the `palmux` command can do, as data: `palmux --help` and the agent skill both show it, so
// neither can miss a command.

export interface CliUsage {
  /** The command's first word. `wait` is what `open --wait` asks the server for. */
  name: string;
  /** What is typed after `palmux`. */
  forms: string[];
  /** Lines of at most 74 characters: the help indents them by six. */
  about: string;
  exits: string;
}

const USUAL_EXITS = '0 ok, 1 a failure, 2 wrong usage';

export const CLI_USAGE: readonly CliUsage[] = [
  {
    name: 'download',
    forms: ['download <path>...'],
    about: `The palmux window you run this in downloads each path. A folder or a
quoted glob such as '*.mp4' arrives as one .zip (or as the file, when it
holds just one).`,
    exits: USUAL_EXITS,
  },
  {
    name: 'open',
    forms: ['open <file>[:line[:col]]...'],
    about: `Opens each file in the editor of that window, at line and column when
given.`,
    exits: USUAL_EXITS,
  },
  {
    name: 'wait',
    forms: ['open (-w | --wait) <file>[:line[:col]]...'],
    about: `Opens them and returns once you close them, so
GIT_EDITOR='palmux open --wait' edits commit messages there.`,
    exits: USUAL_EXITS,
  },
  {
    name: 'web',
    forms: ['web <port | url>'],
    about: `Shows a port on this machine (5173) or a url in a web tab.`,
    exits: USUAL_EXITS,
  },
  {
    name: 'git',
    forms: ['git'],
    about: `Opens Source Control for the repository of the current directory.`,
    exits: USUAL_EXITS,
  },
  {
    name: 'comments',
    forms: ['comments'],
    about: `Prints the review comments of the current repository, as markdown for an
agent; nothing when there are none. It needs no palmux terminal.`,
    exits: USUAL_EXITS,
  },
  {
    name: 'status',
    forms: ['status'],
    about: `Prints this version, the server's, and the terminal you are in.`,
    exits: USUAL_EXITS,
  },
  {
    name: 'notify',
    forms: ['notify <working | waiting | done | none> [--message <text>]'],
    about: `Marks the terminal or tmux pane you run this in: waiting for you, or done.
The mark goes away once you look at it; none takes it back.`,
    exits: USUAL_EXITS,
  },
  {
    name: 'agent-hook',
    forms: ['agent-hook'],
    about: `What the Claude Code hooks run, with the event as JSON on stdin. It prints
nothing and takes at most 1.5 s, with or without a palmux server.`,
    exits: 'always 0',
  },
  {
    name: 'hooks',
    forms: ['hooks install', 'hooks print'],
    about: `Adds those hooks to Claude Code's settings.json and keeps the old file
beside it, or prints them for you to add.`,
    exits: USUAL_EXITS,
  },
  {
    name: 'skill',
    forms: ['skill'],
    about: `Prints how an agent uses palmux: these commands, the MCP server and the
hooks.`,
    exits: USUAL_EXITS,
  },
  {
    name: 'mcp',
    forms: ['mcp'],
    about: `Serves these actions to an agent as an MCP server on stdin and stdout.`,
    exits: USUAL_EXITS,
  },
  {
    name: '-v',
    forms: ['-v | --version'],
    about: `Prints this version.`,
    exits: USUAL_EXITS,
  },
  {
    name: '-h',
    forms: ['[<command>] -h | --help'],
    about: `Prints this help.`,
    exits: USUAL_EXITS,
  },
];

function renderEntry({ forms, about, exits }: CliUsage): string {
  const lines = [
    ...about.split('\n'),
    ...(exits === USUAL_EXITS ? [] : [`Exit status: ${exits}.`]),
  ];
  return [...forms.map((form) => `  palmux ${form}`), ...lines.map((line) => `      ${line}`)].join(
    '\n',
  );
}

/** The text of `palmux --help`. */
export function renderCliUsage(): string {
  return `usage: palmux <command> [<argument>...]

${CLI_USAGE.map(renderEntry).join('\n\n')}

Relative paths are read from the current directory, and ~/ is your home.
download, open, web and git run inside a palmux terminal (tmux in one is fine).

Paths that cannot be handled are listed and the others still go. A path that
starts with - goes after --, as in: palmux open -- -notes.md
Exit status, unless a command names its own: ${USUAL_EXITS}.`;
}
