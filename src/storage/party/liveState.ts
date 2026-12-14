/**
 * A shared campaign's live copy in IndexedDB (docs/DESIGN.md, Two devices): reading the live scope to publish it, and
 * storing another device's update in one transaction. Rows are stored as received (parsed from the file, book text
 * put back), never a parser's output, so both devices hold the same bytes.
 */
import { heroIds } from '@/engine/party';
import type { Campaign, Character, LogEntry, Session, TranscriptMessage } from '@/types';
import { byCreatedAt } from '../campaignData';
import { campaignTables, db, ownerRange } from '../db';
import { UnreadableShare } from './bookRuns';
import type { LiveScope, SessionFile, TurnsFile } from './format';

/** Applying an update would overwrite a row of another campaign (or another session's transcript row) here. */
export const CLASH_ERROR = 'A row of the shared copy clashes with another campaign on this device.';

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const bySeq = (a: { seq: number; id: string }, b: { seq: number; id: string }) => a.seq - b.seq || compareStrings(a.id, b.id);

/** The session row the campaign plays now: its activeSessionId, while that session is active. */
function activeSessionOf(campaign: Campaign, sessions: readonly Session[]): Session | null {
  return sessions.find((s) => s.id === campaign.activeSessionId && s.status === 'active') ?? null;
}

/**
 * This device's live scope, the transcript of `sessionId` (the applied head's live session, else the active one; []
 * for null), and every ended session with its log, in one 'r' transaction.
 */
export function readLiveScope(
  campaignId: string,
  sessionId: string | null,
): Promise<{
  scope: LiveScope;
  transcript: TranscriptMessage[];
  ended: { session: Session; log: LogEntry[] }[];
}> {
  return db.transaction('r', campaignTables(), async () => {
    const campaign = await db.campaigns.get(campaignId);
    if (!campaign) throw new Error('This campaign could not be found. It may have been deleted.');
    const ids = heroIds(campaign);
    const [sheets, sessions, log, combat, journal, quests, clocks, homebrew, transcript] = await Promise.all([
      db.characters.bulkGet(ids),
      db.sessions.where('[campaignId+number]').between(...ownerRange(campaignId)).toArray(),
      db.log.where('[campaignId+seq]').between(...ownerRange(campaignId)).toArray(),
      db.combat.get(campaignId),
      db.journal.where('campaignId').equals(campaignId).toArray(),
      db.quests.where('campaignId').equals(campaignId).toArray(),
      db.clocks.where('campaignId').equals(campaignId).toArray(),
      db.homebrew.where('campaignId').equals(campaignId).toArray(),
      sessionId === null ? [] : db.transcript.where('[sessionId+seq]').between(...ownerRange(sessionId)).toArray(),
    ]);
    const heroes = sheets.filter((c): c is Character => c !== undefined);
    const session = activeSessionOf(campaign, sessions);
    log.sort(bySeq);
    const ended = sessions
      .filter((s) => s.status === 'ended')
      .map((s) => ({ session: s, log: log.filter((e) => e.sessionId === s.id) }));
    const scope: LiveScope = {
      campaign,
      heroes,
      session,
      log: log.filter((e) => e.sessionId === null || e.sessionId === session?.id),
      combat: combat?.state ?? null,
      journal: journal.sort(byCreatedAt),
      quests: quests.sort(byCreatedAt),
      clocks: clocks.sort(byCreatedAt),
      homebrew: homebrew.sort(byCreatedAt),
    };
    return { scope, transcript, ended };
  });
}

/** The campaign row and its heroes' sheets in seat order (a commit's names, the checks on its sheets). */
export function readParty(campaignId: string): Promise<{ campaign: Campaign; heroes: Character[] }> {
  return db.transaction('r', db.campaigns, db.characters, async () => {
    const campaign = await db.campaigns.get(campaignId);
    if (!campaign) throw new Error('This campaign could not be found. It may have been deleted.');
    const sheets = await db.characters.bulkGet(heroIds(campaign));
    return { campaign, heroes: sheets.filter((c): c is Character => c !== undefined) };
  });
}

/** A session's transcript rows, in seq order. */
export function readTranscript(sessionId: string): Promise<TranscriptMessage[]> {
  return db.transcript.where('[sessionId+seq]').between(...ownerRange(sessionId)).toArray();
}

/** The last transcript seq stored for a session (0: none). */
export async function transcriptEnd(sessionId: string): Promise<number> {
  const last = await db.transcript.where('[sessionId+seq]').between(...ownerRange(sessionId)).last();
  return last?.seq ?? 0;
}

/** The transcript rows of one session to bring in line with the head: the live one, or the one the update ended. */
export interface TranscriptUpdate {
  sessionId: string;
  /**
   * The rows this device keeps as they are: min(record.sharedSeq, record.trimFrom − 1) when it was the applied live
   * session, else 0.
   */
  keepUpTo: number;
  /** Turns files to apply, in order: the ones not yet applied here, after any earlier ones read again (A8). */
  files: TurnsFile[];
}

export interface RemoteUpdate {
  scope: LiveScope;
  /** The session the update ended (when this device had it live) first, then the live one. */
  transcripts: TranscriptUpdate[];
  /** New ended-session files. */
  sessions: SessionFile[];
  /** Every session id the shared copy holds (the live one and every ended one). */
  knownSessions: string[];
}

/** A row of `rows` would land on a key another campaign (or, for `owner`, another owner) holds here. */
function clashes<T>(stored: readonly (T | undefined)[], rows: readonly T[], owner: (row: T) => string | null | undefined): boolean {
  return stored.some((s, i) => s !== undefined && owner(s) !== owner(rows[i]));
}

/** The ids in `stored` that `rows` doesn't hold. */
function gone(stored: readonly string[], rows: readonly { id: string }[]): string[] {
  const keep = new Set(rows.map((r) => r.id));
  return stored.filter((id) => !keep.has(id));
}

/** An ended session's row from its file: a row this device has keeps its own system prompt and pending results. */
function endedRow(file: Session, local: Session | undefined): Session {
  if (!local) return file;
  // Spread over the local row: keys keep the order this device stored them in, and the file's values win.
  return { ...local, ...file, systemPrompt: local.systemPrompt };
}

/** Store a decoded, validated update in one read-write transaction over campaignTables(). */
export function applyRemote(campaignId: string, update: RemoteUpdate): Promise<void> {
  const { scope } = update;
  return db.transaction('rw', campaignTables(), async () => {
    const fileSessions = update.sessions.map((f) => f.session);
    const sessionRows = [...(scope.session ? [scope.session] : []), ...fileSessions];
    const logRows = [...scope.log, ...update.sessions.flatMap((f) => f.log)];
    const transcriptRows = update.transcripts.flatMap((t) => t.files.flatMap((f) => f.rows));
    const ids = (rows: readonly { id: string }[]) => rows.map((r) => r.id);
    const byCampaign = (row: { campaignId?: string | null }) => row.campaignId ?? null;
    const [heroRows, sessionsHere, logHere, journalHere, questsHere, clocksHere, homebrewHere, transcriptHere] = await Promise.all([
      db.characters.bulkGet(ids(scope.heroes)),
      db.sessions.bulkGet(ids(sessionRows)),
      db.log.bulkGet(ids(logRows)),
      db.journal.bulkGet(ids(scope.journal)),
      db.quests.bulkGet(ids(scope.quests)),
      db.clocks.bulkGet(ids(scope.clocks)),
      db.homebrew.bulkGet(ids(scope.homebrew)),
      db.transcript.bulkGet(ids(transcriptRows)),
    ]);
    const clash =
      scope.campaign.id !== campaignId ||
      clashes(heroRows, scope.heroes, byCampaign) ||
      clashes(sessionsHere, sessionRows, byCampaign) ||
      clashes(logHere, logRows, byCampaign) ||
      clashes(journalHere, scope.journal, byCampaign) ||
      clashes(questsHere, scope.quests, byCampaign) ||
      clashes(clocksHere, scope.clocks, byCampaign) ||
      clashes(homebrewHere, scope.homebrew, byCampaign) ||
      clashes(transcriptHere, transcriptRows, (row) => row.sessionId);
    if (clash) throw new UnreadableShare(CLASH_ERROR);

    // 1. The campaign row and every hero's sheet, as received (a sheet no seat holds any more goes).
    await db.characters.bulkDelete(gone(await db.characters.where('campaignId').equals(campaignId).primaryKeys(), scope.heroes));
    await db.campaigns.put(scope.campaign);
    await db.characters.bulkPut(scope.heroes);

    // 2. Sessions: the ones the shared copy doesn't hold go with their rows; the live one and the new ended ones land.
    const known = new Set(update.knownSessions);
    const localSessions = await db.sessions.where('campaignId').equals(campaignId).toArray();
    const unknown = new Set(localSessions.filter((s) => !known.has(s.id)).map((s) => s.id));
    const campaignLog = await db.log.where('campaignId').equals(campaignId).toArray();
    if (unknown.size > 0) {
      await db.transcript.where('sessionId').anyOf([...unknown]).delete();
      await db.log.bulkDelete(campaignLog.filter((e) => e.sessionId !== null && unknown.has(e.sessionId)).map((e) => e.id));
      await db.sessions.bulkDelete([...unknown]);
    }
    if (scope.session) await db.sessions.put(scope.session);
    const localById = new Map(localSessions.map((s) => [s.id, s]));
    await db.sessions.bulkPut(fileSessions.map((s) => endedRow(s, localById.get(s.id))));

    // 3. The log: the live scope's rows (no session, or the live one's), then each ended session's.
    const liveId = scope.session?.id ?? null;
    await db.log.bulkDelete(campaignLog.filter((e) => e.sessionId === null || e.sessionId === liveId).map((e) => e.id));
    await db.log.bulkPut(scope.log);
    for (const file of update.sessions) {
      await db.log.bulkDelete(campaignLog.filter((e) => e.sessionId === file.session.id).map((e) => e.id));
      await db.log.bulkPut(file.log);
    }

    // 4. Transcripts: trim to what this device keeps (or the first file's start), then each file in order.
    for (const t of update.transcripts) {
      const keep = t.files.length > 0 ? Math.min(t.keepUpTo, t.files[0].fromSeq - 1) : t.keepUpTo;
      await deleteAfter(t.sessionId, keep);
      for (const file of t.files) {
        await deleteAfter(t.sessionId, file.fromSeq - 1);
        await db.transcript.bulkPut(file.rows);
      }
    }

    // 5. The fight, and the journal, quests, clocks and campaign homebrew as the scope has them.
    if (scope.combat) await db.combat.put({ campaignId, state: scope.combat });
    else await db.combat.delete(campaignId);
    await db.journal.bulkDelete(gone(await db.journal.where('campaignId').equals(campaignId).primaryKeys(), scope.journal));
    await db.journal.bulkPut(scope.journal);
    await db.quests.bulkDelete(gone(await db.quests.where('campaignId').equals(campaignId).primaryKeys(), scope.quests));
    await db.quests.bulkPut(scope.quests);
    await db.clocks.bulkDelete(gone(await db.clocks.where('campaignId').equals(campaignId).primaryKeys(), scope.clocks));
    await db.clocks.bulkPut(scope.clocks);
    await db.homebrew.bulkDelete(gone(await db.homebrew.where('campaignId').equals(campaignId).primaryKeys(), scope.homebrew));
    await db.homebrew.bulkPut(scope.homebrew);
  });
}

/** Delete the session's transcript rows with seq above `seq`. */
async function deleteAfter(sessionId: string, seq: number): Promise<void> {
  const [, upper] = ownerRange(sessionId);
  await db.transcript.where('[sessionId+seq]').between([sessionId, seq], upper, false, true).delete();
}
