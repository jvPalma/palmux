// The four `/agent` requests: what goes on the wire, and that every way one can fail comes back as a
// reason to show rather than as an exception.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchAgentSessions, fetchTranscriptPage, postAgentKey, postAgentText } from './agent-api';

const answer = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
beforeEach(() => vi.stubGlobal('fetch', answer));
afterEach(() => {
  answer.mockReset();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });
const target = { tab: '3', reg: 'r 1', id: 'c1' };
const page = { records: [], cursor: '9:4', size: 9, fileId: '1:2', reset: false, more: false };

describe('the reads', () => {
  it('lists the sessions of a terminal', async () => {
    answer.mockResolvedValue(json({ sessions: [{ reg: 'r1' }] }));
    expect(await fetchAgentSessions('3', 'aaaa0003')).toEqual({ ok: true, value: [{ reg: 'r1' }] });
    expect(answer.mock.calls[0]?.[0]).toBe('/agent/sessions?tab=3&nonce=aaaa0003');
  });

  it('asks for the start of a transcript with no cursor and no file', async () => {
    answer.mockResolvedValue(json(page));
    expect(await fetchTranscriptPage(target, null)).toEqual({ ok: true, value: page });
    // The conversation too: the same Claude may be in another one by now.
    expect(answer.mock.calls[0]?.[0]).toBe('/agent/transcript?tab=3&reg=r+1&session=c1');
  });

  it('hands back the cursor and the file as they were given', async () => {
    answer.mockResolvedValue(json(page));
    await fetchTranscriptPage(target, { cursor: '9:4', fileId: '1:2' });
    const url = new URL(answer.mock.calls[0]?.[0] ?? '', 'http://palmux');
    expect(url.searchParams.get('cursor')).toBe('9:4');
    expect(url.searchParams.get('file')).toBe('1:2');
  });

  it('gives the reason the server gave', async () => {
    answer.mockResolvedValue(json({ error: 'unknown session' }, 404));
    expect(await fetchTranscriptPage(target, null)).toEqual({
      ok: false,
      message: 'unknown session',
    });
  });

  it('refuses an answer that is not the route’s, such as the app shell with a 200', async () => {
    answer.mockResolvedValue(new Response('<!doctype html>', { status: 200 }));
    const refused = { ok: false, message: 'Unexpected answer from the server' };
    expect(await fetchAgentSessions('3', 'aaaa0003')).toEqual(refused);
    answer.mockResolvedValue(json({ sessions: 'none' }));
    expect(await fetchAgentSessions('3', 'aaaa0003')).toEqual(refused);
    answer.mockResolvedValue(json({ records: null }));
    expect(await fetchTranscriptPage(target, null)).toEqual(refused);
  });

  it('says so when no answer arrives', async () => {
    answer.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await fetchAgentSessions('3', 'aaaa0003')).toEqual({
      ok: false,
      message: 'Cannot reach palmux',
    });
  });
});

describe('the writes', () => {
  it('posts a message as JSON, for the conversation on screen', async () => {
    answer.mockResolvedValue(new Response(null, { status: 204 }));
    expect(await postAgentText(target, 'say hi\nplease')).toEqual({ ok: true, value: null });
    const [url, init] = answer.mock.calls[0] ?? [];
    expect(url).toBe('/agent/send');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(String(init?.body))).toEqual({ ...target, text: 'say hi\nplease' });
  });

  it('posts a key', async () => {
    answer.mockResolvedValue(new Response(null, { status: 204 }));
    expect((await postAgentKey(target, 'Escape')).ok).toBe(true);
    expect(answer.mock.calls[0]?.[0]).toBe('/agent/keys');
    expect(JSON.parse(String(answer.mock.calls[0]?.[1]?.body))).toEqual({
      ...target,
      key: 'Escape',
    });
  });

  it('gives the server’s reason, or the status when it gave none', async () => {
    answer.mockResolvedValue(json({ error: 'pane is in copy mode' }, 409));
    expect(await postAgentText(target, 'a')).toEqual({
      ok: false,
      message: 'pane is in copy mode',
    });
    answer.mockResolvedValue(new Response('nope', { status: 502 }));
    expect(await postAgentText(target, 'a')).toEqual({ ok: false, message: 'HTTP 502' });
  });

  // A login page answered in the route's place is a 200, and nothing was typed.
  it('takes only the 204 of the route as sent', async () => {
    answer.mockResolvedValue(new Response('<!doctype html>', { status: 200 }));
    expect(await postAgentText(target, 'a')).toEqual({
      ok: false,
      message: 'Unexpected answer from the server',
    });
  });
});
