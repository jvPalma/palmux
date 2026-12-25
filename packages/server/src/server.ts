// ── HTTP + WebSocket server ────────────────────────────────────────────────────
//
// Fastify hosts the built client and guards everything behind the session
// cookie; a raw `ws` server handles the /ws upgrade and bridges each socket to
// its own PTY. Text frames are the JSON protocol; binary frames are raw bytes.

import { createReadStream, existsSync, mkdirSync, watch } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyFormbody from '@fastify/formbody';
import fastifyStatic from '@fastify/static';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  dynamicThemes,
  encodeServerMessage,
  forgivingOrder,
  isEmbeddableUrl,
  isScmAlgorithm,
  isScmGroup,
  isTabId,
  isTabKind,
  isWindowId,
  nextFreeId,
  normalizeOrder,
  parseClientMessage,
  fileReviewUrl,
  parseReviewUrl,
  registerDynamicThemes,
  reviewUrl,
  type ClientMessage,
  type CliResultMessage,
  type JsonObject,
  type ScmCommentList,
  type ShownTab,
  type TabGroup,
  type TabKind,
  type TabMeta,
  type UpdatingMessage,
  type WebAppLink,
} from '@palmux/shared';

declare module 'fastify' {
  interface FastifyInstance {
    /** Broadcast a self-update stage to every connected client. */
    broadcastUpdating(stage: UpdatingMessage['stage'], version?: string): void;
    /** Close every live WebSocket. Must run before app.close() — see index.ts. */
    closeSockets(): void;
    /** Tell every client a project's review comments reached `rev` (see scm-comments.ts). */
    broadcastScmComments(repo: string, rev: number): void;
    /** The open data socket attached to terminal `id`, if any. */
    terminalSocket(id: string): WebSocket | undefined;
    /** A window's `cliResult` arrived on `ws`; resolves the CLI request it answers (cli-api.ts). */
    cliAnswered(ws: WebSocket, msg: CliResultMessage): void;
  }
}
import {
  SESSION_COOKIE,
  type AuthConfig,
  authPageHtml,
  isRequestAuthed,
  safeNext,
  secretEquals,
} from './auth';
import { configDir, loadExtraKeys, loadSettings, saveExtraKeys, saveSettings } from './config';
import { buildShellEnv, prepareRestoreRing, PtySession } from './pty';
import {
  failedSpawn,
  keyOf,
  type HostedSession,
  type PtyHostClient,
  type PtyHostMode,
  type SessionKey,
} from './pty-host-client';
import { localPtyHost } from './pty-host-local';
import { themeIdFrom, writeThemeExport } from './theme-export';
import { APP_VERSION } from './version';
import { discoverThemes, watchThemes } from './theme-files';
import {
  WEBPROXY_PREFIX,
  parseProxyPath,
  sanitizeRequestHeaders,
  sanitizeResponseHeaders,
  targetFromReferer,
  upstreamUrl,
} from './webproxy';
import { importTheme } from './theme-import';
import {
  createGroupsStore,
  createTabsStore,
  isGen,
  type GroupsStore,
  type PersistedGroup,
  type PersistedTab,
  type TabsStore,
} from './tabs-store';
import { randomBytes } from 'node:crypto';
import { saveUpload } from './upload';
import { dictate, DictationError } from './dictate';
import {
  audioStream,
  findAudio,
  parseRange,
  listTranscripts,
  readAudioFile,
  saveAudio,
  saveTranscript,
} from './transcripts';
import {
  captureProcess,
  createHintStore,
  createRestoreStore,
  quoteArgv,
  ttyOf,
  type HintStore,
  type RestoreStore,
  type SessionSnapshot,
} from './session-restore';
import { bundleZip, contentDisposition, resolveDownload } from './download';
import { listMdDir, readMdFile } from './markdown';
import { deletePaths, listDir } from './files';
import { readTextFile, writeTextFile } from './file-rw';
import { openRegular, openViewable, sendOpened } from './file-raw';
import {
  ScmCommentError,
  createComment,
  deleteAllComments,
  deleteComment,
  latestRev,
  listComments,
  updateComment,
} from './scm-comments';
import { checkRepo, resolveRepo, scmFail, type ScmFailure } from './scm-git';
import { discardPaths, discardReceiptSize, restoreDiscard } from './scm-discard';
import {
  restoreReceipt,
  stageFile,
  stagePaths,
  unstageFile,
  unstagePaths,
  type BatchWrite,
  type WriteResult,
} from './scm-index';
import { readSnapshot } from './scm-snapshot';
import { getStatus } from './scm-status';
import { openImage } from './image-file';
import { themedManifest } from './manifest';
import { registerConfigFileRoutes } from './config-file';
import { registerCliRoutes } from './cli-api';
import { registerPortsRoutes } from './ports';
import { discoverFonts } from './fonts';
import { isTmuxSessionName, listTmuxSessions, tmuxAttachCommand } from './tmux';
import { AGENT_DOC_PATHS, registerAgentDocs } from './agent-docs';
import { registerAgentRoutes } from './agent-routes';
import {
  createAgentSessions,
  paneKey,
  paneOfKey,
  type AgentSessions,
  type AgentTerminal,
} from './agent-sessions';
import { createAttention, type Attention, type PlaceView } from './attention';
import { createNtfyPublisher } from './notify-ntfy';
import { createOutputSignals, type OutputSignal } from './output-signals';
import { listScmFiles } from './scm-files';
import { createTmuxClients, every, type Every, type TmuxClients } from './tmux-clients';
import { ipAllowed, wsOriginAllowed } from './net-rules';
import { appConfigPath, type AppConfig } from './app-config';
import type { FontInfo } from '@palmux/shared';

function resolveClientDir(): string {
  const override = process.env['PALMUX_CLIENT_DIR'];
  if (override) return override;
  return fileURLToPath(new URL('../../client/dist', import.meta.url));
}

// A same-origin rejection is indistinguishable from "the app is broken" in the
// browser — the socket just closes — so it has to say what to do about it. One
// line per distinct Origin (a rejected handshake is retried by the client's
// reconnect loop, and a hostile one can be sent in a flood), capped so a stream
// of junk origins cannot grow the set without bound.
const rejectedOrigins = new Set<string>();
function warnOriginRejected(origin: string | undefined, host: string | undefined): void {
  const key = `${origin ?? '(none)'} \u2192 ${host ?? '(none)'}`;
  if (rejectedOrigins.has(key) || rejectedOrigins.size >= 20) return;
  rejectedOrigins.add(key);
  console.error(
    `palmux: refused a WebSocket from Origin ${origin ?? '(none)'} — it does not match the ` +
      `requested host ${host ?? '(none)'}. If this is your own reverse proxy rewriting Host, ` +
      `add the origin to "allowedOrigins" in ${appConfigPath()}.`,
  );
}

// ── Tab registry ──────────────────────────────────────────────────────────────
//
// Every workspace slot is a tab; only `terminal` tabs own a PTY (spawned on
// first attach, exactly as sessions always worked). Non-terminal tabs are pure
// metadata: they exist, persist, and broadcast, but no process backs them.
// Shared by the ws bridge and the HTTP routes so all see the same live tabs.

interface TabRecord {
  kind: TabKind;
  name?: string;
  color?: string;
  url?: string;
  /** Terminals only: which terminal this is. Ids are recycled, a gen never. */
  gen?: string;
  /**
   * A terminal 1.4 saved, until both its files hold `gen`: the snapshot is `tagged` first, and only
   * then the tab is saved with it. See `upgrade14`.
   */
  upgrade?: 'untagged' | 'tagged';
  pty?: PtySession;
  /** Set until the shell asked for runs or has failed to start. */
  starting?: Promise<OpenedTerminal>;
  /** What was typed for the shell that starts, by whom, and how many more bytes it may be. */
  early?: { text: string; room: number; from?: EarlyClient };
  /** What its shell starts with, until one has run: that can be under another server. */
  command?: string;
  /** When the shell started, if this server started it. */
  spawnedAt?: number;
  /** Tab-group membership (isGroupId). Independent of name/color. */
  groupId?: string;
  /**
   * The detached window holding this tab (isWindowId); absent = the main window.
   * Memory only, on purpose: `persist` never writes it, so a restart releases every
   * tab and each window reclaims its own on reconnect.
   */
  window?: string;
  /** A preview tab: review, or url-bearing editor. The next open may replace it. */
  preview?: true;
  /** The id this tab replaced in place; emitted by `tabs()`, never persisted. */
  replaces?: string;
  /**
   * The pty's controlling tty (`pts/16`), captured while the process is ALIVE.
   * `ttyOf` reads /proc/<pid>/fd/0, which is gone the instant the shell exits,
   * so the exit path could otherwise never find the hint file to clear.
   */
  tty?: string;
}

/** What an attach gets: the terminal with its shell running, or why there is none. */
export type OpenedTerminal = { pty: PtySession } | { error: string };

/** What an attach asks of the terminal it creates. */
/** The id of the terminal a window names: the one it gives where that is right, else by the nonce. */
const idOfNamed = (
  asked: { id: string; nonce?: string | undefined },
  registry: Pick<SessionRegistry, 'tabs'>,
): string => {
  const named = registry.tabs().filter(({ nonce }) => nonce !== undefined && nonce === asked.nonce);
  return named.some(({ id }) => id === asked.id) ? asked.id : (named[0]?.id ?? asked.id);
};

/** The same pane on another connection. A client with no key is never the same as any. */
const isSameClient = (key: string, other: string): boolean => key !== '' && key === other;

/** The one client that types for a shell that starts, as one types into a shell that runs. */
interface EarlyClient {
  readonly key: string;
  /** Another one has taken its place, or the same one on a new connection. */
  readonly onEvict: (byTheSameClient: boolean) => void;
}

export interface SpawnWish {
  /** Which terminal it is, where the window that asks for it has named it. */
  gen?: string;
  command?: string;
  window?: string;
}

interface GroupMeta {
  name?: string;
  color: string;
}

/** Metadata for a group op (create/update); all fields optional. */
export interface GroupPatch {
  name?: string;
  color?: string;
  addIds?: string[];
  removeIds?: string[];
  dissolve?: boolean;
  order?: string[];
}

// Palette color NAMES a color-less group cycles through (matches the client's
// TAB_COLORS / --tab-c-* accents). Kept here so the server can assign a default.
const GROUP_DEFAULT_COLORS = [
  'blue',
  'green',
  'peach',
  'mauve',
  'teal',
  'yellow',
  'pink',
  'sky',
  'red',
  'lavender',
  'maroon',
  'gray',
];

/**
 * The one spelling of a review url: its group prefix plus an absolute top with
 * `//`, `.`, `..` and a trailing slash resolved, the way the file routes name a
 * path. Null for anything else. Two spellings of one project must not become two
 * tabs.
 */
function canonicalReviewUrl(url: string): string | null {
  const parsed = parseReviewUrl(url);
  if (!parsed || parsed.top.includes('\0')) return null;
  const top = resolve(parsed.top);
  return parsed.file !== undefined
    ? fileReviewUrl(parsed.group, top, parsed.file)
    : reviewUrl(parsed.group, top);
}

/** Only a review and an editor on a file can be a preview. */
function canBePreview(kind: TabKind, url: string | undefined): boolean {
  return kind === 'review' || (kind === 'editor' && !!url);
}

export interface CreateTabSpec {
  kind: TabKind;
  url?: string;
  name?: string;
  color?: string;
  /** Detached window to create the tab in (isWindowId); absent = the main window. */
  window?: string;
  /** Open as a preview; honoured for `review` and url-bearing `editor` only. */
  preview?: true;
}

export interface UpdateTabPatch {
  name?: string;
  color?: string;
  url?: string;
  /** `false` pins a preview tab. */
  preview?: false;
}

export interface SessionRegistry {
  /**
   * The PTY of terminal tab `id`, creating the tab and starting its shell if needed. It does not
   * wait: the shell of a new one may not run yet, or may fail to start. An attach uses `open`.
   *
   * `spawn` is for the terminal this call creates under a NEW id, and says nothing to one that is
   * there already, running or dormant.
   *
   * `spawn.command` is typed into its first shell that runs, whichever later call starts that one.
   * It rides the /ws attach rather than a control message because the attach IS the spawn trigger:
   * a separate message travels on a different socket and could lose the race with it.
   *
   * `spawn.window` claims the tab for a detached window, before the first broadcast that lists it.
   * Later its owner changes only through `setWindow`.
   */
  get(id: string, spawn?: SpawnWish): PtySession;
  /**
   * `get`, answered once the shell runs. After an error the tab stays, and the next call tries again.
   * A connection to the host that is lost meanwhile leaves the promise pending: `onReady` says when to
   * ask again.
   */
  open(id: string, spawn?: SpawnWish): Promise<OpenedTerminal>;
  /**
   * The id to open the terminal `gen` under, which a window names as it asks for it: its own where it
   * is there already, so asking again never makes a second one, else `wanted` where that is free, else
   * the lowest free one. Undefined for one that was closed or has ended.
   */
  place(gen: string, wanted: string): string | undefined;
  /**
   * Takes what is typed for the shell that starts under `id` now, and for no later one: it gets all
   * of it once, as it starts, also where the pane has left by then. Undefined where none starts.
   * `from` takes the place of the client that did so before it, as an attach to a running shell does.
   */
  earlyInput(
    id: string,
    from: EarlyClient,
  ): { add: (input: string) => void; leave: () => void } | undefined;
  /** Whether another client than `key` waits for the shell that starts under `id`. */
  awaitedByOther(id: string, key: string): boolean;
  /** False until the shells of the host are known, at boot and after a lost connection. */
  ready(): boolean;
  /** Answers once the registry is ready, or false after `ms`. */
  whenReady(ms: number): Promise<boolean>;
  /** Fired each time the registry becomes ready with a host it was not ready with before. */
  onReady(cb: () => void): void;
  /**
   * Reads the saved tabs, unless they were read before. While a file is there and cannot be read it
   * is tried again every second, until `suspend` or `beginShutdown`: the tabs are not known to be
   * gone.
   */
  load(): Promise<void>;
  /**
   * Takes over the shells `client` holds and becomes ready. The answer is a promise when shells
   * have to be renamed or the saved tabs to be read first. False: nothing changed, and the
   * inventory has to be read again.
   */
  adopt(client: PtyHostClient): true | Promise<boolean>;
  /** The connection to the host was lost: nothing is saved, published or started until `adopt`. */
  suspend(): void;
  /** Answers once every host that reported ended shells was told to forget them. */
  forgotten(): Promise<void>;
  /** Where the shells live; null while the registry is not ready. */
  hostMode(): PtyHostMode | null;
  has(id: string): boolean;
  kill(id: string): void;
  ids(): string[];
  titles(): { [id: string]: string };
  /** Full tab metadata for the `sessions` broadcast. */
  tabs(): TabMeta[];
  /** Tab groups, strip-ordered (each group's position = its first member's). */
  groups(): TabGroup[];
  /** The kind of a live tab, or undefined when no tab exists at `id`. */
  kindOf(id: string): TabKind | undefined;
  /**
   * Create a tab at the lowest free id. Null = invalid spec (web without url, a
   * review url that is not `changes:`/`staged:` + an absolute path). A review
   * whose canonical url is already open answers that tab's id and creates nothing.
   */
  createTab(spec: CreateTabSpec): string | null;
  /**
   * Patch tab metadata; empty-string name/color clears. False = no such tab. A url
   * the kind refuses, or a review url another tab holds, is ignored.
   */
  updateTab(id: string, patch: UpdateTabPatch): boolean;
  /**
   * Swap the preview tab `id` for `spec` in ONE operation (one `onListChanged`). Same kind
   * keeps the id; another kind allocates a new id at `id`'s place in the order and the new
   * tab carries `replaces: id`. When `id` is missing, pinned or held by another window than
   * `senderWindow`, it opens a new preview like `createTab`. Null = invalid spec.
   */
  replaceTab(
    id: string,
    spec: { kind: 'editor' | 'review'; url: string },
    senderWindow: string | undefined,
  ): string | null;
  /**
   * Apply a new display order (forgiving permutation: unknown ids ignored,
   * omitted known ids appended in prior relative order). False = no change.
   */
  reorder(ids: string[]): boolean;
  /** Create a group from known tab ids (default color if omitted). Null = no
   *  known members. Joining tabs leave any prior group (at most one each). */
  groupCreate(ids: string[], meta: { name?: string; color?: string }): string | null;
  /** Mutate a group (name/color/add/remove/dissolve/order), forgiving. False =
   *  unknown group or no effective change. */
  groupUpdate(id: string, patch: GroupPatch): boolean;
  /**
   * Set (or, for null, clear) the detached window holding each known id; unknown
   * ids are ignored. True = some tab's owner changed. Persists and broadcasts
   * nothing: ownership is memory-only, and the caller broadcasts once per move.
   */
  setWindow(ids: string[], window: string | null): boolean;
  /** Ids of the tabs a detached window holds, in strip order. */
  tabsOfWindow(wid: string): string[];
  /** The detached window holding `id`; undefined for the main window or an unknown id. */
  windowOf(id: string): string | undefined;
  /** Whether `id` is still the tab that was listed with `nonce`, which only a terminal has. */
  isCurrent(tab: ShownTab): boolean;
  /** The live terminal whose shell is on `tty` (`pts/16`, as `ttyOf` names it); the `palmux` CLI's join key. */
  terminalOnTty(tty: string): string | undefined;
  /** The PTY of terminal `id` while its shell runs. It never starts one, as `get` does. */
  running(id: string): PtySession | undefined;
  /** What an agent in terminal `id` is reached through, while its shell runs. */
  terminal(id: string): AgentTerminal | undefined;
  /** Fired when the program in a listed terminal calls for the owner through its output. */
  onOutputSignal(cb: (id: string, signal: OutputSignal) => void): void;
  /**
   * Fired when the record of a terminal is removed, with the tty its shell was on. The list without
   * it is not on disk yet: `onListChanged` or `onReady` follows once it is.
   */
  onTerminalRemoved(cb: (id: string, tty: string | undefined) => void): void;
  /** Fired when the tab list or any tab's metadata changes. */
  onListChanged(cb: () => void): void;
  /** Fired on every title change; the subscriber coalesces. */
  onTitleChanged(cb: () => void): void;
  /**
   * Write a cold-start snapshot (cwd + the foreground command) for every live
   * terminal. Called periodically and on shutdown, because a reboot, and any end of
   * the PTY host, leaves shells that are unrecoverable.
   *
   * `includeRing` adds the replay buffer, which is ~4 orders of magnitude
   * bigger than the rest of the record and is ONLY what a terminal shows, never
   * what it is running. The periodic tick leaves it out: a program that keeps
   * its own state (tmux, screen) is fully restored by the command alone, and
   * rewriting half a megabyte per tab per minute to buy back scrollback after a
   * power cut is not a trade worth making. Shutdown — the overwhelmingly common
   * case, and the one where accuracy matters — writes it.
   */
  snapshotForRestore(includeRing?: boolean): number;
  /**
   * Announce that the process is stopping, BEFORE the final snapshot. Without a PTY
   * host every shell is about to exit, and those exits must not be read as "the user
   * closed this tab" — that is the one case whose snapshot has to survive.
   */
  beginShutdown(): void;
}

/** The snapshot of a younger shell may still be better than anything it could be captured with. */
const YOUNG_SHELL_MS = 5000;
/** How much may be typed before a shell runs, in bytes. */
const EARLY_INPUT_MAX = 64 * 1024;
const FLUSH_RETRY_MS = 2000;
const LOAD_RETRY_MS = 1000;
/** How many terminals that are gone are remembered. A window asks again within seconds. */
const GONE_MAX = 1000;

const newGen = (): string => randomBytes(4).toString('hex');

/**
 * Tabs, their order and groups, and the shells behind the terminals among them. `host` owns those
 * shells. Null starts the registry without one: it reads and publishes nothing before `adopt`.
 */
export function createSessionRegistry(
  cfg: AppConfig,
  store: TabsStore = createTabsStore(),
  groupsStore: GroupsStore = createGroupsStore(),
  initialHost: PtyHostClient | null = localPtyHost(),
  restoreStore: RestoreStore = createRestoreStore(),
  hints: HintStore = createHintStore(),
): SessionRegistry {
  const tabs = new Map<string, TabRecord>();
  const restoreEnabled = cfg.restoreSessions;
  // Set once, on the way out. It is what tells the exit path apart from the two
  // situations that look identical to it: a shell the user quit (its snapshot is
  // garbage — the id will be recycled) and a shell the SERVER is killing on
  // shutdown (its snapshot is the whole point of session restore).
  let shuttingDown = false;
  // Tab groups: id → metadata. Restored from the SIDECAR groups.json; a tab's
  // groupId is kept below only if its group survives here (dangling self-heals).
  const groups = new Map<string, GroupMeta>();
  // Display order, decoupled from id: tabs.json's ARRAY ORDER is the persisted
  // order (`loadTabs` iterates it), new tabs append, reorder() permutes.
  // Ids/URLs stay stable identities; only this array moves.
  const order: string[] = [];

  /** The client whose inventory was taken over last; null while the registry is not ready. */
  let host: PtyHostClient | null = null;
  /** Counts `adopt` and `suspend`, so that a pass still waiting for a rename knows it is stale. */
  let pass = 0;
  /** The stores were read. */
  let loaded = false;
  let loading: Promise<void> | undefined;
  /** Gives up on reading them, while that still goes on. */
  let stopLoading: (() => void) | undefined;
  let loadFailed = false;
  /** The first inventory was taken over. */
  let booted = false;
  /** Closed terminals whose shell has not ended yet: in no list, and with a host still on disk. */
  const closing = new Map<string, { key: SessionKey; rec?: TabRecord }>();
  /** Ended shells their host still remembers, until the stores have lost their tab for good. */
  const unforgotten = new Map<string, { key: SessionKey; client: PtyHostClient }>();
  /** The shells of this client whose end was handled: it can be told twice. */
  const ended = new Set<string>();
  /**
   * The gens of the terminals that were closed or have ended, oldest first. A window that lost the
   * answer to its request asks again, and must not get a new terminal for one that is gone.
   */
  const gone = new Set<string>();
  let flushRetry: ReturnType<typeof setTimeout> | undefined;

  /** What waits for the registry to be ready, or for a host to forget its ended shells. */
  const waiting = new Set<() => void>();
  const wake = () => {
    for (const check of [...waiting]) check();
  };
  const waitUntil = (done: () => boolean, ms?: number): Promise<boolean> =>
    new Promise((settle) => {
      const finish = (ok: boolean) => {
        waiting.delete(check);
        clearTimeout(timer);
        settle(ok);
      };
      const check = () => {
        if (done()) finish(true);
      };
      const timer = ms === undefined ? undefined : setTimeout(() => finish(false), ms);
      timer?.unref();
      waiting.add(check);
      check();
    });

  let listChanged: () => void = () => {};
  let titleChanged: () => void = () => {};
  let becameReady: () => void = () => {};
  let outputSignal: (id: string, signal: OutputSignal) => void = () => {};
  let terminalRemoved: (id: string, tty: string | undefined) => void = () => {};

  const orderedIds = () => [...order];
  /** What others may see: nothing until an inventory has said which saved terminals still run. */
  const listedIds = () => (booted ? orderedIds() : []);
  /** The ids a shell that is closing, or whose tab may still be on disk, keeps from others. */
  const reservedIds = (): string[] =>
    host?.mode.type === 'process'
      ? [
          ...[...closing.values()].map(({ key }) => key.id),
          ...[...unforgotten.values()].map(({ key }) => key.id),
        ]
      : [];
  const freeId = () => nextFreeId([...order, ...reservedIds()]);
  const dropFromOrder = (id: string) => {
    const at = order.indexOf(id);
    if (at !== -1) order.splice(at, 1);
  };

  function groupIdOf(id: string): string | undefined {
    return tabs.get(id)?.groupId;
  }

  /** The review tab holding `url`, other than `except`. */
  function reviewTabHolding(url: string, except?: string): string | undefined {
    for (const [id, r] of tabs) {
      if (r.kind === 'review' && r.url === url && id !== except) return id;
    }
    return undefined;
  }

  function applyNormalizedOrder(): void {
    // The contiguity partition itself is the shared model (used identically by
    // the client's optimistic layer) — here it just re-partitions `order`.
    const norm = normalizeOrder(order, groupIdOf);
    order.length = 0;
    order.push(...norm);
  }

  function pruneEmptyGroups(): void {
    for (const gid of [...groups.keys()]) {
      let has = false;
      for (const r of tabs.values()) {
        if (r.groupId === gid) {
          has = true;
          break;
        }
      }
      if (!has) groups.delete(gid);
    }
  }

  function newGroupId(): string {
    let id: string;
    do {
      id = 'g' + randomBytes(4).toString('hex'); // 'g' + 8 hex → matches isGroupId
    } while (groups.has(id));
    return id;
  }

  /** Forgiving permutation of `order` from `ids` (known-first, omitted appended);
   *  does NOT persist/normalize — callers do. Returns whether `order` changed. */
  function applyForgivingOrder(ids: string[]): boolean {
    const next = forgivingOrder(order, ids, (id) => tabs.has(id));
    const same = next.length === order.length && next.every((id, i) => id === order[i]);
    order.length = 0;
    order.push(...next);
    return !same;
  }

  const persist = () => {
    // The next inventory saves everything again.
    if (!host) return;
    const out = orderedIds().map((id): PersistedTab => {
      const r = tabs.get(id)!;
      return {
        id,
        kind: r.kind,
        ...(r.name !== undefined ? { name: r.name } : {}),
        ...(r.color !== undefined ? { color: r.color } : {}),
        ...(r.url !== undefined ? { url: r.url } : {}),
        ...(r.groupId !== undefined ? { groupId: r.groupId } : {}),
        ...(r.preview ? { preview: true as const } : {}),
        ...(r.gen !== undefined && r.upgrade !== 'untagged' ? { gen: r.gen } : {}),
        ...(r.command !== undefined ? { command: r.command } : {}),
      };
    });
    // The next server has to end these. Their ids are not given out until they have ended.
    if (host.mode.type === 'process') {
      for (const { key } of closing.values()) out.push({ ...key, kind: 'terminal', closing: true });
    }
    store.save(out);
    const g: PersistedGroup[] = [...groups].map(([id, m]) => ({
      id,
      color: m.color,
      ...(m.name !== undefined ? { name: m.name } : {}),
    }));
    groupsStore.save(g);
  };

  /**
   * The tty of a terminal's shell. The capture at its start can lose the race with the child's dup2
   * of its tty, so a record without one reads it now, and keeps it for when the process is gone.
   */
  const ttyOfRecord = (rec: TabRecord): string | undefined => {
    if (rec.tty === undefined && rec.pty?.alive) rememberTty(rec, rec.pty.pid);
    return rec.tty;
  };

  const removeTab = (id: string) => {
    const rec = tabs.get(id);
    const tty = rec && ttyOfRecord(rec);
    tabs.delete(id);
    dropFromOrder(id);
    pruneEmptyGroups();
    if (rec?.kind !== 'terminal') return;
    gone.add(rec.gen!);
    const [oldest] = gone;
    if (gone.size > GONE_MAX) gone.delete(oldest!);
    terminalRemoved(id, tty);
  };

  /** `unreadable` for a snapshot that may well be there: nothing is known about it. */
  const savedSnapshot = (id: string): SessionSnapshot | 'unreadable' | null => {
    if (!restoreEnabled) return null;
    try {
      return restoreStore.load(id);
    } catch (error) {
      console.warn(`restore: the snapshot of terminal ${id} cannot be read: ${error}`);
      return 'unreadable';
    }
  };

  /**
   * The snapshot of this very terminal. One of another gen is of a terminal that had the id
   * before: using it would bring back a shell closed weeks ago in a new tab, so it is deleted.
   * A terminal whose own gen is on no disk yet has no other to be told from.
   */
  const ownSnapshot = (id: string, rec: TabRecord): SessionSnapshot | 'unreadable' | null => {
    const snap = savedSnapshot(id);
    if (!snap || snap === 'unreadable') return snap;
    if (snap.gen === rec.gen || rec.upgrade === 'untagged') return snap;
    restoreStore.forget(id);
    return null;
  };

  /**
   * Writes the gen of every terminal that 1.4 saved to the disk. The snapshot gets it first, so an
   * upgrade that stops between the two files goes on from the snapshot's. What cannot be read or
   * written stays as 1.4 left it, for the next call or the next server: a tab saved with a gen
   * disowns a snapshot without one.
   */
  function upgrade14(): void {
    const old = [...tabs].filter(([, rec]) => rec.upgrade);
    if (old.length === 0) return;
    const listed = new Map(old.map(([id, rec]) => [id, rec.gen]));
    for (const [id, rec] of old) {
      const snap = ownSnapshot(id, rec);
      if (snap === 'unreadable') continue;
      // It could not be read with the tabs. A shell that runs keeps the gen it was started with.
      if (snap?.gen !== undefined && !rec.pty) rec.gen = snap.gen;
      const tagged = !snap || snap.gen === rec.gen;
      if (tagged || restoreStore.save(id, { ...snap, gen: rec.gen! })) rec.upgrade = 'tagged';
    }
    persist();
    const saved = saveNow();
    // A window names the terminal by its gen, and is refused under the one it was told before.
    if (old.some(([id, rec]) => rec.gen !== listed.get(id))) listChanged();
    if (!saved) return;
    for (const [, rec] of old) if (rec.upgrade === 'tagged') delete rec.upgrade;
  }

  /**
   * Reads the stores: every tab comes back, a terminal without a shell. It writes nothing, because
   * the files are this server's only once it has taken an inventory over. False when one of them
   * cannot be read.
   */
  function loadTabs(): boolean {
    if (loaded) return true;
    let savedGroups: PersistedGroup[];
    let savedTabs: PersistedTab[];
    try {
      savedGroups = groupsStore.load();
      savedTabs = store.load();
    } catch (error) {
      if (!loadFailed) console.warn(`palmux: the tabs cannot be read, trying again: ${error}`);
      loadFailed = true;
      return false;
    }
    loaded = true;
    for (const g of savedGroups) {
      groups.set(g.id, { color: g.color, ...(g.name !== undefined ? { name: g.name } : {}) });
    }
    for (const t of savedTabs) {
      if (t.closing && t.gen !== undefined) {
        const key = { id: t.id, gen: t.gen };
        closing.set(keyOf(key), { key });
        continue;
      }
      const old = t.kind === 'terminal' && t.gen === undefined;
      const snap = old ? savedSnapshot(t.id) : null;
      const gen = old ? (snap !== 'unreadable' && snap?.gen) || newGen() : t.gen;
      tabs.set(t.id, {
        kind: t.kind,
        ...(t.name !== undefined ? { name: t.name } : {}),
        ...(t.color !== undefined ? { color: t.color } : {}),
        ...(t.url !== undefined ? { url: t.url } : {}),
        ...(t.preview === true ? { preview: true as const } : {}),
        ...(t.kind === 'terminal' && gen !== undefined ? { gen } : {}),
        ...(old ? { upgrade: 'untagged' as const } : {}),
        ...(t.command !== undefined ? { command: t.command } : {}),
        // Keep membership only if the group survived the sidecar restore.
        ...(t.groupId !== undefined && groups.has(t.groupId) ? { groupId: t.groupId } : {}),
      });
      order.push(t.id);
    }
    return true;
  }

  const load = (): Promise<void> => {
    if (loading) return loading;
    let stopped = shuttingDown;
    stopLoading = () => {
      stopped = true;
      loading = undefined;
      stopLoading = undefined;
      wake();
    };
    loading = (async () => {
      while (!stopped && !loadTabs()) await waitUntil(() => loaded || stopped, LOAD_RETRY_MS);
      if (!stopped) stopLoading = undefined;
    })();
    return loading;
  };

  /**
   * Drops what no shell and no tab stands behind any more. A terminal without a shell stays, as a
   * DORMANT tab that is listed, switchable, renamable and killable and starts a shell on attach,
   * only if it has something worth keeping: a name, a colour, a group, a command no shell of it has run
   * yet, or a restore snapshot, which is the most important kind, because it is what the terminal was
   * doing.
   */
  function dropLeftovers(): void {
    for (const [id, r] of tabs) {
      if (r.kind !== 'terminal' || r.pty) continue;
      const worthKeeping =
        r.name !== undefined ||
        r.color !== undefined ||
        r.groupId !== undefined ||
        r.command !== undefined;
      if (!worthKeeping && !ownSnapshot(id, r)) {
        tabs.delete(id);
        dropFromOrder(id);
      }
    }
    // The deaths that run no code — SIGKILL, a power cut — forget no snapshot, and
    // ids are recycled, so one left without its tab would be handed to a stranger.
    // The tty HINTS are the same, on pts numbers that WILL be handed out again: only
    // a shell that still runs keeps the one it advertised. See HintStore.sweep.
    if (!restoreEnabled) return;
    for (const id of restoreStore.ids()) {
      if (!tabs.has(id)) restoreStore.forget(id);
    }
    const swept = hints.sweep(liveTtys());
    if (swept) console.log(`restore: swept ${swept} stale tty hint(s)`);
  }

  const rememberTty = (rec: TabRecord, pid: number) => {
    const tty = ttyOf(pid);
    if (tty) rec.tty = tty;
  };

  /** Reads what the shell of `rec` prints. A closed one prints on, and its id may be another's. */
  const readSignals = (id: string, rec: TabRecord, printed?: Buffer): ((data: string) => void) =>
    createOutputSignals((signal) => {
      if (tabs.get(id) === rec) outputSignal(id, signal);
    }, printed?.toString('utf8'));

  /** Types what came while the shell of `rec` started, once it runs. */
  function typeEarly(rec: TabRecord): void {
    rec.pty?.write(rec.early?.text ?? '');
    delete rec.early;
  }

  /** A shell the host was already running becomes this tab's, with the screen it had. */
  function reattach(rec: TabRecord, client: PtyHostClient, id: string, from: HostedSession): void {
    const { gen, pid, cols, rows, ring, trimmed, modes, title } = from;
    rec.pty = new PtySession({
      transport: client.transport({ id, gen })!,
      cols,
      rows,
      scrollbackBytes: cfg.scrollbackBytes,
      ring,
      trimmed,
      modes,
      title,
      answerDa1: true,
      onOutput: readSignals(id, rec, ring),
    });
    rec.pty.onTitle(() => titleChanged());
    rememberTty(rec, pid);
    typeEarly(rec);
  }

  /** Whatever this shell left in memory and beside it. Never what a later tab of its id has. */
  function dropEnded(key: SessionKey, client: PtyHostClient): void {
    const name = keyOf(key);
    if (ended.has(name)) return;
    ended.add(name);
    unforgotten.set(name, { key, client });
    const current = tabs.get(key.id);
    const rec = current?.gen === key.gen ? current : closing.get(name)?.rec;
    // Shell exit closes the tab; the slot's name/color end with it.
    if (rec && rec === current) removeTab(key.id);
    closing.delete(name);
    if (!restoreEnabled) return;
    const snap = savedSnapshot(key.id);
    if (snap !== 'unreadable' && snap?.gen === key.gen) restoreStore.forget(key.id);
    if (rec?.tty) hints.clear(rec.tty);
  }

  /**
   * Writes the tabs now instead of on the stores' debounce, and tells the hosts to forget the ended
   * shells once their tabs are gone from the disk: a server that died in between would restore a
   * tab whose end nobody could tell it any more. False for a write that failed: it is tried again.
   */
  function saveNow(): boolean {
    clearTimeout(flushRetry);
    // Groups first: a tab may name one.
    if (!groupsStore.flush() || !store.flush()) {
      flushRetry = setTimeout(saveNow, FLUSH_RETRY_MS);
      flushRetry.unref();
      return false;
    }
    if (unforgotten.size === 0) return true;
    for (const { key, client } of unforgotten.values()) client.forget(key);
    unforgotten.clear();
    wake();
    return true;
  }

  /**
   * Every live shell of the host with no tab of its own, and the id it gets: its own, unless a
   * saved tab claims that. Every id either side names stays reserved for the whole pass.
   */
  function planRecovery(sessions: readonly HostedSession[]): Map<HostedSession, string> {
    const reserved = new Set([
      ...order,
      ...[...closing.values()].map(({ key }) => key.id),
      ...sessions.map(({ id }) => id),
    ]);
    const plan = new Map<HostedSession, string>();
    for (const session of sessions) {
      const known = closing.has(keyOf(session)) || tabs.get(session.id)?.gen === session.gen;
      if (session.exit || session.closing || known || !tabs.has(session.id)) continue;
      const id = nextFreeId([...reserved]);
      reserved.add(id);
      plan.set(session, id);
    }
    return plan;
  }

  /** Makes the inventory of `client` the shells of this registry, in one step. */
  function commit(client: PtyHostClient, renamed: ReadonlyMap<HostedSession, string>): void {
    // Of an earlier connection. The shells themselves run on.
    for (const rec of [...tabs.values(), ...[...closing.values()].map(({ rec }) => rec)]) {
      rec?.pty?.dispose();
      delete rec?.pty;
      delete rec?.starting;
    }
    ended.clear();
    host = client;
    store.resume();
    groupsStore.resume();
    const stillClosing = new Map<string, { key: SessionKey }>();
    let hasRunCommand = false;
    for (const session of client.sessions) {
      const key = { id: renamed.get(session) ?? session.id, gen: session.gen };
      const mine = tabs.get(key.id)?.gen === key.gen ? tabs.get(key.id) : undefined;
      if (session.exit) {
        dropEnded(key, client);
      } else if (session.closing || closing.has(keyOf(key))) {
        // The close was lost with a connection or a server: the tab must not come back.
        if (!session.closing) client.close(key);
        if (mine) removeTab(key.id);
        stillClosing.set(keyOf(key), { key });
      } else if (mine) {
        // It may have started just as the connection was lost.
        if (mine.command !== undefined) hasRunCommand = true;
        delete mine.command;
        reattach(mine, client, key.id, session);
      } else {
        const rec: TabRecord = { kind: 'terminal', gen: key.gen };
        tabs.set(key.id, rec);
        order.push(key.id);
        reattach(rec, client, key.id, session);
        console.info(`palmux: pty-host recovered session ${session.id} as tab ${key.id}`);
      }
    }
    closing.clear();
    for (const [name, entry] of stillClosing) closing.set(name, entry);
    if (!booted) dropLeftovers();
    booted = true;
    pruneEmptyGroups();
    applyNormalizedOrder();
    persist();
    client.onSessionExit((key) => {
      if (shuttingDown) return;
      dropEnded(key, client);
      persist();
      if (host) saveNow();
      listChanged();
    });
    upgrade14();
    if (hasRunCommand || unforgotten.size > 0) saveNow();
    wake();
    becameReady();
  }

  function adopt(client: PtyHostClient): true | Promise<boolean> {
    const current = ++pass;
    if (!loadTabs()) return load().then(() => loaded && current === pass && adopt(client));
    const plan = planRecovery(client.sessions);
    if (plan.size === 0) {
      commit(client, plan);
      return true;
    }
    return (async () => {
      for (const [session, id] of plan) {
        const result = await client.rename({ id: session.id, gen: session.gen }, id);
        if (!result.ok || current !== pass) return false;
      }
      commit(client, plan);
      return true;
    })();
  }

  // Start the shell of a terminal tab, rebuilding what was in it before a cold start:
  // same cwd, the previous screen replayed as scrollback, and whatever command
  // was in the foreground typed back in. The snapshot is kept: until a capture of the
  // new shell replaces it, it is all there is if this shell or its host dies early.
  const spawnInto = (id: string, rec: TabRecord): PtySession => {
    const client = host;
    if (!client) throw new Error('the terminals are not connected yet');
    upgrade14();
    // Without its gen on disk a terminal of 1.4 cannot be told from another. The next server would
    // take a shell that a host keeps for a stranger's, and start a second one here. Without a host
    // it would find the old snapshot unmarked, and type once more what this shell already ran.
    const unsaved = rec.upgrade !== undefined;
    const own = ownSnapshot(id, rec);
    const snap = own === 'unreadable' ? null : own;
    // A shell started beside a snapshot nobody could read would soon be captured over it.
    const refusal = unsaved
      ? 'the tab could not be saved'
      : own === 'unreadable'
        ? 'its saved state cannot be read'
        : null;
    const ring = snap?.ring
      ? prepareRestoreRing(
          Buffer.from(snap.ring, 'base64'),
          Math.min(cfg.scrollbackBytes, client.hostScrollbackBytes),
        )
      : Buffer.alloc(0);
    // Rendered here, not stored rendered: the snapshot keeps argv as an array so
    // quoting is applied at the last possible moment, by the one place that
    // knows the string is about to be typed into a shell.
    // An advertised `command` is used verbatim; a scraped argv is quoted.
    // A shell of this terminal has run where there is a snapshot: a command the tab still has is one
    // whose end was not saved.
    const command = snap ? snap.command || (snap.argv ? quoteArgv(snap.argv) : '') : rec.command;
    const key = { id, gen: rec.gen! };
    const size = { cols: 80, rows: 24 };
    const transport = refusal
      ? failedSpawn(refusal)
      : client.spawn({
          ...key,
          ...size,
          shell: cfg.shell || process.env['SHELL'] || '/bin/bash',
          cwd: snap?.cwd || cfg.cwd || homedir(),
          env: buildShellEnv(process.env, restoreEnabled ? hints.dir() : undefined, id, rec.gen),
          ...(ring.length ? { restoreRing: ring } : {}),
          ...(command ? { restoreCommand: command } : {}),
        });
    const pty = new PtySession({
      transport,
      ...size,
      scrollbackBytes: cfg.scrollbackBytes,
      ring,
      answerDa1: true,
      onOutput: readSignals(id, rec),
      ...(transport.restoreCommand ? { restoreCommand: transport.restoreCommand } : {}),
    });
    pty.onTitle(() => titleChanged());
    rec.pty = pty;
    delete rec.spawnedAt;
    delete rec.tty;
    rec.starting = new Promise((answer) => {
      transport.onPid(({ pid }) => {
        delete rec.starting;
        // Written now, or a server that takes over from a killed one types it again.
        if (rec.command !== undefined) {
          delete rec.command;
          persist();
          saveNow();
        }
        rec.spawnedAt = Date.now();
        rememberTty(rec, pid);
        // pts numbers are recycled, so a hint left by a PREVIOUS terminal on this
        // same tty would restore the wrong thing. Clearing here — before the shell
        // has even printed a prompt, let alone run anything — means every hint we
        // later read was written during this terminal's own life.
        if (restoreEnabled && rec.tty) hints.clear(rec.tty);
        if (tabs.get(id) === rec) typeEarly(rec);
        answer({ pty });
      });
      transport.onSpawnFailed((error) => {
        delete rec.starting;
        pty.dispose();
        delete rec.pty;
        // Closed before it started: no exit will free the id.
        if (closing.delete(keyOf(key))) persist();
        answer({ error });
      });
    });
    return pty;
  };

  /** The record `id` spawns into, made if there is none. */
  const terminalAt = (
    id: string,
    { gen = newGen(), command, window }: SpawnWish = {},
  ): TabRecord => {
    const existing = tabs.get(id);
    if (existing && existing.kind !== 'terminal') {
      // Programmer error — the ws bridge routes non-terminal attaches away.
      throw new Error(`tab ${id} is ${existing.kind}, not terminal`);
    }
    // A dormant terminal (restored, or created but not yet attached) keeps its
    // name/color; a brand-new id becomes a fresh terminal.
    if (existing) return existing;
    // As in `createTab`: what is saved under a free id is a stranger's, readable or not.
    if (restoreEnabled) restoreStore.forget(id);
    // `window` is set on the record BEFORE the first broadcast that lists it, so
    // a terminal born in a detached window never shows in the main one.
    const rec: TabRecord = {
      kind: 'terminal',
      gen,
      ...(command ? { command } : {}),
      ...(window !== undefined ? { window } : {}),
    };
    tabs.set(id, rec);
    order.push(id); // new tabs append — a recycled low id never jumps mid-strip
    persist();
    // The window sends the command once, so from here on this is the only place that has it.
    if (command) saveNow();
    listChanged();
    return rec;
  };

  /** The ttys palmux's live terminals are on — the only readable hints. */
  function liveTtys(): string[] {
    const out: string[] = [];
    for (const r of tabs.values()) {
      if (r.kind !== 'terminal' || !r.pty?.alive) continue;
      const tty = ttyOf(r.pty.pid);
      if (tty) out.push(tty);
    }
    return out;
  }

  // Kill a tab. It leaves the list at once; a shell behind it ends on its own time (the
  // host escalates to SIGKILL), and until then its id is not for another one to use.
  function killTab(id: string): void {
    const rec = tabs.get(id);
    if (!rec) return;
    // Closing a tab ends that session for good, so its restore snapshot goes
    // with it. Ids are RECYCLED (`/new` picks the lowest free one), and without
    // this the next tab to land on this id would silently resurrect the closed
    // session's command. Only on an explicit kill and a real exit — never while the
    // server is shutting down, i.e. right after the snapshots we actually want to
    // keep were written.
    restoreStore.forget(id);
    removeTab(id);
    const key = host && rec.pty?.alive ? { id, gen: rec.gen! } : undefined;
    if (key) {
      if (rec.tty) hints.clear(rec.tty);
      closing.set(keyOf(key), { key, rec });
    }
    persist();
    // On disk before anybody hears of it: a server that died with the close lost and nothing
    // saved would bring the closed tab back.
    if (host?.mode.type === 'process' || rec.command) saveNow();
    if (key) host?.close(key);
    listChanged();
  }

  // Idle-session eviction: reap terminal PTYs that have had no attached client
  // for longer than cfg.idleTimeoutMs. 0 disables it (the default — never reap).
  if (cfg.idleTimeoutMs > 0) {
    const period = Math.max(30_000, Math.floor(cfg.idleTimeoutMs / 4));
    const sweep = setInterval(() => {
      // A connection that was lost took the clients with it, not their interest.
      if (!host) return;
      const now = Date.now();
      for (const [id, rec] of tabs) {
        if (rec.kind !== 'terminal' || !rec.pty?.alive || rec.pty.pid === 0) continue;
        const empty = rec.pty.emptySince();
        if (empty !== null && now - empty >= cfg.idleTimeoutMs) killTab(id);
      }
    }, period);
    sweep.unref?.();
  }

  const running = (id: string): PtySession | undefined => {
    const pty = tabs.get(id)?.pty;
    // Until the host has answered there is no process, and without the host nobody knows of one.
    return host && pty?.alive && pty.pid !== 0 ? pty : undefined;
  };

  const registry: SessionRegistry = {
    get(id, spawn) {
      const rec = terminalAt(id, spawn);
      return rec.pty?.alive ? rec.pty : spawnInto(id, rec);
    },
    async open(id, spawn) {
      const rec = terminalAt(id, spawn);
      if (!rec.starting) {
        if (rec.pty?.alive) return { pty: rec.pty };
        // New for each start, so nothing meant for one that failed or was lost is typed later.
        rec.early = { text: '', room: EARLY_INPUT_MAX };
        spawnInto(id, rec);
      }
      return rec.starting!;
    },
    place(gen, wanted) {
      for (const [id, rec] of tabs) if (rec.gen === gen) return id;
      // A host still knows an ended shell by its gen for longer than the list is.
      if (gone.has(gen) || [...ended].some((name) => name.startsWith(gen))) return undefined;
      return tabs.has(wanted) || reservedIds().includes(wanted) ? freeId() : wanted;
    },
    awaitedByOther(id, key) {
      const from = tabs.get(id)?.early?.from;
      return from !== undefined && !isSameClient(from.key, key);
    },
    earlyInput(id, from) {
      const early = tabs.get(id)?.early;
      if (!early) return undefined;
      const last = early.from;
      early.from = from;
      last?.onEvict(isSameClient(last.key, from.key));
      const leave = () => {
        if (early.from === from) delete early.from;
      };
      const add = (input: string) => {
        // Once a frame does not fit, none after it does either: without the paste before it, a
        // command would be another one.
        const fitted = early.room >= 0;
        early.room -= Buffer.byteLength(input);
        if (early.room >= 0) early.text += input;
        else if (fitted) {
          console.warn(
            `palmux: input refused: over ${EARLY_INPUT_MAX} bytes before terminal ${id} started`,
          );
        }
      };
      return { add, leave };
    },
    ready: () => host !== null,
    whenReady: (ms) => waitUntil(() => host !== null, ms),
    onReady: (cb) => {
      becameReady = cb;
    },
    load,
    adopt,
    suspend() {
      pass++;
      host = null;
      stopLoading?.();
      // The files may be another server's by now.
      store.hold();
      groupsStore.hold();
      clearTimeout(flushRetry);
    },
    forgotten: () => waitUntil(() => unforgotten.size === 0).then(() => {}),
    hostMode: () => host?.mode ?? null,
    has: (id) => booted && tabs.has(id),
    snapshotForRestore(includeRing = false) {
      // Without the host nobody knows which shells still run, so what is saved stays.
      if (!restoreEnabled || !host) return 0;
      upgrade14();
      let saved = 0;
      for (const [id, r] of tabs) {
        if (r.kind !== 'terminal' || !r.pty?.alive || r.pty.pid === 0) continue;
        // A shell that just started has not brought back yet what its snapshot holds, and nobody
        // knows what one that cannot be read holds.
        const young =
          r.starting !== undefined || Date.now() - (r.spawnedAt ?? -Infinity) < YOUNG_SHELL_MS;
        const kept = ownSnapshot(id, r);
        if (kept === 'unreadable' || (young && kept)) continue;
        const scraped = captureProcess(r.pty.pid);
        if (scraped.gone) continue;
        const ring = includeRing ? r.pty.ringBytes() : null;
        // A hint the program advertised for this tty BEATS the /proc capture:
        // it is the only thing that can know what /proc structurally cannot,
        // such as which tmux session a client is on after a switch-client.
        const tty = ttyOf(r.pty.pid);
        const hint = tty ? hints.read(tty) : null;
        restoreStore.save(id, {
          at: Date.now(),
          gen: r.gen!,
          ...(scraped.cwd ? { cwd: scraped.cwd } : {}),
          ...(hint ?? (scraped.argv ? { argv: scraped.argv } : {})),
          ...(ring?.length ? { ring: ring.toString('base64') } : {}),
        });
        saved++;
      }
      // Cheap, and it keeps a long uptime from re-accumulating what the boot
      // sweep just cleared: this walk already knows every live terminal.
      hints.sweep(liveTtys());
      return saved;
    },
    beginShutdown() {
      shuttingDown = true;
      stopLoading?.();
    },
    kill: killTab,
    ids: listedIds,
    titles: () => {
      const titles: { [id: string]: string } = {};
      for (const [id, r] of tabs) if (r.pty?.title) titles[id] = r.pty.title;
      return titles;
    },
    tabs: () =>
      listedIds().map((id) => {
        const r = tabs.get(id)!;
        return {
          id,
          kind: r.kind,
          ...(r.name !== undefined ? { name: r.name } : {}),
          ...(r.color !== undefined ? { color: r.color } : {}),
          ...(r.url !== undefined ? { url: r.url } : {}),
          ...(r.pty?.title ? { title: r.pty.title } : {}),
          ...(r.groupId !== undefined ? { groupId: r.groupId } : {}),
          ...(r.window !== undefined ? { window: r.window } : {}),
          ...(r.preview ? { preview: true as const } : {}),
          ...(r.replaces !== undefined ? { replaces: r.replaces } : {}),
          ...(r.kind === 'terminal' && r.gen !== undefined ? { nonce: r.gen } : {}),
        };
      }),
    setWindow(ids, window) {
      let changed = false;
      for (const id of ids) {
        const r = tabs.get(id);
        if (!r || r.window === (window ?? undefined)) continue;
        if (window === null) delete r.window;
        else r.window = window;
        changed = true;
      }
      return changed;
    },
    tabsOfWindow: (wid) => orderedIds().filter((id) => tabs.get(id)?.window === wid),
    windowOf: (id) => tabs.get(id)?.window,
    isCurrent({ id, nonce }) {
      const rec = tabs.get(id);
      return rec !== undefined && nonce === (rec.kind === 'terminal' ? rec.gen : undefined);
    },
    terminalOnTty(tty) {
      for (const [id, r] of tabs) {
        if (r.kind !== 'terminal' || !r.pty?.alive) continue;
        if (ttyOfRecord(r) === tty) return id;
      }
      return undefined;
    },
    running,
    terminal(id) {
      const pty = running(id);
      if (!pty) return undefined;
      return { pid: pty.pid, tty: ttyOfRecord(tabs.get(id)!), write: (data) => pty.write(data) };
    },
    onOutputSignal: (cb) => {
      outputSignal = cb;
    },
    onTerminalRemoved: (cb) => {
      terminalRemoved = cb;
    },
    groups: () => {
      const out: TabGroup[] = [];
      const seen = new Set<string>();
      for (const id of listedIds()) {
        const g = tabs.get(id)?.groupId;
        if (!g || seen.has(g)) continue;
        const meta = groups.get(g);
        if (!meta) continue;
        seen.add(g);
        out.push({
          id: g,
          color: meta.color,
          ...(meta.name !== undefined ? { name: meta.name } : {}),
        });
      }
      return out;
    },
    kindOf: (id) => (booted ? tabs.get(id)?.kind : undefined),
    createTab(spec) {
      // A web tab needs a url, and it MUST be embeddable — reject javascript:/
      // data:/protocol-relative so a hostile frame can't be stored + rebroadcast
      // + rendered into an iframe src on every client.
      if (spec.kind === 'web' && !(spec.url && isEmbeddableUrl(spec.url))) return null;
      // A review tab is identified by its canonical url: a second create for a
      // review that is already open answers the existing tab. This is the
      // cross-window backstop; a client selects a live review itself.
      let reviewKey: string | undefined;
      if (spec.kind === 'review') {
        const canonical = spec.url === undefined ? null : canonicalReviewUrl(spec.url);
        if (canonical === null) return null;
        const open = reviewTabHolding(canonical);
        if (open !== undefined) return open;
        reviewKey = canonical;
      }
      // A markdown tab's url is a server FILE PATH: optional (no path = the
      // browser view), but when present it must be absolute. An EDITOR tab's
      // url works the same way and is what distinguishes the two things that
      // kind now means: with a url it edits that file on disk, without one it is
      // the tab's own note at /pane-file?tab=<id>.
      if (
        (spec.kind === 'markdown' || spec.kind === 'editor') &&
        spec.url !== undefined &&
        !isAbsolute(spec.url)
      ) {
        return null;
      }
      const id = freeId();
      // The id is recycled, and the tab that held it last may have left a
      // terminal snapshot behind (a crash, or a restart that outlived it). It
      // has nothing to do with the web/editor pane about to take the slot, and
      // leaving it would hand it to whichever terminal lands here next.
      if (restoreEnabled) restoreStore.forget(id);
      tabs.set(id, {
        kind: spec.kind,
        ...(spec.kind === 'terminal' ? { gen: newGen() } : {}),
        ...(spec.name ? { name: spec.name } : {}),
        ...(spec.color ? { color: spec.color } : {}),
        ...(spec.window !== undefined ? { window: spec.window } : {}),
        ...(spec.kind === 'web' && spec.url ? { url: spec.url } : {}),
        ...(spec.kind === 'markdown' && spec.url ? { url: spec.url } : {}),
        ...(spec.kind === 'editor' && spec.url ? { url: spec.url } : {}),
        ...(reviewKey !== undefined ? { url: reviewKey } : {}),
        ...(spec.preview && canBePreview(spec.kind, reviewKey ?? spec.url)
          ? { preview: true as const }
          : {}),
      });
      order.push(id);
      persist();
      listChanged();
      return id;
    },
    updateTab(id, patch) {
      const rec = tabs.get(id);
      if (!rec) return false;
      // The new url is applied below; a pinned tab is anything that carries a name or colour.
      delete rec.replaces;
      if (patch.preview === false) delete rec.preview;
      if (patch.name !== undefined || patch.color !== undefined) delete rec.preview;
      if (patch.name !== undefined) {
        if (patch.name === '') delete rec.name;
        else rec.name = patch.name;
      }
      if (patch.color !== undefined) {
        if (patch.color === '') delete rec.color;
        else rec.color = patch.color;
      }
      // Same kind-aware url gates as createTab (a raw updateTab frame bypasses
      // the client's validation otherwise): web ⇒ embeddable, markdown ⇒
      // absolute file path.
      if (patch.url !== undefined && rec.kind === 'web' && isEmbeddableUrl(patch.url)) {
        rec.url = patch.url;
      }
      if (
        patch.url !== undefined &&
        (rec.kind === 'markdown' || rec.kind === 'editor') &&
        isAbsolute(patch.url)
      ) {
        rec.url = patch.url;
      }
      // A review keeps its url unique: a url another tab holds is refused, since
      // two tabs over one review would be two scroll positions fighting over one
      // identity.
      if (patch.url !== undefined && rec.kind === 'review') {
        const next = canonicalReviewUrl(patch.url);
        if (next !== null && reviewTabHolding(next, id) === undefined) rec.url = next;
      }
      persist();
      listChanged();
      return true;
    },
    replaceTab(id, spec, senderWindow) {
      const create = () =>
        registry.createTab({
          kind: spec.kind,
          url: spec.url,
          preview: true,
          ...(senderWindow !== undefined ? { window: senderWindow } : {}),
        });
      // Validate as createTab does; a refused spec changes nothing.
      let url = spec.url;
      if (spec.kind === 'review') {
        const canonical = canonicalReviewUrl(spec.url);
        if (canonical === null) return null;
        const open = reviewTabHolding(canonical);
        if (open !== undefined) return open;
        url = canonical;
      } else if (!isAbsolute(spec.url)) {
        return null;
      }
      const rec = tabs.get(id);
      if (!rec || !rec.preview || rec.window !== senderWindow) return create();
      if (rec.kind === spec.kind) {
        rec.url = url;
        delete rec.replaces;
        persist();
        listChanged();
        return id;
      }
      const next = freeId(); // `id` still exists, so next !== id
      if (restoreEnabled) restoreStore.forget(next);
      tabs.set(next, {
        kind: spec.kind,
        url,
        preview: true,
        replaces: id,
        ...(rec.window !== undefined ? { window: rec.window } : {}),
      });
      order.splice(order.indexOf(id), 0, next);
      // killTab's non-terminal teardown, without its own broadcast.
      restoreStore.forget(id);
      tabs.delete(id);
      dropFromOrder(id);
      pruneEmptyGroups();
      persist();
      listChanged();
      // The hint belongs to the broadcast that made the swap (sent synchronously above);
      // left on the record, a later broadcast would announce a swap that already happened.
      delete tabs.get(next)?.replaces;
      return next;
    },
    reorder(ids) {
      // Forgiving permutation (known-first, omitted appended) then normalize for
      // group contiguity — a stale/fragmenting request can never lose, duplicate,
      // or split a group; it just resolves to a valid order.
      const before = [...order];
      applyForgivingOrder(ids);
      applyNormalizedOrder();
      if (order.length === before.length && order.every((id, i) => id === before[i])) return false;
      persist();
      listChanged();
      return true;
    },
    groupCreate(ids, meta) {
      const members = ids.filter((id) => tabs.has(id)); // known tabs only
      if (members.length === 0) return null;
      const gid = newGroupId();
      const color = meta.color || GROUP_DEFAULT_COLORS[groups.size % GROUP_DEFAULT_COLORS.length]!;
      groups.set(gid, { color, ...(meta.name ? { name: meta.name } : {}) });
      for (const id of members) {
        const m = tabs.get(id)!;
        m.groupId = gid; // joining leaves any prior group
        delete m.preview;
      }
      pruneEmptyGroups(); // a stolen tab may have emptied its old group
      applyNormalizedOrder();
      persist();
      listChanged();
      return gid;
    },
    groupUpdate(id, patch) {
      const meta = groups.get(id);
      if (!meta) return false; // unknown group → inert (forgiving)
      let changed = false;
      if (patch.dissolve) {
        for (const r of tabs.values()) if (r.groupId === id) delete r.groupId;
        groups.delete(id);
        changed = true;
      } else {
        if (patch.name !== undefined) {
          if (patch.name === '') delete meta.name;
          else meta.name = patch.name;
          changed = true;
        }
        if (patch.color) {
          meta.color = patch.color;
          changed = true;
        }
        for (const tid of patch.addIds ?? []) {
          const r = tabs.get(tid);
          if (r && r.groupId !== id) {
            r.groupId = id; // joining leaves any prior group
            delete r.preview;
            changed = true;
          }
        }
        for (const tid of patch.removeIds ?? []) {
          const r = tabs.get(tid);
          if (r && r.groupId === id) {
            delete r.groupId;
            changed = true;
          }
        }
      }
      if (patch.order && applyForgivingOrder(patch.order)) changed = true;
      pruneEmptyGroups(); // a moved/removed tab may have emptied another group
      applyNormalizedOrder();
      if (!changed) return false;
      persist();
      listChanged();
      return true;
    },
    onListChanged: (cb) => {
      listChanged = cb;
    },
    onTitleChanged: (cb) => {
      titleChanged = cb;
    },
  };
  if (initialHost) void adopt(initialHost);
  return registry;
}

// ── Source Control route helpers ────────────────────────────────────────────────

/** A refusal from a scm module, as the JSON every /scm route answers. */
function sendScmFailure(reply: FastifyReply, failure: ScmFailure): FastifyReply {
  return reply
    .code(failure.status)
    .send(
      failure.code === undefined
        ? { error: failure.error }
        : { error: failure.error, code: failure.code },
    );
}

/**
 * Wraps a /scm handler so a throw is still a JSON error. The scm modules return
 * their refusals; what reaches here is the comment store's validation or an
 * unexpected filesystem failure, and neither may fall through to the SPA shell.
 */
function scmRoute(
  handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
): (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> {
  return async (req, reply) => {
    try {
      return await handler(req, reply);
    } catch (error) {
      if (error instanceof ScmCommentError) {
        return reply.code(error.status).send({ error: error.message });
      }
      console.warn(
        `scm: ${req.method} ${req.url.split('?')[0] ?? ''} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return reply.code(500).send({ error: 'source control request failed' });
    }
  };
}

function isJsonObject(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

/** A request value as text; anything else reads as blank, which every scm check refuses. */
const textOrBlank = (value: unknown): string => (typeof value === 'string' ? value : '');

// ── Attention and agents ──────────────────────────────────────────────────────

/** `run` for a caller that catches nothing: a timer, a shell's output, a poll nobody waits for. */
const guarded =
  <A extends unknown[], R>(what: string, otherwise: R, run: (...args: A) => R) =>
  (...args: A): R => {
    try {
      return run(...args);
    } catch (error) {
      console.warn(`palmux: ${what} failed: ${String(error)}`);
      return otherwise;
    }
  };

interface AgentWiring {
  attention: Attention;
  agentSessions: AgentSessions;
  tmux: TmuxClients;
  /** Ends the polls; none starts after it. */
  stop(): void;
}

/** What marks a terminal, and the agents that run in one, over the terminals of `registry`. */
function wireAgents(
  registry: SessionRegistry,
  { notify, publicUrl }: Pick<AppConfig, 'notify' | 'publicUrl'>,
  broadcastSessions: () => void,
): AgentWiring {
  let stopped = false;
  const stops = new Set<() => void>();
  const repeat: Every = (ms, run) => {
    if (stopped) return () => {};
    const stop = every(ms, guarded('a poll', undefined, run));
    stops.add(stop);
    return () => {
      stops.delete(stop);
      stop();
    };
  };

  /** Several sources can go with one tab or one tmux server, and one list tells of them all. */
  let quiet = false;
  const quietly = (run: () => void): void => {
    quiet = true;
    try {
      run();
    } finally {
      quiet = false;
    }
  };

  const tmux = createTmuxClients({
    tracked: guarded('tracked panes', [], () => [
      ...agentSessions.panes(),
      ...attention.places().flatMap((place) => paneOfKey(place) ?? []),
    ]),
    onGone: guarded('closed panes', undefined, (panes) => {
      quietly(() => {
        agentSessions.evictPanes(panes);
        for (const pane of panes) attention.forgetPlace(paneKey(pane));
      });
      broadcastSessions();
    }),
    onChange: guarded('shown panes', undefined, () => attention.placesChanged()),
    every: repeat,
  });

  const agentSessions = createAgentSessions({
    tmux,
    shellPid: guarded('a shell', undefined, (place) => {
      const id = 'tab' in place ? place.tab : registry.terminalOnTty(place.tty);
      return id === undefined ? undefined : registry.terminal(id)?.pid;
    }),
    onState: guarded('an agent state', undefined, ({ reg, key, attn }, event) =>
      attention.setAgent(reg, key, attn.state, attn.message, {
        asks: event === 'PermissionRequest',
      }),
    ),
    onRemoved: guarded('an ended agent', undefined, ({ reg }) => attention.forgetAgent(reg)),
    every: repeat,
  });

  const resolvePlace = (key: string): PlaceView => {
    const pane = paneOfKey(key);
    if (pane) {
      const session = tmux.pane(pane)?.sessionName;
      return {
        terminals: tmux.ttysShowing(pane).flatMap((tty) => registry.terminalOnTty(tty) ?? []),
        ...(session === undefined ? {} : { session }),
      };
    }
    const [, where, name = ''] = /^(tab|tty):(.*)$/.exec(key) ?? [];
    const id = where === 'tty' ? registry.terminalOnTty(name) : name;
    return { terminals: id === undefined ? [] : [id] };
  };

  const publish =
    notify.ntfy &&
    createNtfyPublisher({
      ntfy: notify.ntfy,
      publicUrl,
      terminal: guarded('a notification title', undefined, (id) => {
        const tab = registry.tabs().find((t) => t.id === id);
        if (!tab) return undefined;
        const { name, title, nonce } = tab;
        return { title: name || title || '', ...(nonce === undefined ? {} : { nonce }) };
      }),
    });

  const attention = createAttention({
    onChange: guarded('attention', undefined, (change) => {
      if (!quiet) broadcastSessions();
      void publish?.(change);
    }),
    resolvePlace: guarded<[string], PlaceView>('a place', { terminals: [] }, resolvePlace),
    isCurrent: registry.isCurrent,
  });

  registry.onOutputSignal(
    guarded('an output signal', undefined, (id, { state, message }) =>
      attention.setTerminal(id, state, message),
    ),
  );
  registry.onTerminalRemoved(
    guarded('a removed terminal', undefined, (id, tty) =>
      quietly(() => {
        agentSessions.forgetTerminal(id, tty);
        attention.forgetTerminal(id);
      }),
    ),
  );

  return {
    attention,
    agentSessions,
    tmux,
    stop() {
      stopped = true;
      for (const stop of stops) stop();
      stops.clear();
    },
  };
}

/**
 * How long a detached window's tabs wait for its control socket to come back
 * before they return to the main window. Long enough for a reload, a network
 * blip or a server restart; short enough that a closed laptop gives them back.
 */
export const WINDOW_GRACE_MS = 15_000;
/** The same wait once the window announced `windowClosing` (its `pagehide`). */
export const WINDOW_CLOSE_GRACE_MS = 3_000;
/** How long a new socket waits for the registry to know its tabs and shells. */
const READY_WAIT_MS = 5_000;

export interface ServerOptions {
  windowGraceMs?: number;
  windowCloseGraceMs?: number;
  readyWaitMs?: number;
  /** How long `palmux open` / `git` wait for a window's answer (tests shorten it). */
  cliAnswerMs?: number;
  /** How long one `POST /cli` `wait` holds; tests shorten it. */
  cliWaitMs?: number;
}

export async function createServer(
  cfg: AppConfig,
  secret: string,
  registry: SessionRegistry = createSessionRegistry(cfg),
  opts: ServerOptions = {},
): Promise<FastifyInstance> {
  const authCfg: AuthConfig = { secret, noAuth: !cfg.auth };
  const fonts = discoverFonts(cfg.fontDirs);
  const app = Fastify({ logger: false });

  // Discover external/user themes so they appear in the picker AND so a saved
  // user-theme id resolves for the theme.sh export written just below.
  registerDynamicThemes(discoverThemes());

  // Write the theme palette export on boot so a fresh shell (even before any
  // theme change) already has <configDir>/theme.sh matching the saved theme.
  writeThemeExport(configDir(), themeIdFrom(loadSettings()));

  // Pane storage: editor-tab notes and same-origin HTML artifacts, both under
  // the config dir so they follow PALMUX_CONFIG_DIR.
  const notesDir = join(configDir(), 'notes');
  const artifactsDir = join(configDir(), 'artifacts');
  try {
    mkdirSync(artifactsDir, { recursive: true });
  } catch {
    /* unwritable config dir — the /artifacts route just 404s */
  }
  const noteFile = (id: string) => join(notesDir, `${id}.md`);
  // Closing an editor tab deletes its note — otherwise a later editor tab that
  // lands on the same id would resurrect ghost content.
  const killTab = (id: string) => {
    if (registry.kindOf(id) === 'editor') {
      void rm(noteFile(id), { force: true }).catch(() => {});
    }
    registry.kill(id);
  };

  // Set once the sockets are there; until then nobody could hear.
  let broadcastSessions: () => void = () => {};
  const agents = wireAgents(registry, cfg, () => broadcastSessions());
  app.addHook('preClose', async () => agents.stop());

  await app.register(fastifyCookie);
  await app.register(fastifyFormbody); // parse the POST /auth token form

  // Guard every navigation/asset behind the cookie, except the auth endpoints
  // and the liveness probe. HTML navigations get the token form; other requests
  // get a flat 401. The allowedIps rules apply to EVERYTHING, /auth included —
  // they are a network boundary, not a login convenience.
  app.addHook('onRequest', async (req, reply) => {
    if (!ipAllowed(req.socket.remoteAddress, cfg.allowedIps)) {
      return reply.code(403).send('forbidden');
    }
    const path = req.url.split('?')[0] ?? '/';
    // Defense-in-depth for the artifacts namespace: browsers normalize dot
    // segments away, but raw-socket clients can send them verbatim — reject
    // any /artifacts/ URL whose decoded path still contains one. fastify-static
    // has its own traversal protection; this guarantees a flat 404 regardless.
    if (path.startsWith('/artifacts/')) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(path);
      } catch {
        return reply.code(404).send('not found');
      }
      if (decoded.split('/').includes('..') || decoded.includes('\\')) {
        return reply.code(404).send('not found');
      }
    }
    if (authCfg.noAuth || path === '/auth' || path === '/logout' || path === '/ping') {
      return;
    }
    // PWA install: browsers fetch the manifest and its icons WITHOUT
    // credentials, so these must be public (they contain nothing sensitive;
    // the IP rules above still apply). Bundled webfonts are the same case — CSS
    // @font-face / preload / FontFace fetch in anonymous CORS mode (no cookie),
    // so a gated /webfonts/* would 401 and the font would silently fail to load.
    // (/fonts/:id — the streamed ~/.fonts route — stays gated, above the static.)
    if (
      path === '/manifest.webmanifest' ||
      path.startsWith('/icons/') ||
      path.startsWith('/webfonts/')
    ) {
      return;
    }
    // What an agent reads before it has a cookie. A page of another port asks for its own file under
    // these names too, and no port is reachable without the cookie.
    if (
      AGENT_DOC_PATHS.includes(path) &&
      !targetFromReferer(req.url, req.headers.referer, cfg.port)
    ) {
      return;
    }
    if (isRequestAuthed(req.raw, authCfg)) return;
    const accept = req.headers.accept ?? '';
    if (accept.includes('text/html')) {
      reply.code(401).type('text/html').send(authPageHtml(req.url));
    } else {
      reply.code(401).send('unauthorized');
    }
  });

  // Loopback web proxy (see webproxy.ts for why it must exist at all). This is
  // an onRequest hook rather than a route on purpose: it runs AFTER the auth
  // hook above (registration order), so the cookie gate still guards it, and it
  // sees the raw request before any content-type parser claims the body — the
  // proxy forwards bytes, it does not want them parsed.
  //
  // It runs BEFORE the static handlers so a proxied page's `/src/main.tsx` can
  // never be answered by palmux's own build; the referer check is what keeps
  // that from touching requests the palmux app itself makes.
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0] ?? '/';
    const target =
      parseProxyPath(req.url, cfg.port) ??
      targetFromReferer(req.url, req.headers.referer, cfg.port);
    if (!target) {
      // A /webproxy/ path we could not resolve (bad port, or palmux's own port
      // — a loop) must not fall through to the SPA shell: answering a proxy
      // request with the app is indistinguishable from the blank frame this
      // feature exists to kill.
      if (path.startsWith(WEBPROXY_PREFIX)) {
        return reply.code(400).type('text/plain').send('palmux: bad /webproxy/<port> target');
      }
      return;
    }
    // A bare `/webproxy/<port>` (no trailing slash) makes every root-absolute
    // sub-resource resolve one level too high, and the referer fallback cannot
    // see the difference. Redirect once so the document always sits at a dir.
    if (path === `${WEBPROXY_PREFIX}${target.port}`) {
      return reply.redirect(`${WEBPROXY_PREFIX}${target.port}/`, 308);
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    try {
      const upstream = await fetch(upstreamUrl(target), {
        method: req.method,
        headers: sanitizeRequestHeaders(req.headers),
        ...(hasBody ? { body: Readable.toWeb(req.raw) as ReadableStream, duplex: 'half' } : {}),
        redirect: 'manual',
      });
      reply.code(upstream.status).headers(sanitizeResponseHeaders(upstream.headers));
      return reply.send(upstream.body ? Readable.fromWeb(upstream.body) : null);
    } catch {
      // The silent blank frame is the thing this whole feature replaces, so a
      // dead upstream must SAY so rather than render nothing.
      return reply
        .code(502)
        .type('text/plain')
        .send(`palmux: nothing answering on 127.0.0.1:${target.port}`);
    }
  });

  app.get('/ping', async (_req, reply) => reply.code(204).send());
  registerAgentDocs(app);

  // Dictation history (cookie-gated by the onRequest hook like every route).
  // Full text rides along — snippets are small and it saves a per-entry fetch.
  app.get('/transcripts', async (_req, reply) => reply.send({ entries: listTranscripts() }));

  // GET /transcript-audio?name=<id> — the stored clip, for playback in the
  // history panel. The id is format-checked (isTranscriptId) and never joined
  // to a path the caller controls; findAudio resolves the extension itself.
  app.get('/transcript-audio', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const id = typeof q['name'] === 'string' ? q['name'] : '';
    const clip = findAudio(id);
    if (!clip) return reply.code(404).send({ error: 'no audio for that entry' });
    // Range support is what lets the panel preload metadata for every entry
    // without downloading every clip, and it is also what makes the player's
    // scrubber work at all. Announced unconditionally so the browser asks.
    const range = parseRange(req.headers.range, clip.size);
    if (range === 'unsatisfiable') {
      return reply
        .code(416)
        .header('content-range', `bytes */${clip.size}`)
        .send({ error: 'range not satisfiable' });
    }
    reply
      .header('content-type', clip.mime)
      .header('accept-ranges', 'bytes')
      .header('cache-control', 'private, max-age=300');
    if (range) {
      reply
        .code(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${clip.size}`)
        .header('content-length', String(range.end - range.start + 1));
    } else {
      reply.header('content-length', String(clip.size));
    }
    return reply.send(audioStream(clip.path, range ?? undefined));
  });

  // Build version — lets the client detect a redeploy across reconnects.
  app.get('/version', async (_req, reply) => reply.send({ version: APP_VERSION }));

  // GET renders the token form; the token is submitted via POST so it never
  // lands in a URL / access log / browser history / Referer.
  app.get('/auth', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const next = safeNext(q['next']);
    // Already authenticated → don't re-prompt; go where they were headed. The
    // POST path still re-validates, so this is purely a UX shortcut.
    if (!authCfg.noAuth && isRequestAuthed(req.raw, authCfg)) {
      return reply.redirect(next);
    }
    return reply.type('text/html').send(authPageHtml(next));
  });

  app.post('/auth', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const token = body['token'] ?? '';
    const next = safeNext(body['next']);
    if (token && secretEquals(token, authCfg.secret)) {
      reply.setCookie(SESSION_COOKIE, authCfg.secret, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        maxAge: Math.round(cfg.cookieDays * 24 * 60 * 60),
      });
      return reply.redirect(next);
    }
    return reply.code(401).type('text/html').send(authPageHtml(next, true));
  });

  app.get('/logout', async (_req, reply) => {
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.redirect('/auth');
  });

  // GET /new — jump straight into a fresh workspace: redirect (302, never
  // cacheable) to the lowest free session id. The PTY spawns when the client
  // attaches to /ws?session=<id>, exactly as if the user typed the path.
  // `GET /new` is the script-facing "open me a terminal" (`xdg-open
  // http://host/new`). It used to 302 to `/<lowest free id>`, back when the path
  // WAS the tab. The path is no longer an address for a tab, so it redirects to
  // an INTENT instead and the client creates one terminal and clears the query —
  // which also means the id is allocated by whoever is about to use it, rather
  // than by a redirect that may be minutes stale by the time the page loads.
  app.get('/new', async (_req, reply) => reply.redirect('/?new=1'));

  // The tmux sessions on this host, for the new-tab chooser. Read-only, and
  // fetched when the picker opens rather than pushed: the list is owned by a
  // tmux server palmux does not manage, so any cached copy is a guess.
  app.get('/tmux-sessions', async () => await listTmuxSessions());

  // Stream a discovered font file by id (registered before the static wildcard).
  app.get('/fonts/:id', async (req, reply) => {
    const id = (req.params as { id?: string }).id ?? '';
    const entry = fonts.serve(id);
    if (!entry) return reply.code(404).send('not found');
    return reply
      .header('Cache-Control', 'public, max-age=86400')
      .type(entry.type)
      .send(createReadStream(entry.path));
  });

  // GET /download?path=<absolute path | glob> — pull files off this machine.
  // Single file streams raw; a glob / directory / multi-match arrives as one
  // ZIP. Absolute paths are BY DESIGN, not a traversal hole: the PTY already
  // grants full shell access to this user, so the cookie gate above (plus the
  // IP/origin rules) is the boundary — same trust model as the terminal.
  app.get('/download', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const pattern = typeof q['path'] === 'string' ? q['path'] : '';
    const res = await resolveDownload(pattern, cfg.maxDownloadBytes);
    if (res.kind === 'error') return reply.code(res.status).send(res.message);
    if (res.kind === 'file') {
      return reply
        .header('Content-Disposition', contentDisposition(res.name))
        .header('Content-Length', res.size)
        .type('application/octet-stream')
        .send(createReadStream(res.path));
    }
    const zip = await bundleZip(res.base, res.files);
    return reply
      .header('Content-Disposition', contentDisposition(res.zipName))
      .type('application/zip')
      .send(zip);
  });

  // Markdown viewer backend (see markdown.ts for the two trust levels).
  app.get('/md-file', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const res = await readMdFile(
      typeof q['path'] === 'string' ? q['path'] : '',
      req.headers['if-none-match'],
    );
    if (!res.ok) return reply.code(res.status).send(res.message);
    reply.header('etag', res.etag);
    if ('notModified' in res) return reply.code(304).send();
    // Defence-in-depth: a served file must never SCRIPT the app. `sandbox`
    // makes a top-level open (an <a target=_blank> to an .svg) a sandboxed,
    // script-disabled document — while <img src> embedding is unaffected;
    // nosniff stops content-type confusion. This is the boundary the DOMPurify
    // pipeline can't cover (files opened as their own document, not inlined).
    return reply
      .header('X-Content-Type-Options', 'nosniff')
      .header(
        'Content-Security-Policy',
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      )
      .type(res.type)
      .send(res.data);
  });

  app.get('/md-list', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const dir = typeof q['dir'] === 'string' ? q['dir'] : undefined;
    const res = await listMdDir(dir, cfg.markdownRoots);
    if (!res.ok) return reply.code(res.status).send({ error: res.message });
    return reply.send(res.listing);
  });

  // GET /files/list?dir=<absolute path> — the file browser's directory listing
  // (see files.ts). NOT roots-confined like /md-list: same trust model as
  // /download, cookie gate as the boundary. Read-only, and every failure is a
  // JSON error status so a broken path can never render as a blank pane.
  app.get('/files/list', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const res = await listDir(typeof q['dir'] === 'string' ? q['dir'] : undefined);
    if (!res.ok) return reply.code(res.status).send({ error: res.message });
    return reply.send(res.listing);
  });

  // POST /files/delete { paths: string[] } — remove files/directories from the
  // Explorer's context menu. A POST rather than a DELETE because the payload is
  // a list: a bulk selection cannot ride in a query string without a length
  // limit that would silently truncate what gets removed.
  //
  // Every path reports independently (see deletePaths) and the response is
  // always 200 with per-path outcomes — a partial failure is normal here and the
  // caller has to be able to say which ones survived. Only a malformed REQUEST
  // is a 400.
  app.post('/files/delete', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const res = await deletePaths(body['paths']);
    if (!Array.isArray(res)) return reply.code(400).send(res);
    const failed = res.filter((r) => !r.ok).length;
    if (failed) console.warn(`files: delete failed for ${failed}/${res.length} path(s)`);
    return reply.send({ results: res });
  });

  // GET /file?path=<absolute> — read one file for the browser's Read/Edit pane.
  // The matching PUT is registered inside the raw-body scope further down, which
  // is the only place a raw text body is parsed. See file-rw.ts for the refusals.
  app.get('/file', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const res = await readTextFile(
      typeof q['path'] === 'string' ? q['path'] : '',
      maxUploadBytes,
      req.headers['if-none-match'],
    );
    if (!res.ok) return reply.code(res.status).send({ error: res.message });
    // The version rides in the body too: a client keeps the one it read the TEXT at, and a proxy
    // between here and it can weaken a header.
    reply.header('etag', res.etag);
    if ('notModified' in res) return reply.code(304).send();
    return reply.send({ text: res.text, path: res.path, size: res.size, etag: res.etag });
  });

  // GET /file-image?path=<absolute> — stream an image so a file tab can show it
  // in an <img>. Same trust model and refusals as /file, plus the image
  // extension gate from shared (see image-file.ts). HEAD is declared, as /file-raw's is, so a viewer
  // can ask for the ETag alone.
  app.route({
    method: ['GET', 'HEAD'],
    url: '/file-image',
    exposeHeadRoute: false,
    handler: async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const res = await openImage(typeof q['path'] === 'string' ? q['path'] : '');
      if (!res.ok) return reply.code(res.status).send({ error: res.message });
      return sendOpened(
        req,
        reply,
        res,
        {
          'content-type': res.contentType,
          'cache-control': 'private, max-age=0',
          // A file opened as its own page must not script the app: an SVG runs inline script.
          'content-security-policy': 'sandbox',
        },
        false,
      );
    },
  });

  // GET /file-raw?path=<absolute> — the bytes of a file a browser can show (pdf, image, audio,
  // video; shared/image-file.ts) with Range support, which is what lets pdf.js start on the
  // pages it needs and lets a media element seek. See file-raw.ts for the single open.
  //
  // HEAD is declared, not left to Fastify's derived one: that one answers `content-length: 0` to
  // a handler that sends no body, and drains a stream payload it then discards.
  app.route({
    method: ['GET', 'HEAD'],
    url: '/file-raw',
    exposeHeadRoute: false,
    handler: async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const res = await openViewable(typeof q['path'] === 'string' ? q['path'] : '');
      if (!res.ok) return reply.code(res.status).send({ error: res.message });
      return sendOpened(
        req,
        reply,
        res,
        {
          'content-type': res.contentType,
          'content-disposition': 'inline',
          // A cookie-gated file must not sit in a shared cache, and a revised one must not be served stale.
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          // Opened as a top-level page, a pdf or an svg must not run in palmux's origin.
          'content-security-policy': 'sandbox',
        },
        true,
      );
    },
  });

  // GET /file-download?path=<absolute> — ONE file, literally. /download reads its path as a
  // glob, so `report[1].zip` fetched `report1.zip`; this route never globs, bundles or expands.
  // `x-palmux-literal` marks the answer: a server without this route answers the path with the
  // app shell (200, text/html), and the client saves only a response that carries the marker.
  app.route({
    method: ['GET', 'HEAD'],
    url: '/file-download',
    exposeHeadRoute: false,
    handler: async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const path = typeof q['path'] === 'string' ? q['path'] : '';
      const res = await openRegular(path);
      if (!res.ok) return reply.code(res.status).send({ error: res.message });
      return sendOpened(
        req,
        reply,
        res,
        {
          'content-type': 'application/octet-stream',
          'content-disposition': contentDisposition(basename(path)),
          'cache-control': 'private, no-store',
          'x-palmux-literal': '1',
        },
        false,
      );
    },
  });

  // ── Source Control (scm-*.ts; the source-control-review design) ────────────
  // Absolute paths under /files/list's trust model: the cookie gate is the
  // boundary. Every request names its project by the work tree's own top level
  // (`checkRepo`), every failure is JSON `{ error, code? }` with the module's own
  // status, and the not-found handler answers an unknown /scm/ path with a 404
  // instead of the SPA shell. The writes are the index transactions (stage,
  // unstage, their batch forms and an index Undo), the discard and its Undo (the
  // only work tree writes), and the comment store under <configDir>/.cache.
  // `scm-routes.test.ts` ("the write surface") holds this list.
  app.get(
    '/scm/repo',
    scmRoute(async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const res = await resolveRepo(q['path']);
      if (!res.ok) return sendScmFailure(reply, res);
      return reply.send({ top: res.top });
    }),
  );

  app.get(
    '/scm/status',
    scmRoute(async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const repo = await checkRepo(q['repo']);
      if (!repo.ok) return sendScmFailure(reply, repo);
      const res = await getStatus(repo.top);
      if (!res.ok) return sendScmFailure(reply, res);
      // The answer is shared with every concurrent caller: copy it, never add to it.
      return reply.send({ ...res.status, commentsRev: latestRev(repo.top) });
    }),
  );

  app.get(
    '/scm/files',
    scmRoute(async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const repo = await checkRepo(q['repo']);
      if (!repo.ok) return sendScmFailure(reply, repo);
      const res = await listScmFiles(repo.top);
      if (!res.ok) return sendScmFailure(reply, res);
      const { root, files, truncated } = res;
      return reply.send({ root, files, truncated });
    }),
  );

  app.get(
    '/scm/file',
    scmRoute(async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const repo = await checkRepo(q['repo']);
      if (!repo.ok) return sendScmFailure(reply, repo);
      const group = q['group'];
      if (!isScmGroup(group)) {
        return sendScmFailure(reply, scmFail(400, 'group must be staged or changes'));
      }
      const algorithm = q['algorithm'];
      if (!isScmAlgorithm(algorithm)) {
        return sendScmFailure(reply, scmFail(400, 'unknown diff algorithm'));
      }
      const res = await readSnapshot({
        top: repo.top,
        group,
        path: textOrBlank(q['path']),
        oldPath: typeof q['oldPath'] === 'string' ? q['oldPath'] : undefined,
        algorithm,
      });
      if (!res.ok) return sendScmFailure(reply, res);
      return reply.send(res.snapshot);
    }),
  );

  // Review comments. Every answer is the whole list and its rev, and every write
  // tells every client the new rev, so a window never has to poll for them.
  const commentId = (req: FastifyRequest): string => {
    const id = textOrBlank((req.query as Record<string, unknown>)['id']);
    if (id === '') throw new ScmCommentError(400, 'id is required');
    return id;
  };
  const commentRoute = (
    run: (top: string, req: FastifyRequest) => Promise<ScmCommentList>,
    broadcastsRev: boolean,
  ) =>
    scmRoute(async (req, reply) => {
      const repo = await checkRepo((req.query as Record<string, unknown>)['repo']);
      if (!repo.ok) return sendScmFailure(reply, repo);
      const list = await run(repo.top, req);
      if (broadcastsRev) app.broadcastScmComments(repo.top, list.rev);
      return reply.send(list);
    });
  app.get(
    '/scm/comments',
    commentRoute((top) => listComments(top), false),
  );
  app.post(
    '/scm/comments',
    commentRoute((top, req) => createComment(top, req.body), true),
  );
  app.patch(
    '/scm/comments',
    commentRoute((top, req) => updateComment(top, commentId(req), req.body), true),
  );
  app.delete(
    '/scm/comments',
    commentRoute((top, req) => {
      // `all=1` without an id clears the project; an id always wins and deletes one.
      const q = req.query as Record<string, unknown>;
      return q['all'] === '1' && textOrBlank(q['id']) === ''
        ? deleteAllComments(top)
        : deleteComment(top, commentId(req));
    }, true),
  );

  // One audit line per batch write and per refusal, so a discard that went wrong
  // can be traced. It lives here, not in the modules, to keep them free of logging.
  const AUDIT_PATHS = 10;
  const auditText = (text: string): string => text.replace(/[\u0000-\u001f\u007f]/g, '?');
  const auditList = (items: string[]): string => {
    const shown = items.slice(0, AUDIT_PATHS).map(auditText).join(',');
    return items.length > AUDIT_PATHS ? `${shown},…(+${items.length - AUDIT_PATHS})` : shown;
  };
  const auditScm = (op: string, fields: Record<string, string | number>): void => {
    const rest = Object.entries(fields).map(([key, value]) => `${key}=${value}`);
    console.info(`scm: ${op} ${rest.join(' ')}`);
  };
  // `repo` is the checked top, or the raw query value when the repo itself was refused.
  // `requested` counts the paths the call named, `ms` the time from the request.
  const auditRefusal = (
    op: string,
    repo: string,
    failure: ScmFailure,
    requested: number,
    started: number,
  ): void =>
    auditScm(`${op} refused`, {
      repo: auditText(repo),
      requested,
      status: failure.status,
      code: failure.code ?? '-',
      ms: Date.now() - started,
      error: `"${auditText(failure.error)}"`,
    });
  // An Undo of a discard says its outcome on one line whether it worked or not
  // (D12), with how many files it put back and how many the receipt still keeps.
  const auditRestoreDiscard = (
    repo: string,
    receiptId: string,
    outcome: { restored: number; kept: number; status: number; code: string; started: number },
  ): void =>
    auditScm('restore-discard', {
      repo: auditText(repo),
      receipt: auditText(receiptId),
      restored: outcome.restored,
      kept: outcome.kept,
      status: outcome.status,
      code: outcome.code,
      ms: Date.now() - outcome.started,
    });
  const requestPaths = (list: unknown, field: 'paths' | 'entries'): string[] => {
    if (!Array.isArray(list)) return [];
    return list.flatMap((item): string[] => {
      if (field === 'paths') return typeof item === 'string' ? [item] : [];
      return isJsonObject(item) && typeof item['path'] === 'string' ? [item['path']] : [];
    });
  };

  // The index writes. The body is `{ path, token }`, `{ path, oldPath? }`,
  // `{ paths }`, `{ entries }` or `{ receiptId }`; a body that is not an object
  // reads as empty, which each module refuses as a missing field. The helper is
  // generic over the answer because the batch routes send a `ScmBatchResult`.
  // An audited route also hears a refusal of the repo itself, which comes before
  // its own code runs: D12 wants one line per call, the refused ones included.
  const indexWrite = <T>(
    run: (
      top: string,
      body: Record<string, unknown>,
    ) => Promise<{ ok: true; result: T } | ScmFailure>,
    repoRefused?: (
      repo: string,
      failure: ScmFailure,
      body: Record<string, unknown>,
      started: number,
    ) => void,
  ) =>
    scmRoute(async (req, reply) => {
      const started = Date.now();
      const raw = (req.query as Record<string, unknown>)['repo'];
      const body = isJsonObject(req.body) ? req.body : {};
      const repo = await checkRepo(raw);
      if (!repo.ok) {
        repoRefused?.(typeof raw === 'string' && raw !== '' ? raw : '-', repo, body, started);
        return sendScmFailure(reply, repo);
      }
      const res = await run(repo.top, body);
      if (!res.ok) return sendScmFailure(reply, res);
      return reply.send(res.result);
    });

  const batchWrite = (
    op: 'stage-paths' | 'unstage-paths',
    field: 'paths' | 'entries',
    run: (top: string, list: unknown) => Promise<BatchWrite>,
  ) =>
    indexWrite(
      async (top, body) => {
        const started = Date.now();
        const res = await run(top, body[field]);
        if (!res.ok) {
          auditRefusal(op, top, res, requestPaths(body[field], field).length, started);
          return res;
        }
        auditScm(op, {
          repo: top,
          done: res.result.done.length,
          skipped: res.result.skipped.length,
          receipt: res.result.receiptId ?? '-',
          lockMs: Math.round(res.lockMs),
          ms: Date.now() - started,
          paths: auditList(requestPaths(body[field], field)),
        });
        return res;
      },
      (repo, failure, body, started) =>
        auditRefusal(op, repo, failure, requestPaths(body[field], field).length, started),
    );
  app.post(
    '/scm/stage',
    indexWrite((top, body) =>
      stageFile({ top, path: textOrBlank(body['path']), token: textOrBlank(body['token']) }),
    ),
  );
  app.post(
    '/scm/unstage',
    indexWrite((top, body) =>
      unstageFile({
        top,
        path: textOrBlank(body['path']),
        oldPath: typeof body['oldPath'] === 'string' ? body['oldPath'] : undefined,
      }),
    ),
  );
  app.post(
    '/scm/stage-paths',
    batchWrite('stage-paths', 'paths', (top, paths) => stagePaths({ top, paths })),
  );
  app.post(
    '/scm/unstage-paths',
    batchWrite('unstage-paths', 'entries', (top, entries) => unstagePaths({ top, entries })),
  );
  app.post(
    '/scm/discard',
    indexWrite(
      async (top, body) => {
        const started = Date.now();
        const res = await discardPaths({ top, entries: body['entries'] });
        if (!res.ok) {
          auditRefusal(
            'discard',
            top,
            res,
            requestPaths(body['entries'], 'entries').length,
            started,
          );
          return res;
        }
        const failures = res.failures.map((f) => `${f.path}:${f.error}`);
        auditScm('discard', {
          repo: top,
          done: res.result.done.length,
          skipped: res.result.skipped.length,
          receipt: res.result.receiptId ?? '-',
          ms: Date.now() - started,
          paths: auditList(requestPaths(body['entries'], 'entries')),
          ...(failures.length > 0 ? { failures: auditList(failures) } : {}),
        });
        return res;
      },
      (repo, failure, body, started) =>
        auditRefusal(
          'discard',
          repo,
          failure,
          requestPaths(body['entries'], 'entries').length,
          started,
        ),
    ),
  );
  // Undo dispatches on the receipt's prefix: `r` is an index write, `d` a
  // discard. A blank id keeps going to the index store, which answers it 400 as
  // it always has; any other prefix names nothing palmux issued.
  app.post(
    '/scm/restore',
    indexWrite(
      async (top, body) => {
        const started = Date.now();
        const receiptId = textOrBlank(body['receiptId']);
        if (receiptId === '' || receiptId.startsWith('r'))
          return restoreReceipt({ top, receiptId });
        const held = receiptId.startsWith('d') ? discardReceiptSize(receiptId) : 0;
        const res: WriteResult = receiptId.startsWith('d')
          ? await restoreDiscard({ top, receiptId })
          : scmFail(410, 'Undo is no longer available.', 'token');
        if (receiptId.startsWith('d')) {
          // A success spends the receipt; a refusal leaves what it did not put back.
          const kept = res.ok ? 0 : discardReceiptSize(receiptId);
          auditRestoreDiscard(top, receiptId, {
            restored: held - kept,
            kept,
            status: res.ok ? 200 : res.status,
            code: res.ok ? '-' : (res.code ?? '-'),
            started,
          });
        }
        return res;
      },
      (repo, failure, body, started) => {
        // Only a discard's Undo is audited; an index Undo stays as silent as Reviewed's.
        const receiptId = textOrBlank(body['receiptId']);
        if (receiptId.startsWith('d')) {
          auditRestoreDiscard(repo, receiptId, {
            restored: 0,
            kept: discardReceiptSize(receiptId),
            status: failure.status,
            code: failure.code ?? '-',
            started,
          });
        }
      },
    ),
  );

  // GET/PUT /config-file — the raw config.json behind the settings editor. The
  // PUT re-runs the boot parser and refuses anything it would ignore, so a
  // saved setting is a setting that will actually load (see config-file.ts).
  await registerConfigFileRoutes(app);

  // GET /ports — TCP ports this user is listening on, for the loopback pane
  // picker (see ports.ts).
  registerPortsRoutes(app);

  // GET /pane-file?tab=<id> — an editor tab's note content. The id must be a
  // LIVE editor tab, so the filesystem path is always built from a registry-
  // validated id (no traversal surface). A missing file is an empty note.
  app.get('/pane-file', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const tab = typeof q['tab'] === 'string' ? q['tab'] : '';
    // Two independent gates before the path is built: the id must be canonical
    // (no traversal chars can survive isTabId), AND it must be a live editor tab.
    if (!isTabId(tab) || registry.kindOf(tab) !== 'editor') {
      return reply.code(404).send({ error: 'unknown editor tab' });
    }
    let content = '';
    try {
      content = await readFile(noteFile(tab), 'utf8');
    } catch {
      /* not written yet */
    }
    return reply.type('text/plain; charset=utf-8').send(content);
  });

  // POST /upload?session=<id>&filename=<name> — save a pasted/dropped/picked
  // file to a temp path and return it, so the client can inject the path into
  // the PTY as typed text. Auth-gated by the onRequest hook like every other
  // route. Any content type / any file is accepted up to cfg.maxUploadBytes.
  // Registered in an encapsulated plugin so the catch-all raw-body parser
  // (browsers POST blobs) cannot leak to other routes. PUT /pane-file shares
  // the plugin because it needs the same raw-body parsing + size cap.
  // The ENFORCED cap. `maxUploadBytes: 0` in config.json means the user has
  // taken the limit off deliberately; every check below still runs, it just
  // never trips. The client is told the raw 0 so it stops pre-rejecting too.
  const maxUploadBytes = cfg.maxUploadBytes || Number.MAX_SAFE_INTEGER;
  registerCliRoutes(app, {
    registry,
    maxDownloadBytes: cfg.maxDownloadBytes,
    // The editor cap `GET /file` applies.
    maxEditBytes: maxUploadBytes,
    answerMs: opts.cliAnswerMs,
    waitMs: opts.cliWaitMs,
    attention: agents.attention,
    agentSessions: agents.agentSessions,
    tmux: agents.tmux,
  });
  registerAgentRoutes(app, {
    registry,
    agentSessions: agents.agentSessions,
    tmux: agents.tmux,
    allowedOrigins: cfg.allowedOrigins,
  });
  await app.register(async (scope) => {
    // `'*'` is a FALLBACK, not a catch-all: Fastify ships parsers for
    // application/json and text/plain, and a more specific parser always wins.
    // A browser labels an uploaded .json as application/json and a .txt as
    // text/plain, so those two were parsed into an object/string, the route saw
    // no Buffer, and every such file came back "empty body" — while the exact
    // same bytes sent as application/octet-stream saved fine. Dropping the
    // built-ins inside this scope is what makes "any file" true.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (req, payload, done) => {
      // Declared-length fast-reject. Fastify's bodyLimit precheck only runs for
      // parseAs parsers, so a raw-stream parser must do it itself.
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxUploadBytes) {
        done(Object.assign(new Error('payload too large'), { statusCode: 413 }));
        payload.destroy();
        return;
      }
      // Stream with a hard cap so a lying / chunked Content-Length cannot blow RSS.
      const chunks: Buffer[] = [];
      let size = 0;
      let failed = false;
      payload.on('data', (chunk: Buffer) => {
        if (failed) return;
        size += chunk.length;
        if (size > maxUploadBytes) {
          failed = true;
          done(Object.assign(new Error('payload too large'), { statusCode: 413 }));
          payload.destroy();
          return;
        }
        chunks.push(chunk);
      });
      payload.on('end', () => {
        if (!failed) done(null, Buffer.concat(chunks));
      });
      payload.on('error', (err) => {
        if (!failed) {
          failed = true;
          done(err);
        }
      });
    });

    scope.post('/upload', { bodyLimit: maxUploadBytes }, async (req, reply) => {
      // Repeated query keys parse as arrays — coerce to plain strings so a
      // hostile `?filename=a&filename=b` cannot throw in saveUpload.
      const q = req.query as Record<string, unknown>;
      const asString = (v: unknown): string => (typeof v === 'string' ? v : '');
      if (!registry.has(asString(q['session']))) {
        return reply.code(404).send({ error: 'unknown session' });
      }
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return reply.code(400).send({ error: 'empty body' });
      }
      const path = await saveUpload(body, asString(q['filename']));
      return reply.send({ path });
    });

    // POST /dictate?mime=<audio type> — transcribe a recorded snippet and
    // return the one line of text to inject. Shares the raw-body parser and
    // size cap above; the recording never touches disk.
    scope.post('/dictate', { bodyLimit: maxUploadBytes }, async (req, reply) => {
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return reply.code(400).send({ error: 'empty body' });
      }
      const q = req.query as Record<string, unknown>;
      const mime = typeof q['mime'] === 'string' ? q['mime'] : '';
      // The clip lands on disk BEFORE the model is called. Transcription is a
      // paid network round-trip that fails for reasons the speaker can't act on
      // — until this, such a failure threw the recording away with it.
      let id: string | null = null;
      try {
        id = saveAudio(body, mime);
      } catch {
        /* an unwritable history must not break dictation itself */
      }
      try {
        const text = await dictate(body, mime, cfg.dictation);
        // History BEFORE the client's fragile injection step — this is also the
        // recovery path when the paste lands nowhere. Never fails the request.
        if (text) {
          try {
            saveTranscript(text, new Date(), id ?? undefined);
          } catch {
            /* as above */
          }
        }
        return reply.send({ text });
      } catch (err) {
        if (err instanceof DictationError) {
          // `recoverable` tells the client the words still exist: the history
          // holds the clip and can re-run the transcription on demand.
          return reply.code(err.status).send({ error: err.message, recoverable: !!id });
        }
        throw err;
      }
    });

    // POST /transcribe?name=<id> — re-run dictation on a clip already in the
    // history. This is the retry for an entry whose transcription failed.
    scope.post('/transcribe', async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const id = typeof q['name'] === 'string' ? q['name'] : '';
      const clip = readAudioFile(id);
      if (!clip) return reply.code(404).send({ error: 'no audio for that entry' });
      try {
        const text = await dictate(clip.audio, clip.mime, cfg.dictation);
        if (text) {
          try {
            saveTranscript(text, new Date(), id);
          } catch {
            /* as above */
          }
        }
        return reply.send({ text });
      } catch (err) {
        if (err instanceof DictationError) {
          return reply.code(err.status).send({ error: err.message });
        }
        throw err;
      }
    });

    // PUT /pane-file?tab=<id> — persist an editor tab's note (atomic write,
    // capped at maxUploadBytes by the shared parser → 413 on overflow).
    scope.put('/pane-file', { bodyLimit: maxUploadBytes }, async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const tab = typeof q['tab'] === 'string' ? q['tab'] : '';
      if (!isTabId(tab) || registry.kindOf(tab) !== 'editor') {
        return reply.code(404).send({ error: 'unknown editor tab' });
      }
      // The '*' parser yields a Buffer, but fastify's BUILT-IN parsers win for
      // text/plain (string) and application/json (object) — accept all three.
      const body = req.body;
      const bytes = Buffer.isBuffer(body)
        ? body
        : typeof body === 'string'
          ? Buffer.from(body, 'utf8')
          : Buffer.alloc(0);
      await mkdir(notesDir, { recursive: true });
      const target = noteFile(tab);
      const tmp = `${target}.${process.pid}.tmp`;
      await writeFile(tmp, bytes, { mode: 0o600 });
      await rename(tmp, target);
      return reply.send({ ok: true });
    });

    // PUT /file?path=<absolute> — save one file from the browser's Edit mode.
    // It lives in THIS scope because the raw-body parser is only installed here;
    // registered outside it, fastify's built-in JSON parser would eat a .json
    // file's bytes and hand the route an object.
    scope.put('/file', { bodyLimit: maxUploadBytes }, async (req, reply) => {
      const q = req.query as Record<string, unknown>;
      const body = req.body;
      const text = Buffer.isBuffer(body)
        ? body.toString('utf8')
        : typeof body === 'string'
          ? body
          : JSON.stringify(body ?? '');
      const res = await writeTextFile(
        typeof q['path'] === 'string' ? q['path'] : '',
        text,
        maxUploadBytes,
        req.headers['if-match'],
      );
      if (!res.ok) {
        return reply
          .code(res.status)
          .send({ error: res.message, ...(res.etag ? { etag: res.etag } : {}) });
      }
      reply.header('etag', res.etag);
      return reply.send({ ok: true, path: res.path, size: res.size, etag: res.etag });
    });
  });

  // Same-origin artifact hosting: anything in <configDir>/artifacts/ is served
  // at /artifacts/<name>, cookie-gated like the app. fastify-static handles
  // path-traversal rejection; same-origin means these pages are always
  // embeddable in web tabs (unlike third-party sites that refuse framing).
  if (existsSync(artifactsDir)) {
    await app.register(fastifyStatic, {
      root: artifactsDir,
      prefix: '/artifacts/',
      decorateReply: false,
      index: false,
    });
  }

  const clientDir = resolveClientDir();
  if (existsSync(clientDir)) {
    // BEFORE the static handler, which would otherwise answer with the file
    // verbatim: an installed PWA paints its system bars from the MANIFEST, never
    // from the `<meta name="theme-color">` the client keeps in sync, so a static
    // colour here is a black status bar over a light theme. See manifest.ts.
    app.get('/manifest.webmanifest', async (_req, reply) => {
      const themed = await themedManifest(clientDir, themeIdFrom(loadSettings()));
      if (!themed) return reply.callNotFound(); // unreadable: let static try
      return reply.type('application/manifest+json').send(themed);
    });

    // Hashed build output: pre-compressed siblings (see vite-precompress.ts) and
    // a year of immutable caching, because the hash in the name IS the version.
    // Measured before this existed: `GET /assets/index-*.js` answered 962 KB
    // with NO content-encoding, and `max-age=0` on a file that can never change.
    //
    // `Vary: Accept-Encoding` is not optional here and this version of
    // @fastify/static does not add it. It sets `content-encoding` per request
    // but declares no variance, so a shared cache holding an `immutable`
    // response would hand brotli to a client that only accepts gzip — and with
    // `immutable` it would never revalidate its way out of that.
    await app.register(fastifyStatic, {
      root: join(clientDir, 'assets'),
      prefix: '/assets/',
      decorateReply: false,
      index: false,
      preCompressed: true,
      immutable: true,
      maxAge: 31536000_000,
      setHeaders: (res) => res.setHeader('vary', 'Accept-Encoding'),
    });

    // The Material icon set: compressible and effectively frozen, but NOT
    // content-hashed, so it gets compression and a day of caching rather than
    // `immutable` — re-running the vendor script must be able to take effect.
    // Checked once, at boot — like the artifacts mount. A server started before
    // the icons were vendored simply falls through to the root mount and serves
    // them uncompressed, which is a slower file browser and nothing worse.
    const iconDir = join(clientDir, 'file-icons');
    if (existsSync(iconDir)) {
      await app.register(fastifyStatic, {
        root: iconDir,
        prefix: '/file-icons/',
        decorateReply: false,
        index: false,
        preCompressed: true,
        maxAge: 86400_000,
        setHeaders: (res) => res.setHeader('vary', 'Accept-Encoding'),
      });
    }

    await app.register(fastifyStatic, { root: clientDir, prefix: '/' });
    // SPA fallback: serve index.html for unknown (authed) routes — except the
    // file namespaces, where a miss must be a real 404, not the app shell.
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split('?')[0] ?? '/';
      if (path.startsWith('/artifacts/') || path === '/pane-file') {
        return reply.code(404).send('not found');
      }
      // A mistyped /scm/ or /agent/ path or method is a JSON 404 the caller can read, not
      // the app shell (which a `res.json()` would choke on, naming nothing).
      if (path.startsWith('/scm/') || path.startsWith('/agent/')) {
        return reply.code(404).send({ error: 'not found' });
      }
      return reply.sendFile('index.html');
    });
  } else {
    app.get('/', async (_req, reply) =>
      reply
        .type('text/html')
        .send('<h1>palmux</h1><p>Client not built. Run <code>yarn build</code>.</p>'),
    );
  }

  broadcastSessions = attachWebSocket(
    app,
    authCfg,
    fonts.faces,
    cfg,
    registry,
    killTab,
    agents.attention,
    opts,
  );
  return app;
}

// ── WebSocket ↔ PTY bridge ──────────────────────────────────────────────────────

/** Answers how to send every client the tab list as it is now. */
function attachWebSocket(
  app: FastifyInstance,
  authCfg: AuthConfig,
  fonts: FontInfo[],
  cfg: AppConfig,
  registry: SessionRegistry,
  killTab: (id: string) => void,
  attention: Attention,
  opts: ServerOptions,
): () => void {
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  /** The sockets that had their handshake: only they hear broadcasts. */
  const connections = new Set<WebSocket>();
  /** The data sockets of terminals, from the moment they ask for a shell. */
  const attached = new Set<WebSocket>();
  const graceMs = opts.windowGraceMs ?? WINDOW_GRACE_MS;
  const closeMs = opts.windowCloseGraceMs ?? WINDOW_CLOSE_GRACE_MS;

  // Persisted config changes in one browser propagate to every open socket.
  const broadcast = (msg: string, except?: WebSocket) => {
    for (const ws of connections) {
      if (ws !== except && ws.readyState === ws.OPEN) ws.send(msg);
    }
  };

  // Let the self-update runner (owned by index.ts) tell every client that the
  // imminent disconnect is an intentional update rather than a dropped link.
  // An upgraded socket is a connection the HTTP server counts, and Fastify's
  // close() waits for every connection to end. A palmux with any browser open
  // therefore never finished closing: measured in the journal as
  // `State 'stop-sigterm' timed out. Killing.` 90s after SIGTERM, followed by a
  // SIGKILL of the whole cgroup — which is every shell the user had running.
  app.decorate('closeSockets', () => {
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
    }
    sockets.clear();
    connections.clear();
    wss.close();
  });

  app.decorate('broadcastScmComments', (repo: string, rev: number) => {
    broadcast(encodeServerMessage({ type: 'scmComments', repo, rev }));
  });

  // The data socket each terminal's PTY is attached to (last attach wins, as in `PtySession`).
  // The `palmux` CLI reaches the browser window it ran in through it.
  const terminalSockets = new Map<string, WebSocket>();
  app.decorate('terminalSocket', (id: string) => {
    const ws = terminalSockets.get(id);
    return ws && ws.readyState === ws.OPEN ? ws : undefined;
  });

  app.decorate('broadcastUpdating', (stage: UpdatingMessage['stage'], version?: string) => {
    broadcast(
      encodeServerMessage({
        type: 'updating',
        stage,
        ...(version !== undefined ? { version } : {}),
      }),
    );
  });

  const sessionsMessage = () =>
    encodeServerMessage({
      type: 'sessions',
      ids: registry.ids(),
      titles: registry.titles(),
      tabs: registry.tabs().map((tab) => {
        const shown = tab.kind === 'terminal' ? attention.shownAttention(tab.id) : undefined;
        return shown ? { ...tab, attention: shown } : tab;
      }),
      groups: registry.groups(),
    });
  // While the registry is not ready its list is partial or out of date.
  const broadcastSessions = () => {
    if (registry.ready()) broadcast(sessionsMessage());
  };

  // Hot-reload user theme files → re-register + rebroadcast to every client.
  watchThemes(() => {
    registerDynamicThemes(discoverThemes());
    broadcast(encodeServerMessage({ type: 'themes', themes: dynamicThemes() }));
  });
  registry.onListChanged(broadcastSessions);
  registry.onReady(() => {
    // They hold the mirrors of the connection that was lost: the clients attach again.
    for (const ws of attached) ws.close(1012);
    attached.clear();
    broadcastSessions();
  });

  // Detached windows: a window holds its tabs for as long as one of its control
  // sockets (`/ws?control=1&window=<wid>`) is open. When the last one closes while
  // the window still holds tabs, a grace timer starts and the tabs go back to the
  // main window if it runs out; any control socket for the id cancels it.
  const windowSockets = new Map<string, Set<WebSocket>>();
  const graceTimers = new Map<string, NodeJS.Timeout>();
  // Sockets whose window said `windowClosing`: their close gets the short grace.
  const closingSockets = new WeakSet<WebSocket>();

  const armGrace = (wid: string, ms: number, reason: 'grace' | 'closing') => {
    clearTimeout(graceTimers.get(wid));
    const timer = setTimeout(() => {
      graceTimers.delete(wid);
      if (!registry.ready()) {
        armGrace(wid, ms, reason);
        return;
      }
      const ids = registry.tabsOfWindow(wid);
      // Nothing left to release (the tabs were closed or moved meanwhile, and that
      // already broadcast), so there is nothing to announce.
      if (!registry.setWindow(ids, null)) return;
      broadcastSessions();
      console.info(`palmux: window ${wid} released ${ids.length} tabs (${reason})`);
    }, ms);
    // Never hold the process up on shutdown. Not cleared there either: a socket's
    // close fires after `terminate()` and would arm one again anyway.
    timer.unref();
    graceTimers.set(wid, timer);
  };
  const joinWindow = (wid: string, ws: WebSocket) => {
    let sockets = windowSockets.get(wid);
    if (!sockets) windowSockets.set(wid, (sockets = new Set()));
    sockets.add(ws);
    clearTimeout(graceTimers.get(wid));
    graceTimers.delete(wid);
  };
  const leaveWindow = (wid: string, ws: WebSocket) => {
    const sockets = windowSockets.get(wid);
    if (!sockets) return;
    sockets.delete(ws);
    if (sockets.size > 0) return;
    windowSockets.delete(wid);
    if (registry.tabsOfWindow(wid).length === 0) return;
    const closing = closingSockets.has(ws);
    armGrace(wid, closing ? closeMs : graceMs, closing ? 'closing' : 'grace');
  };
  const windows: ConnectionDeps['windows'] = {
    // Tabs moved into a window nobody is connected for yet (a popup still loading):
    // start the clock now, so one that never loads gives them back.
    moved: (wid) => {
      if (wid === null || windowSockets.has(wid)) return;
      if (registry.tabsOfWindow(wid).length > 0) armGrace(wid, graceMs, 'grace');
    },
    closing: (ws) => closingSockets.add(ws),
    resumed: (ws) => closingSockets.delete(ws),
  };

  // Titles change on every prompt redraw — coalesce retitle broadcasts.
  let titleTimer: ReturnType<typeof setTimeout> | undefined;
  registry.onTitleChanged(() => {
    clearTimeout(titleTimer);
    titleTimer = setTimeout(broadcastSessions, 300);
  });

  // Live-reload the extra-keys toolbar when ~/.config/palmux/extra-keys.json
  // is edited on disk — no page refresh needed.
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    watch(configDir(), (_event, filename) => {
      if (filename?.toString() !== 'extra-keys.json') return;
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        broadcast(encodeServerMessage({ type: 'extraKeys', extraKeys: loadExtraKeys() }));
      }, 150);
    });
  } catch {
    /* fs.watch unsupported here — a page refresh reloads the config instead */
  }

  app.server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/ws') {
      socket.destroy();
      return;
    }
    // Network rules first (cheapest rejection), then origin (cross-site WS
    // hijack guard — browser requests always carry Origin), then the cookie.
    if (!ipAllowed(req.socket.remoteAddress, cfg.allowedIps)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!wsOriginAllowed(req.headers.origin, req.headers.host, cfg.allowedOrigins)) {
      warnOriginRejected(req.headers.origin, req.headers.host);
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isRequestAuthed(req, authCfg)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const params = new URL(req.url ?? '', 'http://localhost').searchParams;
    // A control socket carries the app's tab-list/settings/control channel with
    // NO tab binding — so the client keeps that channel even when no terminal is
    // mounted (a pane-only split, or a lone non-terminal tab). It gets the full
    // handshake + broadcasts and handles control messages, but never a PTY.
    const isControl = params.get('control') === '1';
    const sid = params.get('session') ?? '0';
    const sessionId = isTabId(sid) ? sid : '0';
    // Stable per-pane identity (see PtySession.attach). Length-capped: it is
    // untrusted input that we only ever compare, never interpret.
    const clientKey = (params.get('client') ?? '').slice(0, 64);
    // `tmux=<name>` (or `tmux=` for a brand-new unnamed session) asks the terminal
    // this attach creates to land straight in that tmux session. Validated here and
    // quoted again in tmuxAttachCommand: it is a query parameter that ends up in
    // a line typed into a shell.
    const tmuxParam = params.get('tmux');
    const tmuxTarget =
      tmuxParam === null
        ? undefined
        : tmuxParam === ''
          ? tmuxAttachCommand(null)
          : isTmuxSessionName(tmuxParam)
            ? tmuxAttachCommand(tmuxParam)
            : undefined;
    // Every kind palmux knows, not a hand-kept list: a kind missing from it reads
    // as "no claim", and an attach by id to a non-terminal tab that is gone would
    // then spawn a shell on that id.
    const claimedKind = params.get('kind');
    const expectKind: TabKind | undefined = isTabKind(claimedKind) ? claimedKind : undefined;
    // The detached window this socket belongs to. An invalid value is ignored, as
    // if the param were absent: the socket then claims and leases nothing.
    const windowParam = params.get('window');
    const windowId = isWindowId(windowParam) ? windowParam : undefined;
    const nonce = params.get('nonce') ?? undefined;
    const newGenParam = params.get('new');
    const asks = !isControl && isGen(newGenParam) ? newGenParam : undefined;
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      // Only a control socket is the window's lease; a pane's data socket comes and
      // goes with its tab and only claims a terminal it spawns.
      const leased = isControl ? windowId : undefined;
      if (leased) joinWindow(leased, ws);
      const deps: ConnectionDeps = {
        connections,
        attached,
        readyWaitMs: opts.readyWaitMs ?? READY_WAIT_MS,
        broadcast,
        fonts,
        registry,
        sessionsMessage,
        killTab,
        maxUploadBytes: cfg.maxUploadBytes,
        webApps: cfg.webApps,
        windows,
        terminalSockets,
        attention,
        cliAnswered: (socket, msg) => app.cliAnswered(socket, msg),
      };
      void handleConnection(
        ws,
        sessionId,
        expectKind,
        isControl,
        clientKey,
        tmuxTarget,
        windowId,
        nonce,
        asks,
        deps,
      );
      ws.on('close', () => {
        sockets.delete(ws);
        connections.delete(ws);
        attached.delete(ws);
        attention.setViewing(ws, [], false);
        if (leased) leaveWindow(leased, ws);
      });
    });
  });
  return broadcastSessions;
}

interface ConnectionDeps {
  /** Joined once the handshake went out. */
  connections: Set<WebSocket>;
  attached: Set<WebSocket>;
  readyWaitMs: number;
  broadcast: (msg: string, except?: WebSocket) => void;
  fonts: FontInfo[];
  registry: SessionRegistry;
  sessionsMessage: () => string;
  killTab: (id: string) => void;
  maxUploadBytes: number;
  webApps: WebAppLink[];
  terminalSockets: Map<string, WebSocket>;
  attention: Attention;
  /** A `cliResult` arrived on `ws`. */
  cliAnswered: (ws: WebSocket, msg: CliResultMessage) => void;
  windows: {
    /** Tabs were moved to `window` (null = the main window). */
    moved(window: string | null): void;
    /** `ws` announced that its window is closing. */
    closing(ws: WebSocket): void;
    /** `ws` sent something after `windowClosing`: the unload did not happen. */
    resumed(ws: WebSocket): void;
  };
}

/** What reads or changes the tab list. */
const INVENTORY_MESSAGES: ReadonlySet<ClientMessage['type']> = new Set([
  'kill',
  'createTab',
  'updateTab',
  'replaceTab',
  'reorderTabs',
  'groupCreate',
  'groupUpdate',
  'moveToWindow',
]);

/**
 * What a browser's terminal answers when a program asks what it is (primary device attributes). The
 * server has answered already, for every program and with no browser open.
 */
const DEVICE_REPLY_RE = /^\x1b\[\?[\d;]*c$/;

async function handleConnection(
  ws: WebSocket,
  askedId: string,
  expectKind: TabKind | undefined,
  isControl: boolean,
  clientKey: string,
  /** What the terminal starts with if this attach creates it (tmux picker). */
  spawnCommand: string | undefined,
  /** The detached window this socket belongs to (already validated), if any. */
  window: string | undefined,
  /** The terminal this pane is on, by its tab's `nonce`. */
  nonce: string | undefined,
  /** The terminal this window asks for, by the `nonce` it gave it: made unless it is there already. */
  asks: string | undefined,
  deps: ConnectionDeps,
): Promise<void> {
  // Identity of this connection as THE active client of the session (one per
  // terminal; a later attach evicts it). `clientKey` is the LOGICAL identity —
  // stable across this pane's reconnects — so a reconnect can be told apart from
  // a rival. Absent (older client) means "never matches", i.e. the old behaviour.
  const client = {};
  let detach: () => void = () => {};
  let pty: PtySession | null = null;
  /** Takes what the client types while the shell it attaches to starts, which can take seconds. */
  let early: ReturnType<SessionRegistry['earlyInput']>;
  /** The last grid the client sent, which may be before it has a shell to give it to. */
  const grid: { last?: { cols: number; rows: number } } = {};
  const sendPong = () => ws.send(encodeServerMessage({ type: 'pong' }));
  /** A pane's ping is answered once its attach is: `opened` is the first frame a terminal gets. */
  let isAnswered = isControl;
  let owesPong = false;
  const answered = () => {
    isAnswered = true;
    if (owesPong) sendPong();
  };
  ws.on('message', (raw: Buffer, isBinary: boolean) => {
    if (isBinary) {
      const input = raw.toString('utf8');
      if (!deps.registry.ready() || DEVICE_REPLY_RE.test(input)) return;
      if (pty) pty.write(input);
      else early?.add(input);
      return;
    }
    const msg = parseClientMessage(raw.toString('utf8'));
    if (!msg) return;
    // Anything but the heartbeat after `windowClosing` means the unload was
    // cancelled, so a later real disconnect is a blip and gets the full grace. Except the word that
    // nobody looks at the window: a page is hidden as it unloads, after it said that it closes.
    const unloading =
      msg.type === 'ping' ||
      msg.type === 'windowClosing' ||
      (msg.type === 'viewing' && !msg.visible);
    if (!unloading) deps.windows.resumed(ws);
    if (INVENTORY_MESSAGES.has(msg.type) && !deps.registry.ready()) {
      // Its answer would come from a list that is not there yet. The app asks again after it
      // reconnects; a pane's socket has nothing to ask.
      if (isControl) ws.close(1013);
      return;
    }
    switch (msg.type) {
      case 'ping':
        // Liveness reply — lets the client detect a zombie socket (readyState
        // OPEN but dead) after a mobile background / network switch.
        if (isAnswered) sendPong();
        else owesPong = true;
        break;
      case 'resize': {
        // Clamp untrusted client dimensions, then contribute to the min size.
        const size = {
          cols: Math.min(Math.max(1, msg.cols | 0), 1000),
          rows: Math.min(Math.max(1, msg.rows | 0), 1000),
        };
        grid.last = size;
        pty?.resizeClient(client, size.cols, size.rows);
        break;
      }
      case 'settings': {
        // The merged object, not the incoming blob: a client that omits a key
        // (an older bundle, a partial save) must not export the default theme or
        // broadcast settings it never meant to drop.
        const settings = saveSettings(msg.settings);
        // Keep <configDir>/theme.sh in sync so the shell/tmux/delta colours
        // follow the palmux theme (unification export).
        writeThemeExport(configDir(), themeIdFrom(settings));
        deps.broadcast(encodeServerMessage({ type: 'settings', settings }), ws);
        break;
      }
      case 'extraKeys': {
        const extraKeys = msg.extraKeys as JsonObject;
        saveExtraKeys(extraKeys);
        deps.broadcast(encodeServerMessage({ type: 'extraKeys', extraKeys }), ws);
        break;
      }
      case 'kill': {
        // The window asked its user first. By the answer the id may be another tab's, so a terminal
        // is closed only by its own nonce: a kill without one was meant for a tab of another kind.
        // The nonce finds it: the id a window has for a new terminal can be from an older list.
        const id = idOfNamed(msg, deps.registry);
        if (!deps.registry.isCurrent({ ...msg, id })) {
          if (deps.connections.has(ws)) ws.send(deps.sessionsMessage());
          break;
        }
        deps.killTab(id);
        break;
      }
      case 'cliResult':
        deps.cliAnswered(ws, msg);
        break;
      case 'importTheme': {
        // Async: the fetch must not block the socket. On success the themes-dir
        // watcher rebroadcasts `themes` to everyone; the reply goes only to the
        // asker, which is the one that can select it and show the toast.
        void importTheme(msg.source, msg.content)
          .catch(() => ({ ok: false as const, error: 'Could not import that theme' }))
          .then((r) => {
            if (ws.readyState !== ws.OPEN) return;
            ws.send(
              encodeServerMessage(
                r.ok
                  ? { type: 'themeImported', ok: true, id: r.id, detail: r.name }
                  : { type: 'themeImported', ok: false, detail: r.error },
              ),
            );
          });
        break;
      }
      // What the app shows, and only its own socket says it: a pane's socket ends with the pane.
      case 'viewing':
        if (isControl) deps.attention.setViewing(ws, msg.tabs, msg.visible);
        break;
      case 'interact':
        if (isControl) deps.attention.interact(msg);
        break;
      case 'reorderTabs': {
        // The registry validates; a real change fires listChanged → broadcast.
        deps.registry.reorder(msg.ids);
        break;
      }
      case 'groupCreate': {
        deps.registry.groupCreate(msg.ids, {
          ...(msg.name !== undefined ? { name: msg.name } : {}),
          ...(msg.color !== undefined ? { color: msg.color } : {}),
        });
        break;
      }
      case 'groupUpdate': {
        deps.registry.groupUpdate(msg.id, {
          ...(msg.name !== undefined ? { name: msg.name } : {}),
          ...(msg.color !== undefined ? { color: msg.color } : {}),
          ...(msg.addIds !== undefined ? { addIds: msg.addIds } : {}),
          ...(msg.removeIds !== undefined ? { removeIds: msg.removeIds } : {}),
          ...(msg.dissolve !== undefined ? { dissolve: msg.dissolve } : {}),
          ...(msg.order !== undefined ? { order: msg.order } : {}),
        });
        break;
      }
      case 'moveToWindow': {
        // One broadcast for the whole move; it is also the answer (no ack frame). A
        // move that changes nothing must not restart the window's grace either.
        if (!deps.registry.setWindow(msg.ids, msg.window)) break;
        deps.broadcast(deps.sessionsMessage());
        deps.windows.moved(msg.window);
        break;
      }
      case 'windowClosing': {
        deps.windows.closing(ws);
        break;
      }
      case 'createTab': {
        const id = deps.registry.createTab({
          kind: msg.kind,
          ...(msg.url !== undefined ? { url: msg.url } : {}),
          ...(msg.name !== undefined ? { name: msg.name } : {}),
          ...(msg.color !== undefined ? { color: msg.color } : {}),
          ...(msg.window !== undefined ? { window: msg.window } : {}),
          ...(msg.preview ? { preview: true as const } : {}),
        });
        if (id !== null && msg.window !== undefined) deps.windows.moved(msg.window);
        // Ack the assigned id to THIS client so it switches deterministically.
        if (id !== null && ws.readyState === ws.OPEN) {
          ws.send(encodeServerMessage({ type: 'tabCreated', id }));
        }
        break;
      }
      case 'updateTab': {
        deps.registry.updateTab(msg.id, {
          ...(msg.name !== undefined ? { name: msg.name } : {}),
          ...(msg.color !== undefined ? { color: msg.color } : {}),
          ...(msg.url !== undefined ? { url: msg.url } : {}),
          ...(msg.preview === false ? { preview: false as const } : {}),
        });
        break;
      }
      case 'replaceTab': {
        const id = deps.registry.replaceTab(msg.id, { kind: msg.kind, url: msg.url }, window);
        if (id !== null && window !== undefined) deps.windows.moved(window);
        if (id !== null && ws.readyState === ws.OPEN) {
          ws.send(encodeServerMessage({ type: 'tabCreated', id }));
        }
        break;
      }
    }
  });

  ws.on('close', () => detach());
  ws.on('error', () => detach());
  // Asked again after each wait: the connection to the host may be lost before this goes on.
  while (!deps.registry.ready()) {
    if (!(await deps.registry.whenReady(deps.readyWaitMs))) {
      ws.close(1013);
      return;
    }
  }
  // The browser may have left meanwhile, and an attach that nobody waits for would open a tab.
  if (ws.readyState !== ws.OPEN) return;
  // Nothing may wait between this and the `open` below, or two windows would get one id.
  // The nonce says which terminal it is; the id a pane has for it can be from an older list.
  const sessionId =
    asks === undefined
      ? idOfNamed({ id: askedId, nonce }, deps.registry)
      : deps.registry.place(asks, askedId);
  if (sessionId === undefined) {
    ws.send(encodeServerMessage({ type: 'exit', code: null, signal: null }));
    ws.close();
    return;
  }
  // Ids are recycled: this one may name no tab now, or a tab that another pane shows.
  if (!isControl && nonce !== undefined && !deps.registry.isCurrent({ id: sessionId, nonce })) {
    // The shells are known by now, so it never comes back, and without a word the pane tries for ever.
    ws.send(encodeServerMessage({ type: 'exit', code: null, signal: null }));
    ws.close();
    return;
  }

  // Terminal tabs get the full PTY bridge; non-terminal tabs (and control
  // sockets) get a metadata-only attach — same handshake (so settings/fonts/
  // broadcasts flow) but no snapshot, no binary frames, and input/resize are
  // ignored. The registry is authoritative for a KNOWN id; for an unknown id we
  // honor the client's expected kind so a reconnect to a just-killed pane doesn't
  // spawn a stray terminal there — only a client that actually expects a terminal
  // (a new /N URL) gets one spawned. A control socket never binds a PTY.
  const kind = isControl
    ? 'control'
    : (deps.registry.kindOf(sessionId) ?? expectKind ?? 'terminal');
  /** The first word on an attach that is taken: a pane learns which terminal it is on nowhere else. */
  const sayOpened = (): string => {
    const own = deps.registry.tabs().find((tab) => tab.id === sessionId)!.nonce!;
    ws.send(encodeServerMessage({ type: 'opened', id: sessionId, nonce: own }));
    answered();
    return own;
  };
  /** Another attach has the terminal now, whether its shell runs or still starts. */
  const onEvict = (byTheSameClient: boolean): void => {
    // What this socket still had on its way would be typed into what its successor types.
    pty = null;
    early = undefined;
    if (ws.readyState !== ws.OPEN) return;
    // The same pane reconnecting (network blip, tab restore) is NOT a
    // takeover: just close the spent socket. Announcing it would show
    // "opened somewhere else" for a session the client never lost.
    if (byTheSameClient) {
      ws.close();
      return;
    }
    // Tell this client BEFORE closing — frames are delivered in order, so it
    // suppresses its auto-reconnect (which would otherwise take the session
    // straight back, forever). A rival gets a manual Take back. A socket of a
    // window that no longer holds the tab is not one: the tab moved, and the
    // `sessions` broadcast that moved it went out before this attach could
    // happen, but on another socket, which can bring it later than this frame.
    // Without the flag that pane showed "Opened somewhere else." until it did.
    const moved = deps.registry.windowOf(sessionId) !== window;
    ws.send(encodeServerMessage(moved ? { type: 'detached', moved } : { type: 'detached' }));
    ws.close();
  };
  let opened: OpenedTerminal | null = null;
  if (kind === 'terminal' && nonce === undefined && asks === undefined) {
    // No name at all is a window loaded before panes had one. It keeps the terminals that outlive a
    // restart, but cannot say that this id is still one of them: so it gets a shell that runs and
    // that no pane shows, and never starts one. `exit` is the answer it does not retry. Not even its
    // own connection makes room: this can be the late one of the two. It is closed without a word
    // then, and the window tries again until the other has ended.
    const running = deps.registry.running(sessionId);
    if (!running || running.emptySince() === null) {
      if (!running) ws.send(encodeServerMessage({ type: 'exit', code: null, signal: null }));
      else if (running.heldByOther(clientKey)) ws.send(encodeServerMessage({ type: 'detached' }));
      ws.close();
      return;
    }
    deps.attached.add(ws);
    sayOpened();
    opened = { pty: running };
  } else if (kind === 'terminal') {
    // Only the attach that creates the id claims it; a reconnect to a tab that
    // exists must not restart its window's grace.
    const claims = window !== undefined && !deps.registry.has(sessionId);
    deps.attached.add(ws);
    const opening = deps.registry.open(sessionId, {
      ...(asks !== undefined ? { gen: asks } : {}),
      ...(spawnCommand ? { command: spawnCommand } : {}),
      ...(window ? { window } : {}),
    });
    // A window that is not connected yet gets the clock now, as a move into it does.
    if (claims) deps.windows.moved(window);
    const own = sayOpened();
    // Asked for again after a lost answer, and another window waits for it by now.
    if (asks !== undefined && deps.registry.awaitedByOther(sessionId, clientKey)) {
      ws.send(encodeServerMessage({ type: 'detached' }));
      ws.close();
      return;
    }
    early = deps.registry.earlyInput(sessionId, { key: clientKey, onEvict });
    if (early) ws.on('close', early.leave);
    opened = await opening;
    // Asked for again after a lost answer, and shown by another window by now.
    if (asks !== undefined && 'pty' in opened && opened.pty.heldByOther(clientKey)) {
      if (ws.readyState === ws.OPEN) ws.send(encodeServerMessage({ type: 'detached' }));
      ws.close();
      return;
    }
    // The connection to the host was lost right after the answer: what is known here is old. The
    // next inventory closes this socket, and the pane attaches again.
    if (!deps.registry.ready()) return;
    // Closed meanwhile. The id may be another terminal's by now, and what follows would tell this
    // pane about that one.
    if (!deps.registry.isCurrent({ id: sessionId, nonce: own })) {
      if (ws.readyState === ws.OPEN) {
        ws.send(encodeServerMessage({ type: 'exit', code: null, signal: null }));
        ws.close();
      }
      return;
    }
  } else {
    answered();
  }
  if (ws.readyState !== ws.OPEN) return;

  const session = opened && 'pty' in opened ? opened.pty : null;
  // Handshake: ready (the live PTY's current size + upload cap) + config + fonts.
  ws.send(
    encodeServerMessage({
      type: 'ready',
      cols: session?.cols ?? 80,
      rows: session?.rows ?? 24,
      maxUploadBytes: deps.maxUploadBytes,
      webApps: deps.webApps,
      version: APP_VERSION,
      detachedWindows: true,
      previewTabs: true,
      scmBatchWrites: true,
      fileViewers: true,
      fileEtags: true,
      answersDa1: true,
    }),
  );
  ws.send(encodeServerMessage({ type: 'settings', settings: loadSettings() }));
  ws.send(encodeServerMessage({ type: 'extraKeys', extraKeys: loadExtraKeys() }));
  if (deps.fonts.length) ws.send(encodeServerMessage({ type: 'fonts', fonts: deps.fonts }));
  const themes = dynamicThemes();
  if (themes.length) ws.send(encodeServerMessage({ type: 'themes', themes }));
  ws.send(deps.sessionsMessage());
  deps.connections.add(ws);

  if (opened && 'error' in opened) {
    // Before any screen or exit of a shell: the browser reads those as "it started".
    ws.send(encodeServerMessage({ type: 'spawnFailed', error: opened.error }));
    ws.close();
    return;
  }
  if (session) {
    // Replay recent output so a refreshed/reconnected client restores its screen.
    // The 'snapshot' marker tells the client to discard any input the terminal
    // emits while processing the replay (e.g. responses to replayed queries). It goes out for an
    // empty screen as well: the pane may still show the shell it had before, with its modes.
    ws.send(encodeServerMessage({ type: 'snapshot' }));
    ws.send(session.snapshot());

    // Attach to the live stream, TAKING OVER from any earlier client; detach
    // (NOT kill) when this client goes away.
    detach = session.attach(
      client,
      clientKey,
      // `bytes` is the chunk the replay ring already encoded — sending it as-is
      // is what removes the second `Buffer.from(data, 'utf8')` of identical
      // content from the terminal's hottest path.
      (_data, bytes) => {
        if (ws.readyState === ws.OPEN) ws.send(bytes);
      },
      (code, signal) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(encodeServerMessage({ type: 'exit', code, signal }));
          ws.close();
        }
      },
      onEvict,
    );
    pty = session;
    if (grid.last) pty.resizeClient(client, grid.last.cols, grid.last.rows);
    deps.terminalSockets.set(sessionId, ws);
    ws.on('close', () => {
      if (deps.terminalSockets.get(sessionId) === ws) deps.terminalSockets.delete(sessionId);
    });
  }
}
