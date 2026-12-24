// ── palmux wire protocol ──────────────────────────────────────────────────
//
// The WebSocket carries two kinds of frames:
//   • Binary frames — raw PTY bytes, both directions, outside any envelope.
//   • Text frames   — a single JSON object, one of the discriminated unions below.
//
// `settings` and `extraKeys` payloads are intentionally opaque (`JsonObject`):
// the server persists and rebroadcasts them without understanding their shape,
// and the client owns the schema. Nothing is locked into a generated type.

import { isGroupId, isTabId } from './session-ids';
import type { ColorProfile } from './theme-colors';

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

/**
 * Default upload cap (50 MB) — used when config/ready omit an explicit value.
 *
 * Deliberately NOT raised alongside the download cap. The upload body is
 * accumulated in memory before it reaches the temp file, so this number is also
 * a per-request RSS budget; the operator raises it knowingly via
 * `maxUploadBytes: "1GB"` in config.json.
 */
export const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * One path's outcome from `POST /files/delete`. Per-path rather than a single
 * status because a bulk delete partially failing is normal, and the caller has
 * to be able to say which ones survived.
 */
export type DeleteResult =
  | { path: string; ok: true; kind: 'file' | 'directory'; entries?: number }
  | { path: string; ok: false; message: string };

/** Default cap on one /download response (1 GB). The zip is streamed. */
export const DEFAULT_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

// ── Workspace tabs ────────────────────────────────────────────────────────────
//
// Every workspace slot (/0, /1, …) is a tab. Only `terminal` tabs own a PTY;
// the other kinds are metadata the server persists and rebroadcasts.

// `review` is the Source Control diff review; its `url` is `changes:<abs top>` or
// `staged:<abs top>` (see `parseReviewUrl`). An older client drops the unknown kind.
export type TabKind = 'terminal' | 'web' | 'dashboard' | 'editor' | 'markdown' | 'review';

export const TAB_KINDS: readonly TabKind[] = [
  'terminal',
  'web',
  'dashboard',
  'editor',
  'markdown',
  'review',
];

export function isTabKind(v: unknown): v is TabKind {
  return typeof v === 'string' && (TAB_KINDS as readonly string[]).includes(v);
}

// A detached window id: 'w' followed by 6–16 lowercase-alnum chars. The opener mints
// it (`newWindowId`, 'w' + 10 base-36 chars) and the server validates it with this
// same rule. Shape-distinct from a tab id (a bare number) and a group id ('g…').
const WINDOW_ID_RE = /^w[0-9a-z]{6,16}$/;

export function isWindowId(s: unknown): s is string {
  return typeof s === 'string' && WINDOW_ID_RE.test(s);
}

/** What a terminal's programs or agents last said they are doing. */
export type AttentionState = 'none' | 'working' | 'waiting' | 'done' | 'bell';

export const ATTENTION_STATES: readonly AttentionState[] = [
  'none',
  'working',
  'waiting',
  'done',
  'bell',
];

export function isAttentionState(v: unknown): v is AttentionState {
  return typeof v === 'string' && (ATTENTION_STATES as readonly string[]).includes(v);
}

export interface TabAttention {
  state: AttentionState;
  message?: string;
}

// A terminal record's generation: 8 lowercase hex characters.
const NONCE_RE = /^[0-9a-f]{8}$/;

export interface TabMeta {
  /** Numeric-string workspace id — same id space as the URL path. */
  id: string;
  kind: TabKind;
  /** Custom user-given name; display precedence: name > title > kind default. */
  name?: string;
  /** Palette color name (client-defined palette); absent = no accent. */
  color?: string;
  /** Embedded page URL (web tabs only). */
  url?: string;
  /** Live OSC 0/2 window title (terminal tabs only). */
  title?: string;
  /** Tab-group membership (isGroupId); absent = ungrouped. Independent of the
   *  tab's own name/color — the group has its own (see TabGroup). */
  groupId?: string;
  /** Detached window holding this tab (isWindowId); absent = the main window. */
  window?: string;
  /** A preview tab (review, or editor with a url): the next open may replace it. Absent = pinned. */
  preview?: true;
  /** Set for one broadcast on a tab that replaced this id in place; never persisted. */
  replaces?: string;
  /** The mark nobody has looked at yet (terminal tabs only); never persisted. */
  attention?: TabAttention;
  /** Names which terminal this is: ids are recycled, a nonce is not. */
  nonce?: string;
}

/**
 * A named, colored cluster of contiguous tabs. Server-authoritative; carried in
 * `sessions.groups`, strip-ordered (a group's position = its first member's).
 * `color`/`name` are independent of any member tab's own color/name.
 */
export interface TabGroup {
  /** isGroupId — server-minted, e.g. 'g3f9k2a1'. */
  id: string;
  /** Optional label; the chip shows a colored dot when absent. */
  name?: string;
  /** Palette color NAME (a TAB_COLORS name); always present after create. */
  color: string;
}

/** A deployment-configured web app (config.json `webApps`), e.g. SilverBullet. */
export interface WebAppLink {
  name: string;
  url: string;
  icon?: string;
}

// ── Server → client ───────────────────────────────────────────────────────────

/** Sent once after the PTY is attached and ready. */
export interface ReadyMessage {
  type: 'ready';
  cols: number;
  rows: number;
  /** Server-enforced upload cap (bytes) so the client can reject early. */
  maxUploadBytes: number;
  /** Deployment-configured web apps offered on the new-tab page. */
  webApps: WebAppLink[];
  /** Server build version (package version + optional short git sha); '' if unknown. */
  version: string;
  /** Present (`true`) when the server supports detached windows; absent on an older server. */
  detachedWindows?: true;
  /** Present (`true`) when the server supports preview tabs and `replaceTab`. */
  previewTabs?: true;
  /** Present (`true`) when the server has the batch stage, unstage and discard routes. */
  scmBatchWrites?: true;
  /**
   * Present (`true`) when the server has `/file-raw` (pdf, audio and video viewers) and the literal
   * `/file-download`. Decides presentation only; the download's own marker header decides saving.
   */
  fileViewers?: true;
  /**
   * Present (`true`) when `/file`, `/md-file`, `/file-raw` and `/file-image` answer an `etag` and take
   * `If-None-Match`, and `PUT /file` takes `If-Match`: what an open file's live reload and its stale-save
   * guard stand on.
   */
  fileEtags?: true;
  /**
   * Present (`true`) when the server answers a program's primary device attributes query itself, so
   * the browser must not. Absent on an older server, where the browser still has to answer.
   */
  answersDa1?: true;
}

/** Current server-persisted settings. Sent on connect and after any change. */
export interface SettingsMessage {
  type: 'settings';
  settings: JsonObject;
}

/** Current extra-keys (Termux-style mobile toolbar) config. */
export interface ExtraKeysMessage {
  type: 'extraKeys';
  extraKeys: JsonObject;
}

/** The PTY process exited; the client shows a "session ended" state. */
export interface ExitMessage {
  type: 'exit';
  code: number | null;
  signal: number | null;
}

const SPAWN_ERROR_MAX = 500;

/**
 * The shell could not be started. The tab stays, so this is not an `exit`: the pane shows the
 * reason and offers to try again instead of reconnecting by itself. Sent on the data socket.
 */
export interface SpawnFailedMessage {
  type: 'spawnFailed';
  /** Why, as the server's host reported it; the parser cuts it to `SPAWN_ERROR_MAX`. */
  error: string;
}

/**
 * Another tab, of any kind, has the id this pane was about to create a terminal under: two windows
 * picked the same free id. A close follows. Told apart from a lost connection because the pane must
 * not try again: by then the list names the other tab, and a terminal would be taken over. Sent on
 * the data socket.
 */
export interface IdTakenMessage {
  type: 'idTaken';
}

/**
 * The attach was accepted, and this is the terminal it is on (`TabMeta.nonce`). It is the first frame on
 * the data socket and goes out before the shell runs, so a pane that leaves or closes the tab right
 * after asking for a terminal still knows which one it made.
 */
export interface OpenedMessage {
  type: 'opened';
  nonce: string;
}

/**
 * Another client attached to this session and took it over. A terminal session
 * has exactly ONE active client: the newest attach wins and every earlier one
 * gets this, then a close. Distinct from `exit` — the shell is alive and well,
 * this client just no longer owns it, so the UI offers to take it back rather
 * than reporting a dead session.
 */
export interface DetachedMessage {
  type: 'detached';
  /**
   * Present (`true`) when the tab has moved to another window: the evicted socket's window no
   * longer holds it, and the `sessions` broadcast that moved it (sent before this frame, on the
   * control socket) takes the pane away. Not a rival, so the pane shows nothing. Absent on a
   * takeover, and from an older server.
   */
  moved?: true;
}

/**
 * Download these server paths in this browser window: the `palmux download` CLI,
 * sent on the data socket of the terminal the command ran in. Each path is already
 * absolute (or `~/`) and was checked by `resolveDownload`; the client fetches each
 * from `GET /download`, as the rail's Download does.
 */
export interface DownloadMessage {
  type: 'download';
  paths: string[];
}

/**
 * `palmux open`: open each file, in order, as a pinned editor tab in this window, on
 * the data socket of the terminal the command ran in. The paths are absolute and the
 * server already checked each is a regular file within the editor's limit. The window
 * answers with a `cliResult` naming `requestId`, on the same socket.
 */
export interface CliOpenMessage {
  type: 'cliOpen';
  requestId: string;
  paths: string[];
  /**
   * Where to put the cursor in a file, from a `file:line[:col]` argument; one entry per such
   * argument, in order (a later one for the same path wins). Lines and columns count from 1. An
   * older client drops the field and opens the file at the top.
   */
  goto?: CliGoto[];
}

/** A cursor position `palmux open file:line[:col]` asked for. */
export interface CliGoto {
  path: string;
  line: number;
  column?: number;
}

/**
 * `palmux web`: show `url` (http or https, already normalised by the server) in a web tab of
 * this window, selecting the one already open on it. Answered with a `cliResult` whose one
 * entry's `path` is `url`.
 */
export interface CliWebMessage {
  type: 'cliWeb';
  requestId: string;
  url: string;
}

/**
 * `palmux git`: add `repo` (a work tree's canonical top) to the project list when it
 * is missing, make it this device's active project and open Source Control. Answered
 * with a `cliResult` whose one entry's `path` is `repo`.
 */
export interface CliGitMessage {
  type: 'cliGit';
  requestId: string;
  repo: string;
}

/** Outcome of an `importTheme`, reported back to the client that asked. */
export interface ThemeImportedMessage {
  type: 'themeImported';
  ok: boolean;
  /** Theme id to select on success (matches the discovered profile). */
  id?: string;
  /** Display name on success, human-readable reason on failure. */
  detail?: string;
}

/** One concrete font face discovered under the server's font directories. */
export interface FontInfo {
  /** CSS family name (faces of the same family share it). */
  family: string;
  /** OS/2 weight class (100–900). */
  weight: number;
  style: 'normal' | 'italic';
  /** Server URL that streams the font file. */
  url: string;
}

/** Fonts the client may register (@font-face) and offer in the picker. */
export interface FontsMessage {
  type: 'fonts';
  fonts: FontInfo[];
}

/** Externally-discovered color themes (user files / emulator configs) offered in
 *  the theme picker alongside the built-ins. */
export interface ThemesMessage {
  type: 'themes';
  themes: ColorProfile[];
}

/**
 * Sent immediately before the binary buffer-replay frame on (re)connect. Tells
 * the client the next binary frame is replayed history, so it must discard any
 * input the terminal generates while processing it (e.g. a Device Attributes
 * response to a replayed query — otherwise it lands as typed text like "?1;2c").
 */
export interface SnapshotMessage {
  type: 'snapshot';
}

/**
 * The live workspace tabs. Sent on connect and broadcast whenever a tab is
 * created, exits, is killed, retitles, or has its metadata updated, so
 * switcher UIs stay in sync. `ids`/`titles` are kept (derived from `tabs`)
 * so clients built before tab kinds existed keep working.
 */
export interface SessionsMessage {
  type: 'sessions';
  ids: string[];
  /** Session id → window title; ids with no title yet are absent. */
  titles: { [id: string]: string };
  /** Full per-tab metadata; parser synthesizes terminal tabs from ids/titles
      when talking to an older server that doesn't send it. */
  tabs: TabMeta[];
  /** Tab groups, strip-ordered. `[]` on an older server (parse default). */
  groups: TabGroup[];
}

/**
 * Sent only to the client that requested `createTab`, carrying the assigned id
 * so it can switch to the new tab deterministically (no guessing from the
 * broadcast — which would race with tabs created on other devices).
 */
export interface TabCreatedMessage {
  type: 'tabCreated';
  id: string;
}

/**
 * A project's review comments were written. Sent to every control socket on each
 * write, independent of the git status poll; a client showing that project
 * refetches when `rev` is newer than the one it last applied.
 */
export interface ScmCommentsMessage {
  type: 'scmComments';
  /** The project's canonical top-level path. */
  repo: string;
  rev: number;
}

/** Liveness reply to a client `ping` — lets the client detect a dead (zombie)
 *  socket that still reads OPEN after a mobile background/network switch. */
export interface PongMessage {
  type: 'pong';
}

/**
 * An opt-in self-update is in progress. Lets the client present the imminent
 * disconnect as an INTENTIONAL update ("updating / reconnecting") rather than a
 * lost connection. `restarting` is sent immediately before the handoff, so the
 * shells survive underneath.
 */
export interface UpdatingMessage {
  type: 'updating';
  stage: 'downloading' | 'staging' | 'restarting' | 'failed';
  /** The version being moved to, when known. */
  version?: string;
}

export type ServerMessage =
  | ReadyMessage
  | SettingsMessage
  | ExtraKeysMessage
  | ExitMessage
  | SpawnFailedMessage
  | IdTakenMessage
  | OpenedMessage
  | DetachedMessage
  | DownloadMessage
  | CliOpenMessage
  | CliGitMessage
  | CliWebMessage
  | ThemeImportedMessage
  | FontsMessage
  | ThemesMessage
  | SnapshotMessage
  | SessionsMessage
  | TabCreatedMessage
  | PongMessage
  | UpdatingMessage
  | ScmCommentsMessage;

// ── Client → server ───────────────────────────────────────────────────────────

/** Request a PTY resize. */
export interface ResizeMessage {
  type: 'resize';
  cols: number;
  rows: number;
}

/** Persist updated settings (server stores and rebroadcasts verbatim). */
export interface ClientSettingsMessage {
  type: 'settings';
  settings: JsonObject;
}

/** Persist updated extra-keys config. */
export interface ClientExtraKeysMessage {
  type: 'extraKeys';
  extraKeys: JsonObject;
}

/**
 * Kill a workspace tab by id (a terminal's shell is terminated; any kind is removed). `nonce` is the
 * terminal's as the user was asked about it: where another tab has the id by now the server closes
 * nothing and answers with the list. A tab that is no terminal has none, so without one no terminal is
 * closed, not even for a window from before 2.0, which knows none.
 */
export interface KillMessage extends ShownTab {
  type: 'kill';
}

/** Create a tab; the server assigns the lowest free numeric id. */
export interface CreateTabMessage {
  type: 'createTab';
  kind: TabKind;
  /** Required for `web` tabs (the server drops a web create without it). */
  url?: string;
  name?: string;
  color?: string;
  /** Detached window to create the tab in (isWindowId); absent = the main window. */
  window?: string;
  /** Open as a preview (honoured for `review` and url-bearing `editor` only). */
  preview?: true;
}

/** Update tab metadata. Empty-string `name`/`color` clears the field. */
export interface UpdateTabMessage {
  type: 'updateTab';
  id: string;
  name?: string;
  color?: string;
  /** Applied to `web` tabs only; ignored on other kinds. */
  url?: string;
  /** `false` pins a preview tab; `true` is not part of the protocol. */
  preview?: false;
}

/** Replace the preview tab `id` in place (or open a new preview when it cannot be replaced). */
export interface ReplaceTabMessage {
  type: 'replaceTab';
  id: string;
  kind: 'editor' | 'review';
  url: string;
}

/**
 * Reorder the tab strip: the full desired id order. The server applies it as a
 * forgiving permutation (unknown ids ignored, omitted known ids appended in
 * their prior relative order) — a stale client can never lose or duplicate a
 * tab. The result arrives via the next `sessions` broadcast, whose `tabs`
 * array order is the authoritative display order.
 */
export interface ReorderTabsMessage {
  type: 'reorderTabs';
  ids: string[];
}

/** Create a tab group from `ids` (server assigns the group id, and a palette
 *  default color when `color` is omitted). Empty/all-unknown ids = no-op. */
export interface GroupCreateMessage {
  type: 'groupCreate';
  ids: string[];
  name?: string;
  color?: string;
}

/**
 * Mutate a group: rename/recolor, add/remove members, dissolve, and/or set the
 * full strip `order`. A join/leave drop sends `addIds`/`removeIds` WITH `order`
 * so membership + position change atomically (a plain reorder can't move
 * membership — the server would normalize the tab back). `dissolve` ungroups
 * all members (they keep their own colors).
 */
export interface GroupUpdateMessage {
  type: 'groupUpdate';
  id: string;
  name?: string;
  color?: string;
  addIds?: string[];
  removeIds?: string[];
  dissolve?: boolean;
  order?: string[];
}

/**
 * Move tabs into a detached window, or back to the main window (`window: null`).
 * Unknown ids are ignored. Order and groups are untouched; the next `sessions`
 * broadcast, whose tabs carry `window`, is the answer.
 */
export interface MoveToWindowMessage {
  type: 'moveToWindow';
  ids: string[];
  window: string | null;
}

/** A detached window is going away (`pagehide`): its control socket's close starts
 *  the short release grace instead of the long one. */
export interface WindowClosingMessage {
  type: 'windowClosing';
}

/** Liveness probe; the server replies with `pong`. Used to detect a zombie
 *  socket (readyState OPEN but the connection is dead — common on mobile). */
export interface PingMessage {
  type: 'ping';
}

/** Cap on a pasted theme file, in UTF-8 bytes. */
export const MAX_THEME_CONTENT_BYTES = 64 * 1024;

/** Import a colour theme from a URL (or a bare Gogh theme name), or from a pasted file. */
export interface ImportThemeMessage {
  type: 'importTheme';
  /** Whatever the user pasted — the server resolves it to a fetchable URL. */
  source: string;
  /** A theme file's own text, at most `MAX_THEME_CONTENT_BYTES`; nothing is fetched then. */
  content?: string;
}

/**
 * A tab as a window shows it. `nonce` is that of the terminal its pane is attached to
 * (`TabMeta.nonce`): the id can be another terminal's by the time the server hears of it.
 */
export interface ShownTab {
  id: string;
  nonce?: string;
}

/**
 * The tabs this window shows, one per pane, and whether someone can be looking: the document is
 * visible and has focus. The server keeps it per control socket.
 */
export interface ViewingMessage {
  type: 'viewing';
  tabs: ShownTab[];
  visible: boolean;
}

/** The user pressed a key or a pointer in the pane showing this tab. */
export interface InteractMessage extends ShownTab {
  type: 'interact';
}

/** One path's outcome in a `cliResult`. */
export interface CliResultEntry {
  path: string;
  ok: boolean;
  /** Why it failed, when `ok` is false. */
  error?: string;
}

/**
 * The window's answer to a `cliOpen` or `cliGit`, on the data socket it came on: one
 * entry per path for an open, one (`path` = the repo) for a git. `note` is something
 * the user should hear that is not a failure (a window with no Source Control panel).
 */
export interface CliResultMessage {
  type: 'cliResult';
  requestId: string;
  results: CliResultEntry[];
  note?: string;
}

export type ClientMessage =
  | ResizeMessage
  | ClientSettingsMessage
  | ClientExtraKeysMessage
  | KillMessage
  | CreateTabMessage
  | UpdateTabMessage
  | ReplaceTabMessage
  | ReorderTabsMessage
  | GroupCreateMessage
  | GroupUpdateMessage
  | ImportThemeMessage
  | MoveToWindowMessage
  | WindowClosingMessage
  | CliResultMessage
  | ViewingMessage
  | InteractMessage
  | PingMessage;

// ── Encode / decode helpers ───────────────────────────────────────────────────

export function encodeServerMessage(msg: ServerMessage): string {
  return JSON.stringify(msg);
}

export function encodeClientMessage(msg: ClientMessage): string {
  return JSON.stringify(msg);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Copy optional string fields, skipping non-strings (exactOptionalPropertyTypes-safe). */
function copyStrings<K extends string>(
  raw: Record<string, unknown>,
  keys: readonly K[],
): { [P in K]?: string } {
  const out: { [P in K]?: string } = {};
  for (const k of keys) {
    if (typeof raw[k] === 'string') out[k] = raw[k] as string;
  }
  return out;
}

function parseTabAttention(v: unknown): TabAttention | null {
  if (!isRecord(v) || !isAttentionState(v['state'])) return null;
  return { state: v['state'], ...copyStrings(v, ['message']) };
}

const isNonce = (v: unknown): v is string => typeof v === 'string' && NONCE_RE.test(v);

function parseTabMeta(v: unknown): TabMeta | null {
  if (!isRecord(v) || typeof v['id'] !== 'string' || !isTabKind(v['kind'])) return null;
  const attention = parseTabAttention(v['attention']);
  return {
    id: v['id'],
    kind: v['kind'],
    ...copyStrings(v, ['name', 'color', 'url', 'title']),
    // groupId is validated (else dropped) — an invalid membership never survives.
    ...(isGroupId(v['groupId']) ? { groupId: v['groupId'] } : {}),
    // Same for window: a malformed owner reads as the main window.
    ...(isWindowId(v['window']) ? { window: v['window'] } : {}),
    ...(v['preview'] === true ? { preview: true as const } : {}),
    ...(typeof v['replaces'] === 'string' ? { replaces: v['replaces'] } : {}),
    ...(attention ? { attention } : {}),
    ...(isNonce(v['nonce']) ? { nonce: v['nonce'] } : {}),
  };
}

function isThemeContent(v: unknown): v is string {
  // A string is never shorter in bytes than in UTF-16 units, so a huge one is not encoded to see it.
  return (
    typeof v === 'string' &&
    v.length <= MAX_THEME_CONTENT_BYTES &&
    new TextEncoder().encode(v).byteLength <= MAX_THEME_CONTENT_BYTES
  );
}

function parseTabGroups(v: unknown): TabGroup[] {
  if (!Array.isArray(v)) return [];
  const out: TabGroup[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (!isRecord(item) || !isGroupId(item['id']) || seen.has(item['id'])) continue;
    if (typeof item['color'] !== 'string' || !item['color']) continue;
    seen.add(item['id']);
    out.push({ id: item['id'], color: item['color'], ...copyStrings(item, ['name']) });
  }
  return out;
}

/** Validate an array of tab ids (each isTabId, capped) for a group op. */
function parseTabIdList(v: unknown): string[] | null {
  if (v === undefined) return null;
  if (!Array.isArray(v) || v.length > 1000 || !v.every(isTabId)) return null;
  return v as string[];
}

/** Null for a bad nonce as well: a tab without one is another claim. */
function parseShownTab(v: unknown): ShownTab | null {
  if (!isRecord(v) || !isTabId(v['id'])) return null;
  if (v['nonce'] === undefined) return { id: v['id'] };
  return isNonce(v['nonce']) ? { id: v['id'], nonce: v['nonce'] } : null;
}

function parseShownTabs(v: unknown): ShownTab[] | null {
  if (!Array.isArray(v) || v.length > 1000) return null;
  const tabs = v.flatMap((item) => parseShownTab(item) ?? []);
  return tabs.length === v.length ? tabs : null;
}

/** Validate one wire ColorProfile (id/name/fg/bg + 16 numeric ansi colors). */
function parseColorProfile(item: unknown): ColorProfile | null {
  if (!isRecord(item)) return null;
  const id = item['id'];
  const name = item['name'];
  const fg = item['fg'];
  const bg = item['bg'];
  const ansi16 = item['ansi16'];
  if (typeof id !== 'string' || typeof name !== 'string') return null;
  if (typeof fg !== 'number' || typeof bg !== 'number') return null;
  if (!Array.isArray(ansi16) || ansi16.length !== 16) return null;
  if (!ansi16.every((c) => typeof c === 'number')) return null;
  const p: ColorProfile = { id, name, fg, bg, ansi16: ansi16 as number[] };
  const cursor = item['cursor'];
  if (typeof cursor === 'number') p.cursor = cursor;
  return p;
}

function parseWebApps(v: unknown): WebAppLink[] {
  if (!Array.isArray(v)) return [];
  const out: WebAppLink[] = [];
  for (const item of v) {
    if (!isRecord(item)) continue;
    if (typeof item['name'] !== 'string' || typeof item['url'] !== 'string') continue;
    out.push({ name: item['name'], url: item['url'], ...copyStrings(item, ['icon']) });
  }
  return out;
}

/** Parse a text frame into a ServerMessage, or null if it isn't one we know. */
const isPosition = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 1;

/** One `goto` entry, or nothing when it is malformed. */
function parseCliGoto(raw: unknown): CliGoto[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const { path, line, column } = raw as Record<string, unknown>;
  if (typeof path !== 'string' || path === '' || !isPosition(line)) return [];
  return [isPosition(column) ? { path, line, column } : { path, line }];
}

export function parseServerMessage(data: string): ServerMessage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(raw) || typeof raw['type'] !== 'string') return null;
  switch (raw['type']) {
    case 'ready':
      if (typeof raw['cols'] === 'number' && typeof raw['rows'] === 'number') {
        return {
          type: 'ready',
          cols: raw['cols'],
          rows: raw['rows'],
          maxUploadBytes:
            typeof raw['maxUploadBytes'] === 'number' && raw['maxUploadBytes'] > 0
              ? raw['maxUploadBytes']
              : DEFAULT_MAX_UPLOAD_BYTES,
          webApps: parseWebApps(raw['webApps']),
          version: typeof raw['version'] === 'string' ? raw['version'] : '',
          ...(raw['detachedWindows'] === true ? { detachedWindows: true as const } : {}),
          ...(raw['previewTabs'] === true ? { previewTabs: true as const } : {}),
          ...(raw['scmBatchWrites'] === true ? { scmBatchWrites: true as const } : {}),
          ...(raw['fileViewers'] === true ? { fileViewers: true as const } : {}),
          ...(raw['fileEtags'] === true ? { fileEtags: true as const } : {}),
          ...(raw['answersDa1'] === true ? { answersDa1: true as const } : {}),
        };
      }
      return null;
    case 'settings':
      return isRecord(raw['settings'])
        ? { type: 'settings', settings: raw['settings'] as JsonObject }
        : null;
    case 'extraKeys':
      return isRecord(raw['extraKeys'])
        ? { type: 'extraKeys', extraKeys: raw['extraKeys'] as JsonObject }
        : null;
    case 'exit':
      return {
        type: 'exit',
        code: typeof raw['code'] === 'number' ? raw['code'] : null,
        signal: typeof raw['signal'] === 'number' ? raw['signal'] : null,
      };
    case 'spawnFailed':
      return typeof raw['error'] === 'string' && raw['error'] !== ''
        ? { type: 'spawnFailed', error: raw['error'].slice(0, SPAWN_ERROR_MAX) }
        : null;
    case 'idTaken':
      return { type: 'idTaken' };
    case 'opened':
      return typeof raw['nonce'] === 'string' && raw['nonce'] !== ''
        ? { type: 'opened', nonce: raw['nonce'] }
        : null;
    case 'detached':
      return raw['moved'] === true ? { type: 'detached', moved: true } : { type: 'detached' };
    case 'download': {
      if (!Array.isArray(raw['paths'])) return null;
      const paths = raw['paths'].filter((p): p is string => typeof p === 'string' && p !== '');
      return paths.length ? { type: 'download', paths } : null;
    }
    case 'cliOpen': {
      if (typeof raw['requestId'] !== 'string' || !Array.isArray(raw['paths'])) return null;
      const paths = raw['paths'].filter((p): p is string => typeof p === 'string' && p !== '');
      if (!paths.length) return null;
      const out: CliOpenMessage = { type: 'cliOpen', requestId: raw['requestId'], paths };
      const goto = Array.isArray(raw['goto']) ? raw['goto'].flatMap(parseCliGoto) : [];
      if (goto.length) out.goto = goto;
      return out;
    }
    case 'cliWeb':
      return typeof raw['requestId'] === 'string' && typeof raw['url'] === 'string'
        ? { type: 'cliWeb', requestId: raw['requestId'], url: raw['url'] }
        : null;
    case 'cliGit':
      return typeof raw['requestId'] === 'string' && typeof raw['repo'] === 'string'
        ? { type: 'cliGit', requestId: raw['requestId'], repo: raw['repo'] }
        : null;
    case 'themeImported': {
      const out: ThemeImportedMessage = { type: 'themeImported', ok: raw['ok'] === true };
      if (typeof raw['id'] === 'string') out.id = raw['id'];
      if (typeof raw['detail'] === 'string') out.detail = raw['detail'];
      return out;
    }
    case 'snapshot':
      return { type: 'snapshot' };
    case 'pong':
      return { type: 'pong' };
    case 'tabCreated':
      return typeof raw['id'] === 'string' ? { type: 'tabCreated', id: raw['id'] } : null;
    case 'updating': {
      const stage = raw['stage'];
      if (
        stage !== 'downloading' &&
        stage !== 'staging' &&
        stage !== 'restarting' &&
        stage !== 'failed'
      ) {
        return null;
      }
      const version = raw['version'];
      return {
        type: 'updating',
        stage,
        ...(typeof version === 'string' ? { version } : {}),
      };
    }
    case 'scmComments': {
      const repo = raw['repo'];
      const rev = raw['rev'];
      return typeof repo === 'string' &&
        repo !== '' &&
        typeof rev === 'number' &&
        Number.isSafeInteger(rev) &&
        rev >= 0
        ? { type: 'scmComments', repo, rev }
        : null;
    }
    case 'sessions': {
      if (!Array.isArray(raw['ids'])) return null;
      const ids = raw['ids'].filter((id): id is string => typeof id === 'string');
      const titles: { [id: string]: string } = {};
      if (isRecord(raw['titles'])) {
        for (const [id, t] of Object.entries(raw['titles'])) {
          if (typeof t === 'string') titles[id] = t;
        }
      }
      // Older servers don't send `tabs` — synthesize terminal tabs from
      // ids/titles so tab-aware clients degrade gracefully.
      const tabs = Array.isArray(raw['tabs'])
        ? raw['tabs'].map(parseTabMeta).filter((t): t is TabMeta => t !== null)
        : ids.map<TabMeta>((id) => {
            const title = titles[id];
            return { id, kind: 'terminal', ...(title !== undefined ? { title } : {}) };
          });
      return { type: 'sessions', ids, titles, tabs, groups: parseTabGroups(raw['groups']) };
    }
    case 'fonts': {
      if (!Array.isArray(raw['fonts'])) return null;
      const fonts: FontInfo[] = [];
      for (const item of raw['fonts']) {
        if (!isRecord(item)) continue;
        const family = item['family'];
        const url = item['url'];
        if (typeof family !== 'string' || typeof url !== 'string') continue;
        const weight = typeof item['weight'] === 'number' ? item['weight'] : 400;
        const style = item['style'] === 'italic' ? 'italic' : 'normal';
        fonts.push({ family, weight, style, url });
      }
      return { type: 'fonts', fonts };
    }
    case 'themes': {
      if (!Array.isArray(raw['themes'])) return null;
      const themes: ColorProfile[] = [];
      for (const item of raw['themes']) {
        const p = parseColorProfile(item);
        if (p) themes.push(p);
      }
      return { type: 'themes', themes };
    }
    default:
      return null;
  }
}

/** Parse a text frame into a ClientMessage, or null if invalid. */
export function parseClientMessage(data: string): ClientMessage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(raw) || typeof raw['type'] !== 'string') return null;
  switch (raw['type']) {
    case 'resize':
      if (typeof raw['cols'] === 'number' && typeof raw['rows'] === 'number') {
        return { type: 'resize', cols: raw['cols'], rows: raw['rows'] };
      }
      return null;
    case 'settings':
      return isRecord(raw['settings'])
        ? { type: 'settings', settings: raw['settings'] as JsonObject }
        : null;
    case 'extraKeys':
      return isRecord(raw['extraKeys'])
        ? { type: 'extraKeys', extraKeys: raw['extraKeys'] as JsonObject }
        : null;
    case 'ping':
      return { type: 'ping' };
    case 'kill': {
      const tab = parseShownTab(raw);
      return tab && { type: 'kill', ...tab };
    }
    case 'importTheme':
      return typeof raw['source'] === 'string'
        ? {
            type: 'importTheme',
            source: raw['source'],
            ...(isThemeContent(raw['content']) ? { content: raw['content'] } : {}),
          }
        : null;
    case 'viewing': {
      const tabs = parseShownTabs(raw['tabs']);
      return tabs !== null && typeof raw['visible'] === 'boolean'
        ? { type: 'viewing', tabs, visible: raw['visible'] }
        : null;
    }
    case 'interact': {
      const tab = parseShownTab(raw);
      return tab && { type: 'interact', ...tab };
    }
    case 'createTab':
      if (!isTabKind(raw['kind'])) return null;
      return {
        type: 'createTab',
        kind: raw['kind'],
        ...copyStrings(raw, ['url', 'name', 'color']),
        ...(isWindowId(raw['window']) ? { window: raw['window'] } : {}),
        ...(raw['preview'] === true ? { preview: true as const } : {}),
      };
    case 'updateTab':
      if (typeof raw['id'] !== 'string') return null;
      return {
        type: 'updateTab',
        id: raw['id'],
        ...copyStrings(raw, ['name', 'color', 'url']),
        ...(raw['preview'] === false ? { preview: false as const } : {}),
      };
    case 'replaceTab':
      if (
        typeof raw['id'] !== 'string' ||
        (raw['kind'] !== 'editor' && raw['kind'] !== 'review') ||
        typeof raw['url'] !== 'string'
      )
        return null;
      return { type: 'replaceTab', id: raw['id'], kind: raw['kind'], url: raw['url'] };
    case 'reorderTabs': {
      const ids = raw['ids'];
      // isTabId bounds each id; the length cap bounds the frame (the registry
      // holds nowhere near this many tabs).
      if (!Array.isArray(ids) || ids.length > 1000 || !ids.every(isTabId)) return null;
      return { type: 'reorderTabs', ids: ids as string[] };
    }
    case 'moveToWindow': {
      const ids = parseTabIdList(raw['ids']);
      const window = raw['window'];
      // `window` must be present: null (the main window) or a valid id.
      if (ids === null || (window !== null && !isWindowId(window))) return null;
      return { type: 'moveToWindow', ids, window };
    }
    case 'windowClosing':
      return { type: 'windowClosing' };
    case 'cliResult': {
      if (typeof raw['requestId'] !== 'string' || !Array.isArray(raw['results'])) return null;
      const results: CliResultEntry[] = [];
      for (const item of raw['results']) {
        // A malformed entry is dropped, not the frame: the rest still answer the CLI.
        if (
          !isRecord(item) ||
          typeof item['path'] !== 'string' ||
          typeof item['ok'] !== 'boolean'
        ) {
          continue;
        }
        results.push({
          path: item['path'],
          ok: item['ok'],
          ...(typeof item['error'] === 'string' ? { error: item['error'] } : {}),
        });
      }
      return {
        type: 'cliResult',
        requestId: raw['requestId'],
        results,
        ...(typeof raw['note'] === 'string' ? { note: raw['note'] } : {}),
      };
    }
    case 'groupCreate': {
      const ids = parseTabIdList(raw['ids']); // member ids are tab ids
      if (ids === null) return null;
      return { type: 'groupCreate', ids, ...copyStrings(raw, ['name', 'color']) };
    }
    case 'groupUpdate': {
      if (!isGroupId(raw['id'])) return null;
      const addIds = raw['addIds'] === undefined ? undefined : parseTabIdList(raw['addIds']);
      const removeIds =
        raw['removeIds'] === undefined ? undefined : parseTabIdList(raw['removeIds']);
      const order = raw['order'] === undefined ? undefined : parseTabIdList(raw['order']);
      // A present-but-invalid list is a malformed frame → reject the whole op.
      if (addIds === null || removeIds === null || order === null) return null;
      return {
        type: 'groupUpdate',
        id: raw['id'],
        ...copyStrings(raw, ['name', 'color']),
        ...(addIds !== undefined ? { addIds } : {}),
        ...(removeIds !== undefined ? { removeIds } : {}),
        ...(order !== undefined ? { order } : {}),
        ...(typeof raw['dissolve'] === 'boolean' ? { dissolve: raw['dissolve'] } : {}),
      };
    }
    default:
      return null;
  }
}
