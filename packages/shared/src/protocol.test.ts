import { describe, expect, it } from 'vitest';
import { MAX_THEME_CONTENT_BYTES, parseClientMessage, parseServerMessage } from './protocol';

describe('parseServerMessage cli frames', () => {
  it('keeps the valid goto entries of a cliOpen and drops a malformed one', () => {
    const msg = parseServerMessage(
      JSON.stringify({
        type: 'cliOpen',
        requestId: 'r',
        paths: ['/a.ts'],
        goto: [
          { path: '/a.ts', line: 4, column: 2 },
          { path: '/a.ts', line: 9, column: 0 },
          { path: '/a.ts', line: 0 },
          { path: '', line: 3 },
          'x',
        ],
      }),
    );
    expect(msg).toEqual({
      type: 'cliOpen',
      requestId: 'r',
      paths: ['/a.ts'],
      goto: [
        { path: '/a.ts', line: 4, column: 2 },
        { path: '/a.ts', line: 9 },
      ],
    });
  });

  it('reads a cliOpen without goto as before, and a cliWeb', () => {
    expect(
      parseServerMessage(JSON.stringify({ type: 'cliOpen', requestId: 'r', paths: ['/a'] })),
    ).toEqual({
      type: 'cliOpen',
      requestId: 'r',
      paths: ['/a'],
    });
    expect(
      parseServerMessage(JSON.stringify({ type: 'cliWeb', requestId: 'r', url: 'http://x/' })),
    ).toEqual({
      type: 'cliWeb',
      requestId: 'r',
      url: 'http://x/',
    });
    expect(parseServerMessage(JSON.stringify({ type: 'cliWeb', requestId: 'r' }))).toBeNull();
  });
});

const spawnFailed = (error: unknown) =>
  parseServerMessage(JSON.stringify({ type: 'spawnFailed', error }));

describe('parseServerMessage spawnFailed', () => {
  it('reads the error text', () => {
    expect(spawnFailed('spawn /no/such/shell ENOENT')).toEqual({
      type: 'spawnFailed',
      error: 'spawn /no/such/shell ENOENT',
    });
  });

  it('cuts a long error to 500 characters', () => {
    expect(spawnFailed(`${'x'.repeat(500)}cut`)).toEqual({
      type: 'spawnFailed',
      error: 'x'.repeat(500),
    });
  });

  it.each([
    ['an empty', ''],
    ['a missing', undefined],
    ['a non-string', 12],
  ])('refuses %s error', (_label, error) => {
    expect(spawnFailed(error)).toBeNull();
  });
});

const tabOf = (extra: object) => {
  const tabs = [{ id: '0', kind: 'terminal', ...extra }];
  const msg = parseServerMessage(JSON.stringify({ type: 'sessions', ids: ['0'], tabs }));
  return msg?.type === 'sessions' ? msg.tabs[0] : undefined;
};

describe('parseServerMessage tab attention and nonce', () => {
  it.each(['none', 'working', 'waiting', 'done', 'bell'])('keeps the state %s', (state) => {
    expect(tabOf({ attention: { state } })?.attention).toEqual({ state });
  });

  it('keeps a message and a nonce', () => {
    const attention = { state: 'waiting', message: 'Permission: Bash' };
    expect(tabOf({ attention, nonce: '0f9a3c21' })).toEqual({
      id: '0',
      kind: 'terminal',
      attention,
      nonce: '0f9a3c21',
    });
  });

  it.each([
    ['an unknown state', { state: 'busy' }],
    ['no state', { message: 'x' }],
    ['a string', 'waiting'],
    ['an array', ['waiting']],
  ])('drops an attention with %s', (_label, attention) => {
    expect(tabOf({ attention })).toEqual({ id: '0', kind: 'terminal' });
  });

  it('drops a message that is not text and keeps the state', () => {
    expect(tabOf({ attention: { state: 'done', message: 4 } })?.attention).toEqual({
      state: 'done',
    });
  });

  it.each(['0F9A3C21', '0f9a3c2', '0f9a3c210', 'zzzzzzzz', 12345678])(
    'drops the nonce %s',
    (nonce) => {
      expect(tabOf({ nonce })).toEqual({ id: '0', kind: 'terminal' });
    },
  );
});

const ready = (extra: object) =>
  parseServerMessage(JSON.stringify({ type: 'ready', cols: 80, rows: 24, ...extra }));

describe('parseServerMessage ready.answersDa1', () => {
  it('keeps the flag only when it is true', () => {
    expect(ready({ answersDa1: true })).toMatchObject({ answersDa1: true });
    expect(ready({ answersDa1: 'yes' })).not.toHaveProperty('answersDa1');
    expect(ready({})).not.toHaveProperty('answersDa1');
  });
});

const client = (msg: object) => parseClientMessage(JSON.stringify(msg));

describe('parseClientMessage viewing and interact', () => {
  it('keeps the shown tabs, each with the terminal it is, and the visibility', () => {
    expect(
      client({
        type: 'viewing',
        tabs: [
          { id: '0', nonce: '0f9a3c21' },
          { id: '3', more: 1 },
        ],
        visible: true,
      }),
    ).toEqual({
      type: 'viewing',
      tabs: [{ id: '0', nonce: '0f9a3c21' }, { id: '3' }],
      visible: true,
    });
  });

  it('keeps an empty list: a window that shows no tab has to say so', () => {
    expect(client({ type: 'viewing', tabs: [], visible: false })).toEqual({
      type: 'viewing',
      tabs: [],
      visible: false,
    });
  });

  it.each([
    ['the ids alone, as a window of before the nonces', { ids: ['0'], visible: true }],
    ['no tabs', { visible: true }],
    ['a tab that is only its id', { tabs: ['0'], visible: true }],
    ['an id that is no tab id', { tabs: [{ id: '../1' }], visible: true }],
    ['a nonce that is none', { tabs: [{ id: '0', nonce: 'nope' }], visible: true }],
    ['tabs that are not a list', { tabs: { id: '0' }, visible: true }],
    ['too many tabs', { tabs: Array.from({ length: 1001 }, () => ({ id: '0' })), visible: true }],
    ['no visible', { tabs: [{ id: '0' }] }],
    ['a visible that is not a boolean', { tabs: [{ id: '0' }], visible: 1 }],
  ])('refuses viewing with %s', (_label, fields) => {
    expect(client({ type: 'viewing', ...fields })).toBeNull();
  });

  it('reads interact and refuses a bad id or nonce', () => {
    expect(client({ type: 'interact', id: '3', nonce: '0f9a3c21' })).toEqual({
      type: 'interact',
      id: '3',
      nonce: '0f9a3c21',
    });
    expect(client({ type: 'interact', id: '3' })).toEqual({ type: 'interact', id: '3' });
    expect(client({ type: 'interact', id: '3', nonce: '' })).toBeNull();
    expect(client({ type: 'interact', id: 3 })).toBeNull();
    expect(client({ type: 'interact', id: 'x' })).toBeNull();
    expect(client({ type: 'interact' })).toBeNull();
  });
});

describe('parseClientMessage kill', () => {
  it('keeps which terminal is meant, and closes by id alone without one', () => {
    expect(client({ type: 'kill', id: '3', nonce: '0f9a3c21' })).toEqual({
      type: 'kill',
      id: '3',
      nonce: '0f9a3c21',
    });
    expect(client({ type: 'kill', id: '3' })).toEqual({ type: 'kill', id: '3' });
  });

  // Read as a kill without one, it would close whatever has the id.
  it.each(['', '0F9A3C21', 12345678, null])('refuses the nonce %j', (nonce) => {
    expect(client({ type: 'kill', id: '3', nonce })).toBeNull();
  });
});

const opened = (over: Record<string, unknown> = {}) =>
  parseServerMessage(JSON.stringify({ type: 'opened', id: '3', nonce: '0f9a3c21', ...over }));

describe('parseServerMessage opened', () => {
  it('reads which terminal the attach is on, and its tab', () => {
    expect(opened()).toEqual({ type: 'opened', id: '3', nonce: '0f9a3c21' });
  });

  it.each([{ id: 'x' }, { id: undefined }, { nonce: '' }, { nonce: undefined }])(
    'reads nothing from one with %j',
    (over) => {
      expect(opened(over)).toBeNull();
    },
  );
});

describe('parseClientMessage importTheme.content', () => {
  const importOf = (content: unknown) => client({ type: 'importTheme', source: '', content });
  const bare = { type: 'importTheme', source: '' };

  it('keeps content up to the limit', () => {
    const content = 'a'.repeat(MAX_THEME_CONTENT_BYTES);
    expect(importOf(content)).toEqual({ ...bare, content });
  });

  it('counts bytes, not characters', () => {
    const half = MAX_THEME_CONTENT_BYTES / 2;
    expect(importOf('é'.repeat(half))).toHaveProperty('content');
    expect(importOf('é'.repeat(half + 1))).toEqual(bare);
  });

  it.each([
    ['content over the limit', 'a'.repeat(MAX_THEME_CONTENT_BYTES + 1)],
    ['content that is not text', 12],
  ])('drops %s and keeps the request', (_label, content) => {
    expect(importOf(content)).toEqual(bare);
  });

  it('reads a request without content as before', () => {
    expect(client({ type: 'importTheme', source: 'Dracula' })).toEqual({
      type: 'importTheme',
      source: 'Dracula',
    });
  });
});
