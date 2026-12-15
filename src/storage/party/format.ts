/**
 * The files of a shared campaign's branch (docs/DESIGN.md, Two devices), and the checks every file read from GitHub
 * passes before anything is stored. A check returns its input unchanged, never a parser's output: rows keep the
 * exact bytes the other device wrote.
 */
import { z } from 'zod';
import { heroIds } from '@/engine/party';
import type { AppBuild } from '@/lib/build';
import type {
  Campaign,
  Character,
  Clock,
  CombatState,
  HomebrewEntry,
  JournalEntry,
  LogEntry,
  Quest,
  Session,
  TranscriptMessage,
} from '@/types';
import { logSchema, parseCampaignBundle, sessionSchema, transcriptSchema } from '../backup';
import { UnreadableShare } from './bookRuns';

export { UnreadableShare };

export const HEAD_PATH = 'party/head.json';
export const STATE_PATH = 'party/state.json';

export function turnsPath(sessionId: string, n: number): string {
  return `party/turns/${sessionId}/${n}.json`;
}

export function sessionPath(number: number, sessionId: string): string {
  return `party/sessions/${String(number).padStart(4, '0')}-${sessionId}.json`;
}

/** `party-<campaignId>`; throws UnreadableShare when the id doesn't fit /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/. */
export function branchFor(campaignId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(campaignId)) {
    throw new UnreadableShare("This campaign's id can't name a branch on GitHub.");
  }
  return `party-${campaignId}`;
}

/** The longest file a device reads or writes (characters). */
export const MAX_FILE_CHARS = 25_000_000;

/** A book whose text a published file points into. */
export interface SharedBook {
  /** bookCopyId of the entry texts (A5): the exact copy. */
  id: string;
  /** LibrarySource.fingerprint, to tell "a different copy" from "missing". */
  fingerprint: string;
  title: string;
  /** The device that first published a pointer into it (C2 and S6 name that device's hero). */
  from: string;
}

export interface HeadTurn {
  /** The holder's device id. */
  device: string;
  kind: 'message' | 'xcard' | 'other';
  /** The speaking hero's characterId, or null (X-card, starting a session, Retry, Regenerate, End the session). */
  hero: string | null;
  /** The message's first 120 code points, cut before its first book run (A8); '' when kind isn't 'message'. */
  words: string;
  at: number;
}

export interface HeadFile {
  format: 1;
  /** The build that wrote this head (A2). */
  app: AppBuild;
  campaignId: string;
  /** The campaign's name and heroes, for Join without reading state.json. */
  name: string;
  heroes: { id: string; name: string }[];
  /** +1 with every commit. */
  seq: number;
  /** +1 with every commit that rewrites state.json (share, move, edit, seat): a change of it is news (A10). */
  stateSeq: number;
  /** The device that wrote this head. */
  by: string;
  turn: HeadTurn | null;
  /**
   * Whose move after the newest move, as a characterId, or null: engine/party.ts `whoseMove` (the hero whose turn it
   * is in a fight, else the hero the log names, never an away or dead hero).
   */
  next: string | null;
  /** deviceId → the characterId it plays. */
  seats: Record<string, string>;
  /** The live session and its turns files (their n, in order), or null between sessions. */
  live: { sessionId: string; turns: number[] } | null;
  /** The ended sessions' files, in order (`sessionPath` file names without the folder). */
  sessions: string[];
  /** Every book any published file points into, in the order first used (it only grows). */
  books: SharedBook[];
}

/** The live scope: everything a move or an edit can change, rewritten by each such commit. */
export interface LiveScope {
  campaign: Campaign;
  /** Every seat's sheet, in seat order. */
  heroes: Character[];
  /** The active session's row as stored (systemPrompt, request and pendingToolResults included), or null. */
  session: Session | null;
  /** Every log row whose sessionId is null or the active session's. */
  log: LogEntry[];
  combat: CombatState | null;
  journal: JournalEntry[];
  quests: Quest[];
  clocks: Clock[];
  /** Campaign homebrew only (Library-wide homebrew stays on each device). */
  homebrew: HomebrewEntry[];
}

export interface TurnsFile {
  sessionId: string;
  /** The first seq in `rows`. Lower than the previous file's last seq + 1 when the move trimmed shared rows. */
  fromSeq: number;
  rows: TranscriptMessage[];
}

export interface SessionFile {
  /** The ended session's row, with systemPrompt '' and without pendingToolResults. */
  session: Session;
  log: LogEntry[];
  /** The session's turns files ([] for a session that ended before the campaign was shared). */
  turns: number[];
}

/** What a commit of this device does (A8's table). `built`: the seat is a new hero's (Join's build). */
export type Intent =
  | { kind: 'take'; turn: HeadTurn }
  | { kind: 'release'; next: string | null }
  | { kind: 'edit' }
  | { kind: 'seat'; hero: string | null; replace: boolean; built: boolean }
  | { kind: 'takeover' };

/** A head of another format (A2): only what the version rule and a lost turn need, read leniently. */
export interface ForeignHead {
  format: number;
  by: string | null;
  turn: { device: string; kind: string } | null;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** At most `max` code points (a long string is never spread whole). */
function withinCodePoints(text: string, max: number): boolean {
  if (text.length <= max) return true;
  if (text.length > max * 2) return false;
  let points = 0;
  for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) if (++points > max) return false;
  return true;
}

const ID = /^[A-Za-z0-9_-]{1,100}$/;
/** An id head.json can carry (a hero's, a session's, a device's). */
export const isShareId = (id: string): boolean => ID.test(id);
/** The most books head.json lists. */
export const MAX_BOOKS = 64;
const idSchema = z.string().regex(ID);
const copyIdSchema = z.string().regex(/^[0-9a-f]{16}$/);
const text = (max: number) => z.string().refine((value) => withinCodePoints(value, max), `longer than ${max} characters`);
const seqSchema = z.number().int().min(0);

const headTurnSchema = z.looseObject({
  device: idSchema,
  kind: z.enum(['message', 'xcard', 'other']),
  hero: idSchema.nullable(),
  words: text(120),
  at: z.number(),
});

const headSchema = z.looseObject({
  format: z.literal(1),
  app: z.looseObject({ run: z.number().int().nullable(), sha: text(200) }),
  campaignId: idSchema,
  name: text(200),
  heroes: z.array(z.looseObject({ id: idSchema, name: text(200) })).max(2),
  seq: seqSchema,
  stateSeq: seqSchema,
  by: idSchema,
  turn: headTurnSchema.nullable(),
  next: idSchema.nullable(),
  seats: z.record(idSchema, idSchema).refine((seats) => Object.keys(seats).length <= 4, 'more than 4 seats'),
  live: z
    .looseObject({
      sessionId: idSchema,
      turns: z.array(seqSchema).refine((turns) => turns.every((n, i) => i === 0 || n > turns[i - 1]), 'out of order'),
    })
    .nullable(),
  sessions: z.array(z.string().regex(/^\d{4,9}-[A-Za-z0-9_-]{1,100}\.json$/)),
  books: z.array(z.looseObject({ id: copyIdSchema, fingerprint: text(200), title: text(200), from: idSchema })).max(MAX_BOOKS),
});

/** The first problems a zod check found, as words. */
function issues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.map(String).join('.') || 'file'}: ${issue.message}`)
    .join('; ');
}

function foreignHead(value: Record<string, unknown>, format: number): ForeignHead {
  const turn = isRecord(value.turn) ? value.turn : null;
  return {
    format,
    by: typeof value.by === 'string' ? value.by : null,
    turn: turn && typeof turn.device === 'string' && typeof turn.kind === 'string' ? { device: turn.device, kind: turn.kind } : null,
  };
}

/** head.json: a HeadFile, or (another format) a ForeignHead for the version rule. Throws UnreadableShare. */
export function parseHead(raw: string): HeadFile | ForeignHead {
  if (raw.length > MAX_FILE_CHARS) throw new UnreadableShare(`${HEAD_PATH} is too long.`);
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new UnreadableShare(`${HEAD_PATH} isn't valid JSON.`);
  }
  if (!isRecord(value) || typeof value.format !== 'number') throw new UnreadableShare(`${HEAD_PATH} isn't a shared campaign's head.`);
  if (value.format !== 1) return foreignHead(value, value.format);
  const result = headSchema.safeParse(value);
  if (!result.success) throw new UnreadableShare(`${HEAD_PATH}: ${issues(result.error)}.`);
  return value as unknown as HeadFile;
}

/** A row of the list belongs to another campaign (or to none). */
function strangers(rows: readonly unknown[], campaignId: string): boolean {
  return rows.some((row) => !isRecord(row) || row.campaignId !== campaignId);
}

/** state.json's data (decoded): the save checks, then every row is this campaign's and the sheets follow the seats. */
export function validateScope(data: unknown, campaignId: string): LiveScope {
  const lists = isRecord(data) ? [data.heroes, data.log, data.journal, data.quests, data.clocks, data.homebrew] : [];
  if (!isRecord(data) || !lists.every(Array.isArray)) throw new UnreadableShare(`${STATE_PATH} isn't a shared campaign.`);
  const { campaign, session, combat } = data;
  const [heroes, log, journal, quests, clocks, homebrew] = lists as unknown[][];
  if ((session !== null && !isRecord(session)) || (combat !== null && !isRecord(combat))) {
    throw new UnreadableShare(`${STATE_PATH} isn't a shared campaign.`);
  }
  const bundle = {
    format: 'solo-dm-campaign',
    version: 2,
    exportedAt: 0,
    campaign,
    character: heroes[0] ?? null,
    otherHeroes: heroes.slice(1),
    sessions: session ? [session] : [],
    transcript: [],
    log,
    combat,
    journal,
    quests,
    clocks,
    homebrew,
  };
  try {
    parseCampaignBundle(bundle);
  } catch (error) {
    throw new UnreadableShare(`${STATE_PATH}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(campaign) || campaign.id !== campaignId) throw new UnreadableShare(`${STATE_PATH} holds another campaign.`);
  const rows = [heroes, session ? [session] : [], log, journal, quests, clocks, homebrew];
  if (rows.some((list) => strangers(list, campaignId))) throw new UnreadableShare(`${STATE_PATH} holds rows of another campaign.`);
  const sessionId = session ? session.id : null;
  if (log.some((row) => isRecord(row) && row.sessionId !== null && row.sessionId !== sessionId)) {
    throw new UnreadableShare(`${STATE_PATH} holds log rows of another session.`);
  }
  const seats = heroIds(campaign as unknown as Campaign);
  const sheets = heroes.map((hero) => (isRecord(hero) ? hero.id : null));
  if (seats.length !== sheets.length || seats.some((id, i) => sheets[i] !== id)) {
    throw new UnreadableShare(`${STATE_PATH}: the heroes don't follow the campaign's seats.`);
  }
  return data as unknown as LiveScope;
}

/** A turns file's data (decoded): rows of `sessionId` with the seqs fromSeq, fromSeq + 1, … */
export function validateTurns(data: unknown, sessionId: string): TurnsFile {
  const what = `A turns file of session ${sessionId}`;
  if (!isRecord(data) || data.sessionId !== sessionId) throw new UnreadableShare(`${what} belongs to another session.`);
  const { fromSeq, rows } = data;
  if (typeof fromSeq !== 'number' || !Number.isInteger(fromSeq) || fromSeq < 1 || !Array.isArray(rows)) {
    throw new UnreadableShare(`${what} isn't a list of transcript rows.`);
  }
  rows.forEach((row: unknown, i) => {
    const result = transcriptSchema.safeParse(row);
    if (!result.success) throw new UnreadableShare(`${what}: row ${i}: ${issues(result.error)}.`);
    const { sessionId: owner, seq } = row as Record<string, unknown>;
    if (owner !== sessionId) throw new UnreadableShare(`${what} holds rows of another session.`);
    if (seq !== fromSeq + i) throw new UnreadableShare(`${what} skips or repeats a row.`);
  });
  return data as unknown as TurnsFile;
}

/** An ended session's file (decoded): its row (ended, this campaign's) and its log rows. */
export function validateSessionFile(data: unknown, campaignId: string): SessionFile {
  const what = 'A session file';
  const session = isRecord(data) ? data.session : null;
  if (!isRecord(data) || !isRecord(session) || !Array.isArray(data.log) || !Array.isArray(data.turns)) {
    throw new UnreadableShare(`${what} isn't an ended session.`);
  }
  const result = sessionSchema.safeParse(session);
  if (!result.success) throw new UnreadableShare(`${what}: ${issues(result.error)}.`);
  if (session.status !== 'ended') throw new UnreadableShare(`${what} holds a session that hasn't ended.`);
  if (session.campaignId !== campaignId) throw new UnreadableShare(`${what} belongs to another campaign.`);
  data.log.forEach((row: unknown, i) => {
    const parsed = logSchema.safeParse(row);
    if (!parsed.success) throw new UnreadableShare(`${what}: log row ${i}: ${issues(parsed.error)}.`);
    const { sessionId, campaignId: owner } = row as Record<string, unknown>;
    if (sessionId !== session.id || owner !== campaignId) throw new UnreadableShare(`${what} holds another session's log.`);
  });
  if (!data.turns.every((n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0)) {
    throw new UnreadableShare(`${what} lists turns files it can't name.`);
  }
  return data as unknown as SessionFile;
}
