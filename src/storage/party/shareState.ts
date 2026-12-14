/**
 * This device's state for each shared campaign (docs/DESIGN.md, Two devices): a record per campaign in localStorage
 * (the one marker of a shared campaign), the device id, and, in memory for this tab only, the write block and the
 * write listeners. Records never travel: they are never exported, synced or published.
 */
import { z } from 'zod';
import { newId } from '@/lib/id';
import { UnreadableShare } from './bookRuns';
import type { HeadFile, Intent } from './format';

export const SHARE_KEY_PREFIX = 'solo-dm:party:';
export const DEVICE_ID_KEY = 'solo-dm:device-id';

/** A commit sent whose ref update isn't decided yet (A6's read-the-ref rule), with what its landing records. */
export interface PendingCommit {
  commit: string;
  tree: string;
  parent: string;
  intent: Intent;
  /** The commit's head.json, the sharedSeq it gives and `dirty` at its snapshot (A8 PreparedCommit). */
  file: HeadFile;
  sharedSeq: number;
  dirtyAt: number;
}

/** One shared campaign on this device. Never exported, synced or published (only `head.json` travels). */
export interface ShareRecord {
  owner: string;
  repo: string;
  /** `party-<campaignId>` (format.ts branchFor). */
  branch: string;
  /** The hero this device plays (a characterId), or null until this device has one (Join, C3). */
  seat: string | null;
  /** The applied head: its commit, its root tree and its head.json. */
  head: string;
  tree: string;
  file: HeadFile;
  /** The highest live-session transcript seq this device's copy shares with `head` (0: none). */
  sharedSeq: number;
  /** The lowest live-session seq trimmed here since `head` (regenerate, Stop), or null. */
  trimFrom: number | null;
  /** Writes here that `head` lacks: +1 per write, 0 after an apply, less `dirtyAt` when a commit lands. */
  dirty: number;
  /** At most one: no other commit is prepared while it waits (A8). */
  pending: PendingCommit | null;
  /** The full words of the message this device is answering, given back if the turn is lost (S5, S13). */
  words: string | null;
  /** The other device runs a newer or a different build: nothing applies or publishes until a reload (A2). */
  reload: boolean;
  /** When this device first saw the applied head's turn (its own clock), or null without a turn. */
  turnSeenAt: number | null;
}

export const SHARED_CAMPAIGN_ERROR =
  'This campaign is shared on two devices through its own GitHub repository, so cloud saves leave it alone.';

// ---------------------------------------------------------------------------
// The record's shape (checked on every read; the head file's limits are format.ts's, for files from GitHub)
// ---------------------------------------------------------------------------

const count = z.number().int().min(0);

const turnSchema = z.looseObject({
  device: z.string(),
  kind: z.enum(['message', 'xcard', 'other']),
  hero: z.string().nullable(),
  words: z.string(),
  at: z.number(),
});

const headFileSchema = z.looseObject({
  format: z.literal(1),
  app: z.looseObject({ run: z.number().nullable(), sha: z.string() }),
  campaignId: z.string(),
  name: z.string(),
  heroes: z.array(z.looseObject({ id: z.string(), name: z.string() })),
  seq: count,
  stateSeq: count,
  by: z.string(),
  turn: turnSchema.nullable(),
  next: z.string().nullable(),
  seats: z.record(z.string(), z.string()),
  live: z.looseObject({ sessionId: z.string(), turns: z.array(count) }).nullable(),
  sessions: z.array(z.string()),
  books: z.array(z.looseObject({ id: z.string(), fingerprint: z.string(), title: z.string(), from: z.string() })),
});

const intentSchema = z.discriminatedUnion('kind', [
  z.looseObject({ kind: z.literal('take'), turn: turnSchema }),
  z.looseObject({ kind: z.literal('release'), next: z.string().nullable() }),
  z.looseObject({ kind: z.literal('edit') }),
  z.looseObject({ kind: z.literal('seat'), hero: z.string().nullable(), replace: z.boolean(), built: z.boolean() }),
  z.looseObject({ kind: z.literal('takeover') }),
]);

const recordSchema = z.looseObject({
  owner: z.string(),
  repo: z.string(),
  branch: z.string(),
  seat: z.string().nullable(),
  head: z.string(),
  tree: z.string(),
  file: headFileSchema,
  sharedSeq: count,
  trimFrom: count.nullable(),
  dirty: count,
  pending: z
    .looseObject({
      commit: z.string(),
      tree: z.string(),
      parent: z.string(),
      intent: intentSchema,
      file: headFileSchema,
      sharedSeq: count,
      dirtyAt: count,
    })
    .nullable(),
  words: z.string().nullable(),
  reload: z.boolean(),
  turnSeenAt: z.number().nullable(),
});

const DEVICE_ID = /^[A-Za-z0-9_-]{1,100}$/;

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const keyOf = (campaignId: string) => `${SHARE_KEY_PREFIX}${campaignId}`;

/** The stored text of a record, or null. */
function rawRecord(campaignId: string): string | null {
  try {
    return storage()?.getItem(keyOf(campaignId)) ?? null;
  } catch {
    return null;
  }
}

/** Parsed records by campaign, kept with the text they were parsed from. */
const parsedRecords = new Map<string, { raw: string; record: ShareRecord }>();

function parseRecord(campaignId: string, raw: string): ShareRecord {
  const cached = parsedRecords.get(campaignId);
  if (cached?.raw === raw) return cached.record;
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    value = null;
  }
  if (!recordSchema.safeParse(value).success) {
    throw new UnreadableShare("This device's record of the shared campaign is damaged.");
  }
  const record = value as ShareRecord;
  parsedRecords.set(campaignId, { raw, record });
  return record;
}

/** In-memory id for a tab whose storage can't keep one. */
let tabDeviceId: string | null = null;

function storedDeviceId(local: Storage | null): string | null {
  try {
    return local?.getItem(DEVICE_ID_KEY) ?? null;
  } catch {
    return null;
  }
}

/** This device's id: made once (newId()) under DEVICE_ID_KEY. Seats and turns name devices by it. */
export function deviceId(): string {
  const local = storage();
  const stored = storedDeviceId(local);
  if (stored !== null && DEVICE_ID.test(stored)) return stored;
  tabDeviceId ??= newId();
  try {
    local?.setItem(DEVICE_ID_KEY, tabDeviceId);
  } catch {
    // Storage full or blocked: this tab keeps the id in memory.
  }
  return tabDeviceId;
}

/** The record, or null when the campaign isn't shared here. Throws UnreadableShare when the record is damaged. */
export function readShare(campaignId: string): ShareRecord | null {
  const raw = rawRecord(campaignId);
  if (raw === null) {
    parsedRecords.delete(campaignId);
    return null;
  }
  return structuredClone(parseRecord(campaignId, raw));
}

/** Write the record; throws UnreadableShare rather than replace a damaged one. */
export function writeShare(campaignId: string, record: ShareRecord): void {
  const existing = rawRecord(campaignId);
  if (existing !== null) parseRecord(campaignId, existing);
  if (!recordSchema.safeParse(record).success) throw new Error('A shared campaign record failed its check, so it was not saved.');
  const local = storage();
  if (!local) throw new Error("This browser doesn't let Solo DM keep data on this device, so a shared campaign can't be kept.");
  const raw = JSON.stringify(record);
  local.setItem(keyOf(campaignId), raw);
  parsedRecords.set(campaignId, { raw, record: JSON.parse(raw) as ShareRecord });
}

/** Merge `patch` into the stored record (read fresh first); null when the campaign isn't shared here. */
export function updateShare(campaignId: string, patch: Partial<ShareRecord>): ShareRecord | null {
  const record = readShare(campaignId);
  if (!record) return null;
  const next = { ...record, ...patch };
  writeShare(campaignId, next);
  return next;
}

export function forgetShare(campaignId: string): void {
  try {
    storage()?.removeItem(keyOf(campaignId));
  } catch {
    // Blocked storage: nothing was kept there either.
  }
  parsedRecords.delete(campaignId);
  blocks.delete(campaignId);
}

/** The record's key exists, readable or not: the one marker of a shared campaign. */
export function isSharedCampaign(campaignId: string): boolean {
  return rawRecord(campaignId) !== null;
}

export function sharedCampaignIds(): string[] {
  const local = storage();
  const ids: string[] = [];
  try {
    for (let i = 0; local && i < local.length; i += 1) {
      const key = local.key(i);
      if (key?.startsWith(SHARE_KEY_PREFIX)) ids.push(key.slice(SHARE_KEY_PREFIX.length));
    }
  } catch {
    return [];
  }
  return ids.sort();
}

/** This device holds unpublished changes (the Words above). */
export function hasUnpublished(record: ShareRecord, me: string): boolean {
  return record.dirty > 0 || record.trimFrom !== null || record.file.turn?.device === me;
}

// ---------------------------------------------------------------------------
// This tab only
// ---------------------------------------------------------------------------

const blocks = new Map<string, string>();
const listeners = new Set<(campaignId: string) => void>();

/** Why writes to a shared campaign are off in this tab right now (C6's words), or null. Set by shareStore (A10). */
export function setSharedWriteBlock(campaignId: string, text: string | null): void {
  if (text === null) blocks.delete(campaignId);
  else blocks.set(campaignId, text);
}

export function sharedWriteBlock(campaignId: string): string | null {
  return blocks.get(campaignId) ?? null;
}

/** The record, or null when the campaign isn't shared here or its record is damaged. */
function readableShare(campaignId: string): ShareRecord | null {
  try {
    return readShare(campaignId);
  } catch (error) {
    if (error instanceof UnreadableShare) return null;
    throw error;
  }
}

/** A write to a shared campaign landed in IndexedDB: `dirty` + 1, and the listeners hear of it (shareStore). */
export function markSharedWrite(campaignId: string): void {
  const record = readableShare(campaignId);
  if (!record) return;
  writeShare(campaignId, { ...record, dirty: record.dirty + 1 });
  for (const listener of [...listeners]) listener(campaignId);
}

/** The transcript of `sessionId` was trimmed after `seq`: lowers `trimFrom` when the trim reaches shared rows. */
export function noteSharedTrim(campaignId: string, sessionId: string, seq: number): void {
  const record = readableShare(campaignId);
  if (!record || record.file.live?.sessionId !== sessionId || !(seq < record.sharedSeq)) return;
  const trimFrom = record.trimFrom === null ? seq + 1 : Math.min(record.trimFrom, seq + 1);
  if (trimFrom !== record.trimFrom) writeShare(campaignId, { ...record, trimFrom });
}

export function onSharedWrite(listener: (campaignId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
