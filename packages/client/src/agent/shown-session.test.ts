// Which conversation a terminal's chat is on, as the list of its sessions changes under it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { later, refusal, session, startServer } from './agent-test-support';
import { readDraft, resetDrafts, sendDraft, setDraftText } from './chat-drafts';
import {
  followSessions,
  leaveChat,
  messageOf,
  pickSession,
  readShown,
  resetShown,
} from './shown-session';

afterEach(() => {
  resetShown();
  resetDrafts();
});

const left = session({ reg: 'r1', id: 'c1', pane: '%1', active: false });
const right = session({ reg: 'r2', id: 'c2', pane: '%2', active: true });
const shown = () => readShown('3');

describe('opening', () => {
  it('starts on the active pane’s session, else on the first', () => {
    followSessions('3', [left, right], true);
    expect(shown()).toMatchObject({ session: right, gone: false });
    resetShown();
    followSessions('3', [left], true);
    expect(shown()?.session).toBe(left);
  });

  it('has nothing to show when no session is listed', () => {
    followSessions('3', [], true);
    expect(shown()).toBeUndefined();
    // A session this terminal showed earlier is not there to come back to either.
    followSessions('3', [left], true);
    followSessions('3', [], true);
    expect(shown()).toBeUndefined();
  });

  it('goes back to the one that was picked, and to the one with a draft', () => {
    followSessions('3', [left, right], true);
    pickSession('3', left);
    followSessions('3', [left, right], true);
    expect(shown()?.session).toBe(left);

    resetShown();
    const other = { ...right, active: false };
    followSessions('3', [other, { ...left, active: true }], true);
    expect(shown()?.session.reg).toBe('r1');
    // The active pane is another one by now: without a draft the chat follows it.
    setDraftText({ tab: '3', reg: 'r1', id: 'c1' }, 'half a thought');
    followSessions('3', [left, right], true);
    expect(shown()?.session.reg).toBe('r1');
    resetDrafts();
    followSessions('3', [left, right], true);
    expect(shown()?.session.reg).toBe('r2');
  });

  // The draft is filed under a session no list names any more: nothing else leads back to it.
  it('goes back to a session that is gone while it has a draft, and not after', () => {
    const target = { tab: '3', reg: 'r2', id: 'c2' };
    followSessions('3', [left, right], true);
    setDraftText(target, 'half a thought');
    followSessions('3', [], true);
    expect(shown()).toMatchObject({ session: right, sessions: [], gone: true });
    followSessions('3', [left], true);
    expect(shown()).toMatchObject({ session: right, sessions: [left], gone: true });
    setDraftText(target, '');
    followSessions('3', [left], true);
    expect(shown()).toMatchObject({ session: left, gone: false });
  });

  it('is each terminal’s own', () => {
    followSessions('3', [left], true);
    followSessions('4', [right], true);
    expect(shown()?.session).toBe(left);
    expect(readShown('4')?.session).toBe(right);
  });
});

describe('while it is open', () => {
  it('stays where it is when another pane becomes active', () => {
    followSessions('3', [left, right], true);
    followSessions(
      '3',
      [
        { ...left, active: true },
        { ...right, active: false },
      ],
      false,
    );
    expect(shown()?.session.reg).toBe('r2');
  });

  it('takes the news of its own session', () => {
    followSessions('3', [right], true);
    followSessions('3', [{ ...right, state: 'waiting', message: 'May I?' }], false);
    expect(shown()?.session).toMatchObject({ state: 'waiting', message: 'May I?' });
  });

  it('follows /clear to the new conversation, and a restart to the new Claude of the pane', () => {
    followSessions('3', [left, right], true);
    followSessions('3', [left, { ...right, id: 'c9' }], false);
    expect(shown()?.session).toMatchObject({ reg: 'r2', id: 'c9' });
    followSessions('3', [left, { ...right, reg: 'r7', id: 'c10' }], false);
    expect(shown()).toMatchObject({ session: { reg: 'r7', id: 'c10' }, gone: false });
  });

  it('keeps a session that is gone on screen, until its pane has another', () => {
    followSessions('3', [left, right], true);
    followSessions('3', [left], false);
    expect(shown()).toMatchObject({ session: { reg: 'r2' }, gone: true });
    followSessions('3', [left, { ...right, reg: 'r7' }], false);
    expect(shown()).toMatchObject({ session: { reg: 'r7' }, gone: false });
  });

  describe('with a message the server refused', () => {
    const target = { tab: '3', reg: 'r2', id: 'c2' };
    const cleared = { ...right, id: 'c9' };
    const refuse = async (text = 'fix the tests') => {
      const server = startServer();
      server.writes = [refusal('conversation changed')];
      setDraftText(target, text);
      await sendDraft(target);
    };
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each([
      ['a new conversation', cleared],
      ['a new Claude in its pane', { ...right, reg: 'r7', id: 'c10' }],
    ])('stays with it over %s, which it offers', async (_, heir) => {
      followSessions('3', [left, right], true);
      await refuse();
      followSessions('3', [left, heir], false);
      expect(shown()).toMatchObject({ session: right, sessions: [left, heir], gone: true });
      // The reason goes as the text is edited; the text is still nowhere else.
      setDraftText(target, 'fix the tests, please');
      followSessions('3', [left, heir], false);
      expect(shown()).toMatchObject({ session: right, gone: true });
      // The same when the terminal is shown and the chat again.
      followSessions('3', [left, heir], true);
      expect(shown()).toMatchObject({ session: right, gone: true });
      setDraftText(target, '');
      followSessions('3', [left, heir], false);
      expect(shown()).toMatchObject({ session: heir, gone: false });
    });

    // Nothing has said yet that the conversation is over but the refusal, whose reason the edit takes.
    it('stays with it when the text was edited before the new conversation was listed', async () => {
      followSessions('3', [right], true);
      await refuse();
      setDraftText(target, 'fix the tests, please');
      expect(readDraft(target).error).toBeNull();
      followSessions('3', [cleared], false);
      expect(shown()).toMatchObject({ session: right, sessions: [cleared], gone: true });
    });

    it('moves on once the message was taken', async () => {
      followSessions('3', [right], true);
      await refuse();
      await sendDraft(target); // The server takes it now.
      followSessions('3', [cleared], false);
      expect(shown()).toMatchObject({ session: cleared, gone: false });
    });

    it('leaves it for the one that was picked', async () => {
      followSessions('3', [right], true);
      await refuse();
      followSessions('3', [cleared], false);
      pickSession('3', cleared);
      expect(shown()).toMatchObject({ session: cleared, gone: false });
      followSessions('3', [{ ...right, id: 'c10' }], false);
      expect(shown()).toMatchObject({ session: { id: 'c10' }, gone: false });
    });

    it('waits for the answer to one that is on its way, and moves on when it was taken', async () => {
      const server = startServer();
      const send = later();
      server.writes = [send.response];
      followSessions('3', [right], true);
      setDraftText(target, 'fix the tests');
      const sent = sendDraft(target);
      followSessions('3', [cleared], false);
      expect(shown()).toMatchObject({ session: right, gone: true });
      send.arrive(null, 204);
      await sent;
      followSessions('3', [cleared], false);
      expect(shown()).toMatchObject({ session: cleared, gone: false });
    });
  });

  // It is filed under a conversation the server no longer lists: the chat is the only way back to it.
  describe('with a message that was not sent yet', () => {
    const target = { tab: '3', reg: 'r2', id: 'c2' };
    const cleared = { ...right, id: 'c9' };

    it.each([
      ['a new conversation', cleared],
      ['a new Claude in its pane', { ...right, reg: 'r7', id: 'c10' }],
    ])('stays with it over %s, until the text is gone', (_, heir) => {
      followSessions('3', [left, right], true);
      setDraftText(target, 'half a thought');
      followSessions('3', [left, heir], false);
      expect(shown()).toMatchObject({ session: right, sessions: [left, heir], gone: true });
      // Also when it happened while the terminal was shown.
      followSessions('3', [left, heir], true);
      expect(shown()).toMatchObject({ session: right, gone: true });
      setDraftText(target, '');
      followSessions('3', [left, heir], false);
      expect(shown()).toMatchObject({ session: heir, kept: [], gone: false });
    });

    it('offers it still when the chat is on another session', () => {
      followSessions('3', [left, right], true);
      setDraftText(target, 'half a thought');
      pickSession('3', left);
      followSessions('3', [left, cleared], false);
      expect(shown()).toMatchObject({ session: left, kept: [right], gone: false });
      followSessions('3', [left, cleared], false);
      followSessions('3', [left, cleared], true);
      pickSession('3', shown()!.kept[0]!);
      expect(shown()).toMatchObject({ session: right, gone: true });
      followSessions('3', [left, cleared], false);
      expect(shown()).toMatchObject({ session: right, gone: true });
      // Left for another one, it is there to come back to for as long as the text is.
      pickSession('3', cleared);
      followSessions('3', [left, cleared], false);
      expect(shown()).toMatchObject({ session: cleared, kept: [right], gone: false });
      setDraftText(target, '');
      followSessions('3', [left, cleared], false);
      expect(shown()?.kept).toEqual([]);
    });

    it('offers it when no session is left', () => {
      followSessions('3', [left, right], true);
      pickSession('3', left);
      setDraftText(target, 'half a thought');
      followSessions('3', [left], false);
      leaveChat('3');
      // The one the chat was on was picked, and it is gone with nothing written in it.
      followSessions('3', [], true);
      expect(shown()).toMatchObject({ session: right, kept: [right], gone: true });
    });

    // Neither runs in a tmux pane, so nothing but the `reg` tells the two terminals' sessions apart.
    it('offers it beside the session of the next terminal under the tab, which does not get it', () => {
      const direct = session({ reg: 'r1', id: 'c1', pane: null, active: true });
      const other = session({ reg: 'r9', id: 'c9', pane: null, active: true });
      followSessions('3', [direct], true);
      setDraftText({ tab: '3', reg: 'r1', id: 'c1' }, 'half a thought');
      leaveChat('3'); // the tab went back to being a terminal with its new one
      followSessions('3', [other], true);
      expect(shown()).toMatchObject({ session: direct, sessions: [other], gone: true });
      pickSession('3', other);
      expect(shown()).toMatchObject({ session: other, kept: [direct], gone: false });
      expect(readDraft(other).text).toBe('');
      expect(readDraft(direct).text).toBe('half a thought');
    });

    it('has one entry again once the server lists it again', () => {
      followSessions('3', [right], true);
      setDraftText(target, 'half a thought');
      followSessions('3', [cleared], false);
      followSessions('3', [right], false); // `/resume`
      expect(shown()).toMatchObject({ session: right, sessions: [right], kept: [], gone: false });
    });
  });

  it('shows the first session that starts in a terminal that had none', () => {
    followSessions('3', [], true);
    followSessions('3', [right], false);
    expect(shown()).toMatchObject({ session: { reg: 'r2' }, gone: false });
  });
});

// What was shown last time may be over: a press or a word on it would reach a session nobody sees.
describe('a chat that was left', () => {
  it('is on no session until its next list, and then on the one that was picked', () => {
    followSessions('3', [left, right], true);
    followSessions('4', [right], true);
    pickSession('3', left);
    leaveChat('3');
    expect(shown()).toBeUndefined();
    expect(messageOf('3')('lost')).toBe(false);
    expect(readShown('4')?.session).toBe(right);
    followSessions('3', [left, right], true);
    expect(shown()?.session).toBe(left);
    expect(messageOf('3')('kept')).toBe(true);
  });
});

// Dictated words and an uploaded file's path: the owner's own words, entered around the field.
describe('text entered for the message', () => {
  const target = { tab: '3', reg: 'r1', id: 'c1' };

  it('goes after what is already written, a space apart', () => {
    followSessions('3', [left], true);
    expect(messageOf('3')('look at')).toBe(true);
    expect(messageOf('3')('/tmp/shot.png')).toBe(true);
    // The second file of one pick brings its own space.
    expect(messageOf('3')(' /tmp/two.png')).toBe(true);
    expect(readDraft(target).text).toBe('look at /tmp/shot.png /tmp/two.png');
  });

  it('goes in the message it was meant for, whichever conversation is shown by then', () => {
    followSessions('3', [left, right], true);
    pickSession('3', left);
    const add = messageOf('3');
    pickSession('3', right);
    add('/tmp/shot.png');
    expect(readDraft(target).text).toBe('/tmp/shot.png');
    expect(readDraft(right).text).toBe('');
  });

  it('stays when the message it was added to had just been sent', async () => {
    const server = startServer();
    const send = later();
    server.writes = [send.response];
    followSessions('3', [left], true);
    setDraftText(target, 'look at this');
    const sent = sendDraft(target);
    messageOf('3')('/tmp/shot.png');
    send.arrive(null, 204);
    await sent;
    expect(readDraft(target).text).toBe(' /tmp/shot.png');
    vi.unstubAllGlobals();
  });

  // It arrives in a conversation with nothing written in it, which nothing else would lead back to.
  describe('for a conversation the terminal has left meanwhile', () => {
    const cleared = { ...left, id: 'c9' };
    const arrive = (opening: boolean) => {
      followSessions('3', [left], true);
      const add = messageOf('3');
      if (opening) leaveChat('3');
      followSessions('3', [cleared], opening);
      expect(shown()).toMatchObject({ session: cleared, kept: [] });
      expect(add('/tmp/shot.png')).toBe(true);
    };

    it.each([
      ['was open all along', false],
      ['was closed and opened again', true],
    ])('is offered, and not given to the next one, in a chat that %s', (_, opening) => {
      arrive(opening);
      expect(shown()).toMatchObject({ session: cleared, kept: [left], gone: false });
      expect(readDraft(cleared).text).toBe('');
      followSessions('3', [cleared], false);
      expect(shown()?.kept).toEqual([left]);
      pickSession('3', left);
      expect(shown()).toMatchObject({ session: left, gone: true });
      expect(readDraft(left).text).toBe('/tmp/shot.png');
    });

    it('is offered once, however many files come', () => {
      followSessions('3', [left], true);
      const add = messageOf('3');
      followSessions('3', [cleared], false);
      add('/tmp/one.png');
      add(' /tmp/two.png');
      expect(shown()?.kept).toEqual([left]);
    });

    it('is offered when the chat opens again, if it was closed as the text came', () => {
      followSessions('3', [left], true);
      const add = messageOf('3');
      followSessions('3', [cleared], false);
      leaveChat('3');
      add('/tmp/shot.png');
      expect(shown()).toBeUndefined();
      followSessions('3', [cleared], true);
      expect(shown()).toMatchObject({ session: cleared, kept: [left] });
    });

    it('is on screen when the terminal has no other', () => {
      followSessions('3', [left], true);
      const add = messageOf('3');
      leaveChat('3');
      followSessions('3', [], true);
      expect(shown()).toBeUndefined();
      expect(add('/tmp/shot.png')).toBe(true);
      expect(shown()).toMatchObject({ session: left, kept: [left], gone: true });
      followSessions('3', [], false);
      expect(shown()).toMatchObject({ session: left, kept: [left], gone: true });
    });
  });

  it('is refused when there is no session to write to', () => {
    expect(messageOf('3')('lost')).toBe(false);
    followSessions('3', [{ ...left, canSend: false }], true);
    expect(messageOf('3')('lost')).toBe(false);
    expect(readDraft(target).text).toBe('');
  });
});
