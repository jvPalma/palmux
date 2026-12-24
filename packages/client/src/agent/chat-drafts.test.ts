// The text being written to each conversation, and what sending it does to it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readDraft, resetDrafts, sendDraft, sendKey, setDraftText } from './chat-drafts';

const answer = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
beforeEach(() => vi.stubGlobal('fetch', answer));
afterEach(() => {
  answer.mockReset();
  vi.unstubAllGlobals();
  resetDrafts();
});

const one = { tab: '3', reg: 'r1', id: 'c1' };
const sent = (): Response => new Response(null, { status: 204 });
const refused = (error: string): Response =>
  new Response(JSON.stringify({ error }), { status: 409 });

/** A fetch that answers when told to. */
function held() {
  let release: (res: Response) => void = () => {};
  answer.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      release = resolve;
    }),
  );
  return (res: Response): void => release(res);
}

describe('a draft', () => {
  it('belongs to one conversation of one Claude', () => {
    setDraftText(one, 'for c1');
    expect(readDraft(one).text).toBe('for c1');
    // `/clear` keeps the handle and starts another conversation; another Claude has another handle.
    expect(readDraft({ ...one, id: 'c2' }).text).toBe('');
    expect(readDraft({ ...one, reg: 'r2' }).text).toBe('');
  });

  it('is the same in whichever terminal shows the conversation', () => {
    setDraftText(one, 'for c1');
    expect(readDraft({ ...one, tab: '9' }).text).toBe('for c1');
  });
});

describe('sending', () => {
  it('clears the text once the server took it', async () => {
    setDraftText(one, 'say hi');
    const release = held();
    const done = sendDraft(one);
    expect(readDraft(one)).toEqual({ text: 'say hi', sending: true, error: null });
    release(sent());
    await done;
    expect(readDraft(one)).toEqual({ text: '', sending: false, error: null });
  });

  it('keeps the text and the reason when it was refused, until the text changes', async () => {
    setDraftText(one, 'say hi');
    answer.mockResolvedValue(refused('session gone'));
    await sendDraft(one);
    expect(readDraft(one)).toEqual({ text: 'say hi', sending: false, error: 'session gone' });
    setDraftText(one, 'say hi!');
    expect(readDraft(one).error).toBeNull();
  });

  it('keeps what was typed while the message was on its way', async () => {
    setDraftText(one, 'say hi');
    const release = held();
    const done = sendDraft(one);
    setDraftText(one, 'say hi and then');
    release(sent());
    await done;
    expect(readDraft(one).text).toBe(' and then');
  });

  it('keeps a text that was rewritten while the message was on its way', async () => {
    setDraftText(one, 'say hi');
    const release = held();
    const done = sendDraft(one);
    setDraftText(one, 'never mind');
    release(sent());
    await done;
    expect(readDraft(one).text).toBe('never mind');
  });

  it('sends one message for two presses, and nothing for a blank text', async () => {
    setDraftText(one, ' \n');
    await sendDraft(one);
    expect(answer).not.toHaveBeenCalled();
    setDraftText(one, 'say hi');
    const release = held();
    const first = sendDraft(one);
    await sendDraft(one);
    release(sent());
    await first;
    expect(answer).toHaveBeenCalledTimes(1);
  });
});

describe('a key', () => {
  it('leaves the text alone, and says why it was refused', async () => {
    setDraftText(one, 'half a thought');
    answer.mockResolvedValue(sent());
    expect(await sendKey(one, '1')).toBe(true);
    expect(readDraft(one)).toEqual({ text: 'half a thought', sending: false, error: null });
    answer.mockResolvedValue(refused('pane is in copy mode'));
    expect(await sendKey(one, 'Escape')).toBe(false);
    expect(readDraft(one)).toEqual({
      text: 'half a thought',
      sending: false,
      error: 'pane is in copy mode',
    });
  });
});
