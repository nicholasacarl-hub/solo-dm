import { beforeEach, describe, expect, it } from 'vitest';
import type { JournalEntry, LogEntry, Session, TranscriptMessage } from '@/types';
import { db } from '../db';
import { resetDatabase, seedCampaign } from '../testData';
import { UnreadableShare } from './bookRuns';
import type { SessionFile, TurnsFile } from './format';
import { applyRemote, CLASH_ERROR, readLiveScope, type RemoteUpdate } from './liveState';

const row = (sessionId: string, seq: number, text: string): TranscriptMessage => ({
  id: `${sessionId}-m${seq}-${text}`,
  sessionId,
  seq,
  param: { role: seq % 2 ? 'user' : 'assistant', content: text },
  createdAt: 1_700_000_000_000 + seq,
});

const transcriptOf = async (sessionId: string) => (await db.transcript.where('sessionId').equals(sessionId).sortBy('seq')).map((m) => m.param.content);

/** The seeded campaign's own copy as an update that changes nothing (its live session kept up to `keepUpTo`). */
async function sameCopy(keepUpTo = 3): Promise<RemoteUpdate> {
  const { scope } = await readLiveScope('a-camp', 'a-sess-2');
  return { scope, transcripts: [{ sessionId: 'a-sess-2', keepUpTo, files: [] }], sessions: [], knownSessions: ['a-sess-1', 'a-sess-2'] };
}

beforeEach(async () => {
  await resetDatabase();
  await seedCampaign('a', { secondHero: {} });
});

describe('readLiveScope', () => {
  it("reads the live scope, the live session's transcript and every ended session with its log", async () => {
    const { scope, transcript, ended } = await readLiveScope('a-camp', 'a-sess-2');
    expect(scope.campaign.id).toBe('a-camp');
    expect(scope.heroes.map((h) => h.id)).toEqual(['a-char', 'a-char-2']);
    expect(scope.session?.id).toBe('a-sess-2');
    expect(scope.log.every((e) => e.sessionId === null || e.sessionId === 'a-sess-2')).toBe(true);
    expect(transcript.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(ended.map((s) => s.session.id)).toEqual(['a-sess-1']);
    expect(ended[0].log.length).toBeGreaterThan(0);
    expect(ended[0].log.every((e) => e.sessionId === 'a-sess-1')).toBe(true);
    expect((await readLiveScope('a-camp', null)).transcript).toEqual([]);
  });
});

describe('applyRemote', () => {
  it("replaces each table's scope: rows the scope lacks go, the scope's land as received", async () => {
    const update = await sameCopy();
    const { scope } = update;
    const [kept, ...dropped] = scope.journal;
    update.scope = {
      ...scope,
      campaign: { ...scope.campaign, tension: 9 },
      heroes: scope.heroes.map((h) => ({ ...h, hp: { ...h.hp, current: 1 } })),
      combat: null,
      journal: [{ ...kept, summary: 'Rewritten on the other device.' }],
      quests: [],
      clocks: [...scope.clocks, { ...scope.clocks[0], id: 'a-clock-new', name: 'The tide' }],
      homebrew: [],
      log: scope.log.slice(0, 1),
    };
    await applyRemote('a-camp', update);
    const after = await readLiveScope('a-camp', 'a-sess-2');
    expect(after.scope.campaign.tension).toBe(9);
    expect(after.scope.heroes.map((h) => h.hp.current)).toEqual([1, 1]);
    expect(after.scope.combat).toBeNull();
    expect(after.scope.journal.map((j) => j.summary)).toEqual(['Rewritten on the other device.']);
    expect(dropped.length).toBeGreaterThan(0);
    expect(after.scope.quests).toEqual([]);
    expect(after.scope.clocks.map((c) => c.id)).toContain('a-clock-new');
    expect(after.scope.homebrew).toEqual([]);
    expect(after.scope.log.map((e) => e.id)).toEqual([scope.log[0].id]);
    // The ended session's log is outside the live scope and stays.
    expect(after.ended[0].log.length).toBeGreaterThan(0);
    // Nothing else was touched: the transcript up to keepUpTo stays.
    expect(after.transcript.map((m) => m.seq)).toEqual([1, 2, 3]);
  });

  it('drops a sheet no seat holds any more', async () => {
    const update = await sameCopy();
    update.scope = {
      ...update.scope,
      campaign: { ...update.scope.campaign, party: [{ characterId: 'a-char' }] },
      heroes: update.scope.heroes.slice(0, 1),
    };
    await applyRemote('a-camp', update);
    expect(await db.characters.get('a-char-2')).toBeUndefined();
    expect(await db.characters.get('a-char')).toBeDefined();
  });

  it('ended sessions keep their local systemPrompt and pending tool results; new ones land as received', async () => {
    await db.sessions.update('a-sess-1', { systemPrompt: 'The prompt this device froze.', pendingToolResults: null });
    const local = (await db.sessions.get('a-sess-1')) as Session;
    const update = await sameCopy();
    const ended: SessionFile = { session: { ...local, systemPrompt: '', recap: 'Recap from the other device' }, log: [], turns: [] };
    delete ended.session.pendingToolResults;
    const fresh: Session = { ...local, id: 'a-sess-0', number: 3, systemPrompt: '', recap: 'Elsewhere' };
    update.sessions = [ended, { session: fresh, log: [], turns: [] }];
    update.knownSessions = ['a-sess-1', 'a-sess-0', 'a-sess-2'];
    await applyRemote('a-camp', update);
    const stored = await db.sessions.get('a-sess-1');
    expect(stored?.systemPrompt).toBe('The prompt this device froze.');
    expect(stored?.recap).toBe('Recap from the other device');
    expect(stored && 'pendingToolResults' in stored).toBe(true);
    expect(JSON.stringify(Object.keys(stored ?? {}))).toBe(JSON.stringify(Object.keys(local)));
    expect(await db.sessions.get('a-sess-0')).toEqual(fresh);
  });

  it("replaces an ended session's log with its file's", async () => {
    const update = await sameCopy();
    const local = (await db.sessions.get('a-sess-1')) as Session;
    const log: LogEntry = { id: 'a-log-other', campaignId: 'a-camp', sessionId: 'a-sess-1', seq: 1, createdAt: 1, kind: 'system', text: 'From the file.', level: 'info' };
    update.sessions = [{ session: { ...local, systemPrompt: '' }, log: [log], turns: [] }];
    await applyRemote('a-camp', update);
    const { ended } = await readLiveScope('a-camp', null);
    expect(ended[0].log).toEqual([log]);
  });

  it('unknown sessions go with their transcript and log rows', async () => {
    const update = await sameCopy();
    update.knownSessions = ['a-sess-2'];
    await applyRemote('a-camp', update);
    expect(await db.sessions.get('a-sess-1')).toBeUndefined();
    expect(await db.transcript.where('sessionId').equals('a-sess-1').count()).toBe(0);
    expect(await db.log.where('campaignId').equals('a-camp').filter((e) => e.sessionId === 'a-sess-1').count()).toBe(0);
    expect(await db.sessions.get('a-sess-2')).toBeDefined();
  });

  it('trims a transcript to keepUpTo without files: rows this device made that the head lacks', async () => {
    const update = await sameCopy(1);
    await applyRemote('a-camp', update);
    expect(await transcriptOf('a-sess-2')).toEqual(['Player turn t3']);
  });

  it('applies files in order after trimming to the first one, the ended session first', async () => {
    const first: TurnsFile = { sessionId: 'a-sess-2', fromSeq: 3, rows: [row('a-sess-2', 3, 'three'), row('a-sess-2', 4, 'four')] };
    // A later move regenerated from seq 4.
    const second: TurnsFile = { sessionId: 'a-sess-2', fromSeq: 4, rows: [row('a-sess-2', 4, 'four again'), row('a-sess-2', 5, 'five')] };
    const ended: TurnsFile = { sessionId: 'a-sess-1', fromSeq: 2, rows: [row('a-sess-1', 2, 'ended two')] };
    const update = await sameCopy(3);
    update.transcripts = [
      { sessionId: 'a-sess-1', keepUpTo: 2, files: [ended] },
      { sessionId: 'a-sess-2', keepUpTo: 3, files: [first, second] },
    ];
    await applyRemote('a-camp', update);
    expect(await transcriptOf('a-sess-1')).toEqual(['Player turn t1', 'ended two']);
    expect(await transcriptOf('a-sess-2')).toEqual(['Player turn t3', [{ type: 'text', text: 'DM reply t4' }], 'three', 'four again', 'five']);
  });

  it('earlier files read again restore shared rows this device trimmed', async () => {
    // This device trimmed after seq 1 (regenerate) and wrote its own seq 2; the head still has the shared 2 and 3.
    await db.transcript.bulkDelete(['a-t4', 'a-t5']);
    await db.transcript.put(row('a-sess-2', 2, 'mine'));
    const earlier: TurnsFile = { sessionId: 'a-sess-2', fromSeq: 1, rows: [row('a-sess-2', 1, 'one'), row('a-sess-2', 2, 'two'), row('a-sess-2', 3, 'three')] };
    const update = await sameCopy(1);
    update.transcripts = [{ sessionId: 'a-sess-2', keepUpTo: 1, files: [earlier] }];
    await applyRemote('a-camp', update);
    expect(await transcriptOf('a-sess-2')).toEqual(['one', 'two', 'three']);
  });

  it('keeps the exact bytes of a row: a param with unusual key order stays as received', async () => {
    const odd = { ...row('a-sess-2', 4, 'odd'), param: JSON.parse('{"content":"odd order","role":"user"}') as TranscriptMessage['param'] };
    const update = await sameCopy(3);
    update.transcripts = [{ sessionId: 'a-sess-2', keepUpTo: 3, files: [{ sessionId: 'a-sess-2', fromSeq: 4, rows: [odd] }] }];
    await applyRemote('a-camp', update);
    expect(JSON.stringify(await db.transcript.get(odd.id))).toBe(JSON.stringify(odd));
  });

  it('a row whose key another campaign holds throws UnreadableShare and writes nothing', async () => {
    await seedCampaign('b');
    const update = await sameCopy(1);
    const theirs = (await db.journal.where('campaignId').equals('b-camp').first()) as JournalEntry;
    update.scope = { ...update.scope, campaign: { ...update.scope.campaign, tension: 1 }, journal: [{ ...theirs, campaignId: 'a-camp' }] };
    const before = await readLiveScope('a-camp', 'a-sess-2');
    await expect(applyRemote('a-camp', update)).rejects.toThrow(new UnreadableShare(CLASH_ERROR));
    expect(await readLiveScope('a-camp', 'a-sess-2')).toEqual(before);
    expect(await db.journal.get(theirs.id)).toEqual(theirs);
  });

  it('a transcript row whose key another session holds throws and writes nothing', async () => {
    const update = await sameCopy(3);
    const clash = { ...row('a-sess-2', 4, 'x'), id: 'a-t1' };
    update.transcripts = [{ sessionId: 'a-sess-2', keepUpTo: 3, files: [{ sessionId: 'a-sess-2', fromSeq: 4, rows: [clash] }] }];
    await expect(applyRemote('a-camp', update)).rejects.toBeInstanceOf(UnreadableShare);
    expect((await db.transcript.get('a-t1'))?.sessionId).toBe('a-sess-1');
    expect(await transcriptOf('a-sess-2')).toHaveLength(3);
  });
});
