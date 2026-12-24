import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { chatRecordsFromLine, type ChatRecord } from './chat-records';

const fixture = readFileSync(
  new URL('./__fixtures__/claude-transcript.jsonl', import.meta.url),
  'utf8',
)
  .split('\n')
  .filter((line) => line !== '');

const of = (record: unknown): ChatRecord[] => chatRecordsFromLine(JSON.stringify(record));

const user = (content: unknown, extra: object = {}) =>
  of({ type: 'user', uuid: 'u1', message: { role: 'user', content }, ...extra });

const assistant = (content: unknown, extra: object = {}) =>
  of({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content }, ...extra });

const summaryOf = (input: unknown): string | undefined => {
  const [record] = assistant([{ type: 'tool_use', id: 't1', name: 'Sample', input }]);
  return record?.kind === 'tool' ? record.summary : undefined;
};

describe('chatRecordsFromLine', () => {
  it('reads a user string', () => {
    expect(user('hello')).toEqual([{ kind: 'user', uuid: 'u1:0', text: 'hello' }]);
  });

  it('reads each user text block and nothing from an image block', () => {
    expect(
      user([
        { type: 'text', text: 'one' },
        { type: 'image', source: { type: 'base64', data: 'eA==' } },
        { type: 'text', text: 'two' },
      ]),
    ).toEqual([
      { kind: 'user', uuid: 'u1:0', text: 'one' },
      { kind: 'user', uuid: 'u1:2', text: 'two' },
    ]);
  });

  it('reads an assistant text block', () => {
    expect(assistant([{ type: 'text', text: 'reply' }])).toEqual([
      { kind: 'assistant', uuid: 'a1:0', text: 'reply' },
    ]);
  });

  it('gives each row of one line a key of its own', () => {
    const rows = assistant([
      { type: 'text', text: 'first' },
      { type: 'tool_use', id: 't1', name: 'Read', input: {} },
      { type: 'text', text: 'last' },
    ]);
    expect(rows.map((r) => ('uuid' in r ? r.uuid : r.kind))).toEqual(['a1:0', 'a1:1', 'a1:2']);
  });

  it('joins a tool call and its result by id', () => {
    const input = { file_path: 'src/a.ts' };
    const [call] = assistant([{ type: 'tool_use', id: 't1', name: 'Read', input }]);
    const [result] = user([{ type: 'tool_result', tool_use_id: 't1', content: 'body' }]);
    expect(call).toEqual({
      kind: 'tool',
      uuid: 'a1:0',
      toolUseId: 't1',
      name: 'Read',
      summary: 'src/a.ts',
      input,
    });
    expect(result).toEqual({ kind: 'toolResult', toolUseId: 't1', text: 'body', isError: false });
  });

  it('joins the text blocks of a result and keeps its error flag', () => {
    expect(
      user([
        {
          type: 'tool_result',
          tool_use_id: 't1',
          is_error: true,
          content: [
            { type: 'text', text: 'first' },
            { type: 'image', source: {} },
            { type: 'text', text: 'second' },
          ],
        },
      ]),
    ).toEqual([{ kind: 'toolResult', toolUseId: 't1', text: 'first\nsecond', isError: true }]);
  });

  it('gives a result with no content an empty text', () => {
    expect(user([{ type: 'tool_result', tool_use_id: 't1' }])).toEqual([
      { kind: 'toolResult', toolUseId: 't1', text: '', isError: false },
    ]);
  });

  it.each([
    ['the file path first', { command: 'ls', file_path: '/a', url: 'u' }, '/a'],
    ['then the command', { url: 'u', pattern: 'p', command: 'ls' }, 'ls'],
    ['then the pattern', { path: '/a', url: 'u', pattern: 'p' }, 'p'],
    ['then the url', { prompt: 'q', url: 'https://example.com' }, 'https://example.com'],
    ['then the first string field', { limit: 3, description: 'd', prompt: 'q' }, 'd'],
    ['nothing without a string field', { todos: [] }, ''],
  ])('summarises a tool call by %s', (_label, input, summary) => {
    expect(summaryOf(input)).toBe(summary);
  });

  it('cuts a summary to 120 characters', () => {
    expect(summaryOf({ command: 'x'.repeat(200) })).toBe('x'.repeat(120));
  });

  it('gives a tool call with no input object an empty input', () => {
    expect(assistant([{ type: 'tool_use', id: 't1', name: 'Sample' }])).toEqual([
      { kind: 'tool', uuid: 'a1:0', toolUseId: 't1', name: 'Sample', summary: '', input: {} },
    ]);
  });

  it('skips thinking and sidechain records', () => {
    expect(assistant([{ type: 'thinking', thinking: 'hm' }])).toEqual([]);
    expect(assistant([{ type: 'text', text: 'aside' }], { isSidechain: true })).toEqual([]);
    expect(user('aside', { isSidechain: true })).toEqual([]);
  });

  it.each(['isMeta', 'isCompactSummary'])('skips a record with %s', (flag) => {
    expect(user('from the harness', { [flag]: true })).toEqual([]);
    expect(user([{ type: 'text', text: 'from the harness' }], { [flag]: true })).toEqual([]);
    expect(user('mine', { [flag]: false })).toHaveLength(1);
  });

  it.each([
    '<command-name>/model</command-name>\n  <command-message>model</command-message>\n<command-args></command-args>',
    '<local-command-stdout>Set the model</local-command-stdout>',
    '<local-command-caveat>Do not answer</local-command-caveat>\n',
    '\n<system-reminder>\nA list of files > 3\n</system-reminder>\n',
    '<task-notification>\n<task-id>7</task-id>\n</task-notification>',
    '<bash-input>ls</bash-input>',
    '<bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>',
  ])('skips a user text that is only a harness wrapper: %s', (text) => {
    expect(user(text)).toEqual([]);
    expect(user([{ type: 'text', text }])).toEqual([]);
  });

  it.each([
    ['text around a wrapper', 'see <system-reminder>x</system-reminder>'],
    ['text after a wrapper', '<system-reminder>x</system-reminder> and go on'],
    ['a wrapper that is not closed', '<system-reminder>x'],
    ['markup of the owner', '<div>hello</div>'],
    ['an empty text', ''],
  ])('keeps %s', (_label, text) => {
    expect(user(text)).toEqual([{ kind: 'user', uuid: 'u1:0', text }]);
  });

  it('reads a long run of wrappers before other text in linear time', () => {
    const text = `${'<system-reminder>x</system-reminder>'.repeat(20_000)}!`;
    expect(user(text)).toHaveLength(1);
  });

  describe('a message queued while Claude works', () => {
    const queued = (attachment: object, extra: object = {}) =>
      of({
        type: 'attachment',
        uuid: 'q1',
        attachment: { type: 'queued_command', commandMode: 'prompt', ...attachment },
        ...extra,
      });

    it('is a user row', () => {
      expect(queued({ prompt: 'stop at three' })).toEqual([
        { kind: 'user', uuid: 'q1:0', text: 'stop at three' },
      ]);
      expect(
        queued({
          prompt: [
            { type: 'image', source: {} },
            { type: 'text', text: 'like this' },
          ],
        }),
      ).toEqual([{ kind: 'user', uuid: 'q1:1', text: 'like this' }]);
    });

    it.each([
      ['another mode', { prompt: 'x', commandMode: 'task-notification' }],
      ['a note the harness queued', { prompt: 'x', isMeta: true }],
      ['only a wrapper', { prompt: '<task-notification>x</task-notification>' }],
      ['another attachment', { prompt: 'x', type: 'output_style' }],
      ['no prompt', {}],
    ])('is skipped with %s', (_label, attachment) => {
      expect(queued(attachment)).toEqual([]);
    });

    it('is skipped in a sidechain', () => {
      expect(queued({ prompt: 'x' }, { isSidechain: true })).toEqual([]);
    });
  });

  it('skips an unknown record type, even one that carries a message', () => {
    const message = { role: 'assistant', content: [{ type: 'text', text: 'copy' }] };
    expect(of({ type: 'api-request-blob', uuid: 'x', message })).toEqual([]);
    expect(of({ type: 'system', uuid: 'x', content: 'notice' })).toEqual([]);
  });

  it.each([
    ['a half-written line', '{"type":"user","uuid":"u1"'],
    ['a JSON scalar', '7'],
    ['null', 'null'],
    ['no message', '{"type":"user","uuid":"u1"}'],
    ['no uuid', '{"type":"user","message":{"content":"hello"}}'],
  ])('reads nothing from %s', (_label, line) => {
    expect(chatRecordsFromLine(line)).toEqual([]);
  });

  it('skips a tool block that names no call', () => {
    expect(assistant([{ type: 'tool_use', name: 'Read', input: {} }])).toEqual([]);
    expect(user([{ type: 'tool_result', content: 'body' }])).toEqual([]);
  });

  it('maps a whole transcript in order', () => {
    const records = fixture.flatMap(chatRecordsFromLine);
    const rows = records.map((r) => {
      if (r.kind === 'tool') return `tool ${r.name} ${r.summary}`;
      if (r.kind === 'toolResult') return `result ${r.toolUseId}${r.isError ? ' error' : ''}`;
      return r.kind === 'skipped' ? 'skipped' : `${r.kind} ${r.text}`;
    });
    expect(fixture).toHaveLength(47);
    expect(rows).toEqual([
      'user List the sample files',
      'assistant I will look at the files.',
      'tool Bash ls sample',
      'result toolu_sample01',
      'tool Read /home/dev/sample-project/alpha.ts',
      'result toolu_sample02',
      'tool Grep beta',
      'result toolu_sample03 error',
      'tool WebFetch https://example.com/docs',
      'result toolu_sample04',
      'tool Task Check the sample tests',
      'result toolu_sample05',
      'tool TodoWrite ',
      'result toolu_sample06',
      'assistant Both files are present.',
      'user Thanks, now change beta',
      'tool Edit /home/dev/sample-project/beta.ts',
      'result toolu_sample07',
      'assistant Done: beta now exports 2.',
      'user Also check gamma',
      'assistant Checking gamma too.',
      'tool Read /home/dev/sample-project/gamma.ts',
      'result toolu_sample08',
    ]);
  });
});
