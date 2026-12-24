import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { CLI_COMMANDS, MCP_TOOLS } from '@palmux/shared';
import type { CliDeps } from './palmux-cli';
import { createMcpServer } from './palmux-mcp';

const ADDRESS = 'http://127.0.0.1:44040';
const TAB = { tab: '3', gen: '0a1b2c3d' };

type Reply = { status: number; text: string } | Error;

/** What a server that knows every command answers. */
const says = (body: object, status = 200): Reply => ({
  status,
  text: JSON.stringify({ commands: CLI_COMMANDS, ...body }),
});

/** An agent connected to the MCP server of a terminal, run in `/r`; `reply` is palmux's. */
const agent = async (reply: Reply, over: Partial<CliDeps> = {}) => {
  const posted: object[] = [];
  const server = createMcpServer(
    {
      env: {},
      cwd: '/r',
      caller: () => TAB,
      place: async () => TAB,
      post: async (body) => {
        posted.push(body);
        if (reply instanceof Error) throw reply;
        return reply;
      },
      address: ADDRESS,
      ...over,
    },
    '2.0.0',
  );
  const client = new Client({ name: 'test', version: '1' });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { content, isError } = (await client.callTool({
      name,
      arguments: args,
    })) as CallToolResult;
    const text = content.map((part) => (part.type === 'text' ? part.text : part.type)).join('');
    return { text, isError: isError ?? false };
  };
  return { client, call, posted };
};

describe('palmux mcp', () => {
  it('offers the seven tools, with the input each takes', async () => {
    const { client } = await agent(says({}));
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual([
      'open_file',
      'open_web',
      'download',
      'add_git_project',
      'review_comments',
      'status',
      'notify',
    ]);
    for (const [i, { description, input }] of MCP_TOOLS.entries()) {
      const { inputSchema } = tools[i]!;
      const fields = Object.entries(input);
      expect(tools[i]!.description).toBe(description);
      expect(Object.keys(inputSchema.properties ?? {})).toEqual(fields.map(([name]) => name));
      expect(inputSchema.required ?? []).toEqual(
        fields.filter(([, field]) => !field.optional).map(([name]) => name),
      );
    }
    expect(tools[0]!.inputSchema.properties).toMatchObject({
      path: { type: 'string', description: expect.stringContaining('current directory') },
      line: { type: 'integer', minimum: 1 },
      column: { type: 'integer', minimum: 1 },
    });
    expect(tools[2]!.inputSchema.properties).toMatchObject({
      paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 },
    });
    expect(tools[6]!.inputSchema.properties).toMatchObject({
      state: { type: 'string', enum: ['working', 'waiting', 'done', 'none'] },
    });
  });

  it.each<[string, Record<string, unknown>, object, object, string]>([
    [
      'open_file',
      { path: '/r/a.ts', line: 12 },
      { cmd: 'open', ...TAB, paths: ['/r/a.ts:12'] },
      { opened: ['/r/a.ts'], failed: [] },
      'opened /r/a.ts',
    ],
    [
      'open_file',
      { path: 'a.ts', line: 12, column: 3 },
      { cmd: 'open', ...TAB, paths: ['/r/a.ts:12:3'] },
      { opened: ['/r/a.ts'], failed: [] },
      'opened /r/a.ts',
    ],
    [
      'open_web',
      { target: '5173' },
      { cmd: 'web', ...TAB, url: '5173' },
      { url: 'http://localhost:5173/' },
      'opened http://localhost:5173/',
    ],
    [
      'download',
      { paths: ['out/*.mp4', '~/b', '-c'] },
      { cmd: 'download', ...TAB, paths: ['/r/out/*.mp4', '~/b', '/r/-c'] },
      { sent: ['/r/out/*.mp4', '~/b', '/r/-c'], failed: [] },
      'downloading /r/out/*.mp4\ndownloading ~/b\ndownloading /r/-c',
    ],
    [
      'add_git_project',
      {},
      { cmd: 'git', ...TAB, cwd: '/r' },
      { repo: '/r', note: 'HEAD is detached' },
      'Source Control: /r\npalmux: HEAD is detached',
    ],
    [
      'add_git_project',
      { path: '../other' },
      { cmd: 'git', ...TAB, cwd: '/other' },
      { repo: '/other' },
      'Source Control: /other',
    ],
    [
      'review_comments',
      { path: 'packages' },
      { cmd: 'comments', cwd: '/r/packages' },
      { markdown: '# Review comments\n' },
      '# Review comments\n',
    ],
    ['review_comments', {}, { cmd: 'comments', cwd: '/r' }, { markdown: '' }, '(no output)'],
    [
      'status',
      {},
      { cmd: 'status', ...TAB },
      { version: '1.4.0+abc1234', terminal: { id: '3', window: null, attached: true } },
      [
        `server  1.4.0+abc1234 at ${ADDRESS}`,
        'tab     3: terminal 3, shown in the main window',
        'palmux: the server runs another build than this checkout; restart it to update it',
      ].join('\n'),
    ],
    [
      'notify',
      { state: 'waiting', message: 'Which database?' },
      { cmd: 'notify', place: TAB, state: 'waiting', message: 'Which database?' },
      {},
      '(no output)',
    ],
  ])('%s %j asks palmux and says what it did', async (name, input, body, reply, text) => {
    const { call, posted } = await agent(says(reply));
    expect(await call(name, input)).toEqual({ text, isError: false });
    expect(posted).toEqual([body]);
  });

  it('is an error when palmux refused one path of several, and names it', async () => {
    const reply = says({ sent: ['/a'], failed: [{ path: '/r/b.mp4', error: 'not found' }] });
    const { call } = await agent(reply);
    expect(await call('download', { paths: ['/a', 'b.mp4'] })).toEqual({
      text: 'downloading /a\npalmux: /r/b.mp4: not found',
      isError: true,
    });
  });

  it('is an error when palmux refuses, when it is down, and when the agent is nowhere', async () => {
    const refused = await agent(says({ error: 'tab 3 is not a live terminal' }, 409));
    expect(await refused.call('open_web', { target: '80' })).toEqual({
      text: 'palmux: tab 3 is not a live terminal',
      isError: true,
    });

    const down = await agent(new Error('fetch failed'));
    expect(await down.call('open_file', { path: '/a' })).toEqual({
      text: `palmux: cannot reach the palmux server (${ADDRESS}: fetch failed)`,
      isError: true,
    });

    const nowhere = await agent(says({}), { caller: () => null, place: async () => null });
    const { text, isError } = await nowhere.call('open_file', { path: '/a' });
    expect(text).toMatch(/run palmux open inside a palmux terminal/);
    expect(isError).toBe(true);
    expect((await nowhere.call('notify', { state: 'done' })).isError).toBe(true);
    expect(nowhere.posted).toEqual([]);
  });

  it.each([
    ['open_file', {}],
    ['open_file', { path: '/a', line: 0 }],
    ['download', { paths: [] }],
    ['notify', { state: 'bell' }],
  ])('refuses %s %j without asking palmux', async (name, input) => {
    const { call, posted } = await agent(says({}));
    expect((await call(name, input)).isError).toBe(true);
    expect(posted).toEqual([]);
  });

  it('is a command that speaks only the protocol on stdout and ends with its input', async () => {
    const main = fileURLToPath(new URL('./palmux-cli-main.ts', import.meta.url));
    const tsx = createRequire(import.meta.url).resolve('tsx/cli');
    const child = spawn(process.execPath, [tsx, main, 'mcp'], {
      env: { ...process.env, PALMUX_HOST: '127.0.0.1', PALMUX_PORT: '45998', PALMUX_NO_AUTH: '1' },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    const messages = [
      {
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/call', params: { name: 'review_comments', arguments: {} } },
    ];
    child.stdin.end(
      messages.map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''),
    );
    const [code] = await once(child, 'close');
    const answers = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { id: number; result: unknown });
    expect(answers.map(({ id }) => id)).toEqual([1, 2]);
    expect(answers[0]!.result).toMatchObject({ serverInfo: { name: 'palmux' } });
    expect(answers[1]!.result).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('http://127.0.0.1:45998') }],
    });
    expect(code).toBe(0);
  });
});
