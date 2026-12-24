import { describe, expect, it } from 'vitest';
import { createAttention, type AttentionChange, type PlaceView } from './attention';

const PANE = 'tmux:/tmp/t:%1';

function setup(places: Record<string, PlaceView> = {}) {
  const changes: AttentionChange[] = [];
  const logs: string[] = [];
  /** The nonce of each tab. A test that is not about them names none, and neither do its windows. */
  const nonces: Record<string, string> = {};
  let time = 0;
  const attention = createAttention({
    onChange: (change) => changes.push(change),
    resolvePlace: (key) => places[key] ?? { terminals: [] },
    isCurrent: ({ id, nonce }) => nonces[id] === nonce,
    now: () => ++time,
    log: (line) => logs.push(line),
  });
  const entered = () => changes.flatMap((c) => (c.entered ? [c.entered] : []));
  return { attention, changes, logs, places, nonces, entered };
}

const tabs = (...ids: string[]) => ids.map((id) => ({ id }));

/** Two control sockets, which the module only tells apart. */
const laptop = {};
const phone = {};

describe('setting a state', () => {
  it('shows it on the terminal, reports one change and logs one line', () => {
    const { attention, changes, logs } = setup();
    attention.setTerminal('0', 'bell');
    expect(attention.shownAttention('0')).toEqual({ state: 'bell' });
    expect(changes).toHaveLength(1);
    expect(logs).toEqual(['palmux: attention term:0 bell via bel']);
  });

  it('names a finished terminal and a waiting agent as entered, with where they show', () => {
    const { attention, logs, entered } = setup({ [PANE]: { terminals: ['1'], session: 'work' } });
    attention.setTerminal('0', 'done', 'Build finished');
    attention.setAgent('r1', PANE, 'waiting', 'Permission: Bash');
    attention.setPlace('tab:0', 'working');
    expect(entered()).toEqual([
      { source: 'term:0', state: 'done', message: 'Build finished', terminals: ['0'] },
      {
        source: 'agent:r1',
        state: 'waiting',
        message: 'Permission: Bash',
        terminals: ['1'],
        session: 'work',
      },
    ]);
    expect(logs).toEqual([
      'palmux: attention term:0 done via osc',
      'palmux: attention agent:r1 waiting via hook',
      'palmux: attention tab:0 working via notify',
    ]);
  });

  it('names a tmux place in the log by its socket name, not by the path', () => {
    const { attention, logs } = setup();
    attention.setPlace('tmux:/home/me/my tmux/work:%1', 'done');
    expect(logs).toEqual(['palmux: attention tmux:work:%1 done via notify']);
  });

  it('takes a repeat of the same state as no change', () => {
    const { attention, changes } = setup({ [PANE]: { terminals: ['0'] } });
    attention.setAgent('r1', PANE, 'waiting', 'Permission: Bash');
    attention.setAgent('r1', PANE, 'waiting', 'Claude needs your permission');
    attention.setTerminal('0', 'bell');
    attention.setTerminal('0', 'bell');
    expect(changes).toHaveLength(2);
    expect(attention.shownAttention('0')).toEqual({
      state: 'waiting',
      message: 'Permission: Bash',
    });
  });

  it('shows the newest message of an event that says something new in the same state', () => {
    const { attention, changes, entered } = setup({
      'tab:0': { terminals: ['0'] },
      [PANE]: { terminals: ['1'] },
    });
    const shows = (id: string, message: string): void =>
      expect(attention.shownAttention(id)?.message).toBe(message);
    attention.setTerminal('0', 'done', 'Tests passed');
    attention.setPlace('tab:0', 'done', 'Built');
    attention.setTerminal('0', 'done', 'Lint failed');
    shows('0', 'Lint failed');
    attention.setPlace('tab:0', 'done', 'Deployed');
    shows('0', 'Deployed');
    attention.setAgent('r1', PANE, 'waiting', 'Permission: Bash', { asks: true });
    attention.setAgent('r1', PANE, 'waiting', 'Permission: Edit', { asks: true });
    shows('1', 'Permission: Edit');
    // The notification about the request says less than the request.
    attention.setAgent('r1', PANE, 'waiting', 'Claude needs your permission');
    shows('1', 'Permission: Edit');
    // Each window hears of each message, and the phone of each source once.
    expect(changes).toHaveLength(6);
    expect(entered().map(({ source, message }) => [source, message])).toEqual([
      ['term:0', 'Tests passed'],
      ['tab:0', 'Built'],
      ['agent:r1', 'Permission: Bash'],
    ]);
  });

  it('keeps an unseen message when the same one, or none, comes in the same state', () => {
    const { attention, changes } = setup();
    attention.setTerminal('0', 'done', 'x'.repeat(2000));
    attention.setTerminal('0', 'done', 'x'.repeat(2000));
    attention.setTerminal('0', 'done');
    expect(attention.shownAttention('0')?.message).toHaveLength(500);
    expect(changes).toHaveLength(1);
  });

  it('clears a source on none, and says nothing when there was nothing', () => {
    const { attention, changes } = setup({ 'tab:0': { terminals: ['0'] } });
    attention.setPlace('tab:0', 'none');
    expect(changes).toHaveLength(0);
    attention.setPlace('tab:0', 'done');
    attention.setPlace('tab:0', 'none');
    expect(attention.shownAttention('0')).toBeUndefined();
    expect(changes).toHaveLength(2);
  });

  it('cuts a long message', () => {
    const { attention } = setup();
    attention.setTerminal('0', 'done', 'x'.repeat(2000));
    expect(attention.shownAttention('0')?.message).toHaveLength(500);
  });

  it('keeps an unseen finished message when a bell follows it', () => {
    const { attention } = setup();
    attention.setTerminal('0', 'done', 'Build finished');
    attention.setTerminal('0', 'bell');
    expect(attention.shownAttention('0')).toEqual({ state: 'done', message: 'Build finished' });
  });
});

describe('the shown state', () => {
  it('is the most urgent of the terminal, its places and its agent sessions', () => {
    const { attention } = setup({ 'tab:0': { terminals: ['0'] }, [PANE]: { terminals: ['0'] } });
    attention.setTerminal('0', 'bell');
    attention.setPlace('tab:0', 'working');
    expect(attention.shownAttention('0')).toEqual({ state: 'bell' });
    attention.setAgent('r1', PANE, 'done');
    expect(attention.shownAttention('0')).toEqual({ state: 'done' });
    attention.setAgent('r2', PANE, 'waiting', 'Permission: Edit');
    expect(attention.shownAttention('0')).toEqual({
      state: 'waiting',
      message: 'Permission: Edit',
    });
    attention.forgetAgent('r2');
    expect(attention.shownAttention('0')).toEqual({ state: 'done' });
    expect(attention.shownAttention('1')).toBeUndefined();
  });

  it('takes the newest message among equally urgent sources', () => {
    const { attention } = setup({ 'tab:0': { terminals: ['0'] } });
    attention.setTerminal('0', 'done', 'first');
    attention.setPlace('tab:0', 'done', 'second');
    expect(attention.shownAttention('0')).toEqual({ state: 'done', message: 'second' });
  });
});

describe('looking at a tab', () => {
  const onZero = () => ({ [PANE]: { terminals: ['0'] } });

  it('acknowledges the mark without changing the state', () => {
    const { attention, changes } = setup(onZero());
    attention.setAgent('r1', PANE, 'waiting');
    attention.setViewing(laptop, tabs('0'), true);
    expect(attention.shownAttention('0')).toBeUndefined();
    expect(attention.agentAttention('r1')).toMatchObject({ state: 'waiting', acked: true });
    expect(changes).toHaveLength(2);
    attention.setViewing(laptop, tabs('0'), true);
    expect(changes).toHaveLength(2);
  });

  it('does not count a window that is hidden or without focus', () => {
    const { attention } = setup(onZero());
    attention.setAgent('r1', PANE, 'waiting');
    attention.setViewing(laptop, tabs('0'), false);
    expect(attention.watched('0')).toBe(false);
    expect(attention.shownAttention('0')).toEqual({ state: 'waiting' });
  });

  it('shows a new state that arrives after the look', () => {
    const { attention } = setup(onZero());
    attention.setAgent('r1', PANE, 'done');
    attention.setViewing(laptop, tabs('0'), true);
    attention.setViewing(laptop, tabs('1'), true);
    attention.setAgent('r1', PANE, 'waiting');
    expect(attention.shownAttention('0')).toEqual({ state: 'waiting' });
  });

  it('takes a new state in a watched tab as seen, so nothing is pushed', () => {
    const { attention, entered } = setup(onZero());
    attention.setViewing(laptop, tabs('0'), true);
    attention.setAgent('r1', PANE, 'waiting');
    expect(attention.shownAttention('0')).toBeUndefined();
    expect(entered()).toEqual([]);
  });

  it('keeps an agent state hidden when it is only repeated after the look', () => {
    const { attention } = setup(onZero());
    attention.setAgent('r1', PANE, 'waiting');
    attention.setViewing(laptop, tabs('0'), true);
    attention.setViewing(laptop, [], false);
    attention.setAgent('r1', PANE, 'waiting');
    expect(attention.shownAttention('0')).toBeUndefined();
  });

  it('marks and pushes a second permission request once the first was seen', () => {
    const { attention, entered } = setup(onZero());
    attention.setAgent('r1', PANE, 'waiting', 'Permission: Bash', { asks: true });
    attention.setAgent('r1', PANE, 'waiting', 'Permission: Edit', { asks: true });
    expect(entered()).toHaveLength(1);
    attention.interact({ id: '0' });
    // The notification that follows a request only repeats it.
    attention.setAgent('r1', PANE, 'waiting', 'Claude needs your permission');
    expect(attention.shownAttention('0')).toBeUndefined();
    attention.setAgent('r1', PANE, 'waiting', 'Permission: Write', { asks: true });
    expect(attention.shownAttention('0')).toEqual({
      state: 'waiting',
      message: 'Permission: Write',
    });
    expect(entered()).toHaveLength(2);
  });

  it('marks a terminal signal again when it repeats after the look', () => {
    const { attention, changes, entered } = setup();
    attention.setViewing(laptop, tabs('0'), true);
    attention.setTerminal('0', 'bell');
    attention.setTerminal('0', 'bell');
    // The second bell changes nothing anyone sees.
    expect(changes).toHaveLength(1);
    attention.setViewing(laptop, [], false);
    attention.setTerminal('0', 'bell');
    expect(attention.shownAttention('0')).toEqual({ state: 'bell' });
    attention.setTerminal('1', 'done', 'one');
    attention.interact({ id: '1' });
    attention.setTerminal('1', 'done', 'two');
    expect(attention.shownAttention('1')).toEqual({ state: 'done', message: 'two' });
    expect(entered()).toHaveLength(2);
  });

  it('is acknowledged by interaction with the pane', () => {
    const { attention, changes } = setup(onZero());
    attention.setAgent('r1', PANE, 'waiting');
    attention.interact({ id: '1' });
    expect(attention.shownAttention('0')).toEqual({ state: 'waiting' });
    attention.interact({ id: '0' });
    expect(attention.shownAttention('0')).toBeUndefined();
    expect(changes).toHaveLength(2);
    attention.interact({ id: '0' });
    expect(changes).toHaveLength(2);
  });

  it('stops counting a closed socket, and keeps counting the others', () => {
    const { attention } = setup();
    attention.setViewing(laptop, tabs('0'), true);
    attention.setViewing(phone, tabs('0'), true);
    attention.setViewing(laptop, [], false);
    expect(attention.watched('0')).toBe(true);
    attention.setViewing(phone, [], false);
    expect(attention.watched('0')).toBe(false);
    attention.setTerminal('0', 'done');
    expect(attention.shownAttention('0')).toEqual({ state: 'done' });
  });

  it('acknowledges a mark that a tmux switch brings into a watched tab', () => {
    const { attention, changes, places, entered } = setup({
      [PANE]: { terminals: [], session: 'work' },
    });
    attention.setViewing(laptop, tabs('0'), true);
    attention.setAgent('r1', PANE, 'waiting');
    expect(entered()).toMatchObject([{ terminals: [], session: 'work' }]);
    places[PANE] = { terminals: ['1'], session: 'work' };
    attention.placesChanged();
    expect(attention.shownAttention('1')).toEqual({ state: 'waiting' });
    places[PANE] = { terminals: ['0'], session: 'work' };
    attention.placesChanged();
    expect(attention.shownAttention('0')).toBeUndefined();
    expect(changes).toHaveLength(3);
  });
});

describe('forgetting', () => {
  it('drops a removed terminal’s own, tab and tty states, and names their cooldowns', () => {
    const { attention, changes, places } = setup({
      'tab:0': { terminals: ['0'] },
      'tty:pts/3': { terminals: ['0'] },
    });
    attention.setTerminal('0', 'bell');
    attention.setPlace('tab:0', 'waiting');
    attention.setPlace('tty:pts/3', 'done');
    attention.setAgent('r1', 'tty:pts/3', 'waiting');
    // The record is gone before this is called, so the tty resolves to nothing.
    delete places['tty:pts/3'];
    attention.forgetTerminal('0');
    expect(changes.at(-1)?.forgotten?.toSorted()).toEqual([
      'agent:r1',
      'tab:0',
      'term:0',
      'tty:pts/3',
    ]);
    // The id and the tty are recycled: the next terminal on them starts clean.
    places['tty:pts/3'] = { terminals: ['0'] };
    expect(attention.shownAttention('0')).toBeUndefined();
    expect(attention.places()).toEqual([]);
  });

  it('does not take a terminal for seen because the one that had its id is', () => {
    const { attention, nonces, entered } = setup();
    const old = [{ id: '1', nonce: 'aaaaaaaa' }, { id: '2' }];
    nonces['1'] = 'aaaaaaaa';
    attention.setViewing(laptop, old, true);
    expect(attention.watched('1')).toBe(true);
    attention.forgetTerminal('1');
    nonces['1'] = 'bbbbbbbb';
    expect(attention.watched('1')).toBe(false);
    expect(attention.watched('2')).toBe(true);
    attention.setTerminal('1', 'done', 'new');
    const mark = { state: 'done', message: 'new' };
    expect(attention.shownAttention('1')).toEqual(mark);
    expect(entered()).toMatchObject([{ source: 'term:1' }]);

    // A window that was offline meanwhile says what it still shows.
    attention.setViewing(phone, old, true);
    attention.interact(old[0]!);
    // It can also not know which terminal it is.
    attention.setViewing(laptop, tabs('1'), true);
    attention.interact({ id: '1' });
    attention.placesChanged();
    expect(attention.shownAttention('1')).toEqual(mark);

    attention.setViewing(phone, [{ id: '1', nonce: 'bbbbbbbb' }], true);
    expect(attention.shownAttention('1')).toBeUndefined();
  });

  it('counts what a window said before the server knew its tabs', () => {
    const { attention, nonces, entered } = setup();
    attention.setViewing(laptop, [{ id: '0', nonce: 'aaaaaaaa' }], true);
    expect(attention.watched('0')).toBe(false);
    nonces['0'] = 'aaaaaaaa';
    attention.setTerminal('0', 'done');
    expect(attention.shownAttention('0')).toBeUndefined();
    expect(entered()).toEqual([]);
  });

  it('lists the places it holds and drops everything at one that is gone', () => {
    const { attention, changes } = setup({ [PANE]: { terminals: ['0'] } });
    attention.setTerminal('1', 'bell');
    attention.setPlace(PANE, 'done');
    attention.setAgent('r1', PANE, 'waiting');
    expect(attention.places()).toEqual([PANE]);
    attention.forgetPlace(PANE);
    expect(attention.shownAttention('0')).toBeUndefined();
    expect(attention.agentAttention('r1')).toBeUndefined();
    expect(attention.places()).toEqual([]);
    expect(changes.at(-1)?.forgotten).toEqual([PANE, 'agent:r1']);
  });
});
