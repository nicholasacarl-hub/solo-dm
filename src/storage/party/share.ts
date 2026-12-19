/**
 * Share, join and publish a shared campaign (docs/DESIGN.md, Two devices): the commits this device writes, the head it
 * reads, and storing what it fetched. Talks to GitHub (githubLog) and IndexedDB (liveState); it never imports the
 * stores: the shared table (src/state/shareStore.ts) wraps its IndexedDB steps in the campaign's write queue.
 */
import { heroIds, heroName } from '@/engine/party';
import { APP_BUILD, compareBuilds } from '@/lib/build';
import { nameKey } from '@/lib/id';
import { MODELS, type AppSettings, type Campaign, type Character, type LogEntry, type Session, type SharedRepoSettings, type TranscriptMessage } from '@/types';
import { deleteCampaignData } from '../campaignData';
import { assertCampaignNotOpenElsewhere, isCampaignOpenElsewhere } from '../campaignLock';
import { deleteCampaign, getCampaign } from '../campaigns';
import { campaignTables, db } from '../db';
import { emitCampaignChange } from '../events';
import { GithubSyncError, cantSeeSharedRepo, openSharedRepo, sharedRepoWords, JOIN_TOKEN_ERROR } from '../githubSync';
import { redactCopiedImports } from '../redact';
import { cutBeforeRuns, MissingBooks, UnreadableShare, type BookIndex } from './bookRuns';
import { bookIndexes, BooksNeeded, checkBooks, decodeFile, encodeFile, firstCodePoints, localBooks, type BookCheck } from './books';
import {
  branchFor,
  HEAD_PATH,
  isShareId,
  MAX_BOOKS,
  parseHead,
  sessionPath,
  STATE_PATH,
  turnsPath,
  validateScope,
  validateSessionFile,
  validateTurns,
  type ForeignHead,
  type HeadFile,
  type Intent,
  type LiveScope,
  type SessionFile,
  type SharedBook,
  type TurnsFile,
} from './format';
import {
  commitFiles,
  createBranch,
  pollHead,
  readFileAt,
  resolvePending,
  ShareHttpError,
  treeOf,
  type FileWrite,
  type RepoRef,
} from './githubLog';
import {
  applyRemote,
  readLiveScope,
  readParty,
  readTranscript,
  transcriptEnd,
  type RemoteUpdate,
  type TranscriptUpdate,
} from './liveState';
import {
  deviceId,
  forgetShare,
  hasUnpublished,
  isSharedCampaign,
  readShare,
  updateShare,
  writeShare,
  type PendingCommit,
  type ShareRecord,
} from './shareState';

export interface ShareContext {
  campaignId: string;
  repo: RepoRef;
  record: ShareRecord;
  /** This device's GitHub tokens and API keys (8 characters or more): no published file may contain one. */
  secrets: string[];
}

const NOT_SHARED = "This campaign isn't shared on this device.";
const MISSING_FILE = 'A file of the shared copy is missing on GitHub.';
const SEAT_OUTSIDE = "The shared copy seats a hero it doesn't have.";
const FILES_DISAGREE = "The shared copy's files don't agree about the live session.";
const KEY_IN_FILE = "Nothing was sent to GitHub: the shared copy would have contained one of this device's keys.";
const TOO_MANY_BOOKS =
  `Nothing was sent to GitHub: the campaign holds text from more than ${MAX_BOOKS} books, and a shared campaign can hold ` +
  `text from ${MAX_BOOKS} at most.`;
const idWords = (what: string) =>
  `Nothing was sent to GitHub: ${what} isn't one a shared campaign can use (letters, digits, - and _, at most 100). ` +
  'Duplicate the campaign on the Home page (the copy gets new ids), then share the copy.';
const customModelWords = (model: string) =>
  `Nothing was sent to GitHub: the session uses a custom model id (“${model}”), which a shared campaign can't use. Choose ` +
  'a model from the list in Settings.';
const NEWER_BUILD = 'This campaign was shared from a newer Solo DM. Reload this page, then open the link again.';
const SESSIONS_DIR = 'party/sessions/';

/** The repository of `repo` as the requests use it (trimmed). */
function repoRef(repo: SharedRepoSettings): RepoRef {
  return { owner: repo.owner.trim(), repo: repo.repo.trim(), token: repo.token.trim() };
}

/** GitHub names are case-insensitive. */
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The record and this device's token for its repository; null fields mean "not shared" or "no token here". */
export function openShare(
  campaignId: string,
  settings: Pick<AppSettings, 'sharedRepo' | 'githubSync' | 'apiKey' | 'images'>,
): { ctx: ShareContext } | { problem: 'noRepo' } | null {
  const record = readShare(campaignId);
  if (!record) return null;
  const repo = settings.sharedRepo;
  const token = repo && sameName(repo.owner, record.owner) && sameName(repo.repo, record.repo) ? repo.token.trim() : '';
  if (!repo || !token) return { problem: 'noRepo' };
  return { ctx: { campaignId, repo: { owner: record.owner, repo: record.repo, token }, record, secrets: deviceSecrets(settings) } };
}

/** This device's GitHub tokens and API keys of 8 characters or more. */
function deviceSecrets(settings: Partial<Pick<AppSettings, 'sharedRepo' | 'githubSync' | 'apiKey' | 'images'>>): string[] {
  const all = [settings.apiKey, settings.githubSync?.token, settings.images?.openaiApiKey, settings.sharedRepo?.token];
  return [...new Set(all.map((secret) => (secret ?? '').trim()).filter((secret) => secret.length >= 8))];
}

export interface PreparedCommit {
  intent: Intent;
  files: FileWrite[];
  file: HeadFile;
  /** sharedSeq once it lands. */
  sharedSeq: number;
  /**
   * `record.dirty` when the snapshot was read (0 without state.json): landing subtracts it, so writes made since
   * stay dirty.
   */
  dirtyAt: number;
  message: string;
}

/** An edit or a built seat while the applied head holds a turn: nothing is sent, and the change stays dirty. */
export class TurnHeld extends Error {
  constructor() {
    super('The DM is answering right now. Try again when that answer arrives.');
  }
}

// ---------------------------------------------------------------------------
// Pieces of a commit
// ---------------------------------------------------------------------------

/** head.json's free text: cut before its first book run, then its first `max` code points. */
const freeText = (text: string, indexes: readonly BookIndex[], max: number) => firstCodePoints(cutBeforeRuns(text, indexes), max);

/** An ended session's row as its file carries it: no system prompt, no pending tool results. */
function sessionForFile(session: Session): Session {
  const { pendingToolResults: _pending, ...row } = session;
  return { ...row, systemPrompt: '' };
}

/** A session file's name in head.sessions (sessionPath without the folder). */
const sessionFileName = (session: Pick<Session, 'number' | 'id'>) => sessionPath(session.number, session.id).slice(SESSIONS_DIR.length);

/** The session id a head.sessions name holds ('0003-<id>.json'). */
function sessionIdOf(name: string): string {
  return name.slice(name.indexOf('-') + 1, -'.json'.length);
}

/** The run of a head that this build can't apply: another format, or an older or unordered build (A2). */
export function needsReload(file: HeadFile | ForeignHead): boolean {
  if (file.format !== 1) return true;
  const order = compareBuilds(APP_BUILD, (file as HeadFile).app);
  return order === 'this-older' || order === 'mismatch';
}

const startsWith = <T>(list: readonly T[], prefix: readonly T[]) => prefix.every((item, i) => list[i] === item);

/** Every wrapper source (`<imported-content source="…">`) in the strings of `value`. */
function wrapperSources(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/<imported-content source="([^"]*)">/g)) into.add(match[1]);
  } else if (Array.isArray(value)) {
    for (const item of value) wrapperSources(item, into);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) wrapperSources(item, into);
  }
  return into;
}

/** The title as wrapImported writes it, for comparing with nameKey. */
const wrapperKey = (title: string) => nameKey(title.replace(/["<>]/g, ''));

/**
 * Check 2 (A8): the books the data names must be here. Titles of book text copied onto the heroes' sheets, and the
 * source of every lookup wrapper in the data to publish, must be titles of local imports.
 */
async function requireNamedBooks(
  party: { campaign: Campaign; heroes: readonly Character[] },
  data: readonly unknown[],
  me: string,
): Promise<void> {
  const { campaign, heroes } = party;
  const report = redactCopiedImports({
    campaign,
    character: heroes[0] ?? null,
    otherHeroes: heroes.slice(1),
    sessions: [],
    transcript: [],
    log: [],
    combat: null,
    journal: [],
    quests: [],
    clocks: [],
    homebrew: [],
  }).report;
  const named = new Map<string, string>();
  for (const title of report.books) named.set(wrapperKey(title), title);
  const sources = new Set<string>();
  for (const value of data) wrapperSources(value, sources);
  for (const source of sources) named.set(wrapperKey(source), source);
  if (named.size === 0) return;
  const local = new Set((await localBooks()).map((book) => wrapperKey(book.title)));
  const missing = [...named].filter(([key]) => !local.has(key));
  if (missing.length > 0) {
    throw new BooksNeeded(missing.map(([, title]) => ({ book: { id: '', fingerprint: '', title, from: me }, state: 'missing' })));
  }
}

/** Check 1 (A8): every book the shared copy points into is here, exactly. */
async function requireBooks(books: readonly SharedBook[]): Promise<void> {
  const checks = await checkBooks(books);
  if (checks.some((check) => check.state !== 'here')) throw new BooksNeeded(checks);
}

/** Throws when any file contains one of `secrets`. */
export function assertPublishable(files: readonly FileWrite[], secrets: readonly string[]): void {
  for (const file of files) {
    for (const secret of secrets) {
      if (secret && (file.content.includes(secret) || file.path.includes(secret))) throw new Error(KEY_IN_FILE);
    }
  }
}

/**
 * Check 5 (A8): the other device can read every file. head.json passes parseHead, and each data file its check in
 * format.ts, read back as that device decodes it. Throws Error with words naming what is wrong.
 */
function assertReadable(head: HeadFile, data: readonly { path: string; value: unknown }[], campaignId: string): void {
  try {
    parseHead(JSON.stringify(head));
  } catch (error) {
    if (!(error instanceof UnreadableShare)) throw error;
    throw new Error(headWords(head, error.message), { cause: error });
  }
  for (const { path, value } of data) {
    const ended = path.startsWith(SESSIONS_DIR);
    const session = path === STATE_PATH ? (value as LiveScope).session : ended ? (value as SessionFile).session : null;
    const model = session?.request?.model;
    if (model !== undefined && !MODELS.some((m) => m.id === model)) throw new Error(customModelWords(model));
    const read = JSON.parse(JSON.stringify(value)) as unknown;
    try {
      if (path === STATE_PATH) validateScope(read, campaignId);
      else if (ended) validateSessionFile(read, campaignId);
      else validateTurns(read, (value as TurnsFile).sessionId);
    } catch (error) {
      if (!(error instanceof UnreadableShare)) throw error;
      throw new Error(`Nothing was sent to GitHub: the other device couldn't read the shared copy. ${error.message}`, { cause: error });
    }
  }
}

/** Check 5's words for a head.json the other device would refuse. */
function headWords(head: HeadFile, detail: string): string {
  if (head.books.length > MAX_BOOKS) return TOO_MANY_BOOKS;
  const hero = head.heroes.find((h) => !isShareId(h.id));
  if (hero) return idWords(`the id of ${hero.name}`);
  const sessions = [...head.sessions.map(sessionIdOf), ...(head.live ? [head.live.sessionId] : [])];
  if (sessions.some((id) => !isShareId(id))) return idWords("a session's id");
  return `Nothing was sent to GitHub: the other device couldn't read the shared copy. ${detail}`;
}

/** Encode each data file in order, growing the head's books; check 3 (the self-check) runs inside encodeFile. */
async function encodeAll(data: readonly { path: string; value: unknown }[], books: SharedBook[], me: string): Promise<FileWrite[]> {
  const files: FileWrite[] = [];
  for (const { path, value } of data) {
    const encoded = await encodeFile(value, me, books.map((book) => book.id));
    for (const book of encoded.books) if (!books.some((known) => known.id === book.id)) books.push(book);
    files.push({ path, content: encoded.text });
  }
  return files;
}

/** The release's transcript files and the sessions it ended (A8, release details). */
interface ReleasePlan {
  data: { path: string; value: unknown }[];
  live: HeadFile['live'];
  sessions: string[];
  sharedSeq: number;
}

async function planRelease(
  record: ShareRecord,
  seq: number,
  scope: LiveScope,
  transcript: TranscriptMessage[],
  ended: { session: Session; log: LogEntry[] }[],
): Promise<ReleasePlan> {
  const applied = record.file;
  const liveBefore = applied.live?.sessionId ?? null;
  const active = scope.session;
  // The transcript session: the applied head's live session, else the active one.
  const sessionId = liveBefore ?? active?.id ?? null;
  const rows = sessionId === null ? [] : liveBefore === null ? await readTranscript(sessionId) : transcript;
  const from = Math.min(record.trimFrom ?? Number.POSITIVE_INFINITY, record.sharedSeq + 1);
  const changed = sessionId !== null && (record.trimFrom !== null || rows.some((m) => m.seq > record.sharedSeq));
  const data: { path: string; value: unknown }[] = [];
  if (changed && sessionId !== null) {
    const file: TurnsFile = { sessionId, fromSeq: from, rows: rows.filter((m) => m.seq >= from) };
    data.push({ path: turnsPath(sessionId, seq), value: file });
  }
  const appliedTurns = applied.live?.turns ?? [];
  const turnsOf = (id: string) => [...(id === liveBefore ? appliedTurns : []), ...(changed && id === sessionId ? [seq] : [])];

  let live: HeadFile['live'] = null;
  let sharedSeq = 0;
  if (active) {
    if (active.id === sessionId) {
      live = { sessionId: active.id, turns: turnsOf(active.id) };
      sharedSeq = rows.at(-1)?.seq ?? 0;
    } else {
      // A session that started after the applied live one ended in the same move: all of its rows.
      const own = await readTranscript(active.id);
      if (own.length > 0) data.push({ path: turnsPath(active.id, seq), value: { sessionId: active.id, fromSeq: 1, rows: own } });
      live = { sessionId: active.id, turns: own.length > 0 ? [seq] : [] };
      sharedSeq = own.at(-1)?.seq ?? 0;
    }
  }

  // Each session that ended in the move gets its file, with the turns files it has.
  const sessions: string[] = [];
  const newlyEnded = ended.filter((s) => !applied.sessions.includes(sessionFileName(s.session))).sort((a, b) => a.session.number - b.session.number);
  for (const { session, log } of newlyEnded) {
    const file: SessionFile = { session: sessionForFile(session), log, turns: turnsOf(session.id) };
    data.push({ path: sessionPath(session.number, session.id), value: file });
    sessions.push(sessionFileName(session));
  }
  return { data, live, sessions: [...applied.sessions, ...sessions], sharedSeq };
}

/**
 * Read this device's copy and build the commit (inside the write queue). Throws BooksNeeded, TurnHeld, Error with a
 * check's words (the checks below), and Error('A commit is still being decided.') while `pending` is set.
 */
export async function prepareCommit(ctx: ShareContext, intent: Intent): Promise<PreparedCommit> {
  const record = readShare(ctx.campaignId);
  if (!record) throw new Error(NOT_SHARED);
  if (record.pending) throw new Error('A commit is still being decided.');
  const applied = record.file;
  const me = deviceId();
  if ((intent.kind === 'edit' || (intent.kind === 'seat' && intent.built)) && applied.turn !== null) throw new TurnHeld();
  // Check 1: the books the shared copy points into.
  await requireBooks(applied.books);

  const seq = applied.seq + 1;
  const head: HeadFile = { ...applied, format: 1, app: { ...APP_BUILD }, by: me, seq };
  const data: { path: string; value: unknown }[] = [];
  let sharedSeq = record.sharedSeq;
  let message: string;
  let party: { campaign: Campaign; heroes: Character[] };

  if (intent.kind === 'release' && (record.dirty > 0 || record.trimFrom !== null)) {
    const liveBefore = applied.live?.sessionId ?? null;
    const { scope, transcript, ended } = await readLiveScope(ctx.campaignId, liveBefore);
    const plan = await planRelease(record, seq, scope, transcript, ended);
    party = scope;
    Object.assign(head, { turn: null, next: intent.next, stateSeq: applied.stateSeq + 1, live: plan.live, sessions: plan.sessions });
    data.push({ path: STATE_PATH, value: scope }, ...plan.data);
    sharedSeq = plan.sharedSeq;
    message = 'party: move';
  } else if (intent.kind === 'edit' || (intent.kind === 'seat' && intent.built)) {
    const { scope } = await readLiveScope(ctx.campaignId, null);
    party = scope;
    head.stateSeq = applied.stateSeq + 1;
    data.push({ path: STATE_PATH, value: scope });
    message = intent.kind === 'edit' ? 'party: edit' : 'party: seat';
  } else {
    party = await readParty(ctx.campaignId);
    message = intent.kind === 'take' ? 'party: take' : intent.kind === 'takeover' ? 'party: take over' : intent.kind === 'seat' ? 'party: seat' : 'party: move';
  }

  if (intent.kind === 'release') Object.assign(head, { turn: null, next: intent.next });
  else if (intent.kind === 'takeover') head.turn = null;
  else if (intent.kind === 'seat') {
    if (intent.hero !== null && !heroIds(party.campaign).includes(intent.hero)) throw new Error("That hero isn't part of this campaign.");
    const seats = { ...applied.seats };
    if (intent.replace && intent.hero !== null) {
      for (const [device, hero] of Object.entries(seats)) if (device !== me && hero === intent.hero) delete seats[device];
    }
    if (intent.hero === null) delete seats[me];
    else seats[me] = intent.hero;
    head.seats = seats;
    // Remove gives up a turn this device holds with its seat.
    if (applied.turn?.device === me) head.turn = null;
  }

  // Check 2: the books the data names.
  await requireNamedBooks(party, data.map((d) => d.value), me);
  // Check 3: encode (the self-check), growing the books; then head.json's free text, cut before any book run.
  const books = [...applied.books];
  const encoded = await encodeAll(data, books, me);
  const indexes = await bookIndexes(applied.books.map((book) => book.id));
  head.books = books;
  head.campaignId = ctx.campaignId;
  head.name = freeText(party.campaign.name, indexes, 200);
  head.heroes = party.heroes.map((hero) => ({ id: hero.id, name: freeText(heroName(hero), indexes, 200) }));
  if (intent.kind === 'take') {
    const { turn } = intent;
    head.turn = { ...turn, words: turn.kind === 'message' ? freeText(turn.words, indexes, 120) : '' };
  }
  const files: FileWrite[] = [{ path: HEAD_PATH, content: JSON.stringify(head) }, ...encoded];
  // Check 4: no key of this device in any file.
  assertPublishable(files, ctx.secrets);
  // Check 5: the other device can read every file.
  assertReadable(head, data, ctx.campaignId);
  // A commit without state.json (a take, a take-over, a seat) publishes no write: they all stay unsent.
  const dirtyAt = data.some((d) => d.path === STATE_PATH) ? record.dirty : 0;
  return { intent, files, file: head, sharedSeq, dirtyAt, message };
}

// ---------------------------------------------------------------------------
// Sending and landing
// ---------------------------------------------------------------------------

export type PublishOutcome = { kind: 'landed'; record: ShareRecord } | { kind: 'lost'; head: string } | { kind: 'unknown' };

/** Send on top of the applied head; `pending` is written in onCommit. landed → recordLanded; lost → pending cleared. */
export async function sendCommit(ctx: ShareContext, prepared: PreparedCommit, signal?: AbortSignal): Promise<PublishOutcome> {
  const record = readShare(ctx.campaignId);
  if (!record) throw new Error(NOT_SHARED);
  if (record.pending) throw new Error('A commit is still being decided.');
  // Built on the applied head: a head applied since makes it a commit on an old parent, never sent.
  if (record.file.seq + 1 !== prepared.file.seq) throw new Error('The shared copy changed before this change was sent. Try again.');
  let pending: PendingCommit | null = null;
  const outcome = await commitFiles(
    ctx.repo,
    record.branch,
    { commit: record.head, tree: record.tree },
    prepared.files,
    prepared.file.seq,
    prepared.message,
    (commit, tree) => {
      pending = { commit, tree, parent: record.head, intent: prepared.intent, file: prepared.file, sharedSeq: prepared.sharedSeq, dirtyAt: prepared.dirtyAt };
      updateShare(ctx.campaignId, { pending });
    },
    signal,
  );
  if (outcome.kind === 'landed' && pending) return { kind: 'landed', record: recordLanded(ctx.campaignId, pending) };
  if (outcome.kind === 'lost') {
    updateShare(ctx.campaignId, { pending: null });
    return { kind: 'lost', head: outcome.head };
  }
  return { kind: 'unknown' };
}

/** A commit of this device landed (sent now, or a pending one decided later): write the record from it. */
export function recordLanded(campaignId: string, landed: PendingCommit): ShareRecord {
  const record = readShare(campaignId);
  if (!record) throw new Error(NOT_SHARED);
  const next: ShareRecord = {
    ...record,
    head: landed.commit,
    tree: landed.tree,
    file: landed.file,
    sharedSeq: landed.sharedSeq,
    trimFrom: null,
    dirty: Math.max(0, record.dirty - landed.dirtyAt),
    pending: null,
    turnSeenAt: landed.file.turn ? Date.now() : null,
    ...(landed.intent.kind === 'release' && { words: null }),
    ...(landed.intent.kind === 'seat' && { seat: landed.intent.hero }),
  };
  writeShare(campaignId, next);
  return next;
}

// ---------------------------------------------------------------------------
// Reading the head and what changed
// ---------------------------------------------------------------------------

export type Pulled =
  | { kind: 'same' }
  /** The branch is missing, or its head's seq isn't above the applied one: a lagging answer, unless it lasts (A10). */
  | { kind: 'behind' }
  | { kind: 'new'; commit: string; file: HeadFile | ForeignHead };

/** Decide `pending` (resolvePending), then poll and read the new head.json. */
export async function pullHead(ctx: ShareContext, signal?: AbortSignal): Promise<Pulled> {
  let record = readShare(ctx.campaignId);
  if (!record) throw new Error(NOT_SHARED);
  const { pending } = record;
  if (pending) {
    const decided = await resolvePending(ctx.repo, record.branch, { commit: pending.commit, parent: pending.parent, seq: pending.file.seq });
    if (decided === 'unknown') throw new ShareHttpError('offline', "GitHub can't be reached from this device right now.");
    record = decided === 'landed' ? recordLanded(ctx.campaignId, pending) : (updateShare(ctx.campaignId, { pending: null }) ?? record);
  }
  const polled = await pollHead(ctx.repo, record.branch, record.head, signal);
  if (polled === 'same') return { kind: 'same' };
  if (polled === null) return { kind: 'behind' };
  const text = await readFileAt(ctx.repo, polled, HEAD_PATH, signal);
  if (text === null) throw new UnreadableShare(MISSING_FILE);
  const file = parseHead(text);
  if (file.format === 1 && (file as HeadFile).seq <= record.file.seq) return { kind: 'behind' };
  return { kind: 'new', commit: polled, file };
}

/** What a look at a shared campaign's head found (the Home card, extras E1). */
export type Peek =
  /** No token on this device for the campaign's repository: nothing was sent. */
  | { kind: 'noRepo' }
  /** The branch is still at `known`. */
  | { kind: 'same' }
  /** The campaign isn't shared here any more, or this token sees no such branch (GitHub's 404 or 422). */
  | { kind: 'none' }
  | { kind: 'head'; commit: string; file: HeadFile | ForeignHead };

const OTHER_CAMPAIGN = "The branch's head.json belongs to another campaign.";

/**
 * A read-only look at a shared campaign's newest head for its Home card (extras E1): a conditional poll against
 * `known`, then head.json when the branch moved, checked like every file read from GitHub. GETs only: it never
 * decides a pending commit, writes the record or IndexedDB, or applies anything (the table does that). Throws
 * ShareHttpError (offline, token, access, rate, server), UnreadableShare (a damaged record, a head that fails its
 * checks or names another campaign) or the caller's abort.
 */
export async function peekHead(
  campaignId: string,
  settings: Parameters<typeof openShare>[1],
  known: string,
  signal?: AbortSignal,
): Promise<Peek> {
  const opened = openShare(campaignId, settings);
  if (!opened) return { kind: 'none' };
  if ('problem' in opened) return { kind: 'noRepo' };
  const { repo, record } = opened.ctx;
  const polled = await pollHead(repo, record.branch, known, signal);
  if (polled === 'same') return { kind: 'same' };
  if (polled === null) return { kind: 'none' };
  const text = await readFileAt(repo, polled, HEAD_PATH, signal);
  if (text === null) throw new UnreadableShare(MISSING_FILE);
  const file = parseHead(text);
  if (file.format === 1 && (file as HeadFile).campaignId !== campaignId) throw new UnreadableShare(OTHER_CAMPAIGN);
  return { kind: 'head', commit: polled, file };
}

export type Fetched =
  | { kind: 'update'; update: RemoteUpdate | null; commit: string; tree: string; file: HeadFile }
  | { kind: 'reload'; turn: { device: string; kind: string } | null }
  | { kind: 'books'; checks: BookCheck[] }
  | { kind: 'unreadable'; error: string }
  | { kind: 'gone' };

/** A file of the commit, decoded (book text put back). Throws UnreadableShare (missing) or MissingBooks. */
async function readDecoded(r: RepoRef, commit: string, path: string, signal?: AbortSignal): Promise<unknown> {
  const text = await readFileAt(r, commit, path, signal);
  if (text === null) throw new UnreadableShare(MISSING_FILE);
  return decodeFile(text);
}

/** The seats name heroes of the campaign only. */
function assertSeats(file: HeadFile, campaign: Pick<Campaign, 'party' | 'characterId'> | null | undefined): void {
  const party = new Set(heroIds(campaign));
  if (Object.values(file.seats).some((hero) => !party.has(hero))) throw new UnreadableShare(SEAT_OUTSIDE);
}

/** state.json, checked against the head: this campaign, its seats, its live session. */
async function readScope(r: RepoRef, commit: string, file: HeadFile, campaignId: string, signal?: AbortSignal): Promise<LiveScope> {
  const scope = validateScope(await readDecoded(r, commit, STATE_PATH, signal), campaignId);
  assertSeats(file, scope.campaign);
  if ((scope.session?.id ?? null) !== (file.live?.sessionId ?? null)) throw new UnreadableShare(FILES_DISAGREE);
  return scope;
}

/** The session files named in `names`. */
async function readSessionFiles(r: RepoRef, commit: string, names: readonly string[], campaignId: string, signal?: AbortSignal): Promise<SessionFile[]> {
  const files: SessionFile[] = [];
  for (const name of names) {
    const file = validateSessionFile(await readDecoded(r, commit, `${SESSIONS_DIR}${name}`, signal), campaignId);
    if (file.session.id !== sessionIdOf(name) || sessionFileName(file.session) !== name) {
      throw new UnreadableShare(`${SESSIONS_DIR}${name} holds another session.`);
    }
    files.push(file);
  }
  return files;
}

const readTurns = async (r: RepoRef, commit: string, sessionId: string, n: number, signal?: AbortSignal): Promise<TurnsFile> =>
  validateTurns(await readDecoded(r, commit, turnsPath(sessionId, n), signal), sessionId);

/** The books a MissingBooks names, as checks (from the head's list). */
async function missingChecks(error: MissingBooks, books: readonly SharedBook[]): Promise<BookCheck[] | null> {
  const named = books.filter((book) => error.ids.includes(book.id));
  if (named.length < error.ids.length) return null;
  return (await checkBooks(named)).filter((check) => check.state !== 'here');
}

/** The version rule, the history and the books, then download, decode and validate what changed (no writes). */
export async function fetchUpdate(
  ctx: ShareContext,
  pulled: Extract<Pulled, { kind: 'new' }>,
  opts: { full?: boolean } = {},
  signal?: AbortSignal,
): Promise<Fetched> {
  const record = readShare(ctx.campaignId) ?? ctx.record;
  const { commit } = pulled;
  // 1. The version rule (A2), with the head's turn read leniently.
  if (needsReload(pulled.file)) {
    const turn = pulled.file.turn;
    return { kind: 'reload', turn: turn ? { device: turn.device, kind: turn.kind } : null };
  }
  const file = pulled.file as HeadFile;
  const applied = record.file;
  // 2. The history: the new head extends the applied one.
  const sameLive = file.live !== null && file.live.sessionId === applied.live?.sessionId;
  const extends_ =
    file.campaignId === ctx.campaignId &&
    startsWith(file.sessions, applied.sessions) &&
    startsWith(
      file.books.map((book) => book.id),
      applied.books.map((book) => book.id),
    ) &&
    (!sameLive || startsWith(file.live?.turns ?? [], applied.live?.turns ?? []));
  if (!extends_) return { kind: 'gone' };
  // 3. The books.
  const notHere = (await checkBooks(file.books)).filter((check) => check.state !== 'here');
  if (notHere.length > 0) return { kind: 'books', checks: notHere };
  // 4. Only the turn or the seats changed.
  const tree = await treeOf(ctx.repo, commit);
  if (file.stateSeq === applied.stateSeq && !hasUnpublished(record, deviceId()) && !opts.full) {
    return { kind: 'update', update: null, commit, tree, file };
  }
  // 5. Read what changed.
  try {
    const scope = await readScope(ctx.repo, commit, file, ctx.campaignId, signal);
    const sessions = await readSessionFiles(ctx.repo, commit, file.sessions.slice(applied.sessions.length), ctx.campaignId, signal);
    const transcripts: TranscriptUpdate[] = [];
    const liveBefore = applied.live?.sessionId ?? null;
    if (liveBefore !== null) {
      const endedFile = sessions.find((s) => s.session.id === liveBefore);
      const appliedTurns = applied.live?.turns ?? [];
      const all = sameLive ? (file.live?.turns ?? []) : endedFile?.turns;
      if (!all || !startsWith(all, appliedTurns)) return { kind: 'gone' };
      const keepUpTo = Math.min(record.sharedSeq, (record.trimFrom ?? Number.POSITIVE_INFINITY) - 1);
      const files: TurnsFile[] = [];
      for (const n of all.slice(appliedTurns.length)) files.push(await readTurns(ctx.repo, commit, liveBefore, n, signal));
      // Shared rows trimmed here come back from the applied files, read again from the newest back.
      if (keepUpTo < record.sharedSeq && !files.some((f) => f.fromSeq <= keepUpTo + 1)) {
        for (let i = appliedTurns.length - 1; i >= 0; i -= 1) {
          const again = await readTurns(ctx.repo, commit, liveBefore, appliedTurns[i], signal);
          files.unshift(again);
          if (again.fromSeq <= keepUpTo + 1) break;
        }
      }
      transcripts.push({ sessionId: liveBefore, keepUpTo, files });
    }
    const liveNow = file.live?.sessionId ?? null;
    if (liveNow !== null && liveNow !== liveBefore) {
      const files: TurnsFile[] = [];
      for (const n of file.live?.turns ?? []) files.push(await readTurns(ctx.repo, commit, liveNow, n, signal));
      transcripts.push({ sessionId: liveNow, keepUpTo: 0, files });
    }
    const knownSessions = [...file.sessions.map(sessionIdOf), ...(liveNow !== null ? [liveNow] : [])];
    return { kind: 'update', update: { scope, transcripts, sessions, knownSessions }, commit, tree, file };
  } catch (error) {
    if (error instanceof MissingBooks) {
      const checks = await missingChecks(error, file.books);
      return checks ? { kind: 'books', checks } : { kind: 'unreadable', error: "A file of the shared copy points into a book its head doesn't list." };
    }
    if (error instanceof UnreadableShare) return { kind: 'unreadable', error: error.message };
    throw error;
  }
}

/**
 * Store a fetched update and write the record (inside the write queue). 'refetch': the update skipped state.json
 * but this device now holds unpublished changes; nothing was written. `rolledBack`: unpublished changes were replaced.
 */
export async function storeUpdate(
  ctx: ShareContext,
  fetched: Extract<Fetched, { kind: 'update' }>,
): Promise<{ record: ShareRecord; rolledBack: boolean } | 'refetch'> {
  const record = readShare(ctx.campaignId);
  if (!record) throw new Error(NOT_SHARED);
  const unpublished = hasUnpublished(record, deviceId());
  const { update, file } = fetched;
  if (update === null && unpublished) return 'refetch';
  if (update === null) assertSeats(file, await getCampaign(ctx.campaignId));
  else await applyRemote(ctx.campaignId, update);
  const liveId = file.live?.sessionId ?? null;
  const turnChanged = JSON.stringify(file.turn) !== JSON.stringify(record.file.turn);
  const next: ShareRecord = {
    ...record,
    head: fetched.commit,
    tree: fetched.tree,
    file,
    reload: false,
    sharedSeq: update === null ? record.sharedSeq : liveId === null ? 0 : await transcriptEnd(liveId),
    trimFrom: update === null ? record.trimFrom : null,
    dirty: update === null ? record.dirty : 0,
    turnSeenAt: file.turn === null ? null : turnChanged ? Date.now() : record.turnSeenAt,
  };
  writeShare(ctx.campaignId, next);
  return { record: next, rolledBack: update !== null && unpublished };
}

// ---------------------------------------------------------------------------
// Share
// ---------------------------------------------------------------------------

/** The data of a share commit: the live scope and one file per ended session. */
async function shareFiles(campaignId: string, seat: string, secrets: readonly string[]) {
  const me = deviceId();
  const { scope, ended } = await readLiveScope(campaignId, null);
  let { campaign } = scope;
  // One hero and no party key: the campaign waits for the second hero (batch 1), written with the rest.
  const lead = campaign.characterId;
  if (!campaign.party && lead) campaign = { ...campaign, party: [{ characterId: lead }] };
  const state: LiveScope = { ...scope, campaign };
  const sessions = [...ended].sort((a, b) => a.session.number - b.session.number);
  const data: { path: string; value: unknown }[] = [
    { path: STATE_PATH, value: state },
    ...sessions.map(({ session, log }) => ({
      path: sessionPath(session.number, session.id),
      value: { session: sessionForFile(session), log, turns: [] } satisfies SessionFile,
    })),
  ];
  try {
    await requireNamedBooks(scope, data.map((d) => d.value), me);
  } catch (error) {
    if (!(error instanceof BooksNeeded)) throw error;
    const title = error.checks[0]?.book.title ?? '';
    throw new Error(`This campaign holds text from “${title}”, which isn't in this device's Library any more. Import it again before sharing.`, {
      cause: error,
    });
  }
  const books: SharedBook[] = [];
  const encoded = await encodeAll(data, books, me);
  const indexes = await bookIndexes([]);
  const head: HeadFile = {
    format: 1,
    app: { ...APP_BUILD },
    campaignId,
    name: freeText(campaign.name, indexes, 200),
    heroes: scope.heroes.map((hero) => ({ id: hero.id, name: freeText(heroName(hero), indexes, 200) })),
    seq: 1,
    stateSeq: 1,
    by: me,
    turn: null,
    next: null,
    seats: { [me]: seat },
    live: null,
    sessions: sessions.map(({ session }) => sessionFileName(session)),
    books,
  };
  const files: FileWrite[] = [{ path: HEAD_PATH, content: JSON.stringify(head) }, ...encoded];
  assertPublishable(files, secrets);
  assertReadable(head, data, campaignId);
  return { files, head, campaign, changed: campaign !== scope.campaign };
}

/**
 * Make the branch with the campaign's current copy; this device plays `seat`. `settings`: this device's keys, which
 * no published file may contain (the repository's token is always checked).
 */
export async function shareCampaign(
  campaignId: string,
  repo: SharedRepoSettings,
  seat: string,
  settings?: Pick<AppSettings, 'githubSync' | 'apiKey' | 'images'>,
): Promise<ShareRecord> {
  await assertCampaignNotOpenElsewhere(campaignId);
  const { scope } = await readLiveScope(campaignId, null);
  if (scope.session) throw new Error('End this session first: a campaign starts playing on two devices with its next session.');
  const heroes = heroIds(scope.campaign);
  if (heroes.length === 0 || scope.heroes.length === 0) throw new Error('Build the first hero before sharing the campaign.');
  if (!heroes.includes(seat)) throw new Error("That hero isn't part of this campaign.");
  await openSharedRepo(repo);
  if (isSharedCampaign(campaignId)) throw new Error('This campaign is already shared.');
  const r = repoRef(repo);
  const secrets = deviceSecrets({ ...settings, sharedRepo: repo });
  const branch = branchFor(campaignId);
  const { files, head, campaign, changed } = await shareFiles(campaignId, seat, secrets);
  let made: { commit: string; tree: string };
  try {
    made = await createBranch(r, branch, files, 'party: share');
  } catch (error) {
    if (error instanceof ShareHttpError && error.failure === 'exists') {
      throw new Error(`This campaign is already shared in ${r.owner}/${r.repo}.`, { cause: error });
    }
    if (error instanceof ShareHttpError && error.failure === 'empty') {
      throw new Error('The repository is empty: add a README on GitHub (Add file → Create new file works too), then share again.', {
        cause: error,
      });
    }
    throw error;
  }
  if (changed) {
    // The campaign row this device keeps is the one it published, byte for byte.
    await putCampaignRow(campaign);
    emitCampaignChange({ type: 'replaced', campaignId });
  }
  const record: ShareRecord = {
    owner: r.owner,
    repo: r.repo,
    branch,
    seat,
    head: made.commit,
    tree: made.tree,
    file: head,
    sharedSeq: 0,
    trimFrom: null,
    dirty: 0,
    pending: null,
    words: null,
    reload: false,
    turnSeenAt: null,
  };
  writeShare(campaignId, record);
  return record;
}

/** Store the campaign row as given (Share's party key). */
async function putCampaignRow(campaign: Campaign): Promise<void> {
  await db.campaigns.put(campaign);
}

// ---------------------------------------------------------------------------
// Join
// ---------------------------------------------------------------------------

export interface JoinPreview {
  repo: SharedRepoSettings;
  branch: string;
  commit: string;
  file: HeadFile;
  books: BookCheck[];
  /** This device already has the campaign: as a shared one, as one of its own, or not at all. */
  existing: 'shared' | 'solo' | 'none';
  /** With `existing` 'solo': the name of this device's own copy, which Join's consent names (extras E4); else null. */
  localName: string | null;
}

/** Join's words for a failure (A8): the access checklist, the read-only and token words, else its own words. */
function joinWords(error: unknown, repo: Pick<SharedRepoSettings, 'owner' | 'repo'>): string {
  if (error instanceof ShareHttpError && error.failure === 'access') return cantSeeSharedRepo(repo);
  if (error instanceof ShareHttpError && error.failure === 'token') return JOIN_TOKEN_ERROR;
  if (error instanceof GithubSyncError) return sharedRepoWords(error, repo);
  return error instanceof Error ? error.message : String(error);
}

const noCampaign = (r: Pick<RepoRef, 'owner' | 'repo'>) => `No shared campaign with that link in ${r.owner}/${r.repo}.`;

/** The branch's newest head.json: its commit and file (refused: none there, or a newer build's). */
async function newestHead(r: RepoRef, branch: string): Promise<{ commit: string; file: HeadFile }> {
  const commit = await pollHead(r, branch, null);
  if (commit === null || commit === 'same') throw new Error(noCampaign(r));
  const text = await readFileAt(r, commit, HEAD_PATH);
  if (text === null) throw new Error(noCampaign(r));
  const file = parseHead(text);
  if (needsReload(file)) throw new Error(NEWER_BUILD);
  const head = file as HeadFile;
  if (branchFor(head.campaignId) !== branch) throw new Error(noCampaign(r));
  return { commit, file: head };
}

export async function joinPreview(repo: SharedRepoSettings, branch: string): Promise<JoinPreview> {
  const r = repoRef(repo);
  try {
    await openSharedRepo(repo);
    const { commit, file } = await newestHead(r, branch);
    const books = await checkBooks(file.books);
    const local = isSharedCampaign(file.campaignId) ? null : await getCampaign(file.campaignId);
    const existing = isSharedCampaign(file.campaignId) ? 'shared' : local ? 'solo' : 'none';
    return { repo: { ...r }, branch, commit, file, books, existing, localName: existing === 'solo' ? (local?.name ?? null) : null };
  } catch (error) {
    throw new Error(joinWords(error, r), { cause: error });
  }
}

/** completeJoin's refusal for an own copy Join didn't consent to replace: one that appeared since the lookup (E4). */
export function ownCopyRefusal(name: string): string {
  return `This device has “${name}” as a campaign of its own, so the shared copy wasn't stored. Look up the campaign again to replace it.`;
}

/** completeJoin's refusal while another tab plays the own copy that Join would replace (extras E4). */
export function ownCopyOpen(name: string): string {
  return `“${name}” is open at the table in another tab or window. Close that tab, then press Join again.`;
}

/** The books a join can't do without, named. */
function missingBooksWords(titles: readonly string[]): string {
  return `This device is missing books the shared campaign uses: ${titles.map((title) => `“${title}”`).join(', ')}.`;
}

/**
 * Download, restore, validate and store the shared copy, with the record's `seat` null. Returns the campaign id.
 * `replaceOwn`: Join's consent to replace this device's own copy, the one the lookup named (extras E4).
 */
export async function completeJoin(preview: JoinPreview, opts: { replaceOwn?: boolean } = {}): Promise<string> {
  const campaignId = preview.file.campaignId;
  // Consent covers the copy the lookup named: without it, or for a copy that appeared since, nothing is stored.
  const replaceOwn = opts.replaceOwn === true && preview.existing === 'solo';
  const ownName = preview.localName ?? preview.file.name;
  if (preview.existing === 'solo' && !replaceOwn) throw new Error(ownCopyRefusal(ownName));
  const r = repoRef(preview.repo);
  let books: readonly SharedBook[] = preview.file.books;
  try {
    const { commit, file } = await newestHead(r, preview.branch);
    books = file.books;
    const notHere = (await checkBooks(file.books)).filter((check) => check.state !== 'here');
    if (notHere.length > 0) throw new Error(missingBooksWords(notHere.map((check) => check.book.title)));
    const tree = await treeOf(r, commit);
    const scope = await readScope(r, commit, file, campaignId);
    const sessions = await readSessionFiles(r, commit, file.sessions, campaignId);
    const transcripts: TranscriptUpdate[] = [];
    if (file.live) {
      const files: TurnsFile[] = [];
      for (const n of file.live.turns) files.push(await readTurns(r, commit, file.live.sessionId, n));
      transcripts.push({ sessionId: file.live.sessionId, keepUpTo: 0, files });
    }
    const knownSessions = [...file.sessions.map(sessionIdOf), ...(file.live ? [file.live.sessionId] : [])];
    // A tab playing the own copy would write it back. Checked before the transaction, which waits on IndexedDB only.
    if (replaceOwn && (await isCampaignOpenElsewhere(campaignId))) throw new Error(ownCopyOpen(ownName));
    const stored = await db.transaction('rw', campaignTables(), async () => {
      const local = await getCampaign(campaignId);
      const own = local !== undefined && !isSharedCampaign(campaignId);
      // Never over a campaign of this device's own without consent (an import or a Sync since the lookup).
      if (own && !replaceOwn) throw new Error(ownCopyRefusal(local.name));
      // Every row of the own copy goes first, so the rows are a fresh join's (its pictures stay, as an import's do).
      if (own) await deleteCampaignData(campaignId);
      await applyRemote(campaignId, { scope, transcripts, sessions, knownSessions });
      return { replaced: own, sharedSeq: file.live ? await transcriptEnd(file.live.sessionId) : 0 };
    });
    // The record after the rows, as batch 2 writes it: written first, a failed transaction would publish the own copy.
    try {
      writeShare(campaignId, {
        owner: r.owner,
        repo: r.repo,
        branch: preview.branch,
        seat: null,
        head: commit,
        tree,
        file,
        sharedSeq: stored.sharedSeq,
        trimFrom: null,
        dirty: 0,
        pending: null,
        words: null,
        reload: false,
        turnSeenAt: file.turn ? Date.now() : null,
      });
    } finally {
      // Tabs that had the own copy loaded (the builder, Home) show the shared one. Also when the record can't be kept
      // (storage full or blocked): the rows are replaced all the same, and a stale store would write over them.
      if (stored.replaced) emitCampaignChange({ type: 'replaced', campaignId });
    }
    return campaignId;
  } catch (error) {
    if (error instanceof MissingBooks) {
      const titles = books.filter((book) => error.ids.includes(book.id)).map((book) => book.title);
      throw new Error(missingBooksWords(titles.length > 0 ? titles : error.ids), { cause: error });
    }
    if (error instanceof UnreadableShare) throw new Error(`This device can't read the shared copy on GitHub: ${error.message}`, { cause: error });
    throw new Error(joinWords(error, r), { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Remove
// ---------------------------------------------------------------------------

/** The seat commit Remove sends: pull, then give up the seat unless another device holds the turn. */
async function giveUpSeat(ctx: ShareContext, signal: AbortSignal): Promise<void> {
  const me = deviceId();
  const pulled = await pullHead(ctx, signal);
  if (pulled.kind === 'new') {
    if (needsReload(pulled.file)) return;
    // The copy is about to go: only the head matters, as the parent of the seat commit.
    const tree = await treeOf(ctx.repo, pulled.commit);
    updateShare(ctx.campaignId, { head: pulled.commit, tree, file: pulled.file as HeadFile, sharedSeq: 0, trimFrom: null, dirty: 0 });
  }
  const record = readShare(ctx.campaignId);
  if (!record) return;
  const turn = record.file.turn;
  // A commit now would make the holder's release lose the race and roll its move back.
  if (turn && turn.device !== me) return;
  if (record.file.seats[me] === undefined && turn?.device !== me) return;
  signal.throwIfAborted();
  const prepared = await prepareCommit({ ...ctx, record }, { kind: 'seat', hero: null, replace: false, built: false });
  signal.throwIfAborted();
  await sendCommit({ ...ctx, record }, prepared, signal);
}

/** Give up this device's seat (best effort, 8 s), then delete the campaign here and forget the record. */
export async function removeSharedCampaign(campaignId: string, settings: Parameters<typeof openShare>[1]): Promise<void> {
  await assertCampaignNotOpenElsewhere(campaignId);
  let opened: ReturnType<typeof openShare> = null;
  try {
    opened = openShare(campaignId, settings);
  } catch (error) {
    // A damaged record: nothing is sent.
    if (!(error instanceof UnreadableShare)) throw error;
  }
  if (opened && 'ctx' in opened) {
    const controller = new AbortController();
    const work = giveUpSeat(opened.ctx, controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted) console.warn('[share] Could not give up the seat:', error);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new DOMException('The seat was not given up in time.', 'TimeoutError'));
        resolve();
      }, 8000);
    });
    await Promise.race([work, timeout]);
    clearTimeout(timer);
  }
  forgetShare(campaignId);
  await deleteCampaign(campaignId);
}
