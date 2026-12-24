import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAttention, type AttentionChange, type PlaceView } from './attention';
import { createNtfyPublisher, type NtfyConfig } from './notify-ntfy';

const ntfy: NtfyConfig = { url: 'https://ntfy.example/', topic: 'palmux', token: 'tk_secret' };
const PANE = 'tmux:/tmp/t:%1';

interface Sent {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

function setup(over: Partial<Parameters<typeof createNtfyPublisher>[0]> = {}) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  const clock = { at: 0 };
  const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    sent.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
    return new Response('{}');
  });
  const publish = createNtfyPublisher({
    ntfy,
    publicUrl: 'https://palmux.example/',
    terminal: (id) => (id === '3' ? { title: 'build box', nonce: 'a1b2' } : undefined),
    fetch,
    now: () => clock.at,
    log: (line) => logs.push(line),
    ...over,
  });
  return { publish, fetch, sent, logs, clock };
}

const waiting = (source: string, terminals: string[] = ['3']): AttentionChange => ({
  entered: { source, state: 'waiting', message: 'Permission: Bash', terminals },
});

afterEach(() => vi.restoreAllMocks());

describe('publishing', () => {
  it('posts one JSON body with the title, the click address and the token', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { publish, sent } = setup();
    await publish(waiting('agent:r1'));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('https://ntfy.example/');
    expect(sent[0]?.init.method).toBe('POST');
    expect(sent[0]?.init.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer tk_secret',
    });
    expect(sent[0]?.body).toEqual({
      topic: 'palmux',
      title: 'build box',
      message: 'Permission: Bash',
      tags: ['palmux'],
      click: 'https://palmux.example/?focus=3&n=a1b2',
    });
    expect(timeout).toHaveBeenCalledWith(5000);
    expect(sent[0]?.init.signal).toBe(timeout.mock.results[0]?.value);
  });

  it('sends no authorization without a token, and no click without a public address', async () => {
    const { publish, sent } = setup({
      ntfy: { url: 'https://ntfy.example', topic: 'palmux' },
      publicUrl: '',
    });
    await publish({ entered: { source: 'term:3', state: 'done', terminals: ['3'] } });
    expect(sent[0]?.url).toBe('https://ntfy.example/');
    expect(sent[0]?.init.headers).toEqual({ 'content-type': 'application/json' });
    expect(sent[0]?.body).toEqual({
      topic: 'palmux',
      title: 'build box',
      message: 'done',
      tags: ['palmux'],
    });
  });

  it('names the tmux session, with nothing to click, when no terminal shows it', async () => {
    const { publish, sent } = setup();
    await publish({
      entered: { source: 'agent:r1', state: 'done', terminals: [], session: 'work' },
    });
    expect(sent[0]?.body).toEqual({
      topic: 'palmux',
      title: 'tmux work',
      message: 'done',
      tags: ['palmux'],
    });
  });

  it('does nothing for a change in which nothing entered', async () => {
    const { publish, fetch } = setup();
    await publish({});
    await publish({ forgotten: ['term:3'] });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('behind attention', () => {
  const laptop = {};

  function wired() {
    const publisher = setup();
    const published: Promise<void>[] = [];
    const places: Record<string, PlaceView> = { [PANE]: { terminals: ['3'] } };
    const attention = createAttention({
      onChange: (change) => published.push(publisher.publish(change)),
      resolvePlace: (key) => places[key] ?? { terminals: [] },
      isCurrent: () => true,
      log: () => {},
    });
    const settled = () => Promise.all(published);
    return { ...publisher, attention, settled };
  }

  it('publishes nothing while a focused window shows the terminal', async () => {
    const { attention, settled, fetch } = wired();
    attention.setViewing(laptop, [{ id: '3' }], true);
    attention.setAgent('r1', PANE, 'waiting');
    await settled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('publishes when the only window showing it is not looked at', async () => {
    const { attention, settled, fetch } = wired();
    attention.setViewing(laptop, [{ id: '3' }], false);
    attention.setAgent('r1', PANE, 'waiting');
    await settled();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('publishes once for the questions an agent asks before anyone has looked', async () => {
    const { attention, settled, fetch } = wired();
    attention.setAgent('r1', PANE, 'waiting', 'Permission: Bash', { asks: true });
    attention.setAgent('r1', PANE, 'waiting', 'Permission: Edit', { asks: true });
    await settled();
    expect(attention.shownAttention('3')?.message).toBe('Permission: Edit');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('forgets the cooldown of a removed terminal', async () => {
    const { attention, settled, fetch } = wired();
    attention.setTerminal('3', 'done', 'first');
    attention.forgetTerminal('3');
    attention.setTerminal('3', 'done', 'on the recycled id');
    await settled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('one source within 30 seconds', () => {
  it('publishes once, and again when they are over', async () => {
    const { publish, fetch, clock } = setup();
    await publish(waiting('agent:r1'));
    clock.at = 29_999;
    await publish(waiting('agent:r1'));
    expect(fetch).toHaveBeenCalledTimes(1);
    await publish(waiting('agent:r2'));
    expect(fetch).toHaveBeenCalledTimes(2);
    clock.at = 30_000;
    await publish(waiting('agent:r1'));
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('a failure', () => {
  it('is logged at most once a minute', async () => {
    const fetch = vi.fn(async () => new Response('no', { status: 403 }));
    const { publish, logs, clock } = setup({ fetch });
    await publish(waiting('agent:r1'));
    clock.at = 59_999;
    await publish(waiting('agent:r2'));
    expect(logs).toEqual(['palmux: ntfy publish failed: HTTP 403']);
    clock.at = 60_000;
    await publish(waiting('agent:r3'));
    expect(logs).toHaveLength(2);
  });

  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const timedOut = new DOMException('The operation was aborted.', 'TimeoutError');

  it.each([
    [refused, 'ECONNREFUSED'],
    [timedOut, 'timed out'],
  ])('says what went wrong without rejecting: %s', async (error, reason) => {
    const { publish, logs } = setup({ fetch: vi.fn(async () => Promise.reject(error)) });
    await expect(publish(waiting('agent:r1'))).resolves.toBeUndefined();
    expect(logs).toEqual([`palmux: ntfy publish failed: ${reason}`]);
  });

  it('never logs the token, which an error about a header quotes', async () => {
    const { publish, logs } = setup({
      fetch: vi.fn(async () => {
        throw new TypeError('Headers.append: "Bearer tk_secret" is an invalid header value.');
      }),
    });
    await publish(waiting('agent:r1'));
    expect(logs).toEqual(['palmux: ntfy publish failed: TypeError']);
  });
});
