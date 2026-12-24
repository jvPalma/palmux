import { describe, expect, it } from 'vitest';
import { createOutputSignals, type OutputSignal } from './output-signals';

const BEL = '\x07';
const ESC = '\x1b';
const ST = `${ESC}\\`;
/** ST as one 8-bit control, which xterm takes as well. */
const ST8 = '\x9c';
/** The introducer of an OSC as one 8-bit control. */
const OSC8 = '\x9d';
/** That of a CSI. */
const CSI8 = '\x9b';

/** What a terminal that printed `chunks` signalled. */
function signals(...chunks: string[]): OutputSignal[] {
  const out: OutputSignal[] = [];
  const feed = createOutputSignals((signal) => out.push(signal));
  for (const chunk of chunks) feed(chunk);
  return out;
}

const bell: OutputSignal = { state: 'bell' };

describe('BEL', () => {
  it('rings in plain output', () => {
    expect(signals(`ready${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}[1;31mred${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}(B${BEL}`)).toEqual([bell]);
  });

  it('is silent where it ends an OSC, and rings after it', () => {
    expect(signals(`${ESC}]0;title${BEL}`)).toEqual([]);
    expect(signals(`${ESC}]0;title${BEL}`, BEL)).toEqual([bell]);
    expect(signals(`${ESC}]0;title${ST}${BEL}`)).toEqual([bell]);
  });

  it('is silent inside a DCS or APC string', () => {
    expect(signals(`${ESC}Pq#0${BEL}${ST}`)).toEqual([]);
    expect(signals(`${ESC}_Ga=T;${BEL}${ST}`)).toEqual([]);
    expect(signals(`${ESC}Pq${ST}${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}Pq${ST8}${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}_Ga=T;${ST8}${BEL}`)).toEqual([bell]);
  });

  it.each([
    ['DCS', '\x90'],
    ['SOS', '\x98'],
    ['PM', '\x9e'],
    ['APC', '\x9f'],
  ])('is silent inside a %s that an 8-bit control opens', (_name, open) => {
    expect(signals(`${open}text${BEL}${ST}`)).toEqual([]);
    expect(signals(open, `text${BEL}${ST8}${BEL}`)).toEqual([bell]);
    expect(signals(`${open}text\x18${BEL}`)).toEqual([bell]);
  });

  it('rings after the 8-bit controls that open no string', () => {
    expect(signals(`\x85\x9b1m${ST8}${BEL}`)).toEqual([bell]);
  });

  it('is silent inside an escape sequence', () => {
    expect(signals(`${ESC}${BEL}]0;title${BEL}`)).toEqual([]);
  });

  it.each([
    ['ESC [', `${ESC}[`],
    ['its 8-bit form', CSI8],
  ])('is silent inside a CSI that %s opens, and rings after its final byte', (_name, open) => {
    expect(signals(`${open}3${BEL}1m`)).toEqual([]);
    expect(signals(open, BEL, '?25', `${BEL} `, `${BEL}h`, BEL)).toEqual([bell]);
    expect(signals(`${open}31`, `m${BEL}`)).toEqual([bell]);
    expect(signals(`${open}@${BEL}${open}~${BEL}`)).toEqual([bell, bell]);
  });

  it('rings after a CSI that was cut short', () => {
    expect(signals(`${ESC}[3\x18${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}[3\x1a${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}[3${ESC}[1${BEL}m${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}[3${ESC}]0;title${BEL}${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}[3${OSC8}0;title${BEL}${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}[3é${BEL}`)).toEqual([bell]);
  });
});

describe('OSC notifications', () => {
  it('takes OSC 9 as finished, with its text, whichever way it ends', () => {
    const done: OutputSignal = { state: 'done', message: 'Build finished' };
    expect(signals(`${ESC}]9;Build finished${BEL}`)).toEqual([done]);
    expect(signals(`${ESC}]9;Build finished${ST}`)).toEqual([done]);
    expect(signals(`${ESC}]9;Build finished${ST8}more output${BEL}`)).toEqual([done, bell]);
  });

  it('takes one that an 8-bit control opens as well', () => {
    const done: OutputSignal = { state: 'done', message: 'Build finished' };
    expect(signals(`${OSC8}9;Build finished${BEL}`)).toEqual([done]);
    expect(signals(`${OSC8}9;Build finished${ST}`)).toEqual([done]);
    expect(signals(`${OSC8}9;Build finished${ST8}more output${BEL}`)).toEqual([done, bell]);
    expect(signals(`plain ${OSC8}`, '9;Build ', `finished${BEL}`)).toEqual([done]);
    expect(signals(`${OSC8}0;title${BEL}`)).toEqual([]);
    expect(signals(`${OSC8}9;half\x18${BEL}`)).toEqual([bell]);
  });

  it('leaves the 9;4 progress form alone', () => {
    expect(signals(`${ESC}]9;4;1;50${BEL}`)).toEqual([]);
    expect(signals(`${ESC}]9;4;0${ST}`)).toEqual([]);
    expect(signals(`${OSC8}9;4;1;50${ST8}`)).toEqual([]);
  });

  it('takes the message 4, which is no progress without the field that follows it', () => {
    const done: OutputSignal = { state: 'done', message: '4' };
    expect(signals(`${ESC}]9;4${BEL}`)).toEqual([done]);
    expect(signals(`${OSC8}9;4${ST8}`)).toEqual([done]);
    expect(signals(`${ESC}]9;42;7${BEL}`)).toEqual([{ state: 'done', message: '42;7' }]);
    expect(signals(`${ESC}]9;4;${BEL}`)).toEqual([]);
  });

  it('takes the body of an OSC 777 notify, and no other OSC 777', () => {
    expect(signals(`${ESC}]777;notify;Title;Tests passed; 12 of 12${BEL}`)).toEqual([
      { state: 'done', message: 'Tests passed; 12 of 12' },
    ]);
    expect(signals(`${ESC}]777;notify;Title only${BEL}`)).toEqual([
      { state: 'done', message: 'Title only' },
    ]);
    expect(signals(`${ESC}]777;precmd${BEL}`)).toEqual([]);
  });

  it('gives no message for an empty one', () => {
    expect(signals(`${ESC}]9;${BEL}`)).toEqual([{ state: 'done' }]);
  });

  it('reads a sequence that arrives in pieces', () => {
    const done: OutputSignal = { state: 'done', message: 'Build' };
    expect(signals(ESC, ']9;Bu', `ild${BEL}`)).toEqual([done]);
    expect(signals(`${ESC}]9;Build${ESC}`, '\\')).toEqual([done]);
    expect(signals(`${ESC}]`, `0;t${BEL}`)).toEqual([]);
  });

  it('drops an OSC that CAN or SUB aborts, and goes back to plain output', () => {
    expect(signals(`${ESC}]9;half\x18${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}]9;half\x1a${BEL}`)).toEqual([bell]);
    expect(signals(`${ESC}Phalf\x18${BEL}`)).toEqual([bell]);
  });

  it('keeps only the start of an endless OSC', () => {
    const [signal, ...rest] = signals(`${ESC}]9;`, 'a'.repeat(100_000), 'b'.repeat(100_000), BEL);
    expect(rest).toEqual([]);
    expect(signal?.message).toMatch(/^a+$/);
    expect(signal?.message?.length).toBeLessThan(5000);
  });
});

describe('a terminal taken over with what it printed before', () => {
  /** What it signals as it prints `chunks` after `printed`. */
  const signalsAfter = (printed: string, ...chunks: string[]): OutputSignal[] => {
    const out: OutputSignal[] = [];
    const feed = createOutputSignals((signal) => out.push(signal), printed);
    for (const chunk of chunks) feed(chunk);
    return out;
  };

  it('says nothing of what was printed before', () => {
    expect(signalsAfter(`${BEL}${ESC}]9;old${BEL}`)).toEqual([]);
    expect(signalsAfter(`${ESC}]9;old${BEL}`, BEL)).toEqual([bell]);
  });

  it('goes on with the sequence that was printed in part', () => {
    expect(signalsAfter(`$ ${ESC}]9;Build`, ` finished${BEL}`)).toEqual([
      { state: 'done', message: 'Build finished' },
    ]);
    expect(signalsAfter(`${ESC}]0;ti`, `tle${BEL}`)).toEqual([]);
    expect(signalsAfter(`${ESC}]9;Build${ESC}`, '\\')).toEqual([]);
    expect(signalsAfter(ESC, `]9;Build${BEL}`)).toEqual([{ state: 'done', message: 'Build' }]);
    expect(signalsAfter(`${ESC}Pq#0`, `${BEL}${ST}${BEL}`)).toEqual([bell]);
    expect(signalsAfter(`${ESC}[3`, `${BEL}1m${BEL}`)).toEqual([bell]);
  });
});
