/**
 * The shared table (docs/DESIGN.md, Two devices): the protocol for the shared campaign open at the table in this tab.
 * It polls GitHub, applies the other device's moves, takes and releases the turn for the DM's runs, sends edit
 * commits and keeps the problems. It imports the storage layer, the stores, the engine and @/lib, never @/dm or @/ui
 * (the DM reaches it through deps().shared).
 */
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { awaitingSecondHero, heroName, isAway } from '@/engine/party';
import type { Character } from '@/types';
import { GithubSyncError, INTERNAL_REPO_ERROR, PUBLIC_REPO_ERROR, READ_ONLY_TOKEN_ERROR } from '@/storage/githubSync';
import { UnreadableShare } from '@/storage/party/bookRuns';
import { BooksNeeded, checkBooks, type BookCheck } from '@/storage/party/books';
import type { HeadFile, HeadTurn, Intent } from '@/storage/party/format';
import { checkRepo, ShareHttpError } from '@/storage/party/githubLog';
import {
  fetchUpdate,
  openShare,
  prepareCommit,
  pullHead,
  sendCommit,
  storeUpdate,
  TurnHeld,
  type Fetched,
  type PreparedCommit,
  type PublishOutcome,
  type Pulled,
  type ShareContext,
} from '@/storage/party/share';
import {
  deviceId,
  isSharedCampaign,
  onSharedWrite,
  readShare,
  setSharedWriteBlock,
  updateShare,
  type ShareRecord,
} from '@/storage/party/shareState';
import { refreshLoadedCampaign, runCampaignTask, useGame } from './gameStore';
import { getSettings } from './settingsStore';

export type ShareProblemKind =
  | 'offline'
  | 'token'
  | 'access'
  | 'private'
  | 'rate'
  | 'reload'
  | 'unreadable'
  | 'books'
  | 'seat'
  | 'noSeat'
  | 'noRepo'
  | 'gone'
  | 'refused';

export interface ShareProblem {
  kind: ShareProblemKind;
  /** rate: when GitHub lets Solo DM send again. */
  until?: number;
  /** books: the books not on this device as the campaign uses them. */
  books?: BookCheck[];
  /** unreadable: the reason. refused: GitHub's status code. */
  detail?: string;
}

export interface ShareView {
  /** The shared campaign open at the table in this tab, or null. */
  campaignId: string | null;
  /** The first look at GitHub after opening has finished (C11 waits for it). */
  ready: boolean;
  record: ShareRecord | null;
  problem: ShareProblem | null;
  /** A commit of this device is being sent (S16 while a move is published). */
  publishing: boolean;
  /** This page runs the DM for the table: from a landed take until finish returns or the run stops (C13). */
  runningHere: boolean;
  /** Not running, and something of this device's hasn't landed: a kept release, `pending` or `dirty` (C4, C11). */
  unsent: boolean;
  /** Both here (C8): this device plays both heroes. Memory only; off when the table closes. */
  bothHere: boolean;
  /** Why changes are off here right now (C6's words), or null. The write block holds the same text. */
  editsOff: string | null;
  /**
   * How many updates with new data from GitHub the table shows (this page's count; it never goes down): a change
   * means a move or an edit of the other device has just been shown ("New since you last played", extras E2).
   */
  shown: number;
}

const EMPTY_VIEW: ShareView = {
  campaignId: null,
  ready: false,
  record: null,
  problem: null,
  publishing: false,
  runningHere: false,
  unsent: false,
  bothHere: false,
  editsOff: null,
  shown: 0,
};

export const useShare: UseBoundStore<StoreApi<ShareView>> = create<ShareView>()(() => ({ ...EMPTY_VIEW }));

export interface TurnRequest {
  kind: HeadTurn['kind'];
  hero: string | null;
  /** The full message ('' when kind isn't 'message'); the head keeps its first 120 code points. */
  words: string;
}

/** A turn this device can't take, or a run it can't start: on-screen words, never logged as a DM error. */
export class TurnRefusal extends Error {}

/** What the DM needs from the shared table (deps().shared). */
export interface SharedTable {
  /** This device's seat (a characterId), or null. */
  readonly seat: string | null;
  /** This device plays the hero: its seat, both heroes while Both here is on, or a hero no device has taken. */
  playsHere(characterId: string): boolean;
  /** Why this device can't run the DM now (C4's lead words, S8, S9), or null. The X-card skips away, S8 and S9. */
  cannotRun(opts: { xCard: boolean }): string | null;
  /** Take the turn; resolves once this device holds it. Throws TurnRefusal (S2, "just arrived", offline…). */
  take(turn: TurnRequest, signal: AbortSignal): Promise<void>;
  /** Publish the move and release the turn: 'published', 'lost' (another device took over) or 'kept' (below). */
  finish(next: string | null): Promise<'published' | 'lost' | 'kept'>;
  /** This device holds the turn (the applied head says so). */
  holds(): boolean;
}

export type SeatChoice = { hero: string; replace: boolean } | { build: Character };

export interface ShareNotice {
  text: string;
  /** The words of the lost message are waiting in takeWordsBack(). */
  wordsBack: boolean;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const CONNECTING = 'Connecting to GitHub…';
const OFFLINE_LEAD = "You're offline. You can read; playing needs a connection.";
const DAMAGED = "This device's record of the shared campaign is damaged. Remove the campaign from this device, then join again.";
const S8 = 'Add your Anthropic API key in Settings first: in a shared campaign, the device that sends runs the DM with its own key.';
const S9 = "The demo DM can't run a shared campaign. Turn it off in Settings and add your Anthropic API key.";
const S10 =
  'Solo DM was updated on the other device. Reload to keep playing. Your message is kept. If this shows again, wait a few ' +
  'minutes and reload.';
const NO_SECOND_HERO = "The second player hasn't built a hero yet.";
const TURN_HELD = 'The DM is answering right now. Try again when that answer arrives.';
const STILL_SAVING = 'This device is still saving its last change to GitHub. Try again in a moment.';

/** The hero seated on `device` in `file`, by name; null without one. */
function seatedName(file: Pick<HeadFile, 'seats' | 'heroes'>, device: string | null | undefined): string | null {
  const hero = device ? file.seats[device] : undefined;
  return hero === undefined ? null : heroNameIn(file, hero);
}

function heroNameIn(file: Pick<HeadFile, 'heroes'>, hero: string | null | undefined): string | null {
  return (hero && file.heroes.find((h) => h.id === hero)?.name) || null;
}

/** "Rook's device", or "the other device" without a hero seated there (capitalized to start a sentence). */
const deviceWords = (name: string | null, start = false) => (name ? `${name}'s device` : start ? 'The other device' : 'the other device');

/** The hero another device plays, by name (the second player's), or null. */
function otherSeatName(file: Pick<HeadFile, 'seats' | 'heroes'>, me: string): string | null {
  const other = Object.entries(file.seats).find(([device]) => device !== me);
  return other ? heroNameIn(file, other[1]) : null;
}

/** C4's lead words for a problem (the status line, the refusals, cannotRun). */
export function shareProblemLead(problem: ShareProblem, record: ShareRecord | null, now = Date.now()): string {
  const repo = record ? `${record.owner}/${record.repo}` : 'the shared repository';
  switch (problem.kind) {
    case 'offline':
      return OFFLINE_LEAD;
    case 'token':
      return "GitHub refused this device's token: it may have expired.";
    case 'noRepo':
      return `Add this device's GitHub token for ${repo} to play.`;
    case 'access':
      return `GitHub can't see ${repo} with this device's token.`;
    case 'private':
      return `${repo} isn't private any more, so Solo DM won't play from it.`;
    case 'rate': {
      const minutes = Math.max(1, Math.ceil(((problem.until ?? now) - now) / 60_000));
      return `GitHub asked Solo DM to wait. Playing resumes in about ${minutes === 1 ? '1 minute' : `${minutes} minutes`}.`;
    }
    case 'reload':
      return S10;
    case 'refused':
      return `GitHub refused a change from this device (error ${problem.detail ?? '?'}), so nothing more is sent. Reload to try again.`;
    case 'unreadable':
      return `This device can't read the shared copy on GitHub: ${problem.detail ?? ''}`;
    case 'gone':
      return 'The shared copy of this campaign is no longer on GitHub.';
    case 'books': {
      const books = problem.books ?? [];
      const first = `“${books[0]?.book.title ?? ''}”`;
      const more = books.length > 1 ? ` and ${books.length - 1} more` : '';
      return `This device can't play until it has ${first}${more}.`;
    }
    case 'seat':
      return `${(record && heroNameIn(record.file, record.seat)) ?? 'Your hero'} is now played on another device.`;
    case 'noSeat':
      return record && record.file.heroes.length < 2 ? 'Build your hero to play.' : 'Pick the hero you play on this device.';
  }
}

// ---------------------------------------------------------------------------
// The page's memory
// ---------------------------------------------------------------------------

const POLL_FAST_MS = 2_000;
const POLL_MS = 5_000;
const POLL_HIDDEN_MS = 60_000;
const REPO_CHECK_MS = 30 * 60_000;
const REPO_CHECK_COMMIT_MS = 5 * 60_000;
const GONE_AFTER_MS = 10_000;
const EDIT_QUIET_MS = 1_500;
const EDIT_MAX_MS = 10_000;
const FINISH_WAIT_MS = 8_000;
const RATE_SHOWN_MS = 10_000;

interface Page {
  campaignId: string;
  /** The table is on screen in this tab (openSharedTable until closeSharedTable). */
  open: boolean;
  ready: boolean;
  /** The problem the last steps found (seat problems come from the record: currentProblem). */
  problem: ShareProblem | null;
  running: boolean;
  /** The onTurnLost listeners are stopping the run. */
  stopping: boolean;
  /** finish() calls under way, queued or running: their run has ended, so a lost turn needs no listeners. */
  finishing: number;
  taking: boolean;
  /** The `next` a kept release will publish. */
  release: { next: string | null } | null;
  releasing: boolean;
  /** Commits of this page being prepared or sent. */
  publishing: number;
  /** The `dirty` at which a check refused a release or an edit (steps 7 and 8 wait until it differs). */
  heldAt: number | null;
  /** claimSeat is seating this device: its own writes (Join's new hero) go with the seat commit. */
  claiming: boolean;
  /** The first of a row of `behind` answers. */
  behindSince: number | null;
  repoCheckedAt: number;
  /** No poll before this (network backoff, a rate limit). */
  waitUntil: number;
  /**
   * A release or edit commit failed (no answer, a 5xx, a timeout, or a write's 403 whose repository check failed),
   * not for a rate limit or a refused write: steps 7 and 8 and the edit timer send none before `until`, and its
   * problem stays until GitHub decides a commit of this page.
   */
  commitWait: { failures: number; until: number; problem: ShareProblem } | null;
  /** The updates with data that step 5 stored (never reset), and how many of those the table shows (take). */
  stored: number;
  shown: number;
  /** `stored` when the newest update that changed stateSeq (news, A10) was stored. */
  newsAt: number;
  bothHere: boolean;
  /** Ticks, takes, finishes, edits, take-overs and seats, one at a time. */
  queue: Promise<void>;
  tickQueued: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  editTimer: ReturnType<typeof setTimeout> | null;
  editFirstAt: number | null;
}

const pages = new Map<string, Page>();
/** The page whose table is open, or null. */
let page: Page | null = null;
/** GitHub's status after a refused write: nothing more is sent until a reload (A6). */
let refusedStatus: number | null = null;
let wordsBack: string | null = null;
const turnLostListeners = new Set<() => Promise<void>>();
const noticeListeners = new Set<(notice: ShareNotice) => void>();
const inFlight = new Set<Promise<unknown>>();
let idleWaiters: (() => void)[] = [];
let stopWindowListeners: (() => void) | null = null;
let stopWriteListener: (() => void) | null = null;
const noop = () => {};

function pageFor(campaignId: string): Page {
  let p = pages.get(campaignId);
  if (!p) {
    p = {
      campaignId,
      open: false,
      ready: false,
      problem: null,
      running: false,
      stopping: false,
      finishing: 0,
      taking: false,
      release: null,
      releasing: false,
      publishing: 0,
      heldAt: null,
      claiming: false,
      behindSince: null,
      repoCheckedAt: 0,
      waitUntil: 0,
      commitWait: null,
      stored: 0,
      shown: 0,
      newsAt: 0,
      bothHere: false,
      queue: Promise.resolve(),
      tickQueued: false,
      timer: null,
      editTimer: null,
      editFirstAt: null,
    };
    pages.set(campaignId, p);
  }
  return p;
}

/** The record, or null (not shared here, or damaged). */
function safeRecord(campaignId: string): ShareRecord | null {
  try {
    return readShare(campaignId);
  } catch {
    return null;
  }
}

function track<T>(promise: Promise<T>): Promise<T> {
  inFlight.add(promise);
  void promise.then(noop, noop).then(() => {
    inFlight.delete(promise);
    wake();
  });
  return promise;
}

function wake(): void {
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const resolve of waiters) resolve();
}

/** One at a time per campaign: ticks, takes, finishes, edits, take-overs and seats. */
function serial<T>(p: Page, work: () => Promise<T>): Promise<T> {
  const run = p.queue.then(work, work);
  p.queue = run.then(noop, noop);
  return track(run);
}

function delay(ms: number): { done: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { done, cancel: () => clearTimeout(timer) };
}

function notify(notice: ShareNotice): void {
  for (const listener of [...noticeListeners]) {
    try {
      listener(notice);
    } catch (error) {
      console.error('[share] A notice listener failed:', error);
    }
  }
}

// ---------------------------------------------------------------------------
// Problems
// ---------------------------------------------------------------------------

/** The problem an error means, or null for an error that isn't GitHub's or the shared copy's. */
function problemOf(error: unknown): ShareProblem | null {
  if (error instanceof ShareHttpError) {
    switch (error.failure) {
      case 'token':
        return { kind: 'token' };
      case 'access':
        return { kind: 'access' };
      case 'rate':
        return { kind: 'rate', until: error.retryAt ?? Date.now() + 60_000 };
      case 'refused':
        refusedStatus = error.status ?? 0;
        return { kind: 'refused', detail: String(refusedStatus) };
      case 'empty':
        return { kind: 'gone' };
      default:
        return { kind: 'offline' };
    }
  }
  if (error instanceof GithubSyncError) {
    if (error.message === PUBLIC_REPO_ERROR || error.message === INTERNAL_REPO_ERROR) return { kind: 'private' };
    if (error.status === 401) return { kind: 'token' };
    if (error.status === 404 || error.status === 403 || error.message === READ_ONLY_TOKEN_ERROR) return { kind: 'access' };
    if (error.status === 429) return { kind: 'rate', until: Date.now() + 60_000 };
    return { kind: 'offline' };
  }
  if (error instanceof BooksNeeded) return { kind: 'books', books: error.checks.filter((check) => check.state !== 'here') };
  if (error instanceof UnreadableShare) return { kind: 'unreadable', detail: error.message };
  return null;
}

/** The seat problems, from the record and the applied head. */
function seatProblem(record: ShareRecord, me: string): ShareProblem | null {
  if (record.seat === null) return { kind: 'noSeat' };
  if (record.file.seats[me] !== record.seat) return { kind: 'seat' };
  return null;
}

function currentProblem(p: Page, record: ShareRecord | null): ShareProblem | null {
  if (p.problem) return p.problem;
  // A failed commit's problem stands while the commit waits (a poll that works doesn't end it).
  if (p.commitWait) return p.commitWait.problem;
  return record ? seatProblem(record, deviceId()) : null;
}

/** Steps 7 and 8 and the edit timer may send: no problem but a failed commit's whose wait is over. */
function maySend(p: Page, record: ShareRecord): boolean {
  if (p.problem || seatProblem(record, deviceId())) return false;
  return p.commitWait === null || Date.now() >= p.commitWait.until;
}

/** A failed commit's waits (A6's poll backoff): 5, 10, 20, 40, then 60 s. */
const COMMIT_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000];

/** A rate limit's wait shows only when it is over 10 s. */
function shownProblem(p: Page, record: ShareRecord | null): ShareProblem | null {
  const problem = currentProblem(p, record);
  if (problem?.kind === 'rate' && (problem.until ?? 0) - Date.now() <= RATE_SHOWN_MS) return null;
  return problem;
}

// ---------------------------------------------------------------------------
// Show (step 9) and the write block
// ---------------------------------------------------------------------------

function blockText(p: Page, record: ShareRecord | null, problem: ShareProblem | null, me: string): string | null {
  if (record?.file.turn?.device === me || p.claiming) return null;
  if (!p.ready) return 'Changes wait until the latest moves have arrived from GitHub.';
  if (problem?.kind === 'reload') return 'Reload to change this: Solo DM was updated on the other device.';
  if (problem?.kind === 'books') return "Changes wait until this device has the campaign's books.";
  if (problem?.kind === 'offline') return "You're offline; you can change this when you're back online.";
  if (problem) return "Changes can't be saved to GitHub right now.";
  const turn = record?.file.turn;
  if (record && turn) return `${deviceWords(seatedName(record.file, turn.device), true)} is running the DM; you can change this when it finishes.`;
  return null;
}

function show(p: Page): void {
  wake();
  if (!p.open || page !== p) return;
  const me = deviceId();
  const record = safeRecord(p.campaignId);
  const problem = shownProblem(p, record);
  const editsOff = blockText(p, record, problem, me);
  setSharedWriteBlock(p.campaignId, editsOff);
  useShare.setState({
    campaignId: p.campaignId,
    ready: p.ready,
    record,
    problem,
    publishing: p.publishing > 0,
    runningHere: p.running,
    unsent: !p.running && record !== null && (p.release !== null || record.pending !== null || record.dirty > 0),
    bothHere: p.bothHere,
    editsOff,
    shown: p.shown,
  });
}

// ---------------------------------------------------------------------------
// The steps of a tick
// ---------------------------------------------------------------------------

function stop(p: Page, problem: ShareProblem | null): null {
  p.problem = problem;
  return null;
}

/** Steps 1's reach: the context, or null with the problem left on the page. */
async function reach(p: Page, forCommit: boolean): Promise<ShareContext | null> {
  let opened: ReturnType<typeof openShare>;
  try {
    opened = openShare(p.campaignId, getSettings());
  } catch (error) {
    if (error instanceof UnreadableShare) return stop(p, { kind: 'unreadable', detail: DAMAGED });
    throw error;
  }
  if (!opened) return stop(p, null);
  if ('problem' in opened) return stop(p, { kind: 'noRepo' });
  if (refusedStatus !== null) return stop(p, { kind: 'refused', detail: String(refusedStatus) });
  const age = Date.now() - p.repoCheckedAt;
  if (p.repoCheckedAt === 0 || age > REPO_CHECK_MS || (forCommit && age > REPO_CHECK_COMMIT_MS)) {
    await checkRepo(opened.ctx.repo);
    p.repoCheckedAt = Date.now();
  }
  return opened.ctx;
}

/**
 * Store a fetched update in the write queue and show it in place when the campaign is loaded here (step 5). An update
 * with data counts in `stored` from the moment its record is written, and in `shown` once the table shows it.
 */
function store(p: Page, ctx: ShareContext, fetched: Extract<Fetched, { kind: 'update' }>) {
  return runCampaignTask(ctx.campaignId, async () => {
    const stored = await storeUpdate(ctx, fetched);
    if (stored === 'refetch' || fetched.update === null) return stored;
    const n = ++p.stored;
    if (fetched.file.stateSeq !== ctx.record.file.stateSeq) p.newsAt = n;
    try {
      if (useGame.getState().campaignId === ctx.campaignId) await refreshLoadedCampaign(ctx.campaignId, stored.record.seat);
    } finally {
      p.shown = Math.max(p.shown, n);
    }
    return stored;
  });
}

/**
 * Step 4's run to stop: one in progress here. A run that called finish has ended and waits for it, queued behind
 * this tick: its listeners would wait for that finish, so it isn't stopped (the S5 notice still comes).
 */
const runToStop = (p: Page) => p.running && p.finishing === 0;

/** Step 4: another device took the turn this page was running. The listeners stop the run and wait for it. */
async function stopRun(p: Page): Promise<void> {
  p.stopping = true;
  try {
    for (const listener of [...turnLostListeners]) {
      try {
        await listener();
      } catch (error) {
        console.error('[share] Stopping the run failed:', error);
      }
    }
  } finally {
    p.stopping = false;
    p.running = false;
    show(p);
  }
}

interface LostTurn {
  /** The head this device had applied (its turn was this device's). */
  applied: HeadFile;
  /** The device that wrote the new head, and the new head's turn kind. */
  by: string | null;
  kind: string | null;
  /** The new head's seats and heroes, when this build can read it. */
  file: HeadFile | null;
  wasRunning: boolean;
  stateChanged: boolean;
}

/** Step 6 for a lost turn: the words go back in the box, with one notice. */
function giveWordsBack(p: Page, lost: LostTurn): void {
  const record = safeRecord(p.campaignId);
  const words = record?.words ?? null;
  if (words === null) return;
  updateShare(p.campaignId, { words: null });
  wordsBack = words;
  const name = seatedName(lost.file ?? lost.applied, lost.by);
  let text: string;
  if (lost.kind === 'xcard') text = "An X-card was played. Your message wasn't sent. It's back in your message box.";
  else if (lost.wasRunning) text = `Your message wasn't sent: ${deviceWords(name)} took over. It's back in your message box.`;
  else if (lost.stateChanged) {
    text = `${deviceWords(name, true)} answered while this one was away. Your unsent message is back in your message box.`;
  } else text = `${deviceWords(name, true)} took over while this one was away. Your unsent message is back in your message box.`;
  notify({ text, wordsBack: true });
}

/**
 * A tick's steps 1 to 6: reach GitHub, pull the head, fetch, stop a lost run, store, notices. The problem (or null) is
 * left on the page; returns the context to send with, or null when a problem stopped the steps. `force` applies
 * while the table is closed (claimSeat); `finishing` is finish's lost path (its run has ended: no listeners, S5).
 */
async function sync(p: Page, opts: { forCommit?: boolean; force?: boolean; finishing?: boolean } = {}): Promise<ShareContext | null> {
  const id = p.campaignId;
  const me = deviceId();
  try {
    const ctx = await reach(p, opts.forCommit === true);
    if (!ctx) return null;
    // 1. The books the shared copy points into.
    const missing = (await checkBooks(ctx.record.file.books)).filter((check) => check.state !== 'here');
    if (missing.length > 0) return stop(p, { kind: 'books', books: missing });
    // 2. The head (pending is decided first).
    const undecided = (readShare(id) ?? ctx.record).pending !== null;
    const pulled: Pulled = await pullHead(ctx);
    p.waitUntil = 0;
    const applied = readShare(id) ?? ctx.record;
    // GitHub decided a commit of this page (landed or lost): a failed commit's wait is over.
    if (undecided && applied.pending === null) p.commitWait = null;
    const now = { ...ctx, record: applied };
    if (pulled.kind === 'behind') {
      const at = Date.now();
      if (p.behindSince !== null && at - p.behindSince >= GONE_AFTER_MS) return stop(p, { kind: 'gone' });
      p.behindSince ??= at;
      p.problem = null;
      return now;
    }
    p.behindSince = null;
    if (pulled.kind === 'same') {
      p.problem = null;
      return now;
    }
    // 3. Fetch.
    let fetched = await fetchUpdate(now, pulled);
    const mine = applied.file.turn?.device === me;
    const wasRunning = p.running || opts.finishing === true;
    if (fetched.kind === 'reload') {
      // Nothing is applied: the rollback waits for the reload, and the words come back now.
      updateShare(id, { reload: true });
      const turn = fetched.turn;
      if (mine && turn?.device !== me) {
        if (runToStop(p)) await stopRun(p);
        giveWordsBack(p, { applied: applied.file, by: pulled.file.by, kind: turn?.kind ?? null, file: null, wasRunning, stateChanged: false });
      }
      return stop(p, { kind: 'reload' });
    }
    if (fetched.kind !== 'update') return stop(p, problemOfFetch(fetched));
    // 4. The run stops when the turn is lost, before anything is applied.
    const lostTurn = mine && fetched.file.turn?.device !== me;
    if (lostTurn && runToStop(p)) await stopRun(p);
    if (!p.open && !opts.force) return null;
    // 5. Store.
    let stored = await store(p, now, fetched);
    if (stored === 'refetch') {
      fetched = await fetchUpdate(now, pulled, { full: true });
      if (fetched.kind !== 'update') return stop(p, problemOfFetch(fetched));
      stored = await store(p, now, fetched);
      if (stored === 'refetch') return stop(p, null);
    }
    // 6. Notices.
    const { record } = stored;
    if (lostTurn) {
      giveWordsBack(p, {
        applied: applied.file,
        by: record.file.by,
        kind: record.file.turn?.kind ?? null,
        file: record.file,
        wasRunning,
        stateChanged: record.file.stateSeq !== applied.file.stateSeq,
      });
    } else if (stored.rolledBack && !p.claiming) {
      // (claimSeat adds the hero a lost round rolled back again: no notice for it.)
      const name = seatedName(record.file, record.file.by);
      const theirs = record.file.turn !== null && record.file.turn.device !== me;
      notify({
        text: `Your change wasn't saved: ${deviceWords(name)} changed the campaign first. Make it again${theirs ? " when the DM's answer arrives" : ''}.`,
        wordsBack: false,
      });
    }
    p.problem = null;
    return { ...ctx, record };
  } catch (error) {
    const problem = problemOf(error);
    if (problem === null) throw error;
    if (error instanceof ShareHttpError && error.retryAt) p.waitUntil = error.retryAt;
    return stop(p, problem);
  }
}

function problemOfFetch(fetched: Exclude<Fetched, { kind: 'update' }>): ShareProblem {
  switch (fetched.kind) {
    case 'reload':
      return { kind: 'reload' };
    case 'books':
      return { kind: 'books', books: fetched.checks };
    case 'unreadable':
      return { kind: 'unreadable', detail: fetched.error };
    case 'gone':
      return { kind: 'gone' };
  }
}

// ---------------------------------------------------------------------------
// Commits of this page
// ---------------------------------------------------------------------------

type Sent = PublishOutcome | { kind: 'failed'; error: unknown };

/** Send a prepared commit; `publishing` lasts until it settles, and a tick follows. */
function send(p: Page, ctx: ShareContext, prepared: PreparedCommit): Promise<Sent> {
  p.publishing += 1;
  show(p);
  return track(
    sendCommit(ctx, prepared)
      .then(
        (outcome): Sent => {
          // GitHub decided it: the next release or edit needn't wait.
          if (outcome.kind !== 'unknown') p.commitWait = null;
          return outcome;
        },
        (error: unknown): Sent => {
          const problem = problemOf(error);
          if (problem) p.problem = problem;
          else console.error('[share] A commit failed:', error);
          const { kind } = prepared.intent;
          // A poll that works doesn't decide it. A rate limit has its own window; a refused write stops until a reload.
          const waits = problem !== null && problem.kind !== 'rate' && problem.kind !== 'refused';
          if (waits && (kind === 'release' || kind === 'edit')) {
            const failures = (p.commitWait?.failures ?? 0) + 1;
            const wait = COMMIT_BACKOFF_MS[Math.min(failures, COMMIT_BACKOFF_MS.length) - 1];
            p.commitWait = { failures, until: Date.now() + wait, problem };
          }
          return { kind: 'failed', error };
        },
      )
      .finally(() => {
        p.publishing -= 1;
        show(p);
        tickSoon(p);
      }),
  );
}

/** Build a commit in the write queue (A8's checks run here). */
function prepare(ctx: ShareContext, intent: Intent): Promise<PreparedCommit> {
  return runCampaignTask(ctx.campaignId, () => prepareCommit(ctx, intent));
}

/** A check refused a release or an edit (A8): its words once, and nothing more until this device changes something. */
function checkRefused(p: Page, error: unknown, release: boolean): void {
  if (error instanceof BooksNeeded) {
    p.problem = problemOf(error);
    return;
  }
  const record = safeRecord(p.campaignId);
  const dirty = record?.dirty ?? 0;
  const first = p.heldAt !== dirty;
  p.heldAt = dirty;
  console.error('[share] A check refused the commit:', error);
  if (!first) return;
  const words = error instanceof Error ? error.message : String(error);
  const other = record ? otherSeatName(record.file, deviceId()) : null;
  const ask = `Ask ${other ? `${other}'s player` : 'the second player'} to use Answer here instead…, which drops this move.`;
  notify({ text: release ? `${words} ${ask}` : words, wordsBack: false });
}

/** Step 7: send a kept release. Landed or lost clears it. */
async function sendRelease(p: Page, ctx: ShareContext, next: string | null): Promise<void> {
  p.releasing = true;
  show(p);
  try {
    let prepared: PreparedCommit;
    try {
      prepared = await prepare(ctx, { kind: 'release', next });
    } catch (error) {
      checkRefused(p, error, true);
      return;
    }
    const sent = await send(p, ctx, prepared);
    if (sent.kind === 'landed' || sent.kind === 'lost') p.release = null;
  } finally {
    p.releasing = false;
    show(p);
  }
}

/** An edit commit (step 8 and the edit timer): the changes made while no turn was held. */
async function sendEdit(p: Page, given?: ShareContext): Promise<void> {
  if (!p.open) return;
  let ctx: ShareContext | null = given ?? null;
  if (!ctx) {
    try {
      ctx = await reach(p, true);
    } catch (error) {
      const problem = problemOf(error);
      if (problem === null) throw error;
      p.problem = problem;
    }
  }
  if (!ctx) return show(p);
  const record = readShare(p.campaignId);
  if (!record || record.dirty === 0 || record.dirty === p.heldAt || record.file.turn !== null || record.pending) return;
  if (!maySend(p, record) || p.running || p.taking || p.publishing > 0) return;
  let prepared: PreparedCommit;
  try {
    prepared = await prepare({ ...ctx, record }, { kind: 'edit' });
  } catch (error) {
    // A turn arrived meanwhile: the change stays dirty and goes with that move or is rolled back by it.
    if (error instanceof TurnHeld) return;
    checkRefused(p, error, false);
    return show(p);
  }
  await send(p, { ...ctx, record }, prepared);
}

function stopEditTimer(p: Page): void {
  if (p.editTimer) clearTimeout(p.editTimer);
  p.editTimer = null;
  p.editFirstAt = null;
}

/** A write landed: an edit commit 1.5 s after the last one, at most 10 s after the first unsent one. */
function noteWrite(campaignId: string): void {
  const p = pages.get(campaignId);
  if (!p?.open) return;
  const record = safeRecord(campaignId);
  if (record && record.file.turn === null && !record.pending && !p.running && !p.taking) {
    const now = Date.now();
    p.editFirstAt ??= now;
    const wait = Math.max(0, Math.min(now + EDIT_QUIET_MS, p.editFirstAt + EDIT_MAX_MS) - now);
    if (p.editTimer) clearTimeout(p.editTimer);
    p.editTimer = setTimeout(() => {
      p.editTimer = null;
      p.editFirstAt = null;
      void serial(p, () => sendEdit(p)).catch((error: unknown) => console.error('[share] An edit commit failed:', error));
    }, wait);
  }
  show(p);
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

async function tick(p: Page): Promise<void> {
  if (p.publishing > 0) return show(p);
  const ctx = await sync(p);
  p.ready = true;
  const me = deviceId();
  const record = safeRecord(p.campaignId);
  if (ctx && record && p.open) {
    // 7. A kept release.
    if (p.release && record.file.turn?.device !== me) p.release = null;
    // Nothing left to send (a move of the other device rolled it back): a failed commit's wait ends.
    if (!p.release && record.dirty === 0) p.commitWait = null;
    const quiet = !record.pending && maySend(p, record) && !p.taking && !p.running && p.publishing === 0;
    if (p.release && quiet && record.dirty !== p.heldAt) {
      await sendRelease(p, { ...ctx, record }, p.release.next);
    } else if (quiet && record.dirty > 0 && record.dirty !== p.heldAt && record.file.turn === null && !p.editTimer) {
      // 8. Leftover changes.
      await sendEdit(p, { ...ctx, record });
    }
  }
  show(p);
}

function nextDelay(p: Page): number {
  const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  const held = safeRecord(p.campaignId)?.file.turn != null;
  const base = !visible ? POLL_HIDDEN_MS : held || p.running ? POLL_FAST_MS : POLL_MS;
  return Math.max(base, p.waitUntil - Date.now());
}

function schedule(p: Page): void {
  if (!p.open || page !== p || p.timer || p.tickQueued) return;
  p.timer = setTimeout(() => {
    p.timer = null;
    tickSoon(p);
  }, nextDelay(p));
}

/** A tick as soon as the one under way (if any) ends. */
function tickSoon(p: Page): void {
  if (!p.open || page !== p || p.tickQueued) return;
  if (p.timer) clearTimeout(p.timer);
  p.timer = null;
  p.tickQueued = true;
  void serial(p, async () => {
    p.tickQueued = false;
    await tick(p);
  })
    .catch((error: unknown) => console.error('[share] A tick failed:', error))
    .finally(() => schedule(p));
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

/** SharedTable.playsHere's rule, for the UI: the seat, both heroes while `bothHere`, or a hero no device seats. */
export function playsHere(record: ShareRecord, characterId: string, me: string, bothHere: boolean): boolean {
  if (record.file.seats[me] === characterId || bothHere) return true;
  return !Object.values(record.file.seats).includes(characterId);
}

function cannotRun(campaignId: string, opts: { xCard: boolean }): string | null {
  const p = pages.get(campaignId);
  if (!p?.open || !p.ready) return CONNECTING;
  const record = safeRecord(campaignId);
  const problem = currentProblem(p, record);
  if (problem) return shareProblemLead(problem, record);
  const game = useGame.getState();
  if (game.campaign && awaitingSecondHero(game.campaign)) return NO_SECOND_HERO;
  if (opts.xCard || !record) return null;
  const me = deviceId();
  const here = game.party.filter((h) => playsHere(record, h.id, me, p.bothHere));
  if (game.campaign && here.length > 0 && here.every((h) => isAway(game.campaign, h.id))) {
    const seated = here.find((h) => h.id === record.seat) ?? here[0];
    const name = heroName(seated);
    return `${name} is away. Bring ${name} back to play.`;
  }
  const settings = getSettings();
  if (!settings.apiKey.trim()) return S8;
  if (settings.mockMode) return S9;
  return null;
}

async function take(campaignId: string, turn: TurnRequest, signal: AbortSignal): Promise<void> {
  const p = pages.get(campaignId);
  if (!p?.open) throw new TurnRefusal(CONNECTING);
  const xcard = turn.kind === 'xcard';
  const stopped = () =>
    new TurnRefusal(turn.kind === 'message' ? 'Stopped before the DM started. Your message is back in the box.' : 'Stopped before the DM started.');
  const words = turn.kind === 'message' ? turn.words : null;
  const me = deviceId();
  // The updates the table showed as the take began (step 2): read at once, before a tick under way or queued stores
  // or shows one. A move written to the record but still loading into the table isn't shown yet.
  const seen = p.shown;
  p.taking = true;
  show(p);
  try {
    // 1. A commit of this page in flight ends first. Its landing is this device's own change, never stored as news.
    while (p.publishing > 0 || p.releasing) await new Promise<void>((resolve) => idleWaiters.push(resolve));
    await serial(p, async () => {
      let winner: string | null = null;
      for (let round = 0; round < (xcard ? 4 : 3); round += 1) {
        if (!xcard && signal.aborted) throw stopped();
        // 2. A tick's steps 1 to 6.
        const ctx = await sync(p, { forCommit: true });
        const record = safeRecord(campaignId);
        const problem = currentProblem(p, record);
        if (!ctx || !record || problem) throw new TurnRefusal(problem ? shareProblemLead(problem, record) : CONNECTING);
        const held = record.file.turn;
        if (held?.device === me) {
          p.release = null;
          updateShare(campaignId, { words });
          p.running = true;
          return;
        }
        // An update the table didn't show as the take began: a move (news), or a change while no turn is held.
        const news = p.newsAt > seen;
        if (!xcard && p.stored > seen && (news || !held)) {
          const by = record.file.by === me ? null : seatedName(record.file, record.file.by);
          const again = `Read it, then ${turn.kind === 'message' ? 'send' : 'try'} again.`;
          throw new TurnRefusal(
            news ? `${by ? `${by}'s` : "The other device's"} move just arrived. ${again}` : `${deviceWords(by, true)} just changed the campaign. ${again}`,
          );
        }
        if (held && !xcard) {
          const holder = heroNameIn(record.file, held.hero) ?? seatedName(record.file, held.device) ?? 'the second player';
          throw new TurnRefusal(`The DM is answering ${holder} on the other device. Send when that answer arrives, or use Answer here instead.`);
        }
        if (!xcard && signal.aborted) throw stopped();
        // 3. The take commit.
        const headTurn: HeadTurn = { device: me, kind: turn.kind, hero: turn.hero, words: words ?? '', at: Date.now() };
        let prepared: PreparedCommit;
        try {
          prepared = await prepare({ ...ctx, record }, { kind: 'take', turn: headTurn });
        } catch (error) {
          const found = problemOf(error);
          if (found) p.problem = found;
          throw new TurnRefusal(found ? shareProblemLead(found, record) : error instanceof Error ? error.message : String(error));
        }
        // Right before sending: a Stop pressed while the commit was prepared sends nothing (prepare wrote nothing).
        if (!xcard && signal.aborted) throw stopped();
        const sent = await send(p, { ...ctx, record }, prepared);
        if (sent.kind === 'landed') {
          updateShare(campaignId, { words });
          p.running = true;
          // The move carries any unsent edit.
          stopEditTimer(p);
          return;
        }
        if (sent.kind === 'unknown') {
          // Step 7 frees the turn if the take landed after all.
          p.release = { next: record.file.next };
          throw new TurnRefusal(OFFLINE_LEAD);
        }
        if (sent.kind === 'failed') {
          const found = problemOf(sent.error);
          throw new TurnRefusal(found ? shareProblemLead(found, record) : OFFLINE_LEAD);
        }
        if (!xcard && signal.aborted) throw stopped();
        winner = sent.head;
      }
      const latest = safeRecord(campaignId);
      const name = latest && winner !== null ? seatedName(latest.file, latest.file.by) : null;
      throw new TurnRefusal(`${deviceWords(name, true)} is sending at the same moment. Try again in a moment.`);
    });
  } finally {
    p.taking = false;
    show(p);
  }
}

async function finish(campaignId: string, next: string | null): Promise<'published' | 'lost' | 'kept'> {
  const p = pageFor(campaignId);
  if (p.stopping) return 'lost';
  // Set before it queues: a tick ahead of it that finds the turn lost then gives S5 without the listeners.
  p.finishing += 1;
  try {
    return await serial(p, async () => {
      const me = deviceId();
      const record = safeRecord(campaignId);
      if (!record || record.file.turn?.device !== me) return 'lost';
      const keep = () => {
        p.release = { next };
        return 'kept' as const;
      };
      if (record.pending || p.problem) return keep();
      let ctx: ShareContext | null;
      try {
        ctx = await reach(p, true);
      } catch (error) {
        const problem = problemOf(error);
        if (problem === null) throw error;
        p.problem = problem;
        return keep();
      }
      if (!ctx) return keep();
      p.publishing += 1;
      show(p);
      let prepared: PreparedCommit;
      try {
        prepared = await prepare({ ...ctx, record }, { kind: 'release', next });
      } catch (error) {
        checkRefused(p, error, true);
        return keep();
      } finally {
        p.publishing -= 1;
      }
      const sending = send(p, { ...ctx, record }, prepared);
      const wait = delay(FINISH_WAIT_MS);
      const sent = await Promise.race([sending, wait.done.then(() => null)]);
      wait.cancel();
      if (sent === null || sent.kind === 'unknown' || sent.kind === 'failed') return keep();
      if (sent.kind === 'landed') return 'published';
      // Lost: another device took over or played an X-card first. Its head is applied (the rollback, S4 or S5).
      if (p.open) await sync(p, { finishing: true });
      return 'lost';
    });
  } finally {
    p.finishing -= 1;
    p.running = false;
    show(p);
  }
}

function tableFor(campaignId: string): SharedTable {
  return {
    get seat() {
      return safeRecord(campaignId)?.seat ?? null;
    },
    playsHere(characterId) {
      const record = safeRecord(campaignId);
      const p = pages.get(campaignId);
      return record !== null && playsHere(record, characterId, deviceId(), p?.open === true && p.bothHere);
    },
    cannotRun: (opts) => cannotRun(campaignId, opts),
    take: (turn, signal) => take(campaignId, turn, signal),
    finish: (next) => finish(campaignId, next),
    holds: () => safeRecord(campaignId)?.file.turn?.device === deviceId(),
  };
}

/** The loaded campaign's shared table, or null when the loaded campaign isn't shared (solo and batch 1 play). */
export function sharedTable(): SharedTable | null {
  const campaignId = useGame.getState().campaignId;
  if (!campaignId || !isSharedCampaign(campaignId)) return null;
  return tableFor(campaignId);
}

export function openSharedTable(campaignId: string): void {
  if (page?.campaignId === campaignId && page.open) return;
  if (page) closeSharedTable();
  if (!isSharedCampaign(campaignId)) return;
  const p = pageFor(campaignId);
  Object.assign(p, { open: true, ready: false, problem: null, release: null, heldAt: null, behindSince: null, repoCheckedAt: 0, waitUntil: 0, commitWait: null, bothHere: false });
  page = p;
  stopWriteListener = onSharedWrite(noteWrite);
  if (typeof window !== 'undefined') {
    const soon = () => pollSoon();
    const visible = () => {
      if (document.visibilityState !== 'hidden') pollSoon();
    };
    window.addEventListener('focus', soon);
    window.addEventListener('online', soon);
    document.addEventListener('visibilitychange', visible);
    stopWindowListeners = () => {
      window.removeEventListener('focus', soon);
      window.removeEventListener('online', soon);
      document.removeEventListener('visibilitychange', visible);
    };
  }
  show(p);
  tickSoon(p);
}

/** The table leaves the screen: the UI lets go at once; a move still being sent finishes without it (below). */
export function closeSharedTable(): void {
  const p = page;
  page = null;
  stopWindowListeners?.();
  stopWindowListeners = null;
  stopWriteListener?.();
  stopWriteListener = null;
  if (p) {
    p.open = false;
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
    stopEditTimer(p);
    // A kept release waits for the next open (the DM's recovery sends it).
    p.release = null;
    p.bothHere = false;
    setSharedWriteBlock(p.campaignId, null);
  }
  useShare.setState({ ...EMPTY_VIEW });
  wake();
}

/** Poll now (focus, Retry buttons); a failed commit that waits is sent again at once. */
export function pollSoon(): void {
  if (!page) return;
  if (page.commitWait) page.commitWait.until = 0;
  tickSoon(page);
}

/** "Answer here instead…": release the other device's turn. 'arrived': its move landed first and is applied. */
export function takeOver(): Promise<'done' | 'arrived'> {
  const p = page;
  if (!p) return Promise.reject(new TurnRefusal(CONNECTING));
  return serial(p, async () => {
    const me = deviceId();
    const record = safeRecord(p.campaignId);
    if (!record) throw new TurnRefusal(OFFLINE_LEAD);
    if (record.pending) {
      // A commit of this device is still being decided: the problem's words if there is one, else the wait's.
      const problem = currentProblem(p, record);
      throw new TurnRefusal(problem ? shareProblemLead(problem, record) : STILL_SAVING);
    }
    const turn = record.file.turn;
    if (!turn || turn.device === me) return 'arrived';
    let ctx: ShareContext | null;
    try {
      ctx = await reach(p, true);
    } catch (error) {
      const problem = problemOf(error);
      if (problem === null) throw error;
      p.problem = problem;
      ctx = null;
    }
    if (!ctx || p.problem) throw new TurnRefusal(p.problem ? shareProblemLead(p.problem, record) : CONNECTING);
    let prepared: PreparedCommit;
    try {
      prepared = await prepare({ ...ctx, record }, { kind: 'takeover' });
    } catch (error) {
      const problem = problemOf(error);
      throw new TurnRefusal(problem ? shareProblemLead(problem, record) : error instanceof Error ? error.message : String(error));
    }
    const sent = await send(p, { ...ctx, record }, prepared);
    if (sent.kind === 'landed') return 'done';
    if (sent.kind === 'lost') {
      await sync(p);
      return 'arrived';
    }
    throw new TurnRefusal(sent.kind === 'failed' && p.problem ? shareProblemLead(p.problem, record) : OFFLINE_LEAD);
  }).finally(() => show(p));
}

/** Seat this device on a hero of the campaign (Join's picker) or on Join's new hero; throws on-screen words. */
export function claimSeat(campaignId: string, choice: SeatChoice): Promise<void> {
  const p = pageFor(campaignId);
  return serial(p, async () => {
    p.claiming = true;
    show(p);
    let winner: string | null = null;
    for (let round = 0; round < 3; round += 1) {
      // 1. Pending, then the newest head, applied.
      const ctx = await sync(p, { forCommit: true, force: true });
      const record = safeRecord(campaignId);
      if (!ctx || !record || p.problem) throw new Error(p.problem ? shareProblemLead(p.problem, record) : CONNECTING);
      if (record.file.turn) throw new Error(TURN_HELD);
      // 2. Join's new hero joins the party (its own writes; a lost round's apply rolled it back).
      let hero: string;
      let replace = false;
      const built = 'build' in choice;
      if ('build' in choice) {
        const { build } = choice;
        hero = build.id;
        const game = useGame.getState();
        if (game.campaignId !== campaignId) throw new Error('Open the campaign before building its hero.');
        // A hero an earlier try left here (its seat commit failed) isn't in the shared copy: the build replaces it.
        const left = game.party.find((h) => !record.file.heroes.some((x) => x.id === h.id));
        if (left && left.id !== hero) {
          hero = left.id;
          await game.updateCharacter(() => build, left.id);
        } else if (!game.party.some((h) => h.id === hero)) await game.addHero(build);
      } else {
        hero = choice.hero;
        replace = choice.replace;
      }
      // 3. The seat commit.
      const fresh = readShare(campaignId) ?? record;
      let prepared: PreparedCommit;
      try {
        prepared = await prepare({ ...ctx, record: fresh }, { kind: 'seat', hero, replace, built });
      } catch (error) {
        const problem = problemOf(error);
        throw new Error(problem ? shareProblemLead(problem, fresh) : error instanceof Error ? error.message : String(error), { cause: error });
      }
      const sent = await send(p, { ...ctx, record: fresh }, prepared);
      if (sent.kind === 'landed') return;
      if (sent.kind === 'unknown') throw new Error(OFFLINE_LEAD);
      if (sent.kind === 'failed') throw new Error(p.problem ? shareProblemLead(p.problem, fresh) : OFFLINE_LEAD);
      winner = sent.head;
    }
    const latest = safeRecord(campaignId);
    const name = latest && winner !== null ? seatedName(latest.file, latest.file.by) : null;
    throw new Error(`${deviceWords(name, true)} was changing the campaign at the same moment. Try again.`);
  }).finally(() => {
    p.claiming = false;
    show(p);
  });
}

export function setBothHere(on: boolean): void {
  if (!page) return;
  page.bothHere = on;
  show(page);
}

/** Called when another device took the turn this device was running; resolves once the run has stopped. */
export function onTurnLost(listener: () => Promise<void>): () => void {
  turnLostListeners.add(listener);
  return () => {
    turnLostListeners.delete(listener);
  };
}

export function onShareNotice(listener: (notice: ShareNotice) => void): () => void {
  noticeListeners.add(listener);
  return () => {
    noticeListeners.delete(listener);
  };
}

/** The words of the lost message (then forgotten), or null. */
export function takeWordsBack(): string | null {
  const words = wordsBack;
  wordsBack = null;
  return words;
}

/** Resolves once no take, run, finish or commit of this page is under way (src/test/devices.ts). */
export async function whenShareIdle(): Promise<void> {
  for (;;) {
    const busy = [...pages.values()].some((p) => p.running || p.taking || p.publishing > 0 || p.releasing);
    if (inFlight.size === 0 && !busy) return;
    await new Promise<void>((resolve) => idleWaiters.push(resolve));
  }
}
