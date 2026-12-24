// The transcript: page after page to the tail, one question a second from there, and nothing at all
// while nobody looks.
import { cleanup, renderHook } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  later,
  page,
  pass,
  refusal,
  replied,
  said,
  setDocumentVisible,
  startServer,
  type FakeAgentServer,
} from './agent-test-support';
import { useAgentTranscript } from './useAgentTranscript';

let server: FakeAgentServer;
beforeEach(() => {
  vi.useFakeTimers();
  server = startServer();
});
afterEach(() => {
  cleanup();
  setDocumentVisible(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const one = { tab: '3', reg: 'r1', id: 'c1' };
const mount = (enabled = true) =>
  renderHook((props) => useAgentTranscript(props.target, props.enabled), {
    initialProps: { target: one as typeof one | null, enabled },
  });
const asked = () => server.of('/agent/transcript');
const texts = (view: ReturnType<typeof useAgentTranscript>) =>
  view.rows.map((row) => ('text' in row ? row.text : row.kind));

describe('reaching the tail', () => {
  it('asks for six pages back to back, and only then waits a second', async () => {
    server.pages = [1, 2, 3, 4, 5, 6].map((n) =>
      page([said(`message ${n}`)], { cursor: `${n}0`, more: n < 6 }),
    );
    const { result } = mount();
    await pass();
    expect(asked().map((request) => request.query['cursor'])).toEqual([
      undefined,
      '10',
      '20',
      '30',
      '40',
      '50',
    ]);
    expect(asked()[1]?.query['file']).toBe('1:1');
    expect(texts(result.current)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `message ${n}`));

    await pass(999);
    expect(asked()).toHaveLength(6);
    await pass(1);
    expect(asked()).toHaveLength(7);
    expect(asked()[6]?.query['cursor']).toBe('60');
  });

  it('draws each page as it arrives', async () => {
    const second = later();
    server.pages = [page([said('first')], { more: true }), second.response];
    const { result } = mount();
    await pass();
    expect(texts(result.current)).toEqual(['first']);
    second.arrive(page([said('second')]));
    await pass();
    expect(texts(result.current)).toEqual(['first', 'second']);
  });

  it('shows a new line within two seconds of its being written', async () => {
    const { result } = mount();
    await pass();
    server.pages = [page([replied('a reply')])];
    await pass(1000);
    expect(texts(result.current)).toEqual(['a reply']);
  });
});

describe('rows', () => {
  it('attaches a result to its tool call, from a later page or an earlier one', async () => {
    const tool = (toolUseId: string) =>
      ({
        kind: 'tool',
        uuid: toolUseId,
        toolUseId,
        name: 'Read',
        summary: 'src/a.ts',
        input: { file_path: 'src/a.ts' },
      }) as const;
    const answered = (toolUseId: string, text: string) =>
      ({ kind: 'toolResult', toolUseId, text, isError: false }) as const;
    server.pages = [
      page([tool('t1'), answered('t2', 'early')], { more: true }),
      page([tool('t2'), answered('t1', 'late')]),
    ];
    const { result } = mount();
    await pass();
    expect(result.current.rows).toMatchObject([
      { kind: 'tool', toolUseId: 't1', result: { text: 'late', isError: false } },
      { kind: 'tool', toolUseId: 't2', result: { text: 'early', isError: false } },
    ]);
  });

  it('keeps the place of a record too large to read', async () => {
    server.pages = [page([said('a'), { kind: 'skipped', bytes: 3_000_000 }, said('b')])];
    const { result } = mount();
    await pass();
    expect(texts(result.current)).toEqual(['a', 'skipped', 'b']);
  });

  it('starts over when the server read another file, and forgets the results it held', async () => {
    server.pages = [
      page([said('old'), { kind: 'toolResult', toolUseId: 't1', text: 'old', isError: false }]),
      page(
        [
          said('new'),
          { kind: 'tool', uuid: 'u', toolUseId: 't1', name: 'Read', summary: '', input: {} },
        ],
        { fileId: '1:2', reset: true },
      ),
    ];
    const { result } = mount();
    await pass();
    const before = result.current.load;
    await pass(1000);
    expect(texts(result.current)).toEqual(['new', 'tool']);
    expect(result.current.rows[1]).not.toHaveProperty('result');
    // The list keeps heights and the reader's place by row number, so it has to hear of this.
    expect(result.current.load).not.toBe(before);
  });

  it('is the same view after a page with nothing new', async () => {
    server.pages = [page([said('a')])];
    const { result } = mount();
    await pass();
    const before = result.current;
    await pass(3000);
    expect(asked()).toHaveLength(4);
    expect(result.current).toBe(before);
  });
});

describe('a chat nobody looks at', () => {
  it('asks for nothing while it is hidden, and at once when it is shown', async () => {
    const { result, rerender } = mount(false);
    await pass(10_000);
    expect(asked()).toHaveLength(0);
    server.pages = [page([said('a')], { cursor: '7' })];
    rerender({ target: one, enabled: true });
    await pass();
    expect(texts(result.current)).toEqual(['a']);
    rerender({ target: one, enabled: false });
    await pass(10_000);
    expect(asked()).toHaveLength(1);
    // What was read stays, and the next question goes on from there.
    expect(texts(result.current)).toEqual(['a']);
    rerender({ target: one, enabled: true });
    await pass();
    expect(asked()[1]?.query['cursor']).toBe('7');
  });

  it('stops with the document, in the middle of a catch-up too', async () => {
    const slow = later();
    server.pages = [page([said('a')], { cursor: '7', more: true }), slow.response];
    const { result } = mount();
    await pass();
    act(() => setDocumentVisible(false));
    expect(asked()[1]?.signal?.aborted).toBe(true);
    slow.arrive(page([said('late')], { cursor: '9' }));
    await pass(10_000);
    expect(asked()).toHaveLength(2);
    // An answer from before the hide is not applied: the page is asked for again.
    expect(texts(result.current)).toEqual(['a']);
    act(() => setDocumentVisible(true));
    await pass();
    expect(asked()[2]?.query['cursor']).toBe('7');
  });

  it('asks for nothing after it is gone', async () => {
    const { unmount } = mount();
    await pass();
    unmount();
    await pass(10_000);
    expect(asked()).toHaveLength(1);
  });
});

describe('another conversation', () => {
  it('drops the rows at once and reads from the start', async () => {
    server.pages = [page([said('a')], { cursor: '7' })];
    const { result, rerender } = mount();
    await pass();
    const slow = later();
    server.pages = [slow.response];
    rerender({ target: { ...one, id: 'c2' }, enabled: true });
    expect(result.current.rows).toEqual([]);
    expect(result.current.loaded).toBe(false);
    slow.arrive(page([said('b')]));
    await pass();
    expect(asked()[1]?.query).toEqual({ tab: '3', reg: 'r1', session: 'c2' });
    expect(texts(result.current)).toEqual(['b']);
  });

  // The list of sessions, which names the new conversation, is asked for on a clock of its own.
  it('keeps the rows as they are when the Claude is in another one and the list has not said so', async () => {
    server.pages = [page([said('a')], { cursor: '7' }), refusal('conversation changed')];
    const { result, rerender } = mount();
    await pass();
    const before = result.current;
    await pass(1000);
    expect(asked()[1]?.query).toMatchObject({ session: 'c1', cursor: '7' });
    expect(result.current).toBe(before);
    server.pages = [page([said('b')])];
    rerender({ target: { ...one, id: 'c2' }, enabled: true });
    await pass();
    expect(texts(result.current)).toEqual(['b']);
  });

  it('never shows an answer that was meant for the last one', async () => {
    const slow = later();
    server.pages = [slow.response, page([said('b')])];
    const { result, rerender } = mount();
    await pass();
    rerender({ target: { ...one, reg: 'r2' }, enabled: true });
    slow.arrive(page([said('a')]));
    await pass();
    expect(texts(result.current)).toEqual(['b']);
  });
});

describe('a request that fails', () => {
  it('says why, keeps the rows, and is asked again a second later', async () => {
    server.pages = [page([said('a')], { cursor: '7' }), refusal('HTTP 500', 500)];
    const { result } = mount();
    await pass(1000);
    expect(result.current.error).toBe('HTTP 500');
    expect(texts(result.current)).toEqual(['a']);
    server.pages = [page([said('b')])];
    await pass(1000);
    expect(asked()[2]?.query['cursor']).toBe('7');
    expect(result.current.error).toBeNull();
    expect(texts(result.current)).toEqual(['a', 'b']);
  });

  it('says so when a transcript it was reading is no longer there', async () => {
    server.pages = [page([said('a')], { cursor: '7' }), refusal('no transcript', 404)];
    const { result } = mount();
    await pass(1000);
    expect(result.current.error).toBe('no transcript');
    expect(texts(result.current)).toEqual(['a']);
  });

  it('reads a session that has written nothing yet as an empty one', async () => {
    server.pages = [refusal('no transcript', 404)];
    const { result } = mount();
    await pass();
    expect(result.current).toMatchObject({ rows: [], loaded: true, error: null });
  });
});
