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
    const elsewhere = { ...one, tab: '9' };
    expect(readDraft(elsewhere).text).toBe('for c1');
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
    const was = { text: 'say hi', sending: false, error: 'session gone' };
    expect(readDraft(one)).toEqual(was);
    // The reason is of the old text.
    setDraftText(one, 'say hi!');
    expect(readDraft(one)).toEqual({ ...was, text: 'say hi!', error: null });
  });

  it('keeps what was typed after the message while it was on its way', async () => {
    setDraftText(one, 'say hi');
    const release = held();
    const done = sendDraft(one);
    setDraftText(one, 'say hi and', 6);
    setDraftText(one, 'say hi and then', 10);
    release(sent());
    await done;
    expect(readDraft(one).text).toBe(' and then');
  });

  // The next message can begin with the words of the last, or be the same: only an edit that is known
  // to have left those words alone says that they are the ones that went.
  it.each<[string, [text: string, from?: number][]]>([
    ['was cleared and written anew', [[''], ['y', 0], ['yes', 1], ['yes please', 3]]],
    ['was cleared and is the same again', [[''], ['y', 0], ['yes', 1]]],
    ['was replaced in one go', [['yes please', 0]]],
    ['was changed nobody knows where', [['yes please']]],
    [
      'was replaced in one go and then added to',
      [
        ['yes ple', 0],
        ['yes please', 7],
      ],
    ],
  ])('keeps the whole of a text that %s meanwhile', async (_, edits) => {
    setDraftText(one, 'yes');
    const release = held();
    const done = sendDraft(one);
    for (const edit of edits) setDraftText(one, ...edit);
    release(sent());
    await done;
    expect(readDraft(one)).toEqual({ text: edits.at(-1)![0], sending: false, error: null });
  });

  it('judges each send by its own edits', async () => {
    setDraftText(one, 'yes');
    const refuse = held();
    const first = sendDraft(one);
    setDraftText(one, 'yes please', 0);
    refuse(refused('pane is in copy mode'));
    await first;
    answer.mockResolvedValue(sent());
    await sendDraft(one);
    expect(readDraft(one).text).toBe('');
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
    const draft = { text: 'half a thought', sending: false, error: null };
    expect(readDraft(one)).toEqual(draft);
    answer.mockResolvedValue(refused('pane is in copy mode'));
    expect(await sendKey(one, 'Escape')).toBe(false);
    expect(readDraft(one)).toEqual({ ...draft, error: 'pane is in copy mode' });
  });
});
