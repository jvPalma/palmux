// Entry point of the `palmux` command (`scripts/palmux` runs it with tsx).
import { addAbortSignal } from 'node:stream';
import { text } from 'node:stream/consumers';
import {
  askTmux,
  callerPlace,
  callerTerminal,
  claudeAbove,
  configAnswers,
  localPost,
  runCli,
  serverAddress,
} from './palmux-cli';

const argv = process.argv.slice(2);

const run = async (signal?: AbortSignal): Promise<number> => {
  const address = serverAddress();
  return runCli(argv, {
    env: process.env,
    cwd: process.cwd(),
    caller: () => callerTerminal(process.env),
    place: () => callerPlace(process.env, (args) => askTmux(args, signal)),
    claude: claudeAbove,
    input: () => text(signal ? addAbortSignal(signal, process.stdin) : process.stdin),
    post: localPost(address, signal),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    write: (chunk) => {
      process.stdout.write(chunk);
    },
    version: async () => (await import('./version')).APP_VERSION,
    address,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
};

/** What a hook has, counted from the start of this process; the rest of 1.5 s is its launcher's. */
const HOOK_MS = 1300;

if (argv[0] === 'agent-hook') {
  // Claude Code waits for this on every event, so nothing it needs may hold it up: not its input,
  // its config, a tmux or a server. It is no place for a warning about the config either.
  console.error = () => {};
  const deadline = new AbortController();
  setTimeout(() => deadline.abort(), HOOK_MS - performance.now());
  if (await configAnswers(deadline.signal)) await run(deadline.signal).catch(() => {});
  process.exit(0);
}
process.exitCode = await run();
