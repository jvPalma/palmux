// ── Output signals ────────────────────────────────────────────────────────────
// The two ways a program calls for the owner through its own output: BEL, and a
// notification OSC. A BEL also ends an OSC, so telling them apart takes the
// parser's state, which carries over from one chunk to the next.

export interface OutputSignal {
  state: 'bell' | 'done';
  message?: string;
}

// `string` is a DCS, SOS, PM or APC, whose content is of no interest here.
type State = 'ground' | 'esc' | 'csi' | 'osc' | 'string';

// The next character that matters in each state. A CSI goes on to its final byte or to what cuts it
// short, and a control before that, a BEL too, is inside it. `\x9c` is ST as one 8-bit control, which
// ends a string in xterm as well. What opens a sequence has such a form too: DCS, SOS, CSI, OSC, PM
// and APC, in that order.
const STOPS = {
  ground: /[\x07\x1b\x90\x98\x9b\x9d-\x9f]/g,
  csi: /[\x18\x1a\x1b\x40-\x7e\x80-\uffff]/g,
  osc: /[\x07\x18\x1a\x1b\x9c]/g,
  string: /[\x18\x1a\x1b\x9c]/g,
};

/** What is kept of one OSC; images and clipboard writes are OSCs of many megabytes. */
const OSC_MAX = 2048;

const STRING_INTRODUCERS = 'PX^_';

function notification(osc: string): OutputSignal | null {
  const [code, ...rest] = osc.split(';');
  let text: string | undefined;
  // `9;4;…` reports progress, not a notification. Without the second separator, 4 is a message.
  const isProgress = rest[0] === '4' && rest.length > 1;
  if (code === '9' && rest.length > 0 && !isProgress) text = rest.join(';');
  else if (code === '777' && rest[0] === 'notify') text = rest.slice(2).join(';') || rest[1];
  else return null;
  const message = text?.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
  return message ? { state: 'done', message } : { state: 'done' };
}

/**
 * One per terminal: feed it every chunk the shell prints, in order. What a terminal taken over had
 * `printed` before is read for the sequence it ends inside, and signals nothing.
 */
export function createOutputSignals(
  emit: (signal: OutputSignal) => void,
  printed = '',
): (data: string) => void {
  let state: State = 'ground';
  let osc = '';
  let isPast = true;

  const finishOsc = (): void => {
    const signal = notification(osc);
    osc = '';
    if (signal && !isPast) emit(signal);
  };

  /** The character after ESC. */
  const escaped = (char: string): State => {
    if (char === '\x18' || char === '\x1a') return 'ground';
    // Other controls and intermediate bytes leave the sequence open.
    if (char < '0') return 'esc';
    if (char === '[') return 'csi';
    if (char === ']') {
      osc = '';
      return 'osc';
    }
    return STRING_INTRODUCERS.includes(char) ? 'string' : 'ground';
  };

  const feed = (data: string): void => {
    let at = 0;
    while (at < data.length) {
      if (state === 'esc') {
        state = escaped(data.charAt(at++));
        continue;
      }
      const stop = STOPS[state];
      stop.lastIndex = at;
      const hit = stop.exec(data);
      const end = hit ? hit.index : data.length;
      if (state === 'osc') osc += data.slice(at, Math.min(end, at + OSC_MAX - osc.length));
      if (!hit) return;
      at = end + 1;
      const char = hit[0];
      // ESC ends an OSC as xterm does: it is the first half of the ST terminator.
      if (state === 'osc' && char !== '\x18' && char !== '\x1a') finishOsc();
      else if (char === '\x07' && !isPast) emit({ state: 'bell' });
      // An 8-bit control is ESC and the character 0x40 below it.
      if (char > '\x7f') state = escaped(String.fromCharCode(char.charCodeAt(0) - 0x40));
      else state = char === '\x1b' ? 'esc' : 'ground';
    }
  };
  feed(printed);
  isPast = false;
  return feed;
}
