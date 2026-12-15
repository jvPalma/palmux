// Test fixture: acts as a handoff SUCCESSOR process. It inherits a PTY master fd
// at 3 and adopts it exactly the way the real handoff does, round-trips a command
// through the still-running shell, then writes the outcome to argv[2] as JSON.
//
// Run cross-process (not in the vitest process) because two libuv handles on one
// fd conflict — the whole point of the handoff is that the ORIGINAL owner is gone.

import { writeFileSync } from 'node:fs';
import { PtySession } from '../pty';
import { adoptTransport } from '../pty-transport';

const outPath = process.argv[2]!;
const session = new PtySession({
  transport: adoptTransport(3, Number(process.env['ADOPT_PID'] ?? '0')),
  cols: 80,
  rows: 24,
});

let got = '';
const client = {};
const noop = (): void => {};
session.attach(
  client,
  'handoff-test',
  (data) => {
    got += data;
  },
  noop,
  noop,
);
session.resizeClient(client, 100, 30);
session.write('echo SURVIVED=$MARK; echo SIZE=$(stty size)\n');

// Poll for the shell's answers: neither value appears in the echoed command.
const deadline = Date.now() + 8000;
const tick = setInterval(() => {
  const sameShell = got.includes('SURVIVED=handoff-ok');
  const resized = got.includes('SIZE=30 100');
  if (!(sameShell && resized) && Date.now() < deadline) return;
  clearInterval(tick);
  writeFileSync(outPath, JSON.stringify({ sameShell, resized }));
  process.exit(0);
}, 100);
