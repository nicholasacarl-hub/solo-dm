import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompendiumEntry, LibrarySource, TranscriptMessage } from '@/types';
import { sampleCombat } from '@/test/fixtures';
import {
  addPendingDmNotice,
  deleteHomebrewRecord,
  deleteLibrarySource,
  deleteTranscriptAfter,
  getCampaign,
  getLibraryEntries,
  getTranscript,
  listHomebrew,
  listLibrarySources,
  loadCampaignRecords,
  putCampaignKeepingNotices,
  putCombat,
  putHomebrew,
  saveLibrarySource,
  setLibrarySourceEnabled,
  writeTranscriptKeepingNotices,
} from '@/storage';
import { db } from './db';
import { resetDatabase, seedCampaign, sharedHomebrew } from './testData';

beforeEach(resetDatabase);
afterEach(() => {
  vi.restoreAllMocks();
});

describe('loadCampaignRecords', () => {
  it('returns null for an unknown campaign', async () => {
    expect(await loadCampaignRecords('missing')).toBeNull();
  });

  it('loads everything in order, with only the active session transcript', async () => {
    const graph = await seedCampaign('a');
    await seedCampaign('b');
    await putHomebrew(sharedHomebrew());
    // Store rows out of order to prove the indexes order them.
    await db.log.bulkPut([...graph.log].reverse());

    const records = await loadCampaignRecords('a-camp');

    expect(records?.campaign.id).toBe('a-camp');
    expect(records?.character?.id).toBe('a-char');
    expect(records?.sessions.map((s) => s.number)).toEqual([1, 2]);
    expect(records?.transcript.map((m) => m.id)).toEqual(['a-t3', 'a-t4', 'a-t5']);
    expect(records?.log.map((e) => e.seq)).toEqual(graph.log.map((e) => e.seq));
    expect(records?.log.every((e) => e.campaignId === 'a-camp')).toBe(true);
    expect(records?.combat).toEqual(graph.combat);
    expect(records?.journal.map((j) => j.id)).toEqual(['a-j-1', 'a-j-2', 'a-j-3', 'a-j-4']);
    expect(records?.quests).toHaveLength(2);
    expect(records?.clocks).toHaveLength(2);
    expect(records?.homebrew.map((h) => h.name)).toEqual(['Fireblade', 'Lantern Oil']);
  });

  it('has no transcript without an active session', async () => {
    await seedCampaign('a', { campaign: { activeSessionId: null } });
    expect((await loadCampaignRecords('a-camp'))?.transcript).toEqual([]);
  });

  it('loads the other hero of a two-hero campaign after the lead; one hero gets no otherHeroes key', async () => {
    const graph = await seedCampaign('a', { secondHero: {} });
    await seedCampaign('b');

    const two = await loadCampaignRecords('a-camp');
    const one = await loadCampaignRecords('b-camp');

    expect(two?.character?.id).toBe('a-char');
    expect(two?.otherHeroes).toEqual(graph.otherHeroes);
    expect(Object.keys(two ?? {}).slice(0, 3)).toEqual(['campaign', 'character', 'otherHeroes']);
    expect(one).not.toHaveProperty('otherHeroes');
  });
});

describe('transcript records', () => {
  it('getTranscript orders by seq and deleteTranscriptAfter only trims later messages of that session', async () => {
    await seedCampaign('a');
    expect((await getTranscript('a-sess-2')).map((m) => m.seq)).toEqual([1, 2, 3]);

    await deleteTranscriptAfter('a-sess-2', 1);

    expect((await getTranscript('a-sess-2')).map((m) => m.id)).toEqual(['a-t3']);
    expect((await getTranscript('a-sess-1')).map((m) => m.id)).toEqual(['a-t1', 'a-t2']);
  });
});

describe('putCombat', () => {
  it('stores the tracker and removes it with null', async () => {
    await putCombat('x', sampleCombat());
    expect((await db.combat.get('x'))?.state.round).toBe(2);
    await putCombat('x', null);
    expect(await db.combat.get('x')).toBeUndefined();
  });
});

describe('homebrew', () => {
  it('lists all, shared only, or a campaign plus shared', async () => {
    await seedCampaign('a');
    await seedCampaign('b');
    await putHomebrew(sharedHomebrew('Lantern Oil'));
    await putHomebrew(sharedHomebrew('Amber Ward'));

    expect((await listHomebrew()).map((h) => h.name)).toEqual(['Amber Ward', 'Fireblade', 'Fireblade', 'Lantern Oil']);
    expect((await listHomebrew(null)).map((h) => h.name)).toEqual(['Amber Ward', 'Lantern Oil']);
    expect((await listHomebrew('a-camp')).map((h) => h.id)).toEqual([
      'hb:shared-Amber Ward',
      'hb:a-fireblade',
      'hb:shared-Lantern Oil',
    ]);
  });

  it('bumps the owning campaign so cloud sync notices edits made in the Library', async () => {
    const graph = await seedCampaign('a', { campaign: { updatedAt: 1000 } });
    await putHomebrew({ ...graph.homebrew[0], text: 'Now on fire.' });
    const afterPut = (await getCampaign('a-camp'))?.updatedAt ?? 0;
    expect(afterPut).toBeGreaterThan(1000);

    await deleteHomebrewRecord(graph.homebrew[0].id);
    expect((await getCampaign('a-camp'))?.updatedAt).toBeGreaterThan(afterPut);
    expect(await listHomebrew('a-camp')).toEqual([]);
  });
});

describe('library', () => {
  const source = (id: string, overrides: Partial<LibrarySource> = {}): LibrarySource => ({
    id,
    title: `Source ${id}`,
    kind: 'import',
    format: 'markdown',
    enabled: true,
    entryCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
  const entry = (sourceId: string, n: number): CompendiumEntry => ({
    id: `lib:${sourceId}:${n}`,
    sourceId,
    sourceName: `Source ${sourceId}`,
    kind: 'rule',
    name: `Rule ${n}`,
    text: `Text ${n}`,
  });

  it('saves a source, replaces its entries, toggles and deletes it', async () => {
    await saveLibrarySource(source('notes'), [entry('notes', 1), entry('notes', 2), entry('notes', 3)]);
    await saveLibrarySource(source('notes', { title: 'My notes' }), [entry('notes', 4)]);

    const [saved] = await listLibrarySources();
    expect(saved).toMatchObject({ id: 'notes', title: 'My notes', entryCount: 1 });
    expect((await getLibraryEntries(['notes'])).map((e) => e.id)).toEqual(['lib:notes:4']);

    await setLibrarySourceEnabled('notes', false);
    expect((await listLibrarySources())[0].enabled).toBe(false);
    await expect(setLibrarySourceEnabled('missing', true)).rejects.toThrow(/no longer exists/);

    await deleteLibrarySource('notes');
    expect(await listLibrarySources()).toEqual([]);
    expect(await db.libraryEntries.count()).toBe(0);
  });

  it('defaults to entries of enabled imported sources, and sorts built-in sources first', async () => {
    await saveLibrarySource(source('b-on'), [entry('b-on', 1)]);
    await saveLibrarySource(source('a-off', { enabled: false }), [entry('a-off', 1)]);
    await saveLibrarySource(source('srd', { kind: 'builtin', title: 'SRD 5.2.1' }), [entry('srd', 1)]);

    expect((await getLibraryEntries()).map((e) => e.id)).toEqual(['lib:b-on:1']);
    expect((await getLibraryEntries(['a-off', 'srd'])).map((e) => e.sourceId).sort()).toEqual(['a-off', 'srd']);
    expect(await getLibraryEntries([])).toEqual([]);
    expect((await listLibrarySources()).map((s) => s.id)).toEqual(['srd', 'a-off', 'b-on']);
  });
});

describe('DM notices on the campaign record', () => {
  it('addPendingDmNotice adds a notice once, bumps updatedAt, and never creates a campaign', async () => {
    const { campaign } = await seedCampaign('a');
    expect(await addPendingDmNotice('a-camp', 'Veto: Lantern-Touched.', 5)).toEqual(['Veto: Lantern-Touched.']);
    expect(await addPendingDmNotice('a-camp', 'Veto: Lantern-Touched.')).toEqual(['Veto: Lantern-Touched.']);
    const stored = await getCampaign('a-camp');
    expect(stored?.pendingDmNotices).toEqual(['Veto: Lantern-Touched.']);
    expect(stored?.updatedAt).toBe(campaign.updatedAt + 1);
    expect(await addPendingDmNotice('missing', 'Hello?')).toBeNull();
    expect(await getCampaign('missing')).toBeUndefined();
  });

  it('putCampaignKeepingNotices keeps notices queued since the caller last looked, and drops delivered ones', async () => {
    const { campaign } = await seedCampaign('a');
    await addPendingDmNotice('a-camp', 'Seen and delivered.');
    await addPendingDmNotice('a-camp', 'Queued in another tab.');
    // The caller saw only the first notice, delivered it, and queued one of its own.
    const saved = await putCampaignKeepingNotices({ ...campaign, name: 'Renamed', pendingDmNotices: ['Mine.'] }, ['Seen and delivered.']);
    expect(saved).toEqual(['Mine.', 'Queued in another tab.']);
    expect(await getCampaign('a-camp')).toMatchObject({ name: 'Renamed', pendingDmNotices: ['Mine.', 'Queued in another tab.'] });

    // Nothing new: saved exactly as given.
    expect(await putCampaignKeepingNotices({ ...campaign, pendingDmNotices: [] }, saved)).toEqual([]);
    expect((await getCampaign('a-camp'))?.pendingDmNotices).toEqual([]);
  });

  const gained = 'Player gained Heroic Inspiration';
  const spent = 'Player spent Heroic Inspiration';

  it('addPendingDmNotice keeps a change made, undone and made again; only a retry of the newest is dropped', async () => {
    const { campaign } = await seedCampaign('a');
    expect(await addPendingDmNotice('a-camp', gained, 5)).toEqual([gained]);
    expect(await addPendingDmNotice('a-camp', spent, 6)).toEqual([gained, spent]);
    expect(await addPendingDmNotice('a-camp', gained, 7)).toEqual([gained, spent, gained]);
    // The same notice again straight away is a retry: stored once, and the record isn't touched.
    expect(await addPendingDmNotice('a-camp', gained, 8)).toEqual([gained, spent, gained]);
    expect(await getCampaign('a-camp')).toMatchObject({ pendingDmNotices: [gained, spent, gained], updatedAt: campaign.updatedAt + 3 });
    // `once`: a notice stored anywhere isn't added again (one that states a fact the app finds until it is saved).
    expect(await addPendingDmNotice('a-camp', spent, undefined, { once: true })).toEqual([gained, spent, gained]);
    expect(await addPendingDmNotice('a-camp', 'Top-up.', undefined, { once: true })).toEqual([gained, spent, gained, 'Top-up.']);
  });

  const ids = async (sessionId: string) => (await getTranscript(sessionId)).map((m) => m.id);

  it('writeTranscriptKeepingNotices trims, adds and saves the record in one write: all of it, or none', async () => {
    const { campaign } = await seedCampaign('a');
    const folded: TranscriptMessage = { id: 'a-fold', sessionId: 'a-sess-2', seq: 2, param: { role: 'system', content: 'Folded.' }, createdAt: 2 };
    const change = { trimAfter: { sessionId: 'a-sess-2', seq: 1 }, append: [folded] };
    const record = { ...campaign, pendingDmNotices: ['Put back.'] };
    // The record's write fails after the trim and the add, inside the same transaction (as if the tab closed).
    const put = vi.spyOn(db.campaigns, 'put').mockRejectedValueOnce(new Error('The tab closed.'));
    await expect(writeTranscriptKeepingNotices(change, record, [])).rejects.toThrow('The tab closed.');
    expect(put).toHaveBeenCalledTimes(1);
    expect(await ids('a-sess-2')).toEqual(['a-t3', 'a-t4', 'a-t5']);
    expect((await getCampaign('a-camp'))?.pendingDmNotices).toBeUndefined();
    // Again, and it lands: all of it together; the other session's transcript is untouched.
    expect(await writeTranscriptKeepingNotices(change, record, [])).toEqual(['Put back.']);
    expect(await ids('a-sess-2')).toEqual(['a-t3', 'a-fold']);
    expect(await ids('a-sess-1')).toEqual(['a-t1', 'a-t2']);
    expect((await getCampaign('a-camp'))?.pendingDmNotices).toEqual(['Put back.']);
  });

  it('writeTranscriptKeepingNotices adds a turn and lets go of the notices it delivers together, or not at all', async () => {
    const { campaign } = await seedCampaign('a');
    await addPendingDmNotice('a-camp', 'Delivered with the turn.');
    const turn: TranscriptMessage = { id: 'a-turn', sessionId: 'a-sess-2', seq: 4, param: { role: 'user', content: 'Next turn.' }, createdAt: 4 };
    const delivered = { ...campaign, pendingDmNotices: [] };
    const seen = ['Delivered with the turn.'];
    // A failure storing the turn's messages leaves the record as it was: the notice still waits, once.
    vi.spyOn(db.transcript, 'bulkPut').mockRejectedValueOnce(new Error('QuotaExceededError'));
    await expect(writeTranscriptKeepingNotices({ append: [turn] }, delivered, seen)).rejects.toThrow('QuotaExceededError');
    expect(await ids('a-sess-2')).toEqual(['a-t3', 'a-t4', 'a-t5']);
    expect((await getCampaign('a-camp'))?.pendingDmNotices).toEqual(['Delivered with the turn.']);
    // So does one at the record's write, after the turn's messages: the turn isn't stored either.
    vi.spyOn(db.campaigns, 'put').mockRejectedValueOnce(new Error('The tab closed.'));
    await expect(writeTranscriptKeepingNotices({ append: [turn] }, delivered, seen)).rejects.toThrow('The tab closed.');
    expect(await ids('a-sess-2')).toEqual(['a-t3', 'a-t4', 'a-t5']);
    expect((await getCampaign('a-camp'))?.pendingDmNotices).toEqual(['Delivered with the turn.']);
    // Then it lands: the turn stored, and the record lets go of the notice it delivers.
    expect(await writeTranscriptKeepingNotices({ append: [turn] }, delivered, seen)).toEqual([]);
    expect(await ids('a-sess-2')).toEqual(['a-t3', 'a-t4', 'a-t5', 'a-turn']);
    expect((await getCampaign('a-camp'))?.pendingDmNotices).toEqual([]);
  });

  it('putCampaignKeepingNotices keeps a repeat queued elsewhere, in order', async () => {
    const a = (await seedCampaign('a')).campaign;
    const b = (await seedCampaign('b')).campaign;
    // The caller saw gained and spent; another tab then queued gained again, and a notice of its own.
    for (const id of ['a-camp', 'b-camp']) for (const notice of [gained, spent, gained, 'From the Library.']) await addPendingDmNotice(id, notice);
    // Still waiting in the caller's memory: its own first, then the ones queued since, the repeat among them.
    const kept = [gained, spent, gained, 'From the Library.'];
    expect(await putCampaignKeepingNotices({ ...a, pendingDmNotices: [gained, spent] }, [gained, spent])).toEqual(kept);
    expect((await getCampaign('a-camp'))?.pendingDmNotices).toEqual(kept);
    // Delivered by the caller: only the ones queued since stay.
    expect(await putCampaignKeepingNotices({ ...b, pendingDmNotices: [] }, [gained, spent])).toEqual([gained, 'From the Library.']);
    expect((await getCampaign('b-camp'))?.pendingDmNotices).toEqual([gained, 'From the Library.']);
  });
});
