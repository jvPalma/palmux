import { describe, expect, it } from 'vitest';
import { AGENT_SKILL, CLAUDE_HOOKS, HOOK_EVENTS } from './agent-skill';
import { renderCliUsage } from './cli-usage';
import { MCP_TOOLS } from './mcp-tools';

const block = (language: string): string[] =>
  [...AGENT_SKILL.matchAll(new RegExp(`^\`{3}${language}\\n([^]*?)\\n\`{3}$`, 'gm'))].map(
    (m) => m[1]!,
  );

describe('CLAUDE_HOOKS', () => {
  it('runs palmux agent-hook on each of the six events', () => {
    const entry = { hooks: [{ type: 'command', command: 'palmux agent-hook', timeout: 5 }] };
    expect(HOOK_EVENTS).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PermissionRequest',
      'Notification',
      'Stop',
      'SessionEnd',
    ]);
    expect(CLAUDE_HOOKS).toEqual({
      hooks: Object.fromEntries(HOOK_EVENTS.map((event) => [event, [entry]])),
    });
  });
});

describe('AGENT_SKILL', () => {
  it('is a skill file: a name and a one-line description before the text', () => {
    expect(AGENT_SKILL).toMatch(/^---\nname: palmux\ndescription: [^\n:]+\n---\n\n# palmux\n/);
  });

  it('holds the whole help of the command line', () => {
    expect(block('text')).toEqual([renderCliUsage()]);
  });

  it('names every MCP tool with its input, and how to add the server', () => {
    for (const { name, description } of MCP_TOOLS) {
      expect(AGENT_SKILL).toMatch(new RegExp(`^\\| \`${name}\` \\|.*\\|$`, 'm'));
      expect(AGENT_SKILL).toContain(description);
    }
    expect(AGENT_SKILL).toContain('| `open_file` | `path`, `line?`, `column?` |');
    expect(AGENT_SKILL).toContain('claude mcp add palmux -- palmux mcp');
  });

  it('holds the hook entries as JSON that can be pasted', () => {
    expect(block('json').map((json) => JSON.parse(json) as unknown)).toEqual([CLAUDE_HOOKS]);
  });

  it('names no path of this machine', () => {
    expect(AGENT_SKILL).not.toMatch(/\/(home|root|Users|tmp|run|etc)\//);
  });
});

describe('MCP_TOOLS', () => {
  it('offers the seven actions', () => {
    expect(MCP_TOOLS.map((tool) => tool.name)).toEqual([
      'open_file',
      'open_web',
      'download',
      'add_git_project',
      'review_comments',
      'status',
      'notify',
    ]);
  });

  it.each([
    ['open_file', { path: 'a.ts' }, { cmd: 'open', args: ['a.ts'] }],
    ['open_file', { path: '/r/a.ts', line: 12 }, { cmd: 'open', args: ['/r/a.ts:12'] }],
    ['open_file', { path: 'a.ts', line: 12, column: 3 }, { cmd: 'open', args: ['a.ts:12:3'] }],
    ['open_file', { path: 'a.ts', column: 3 }, { cmd: 'open', args: ['a.ts'] }],
    ['open_web', { target: '5173' }, { cmd: 'web', args: ['5173'] }],
    ['download', { paths: ['a', '-b'] }, { cmd: 'download', args: ['a', '-b'] }],
    ['add_git_project', {}, { cmd: 'git', args: [] }],
    ['add_git_project', { path: 'sub' }, { cmd: 'git', args: [], cwd: 'sub' }],
    ['review_comments', { path: '/r' }, { cmd: 'comments', args: [], cwd: '/r' }],
    ['status', {}, { cmd: 'status', args: [] }],
    ['notify', { state: 'done' }, { cmd: 'notify', args: ['done'] }],
    ['notify', { state: 'done', message: 'ok' }, { cmd: 'notify', args: ['done', 'ok'] }],
  ])('%s %j is the command %j', (name, input, command) => {
    const tool = MCP_TOOLS.find((known) => known.name === name);
    expect(tool?.command(input)).toEqual(command);
  });
});
