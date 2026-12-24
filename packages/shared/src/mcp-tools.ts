// The tools `palmux mcp` offers, as data: the MCP server builds its schemas from it and the agent
// skill lists it.

import type { CliCommand } from './cli-commands';

export interface McpField {
  type: 'string' | 'integer' | 'strings';
  description: string;
  optional?: true;
  /** The smallest integer, or the fewest strings. */
  min?: number;
  /** The most strings. */
  max?: number;
  /** The only values a string can have. */
  values?: readonly string[];
}

/** The input of any tool: `input` says which fields a tool takes and which it needs. */
export interface McpInput {
  path?: string;
  line?: number;
  column?: number;
  target?: string;
  paths?: string[];
  state?: string;
  message?: string;
}

export interface McpTool {
  name: string;
  description: string;
  input: { readonly [field in keyof McpInput]?: McpField };
  /**
   * The `palmux` command the tool is, with its operands. `cwd` is the directory to run it in when
   * the input names one; it can be relative to the MCP server's own.
   */
  command: (input: McpInput) => { cmd: CliCommand; args: string[]; cwd?: string };
}

const REPOSITORY: McpField = {
  type: 'string',
  description: 'A directory inside the repository; the current one when absent.',
  optional: true,
};

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'open_file',
    description: "Open a file in the editor of the user's palmux window, at a line and column.",
    input: {
      path: { type: 'string', description: 'The file, absolute or from the current directory.' },
      line: { type: 'integer', description: 'The line to show.', optional: true, min: 1 },
      column: {
        type: 'integer',
        description: 'The column on that line; it needs a line.',
        optional: true,
        min: 1,
      },
    },
    command: ({ path = '', line, column }) => ({
      cmd: 'open',
      args: [[path, ...(line ? [line, ...(column ? [column] : [])] : [])].join(':')],
    }),
  },
  {
    name: 'open_web',
    description: "Show a web page, or a port on the palmux machine, in the user's palmux window.",
    input: {
      target: { type: 'string', description: 'A port such as 5173, or an http(s) url.' },
    },
    command: ({ target = '' }) => ({ cmd: 'web', args: [target] }),
  },
  {
    name: 'download',
    description: "Send files to the user's device through their palmux window.",
    input: {
      paths: {
        type: 'strings',
        description: 'Files, folders or globs; a folder or a glob arrives as one .zip.',
        min: 1,
        max: 50,
      },
    },
    command: ({ paths = [] }) => ({ cmd: 'download', args: paths }),
  },
  {
    name: 'add_git_project',
    description: "Show a git repository in Source Control in the user's palmux window.",
    input: { path: REPOSITORY },
    command: ({ path }) => ({ cmd: 'git', args: [], ...(path ? { cwd: path } : {}) }),
  },
  {
    name: 'review_comments',
    description: 'Read the review comments the user left on a git repository, as markdown.',
    input: { path: REPOSITORY },
    command: ({ path }) => ({ cmd: 'comments', args: [], ...(path ? { cwd: path } : {}) }),
  },
  {
    name: 'status',
    description: 'Say which palmux server and terminal this session runs in.',
    input: {},
    command: () => ({ cmd: 'status', args: [] }),
  },
  {
    name: 'notify',
    description: "Mark the user's terminal: you are working, wait for an answer, or have finished.",
    input: {
      state: {
        type: 'string',
        description: 'The state to show; none takes the mark back.',
        values: ['working', 'waiting', 'done', 'none'],
      },
      message: { type: 'string', description: 'A short text shown with it.', optional: true },
    },
    command: ({ state = '', message }) => ({
      cmd: 'notify',
      args: [state, ...(message ? [message] : [])],
    }),
  },
];
