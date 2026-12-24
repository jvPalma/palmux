// ── ntfy publisher ────────────────────────────────────────────────────────────
// Tells a phone that an agent or a program waits or has finished, when nobody
// looks at it. Attention decides what entered such a state; this sends it.

import type { AttentionChange } from './attention';

export interface NtfyConfig {
  url: string;
  topic: string;
  token?: string;
}

export interface NtfyPublisherDeps {
  ntfy: NtfyConfig;
  /** Where the owner reaches palmux; without it a notification has nothing to open. */
  publicUrl?: string;
  /** The title and nonce of a live terminal. */
  terminal(id: string): { title: string; nonce?: string } | undefined;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  log?: (line: string) => void;
}

const COOLDOWN_MS = 30_000;
const TIMEOUT_MS = 5_000;
const FAILURE_LOG_MS = 60_000;

const withoutSlash = (url: string): string => url.replace(/\/+$/, '');

/** An error's own message can quote a request header, and with it the token. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  if (error.name === 'TimeoutError') return 'timed out';
  const cause = error.cause as { code?: string } | undefined;
  return cause?.code ?? error.name;
}

/** Give it every attention change; it never rejects. */
export function createNtfyPublisher({
  ntfy,
  publicUrl,
  terminal,
  fetch = globalThis.fetch,
  now = Date.now,
  log = console.info,
}: NtfyPublisherDeps): (change: AttentionChange) => Promise<void> {
  const published = new Map<string, number>();
  let failureLoggedAt = -Infinity;

  const failed = (reason: string): void => {
    if (now() - failureLoggedAt < FAILURE_LOG_MS) return;
    failureLoggedAt = now();
    log(`palmux: ntfy publish failed: ${reason}`);
  };

  return async ({ entered, forgotten = [] }) => {
    for (const source of forgotten) published.delete(source);
    if (!entered) return;
    const { source, state, message, terminals, session } = entered;
    const at = now();
    if (at - (published.get(source) ?? -Infinity) < COOLDOWN_MS) return;
    published.set(source, at);

    const id = terminals[0];
    const shown = id === undefined ? undefined : terminal(id);
    const click =
      publicUrl && id !== undefined && shown?.nonce
        ? `${withoutSlash(publicUrl)}/?focus=${encodeURIComponent(id)}&n=${encodeURIComponent(shown.nonce)}`
        : undefined;
    try {
      const response = await fetch(`${withoutSlash(ntfy.url)}/`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(ntfy.token ? { authorization: `Bearer ${ntfy.token}` } : {}),
        },
        body: JSON.stringify({
          topic: ntfy.topic,
          title: shown?.title || (session ? `tmux ${session}` : 'palmux'),
          message: message ?? state,
          tags: ['palmux'],
          ...(click ? { click } : {}),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) failed(`HTTP ${response.status}`);
      // Unread, the body would keep the connection from being used again.
      await response.body?.cancel();
    } catch (error) {
      failed(reasonOf(error));
    }
  };
}
