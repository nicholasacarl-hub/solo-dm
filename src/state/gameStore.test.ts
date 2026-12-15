import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeroMoveRequest } from '@/engine/movement';
import type { Character, CombatState, GridPoint, InteractionResponse, LogEntry } from '@/types';
import { importedPlaceholder } from '@/lib/importedContent';
import { endHpMaxChange, hpMaxChange, inspirationChange } from '@/ui/sheet/sheetChanges';
import { useSheetEdit, type SheetChange } from '@/ui/sheet/useSheetActions';
import { sampleCharacter, sampleMappedCombat, sampleSecondHero, sampleSession, sampleSettings, sampleStopCombat, zeroUsage } from '@/test/fixtures';
import { EXPECTED_MERGED, GLOAMWOOD_TITLE } from '@/test/structuredFixtures';
import * as storage from '@/storage';
import { db } from '@/storage/db';
import { emitCampaignChange } from '@/storage/events';
import { onSharedWrite, readShare, setSharedWriteBlock, updateShare, writeShare } from '@/storage/party/shareState';
import { resetDatabase, seedCampaign } from '@/storage/testData';
import { characterLevel } from '@/engine/rules';
import { sharedHead, shareRecord } from '@/test/fixtures';
import {
  canUndoHeroMove,
  heroMoveBlock,
  initialDmStatus,
  pendingPlayerStop,
  queueCampaignNotice,
  refreshLoadedCampaign,
  runCampaignTask,
  SHARED_REPLACED,
  STREAM_CHECKPOINT_MS,
  useGame,
  whenPersisted,
  type HeroMoveResult,
  type HeroMoveSnapshot,
} from './gameStore';

// Real storage (fake-indexeddb), with some writes wrapped so a test can make one fail or check their order.
vi.mock('@/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/storage')>();
  return {
    ...actual,
    putLog: vi.fn(actual.putLog),
    putCombat: vi.fn(actual.putCombat),
    putCharacter: vi.fn(actual.putCharacter),
    putCampaignKeepingNotices: vi.fn(actual.putCampaignKeepingNotices),
    isCampaignOpenElsewhere: vi.fn(actual.isCampaignOpenElsewhere),
  };
});

// The store loads @/data lazily for restore (spec §7.4): the real pure restore over this device's "library".
const libraryLookup = vi.hoisted(() => ({ calls: 0 }));
// The builder data can be held back (a test releases it) to land a campaign replacement while a refresh waits,
// and the book Sorcerer's Edition changed (as review does).
const builderGate = vi.hoisted(() => ({ wait: null as Promise<void> | null, sorcerer: '2024' as '2024' | '2014' }));
vi.mock('@/data', async () => {
  const restore = await import('@/data/structured/restore');
  const editions = await import('@/data/options/editions');
  const fixtures = await import('@/test/structuredFixtures');
  const wick = fixtures.EXPECTED_MERGED.classes.find((c) => c.id === 'lib:gloam:class:wickwright');
  if (!wick) throw new Error('fixture changed');
  // An invented 2024 book's Sorcerer (the Wickwright's data under the SRD class's name).
  const builder = { ...fixtures.EXPECTED_MERGED, classes: [...fixtures.EXPECTED_MERGED.classes, { ...wick, id: 'lib:gloam:class:sorcerer', name: 'Sorcerer' }] };
  return {
    restoreImportedText: restore.restoreImportedText,
    withClassEditions: editions.withClassEditions,
    hitPointsOwedForEditions: editions.hitPointsOwedForEditions,
    loadBuilderData: async () => {
      if (builderGate.wait) await builderGate.wait;
      if (builderGate.sorcerer === '2024') return builder;
      const classes = builder.classes.map((c) => (c.id === 'lib:gloam:class:sorcerer' && c.source ? { ...c, source: { ...c.source, format: builderGate.sorcerer } } : c));
      return { ...builder, classes };
    },
    buildLibraryLookup: async () => {
      libraryLookup.calls += 1;
      if (builderGate.wait) await builderGate.wait;
      return { entriesById: new Map(), sourcesByFingerprint: new Map(), sourcesByTitle: new Map(), builder: fixtures.EXPECTED_MERGED };
    },
  };
});

const game = () => useGame.getState();

async function loadSeeded(tag = 'a', opts?: Parameters<typeof seedCampaign>[1]) {
  const graph = await seedCampaign(tag, opts);
  await game().loadCampaign(graph.campaign.id);
  return graph;
}

beforeEach(async () => {
  game().unloadCampaign();
  await whenPersisted();
  await resetDatabase();
});

afterEach(() => {
  vi.restoreAllMocks();
  // Back to the real implementations (restoreAllMocks only undoes vi.spyOn).
  for (const fn of [storage.putLog, storage.putCombat, storage.putCharacter, storage.putCampaignKeepingNotices, storage.isCampaignOpenElsewhere]) {
    vi.mocked(fn).mockReset();
  }
});

describe('refreshClassEditions', () => {
  it("records an imported class's edition after a load and writes the character as is", async () => {
    const wick = EXPECTED_MERGED.classes.find((c) => c.id === 'lib:gloam:class:wickwright');
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:wickwright', kind: 'class' as const, entryName: 'Wickwright', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:wickwright', name: 'Wickwright', level: 2, hitDie: 8 as const, casterType: 'half' as const, ref }];
    const graph = await seedCampaign('a', { character: { classes } });
    const storedCharacter = await db.characters.get(graph.character?.id as string);
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(game().character?.classes[0].ref?.format).toBe(wick?.source?.format));
    await whenPersisted();
    const after = await db.characters.get(graph.character?.id as string);
    expect(after?.classes[0].ref?.format).toBe('2024');
    expect(after?.updatedAt).toBe(storedCharacter?.updatedAt);
    // Run again: nothing to change.
    expect(await game().refreshClassEditions()).toBe(false);
  });

  it("records a book subclass's edition on the SRD Fighter, the hero's only imported option, as is (srd:rule:fighter-champion-remarkable-athlete; srd:subclass:champion)", async () => {
    // The engine reads a subclass's edition (an older Remarkable Athlete isn't counted), so it is kept in step too.
    const subclassRef = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:subclass:ember-warden', kind: 'subclass' as const, entryName: 'Ember Warden', textHash: '', textCopied: false };
    const classes = [{ classId: 'srd:class:fighter', name: 'Fighter', level: 3, hitDie: 10 as const, casterType: 'none' as const, subclass: 'Ember Warden', subclassId: 'lib:gloam:subclass:ember-warden', subclassRef }];
    const graph = await seedCampaign('a', { character: { classes } });
    const storedCharacter = await db.characters.get(graph.character?.id as string);
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(game().character?.classes[0].subclassRef?.format).toBe('2024'));
    await whenPersisted();
    const after = await db.characters.get(graph.character?.id as string);
    expect(after?.classes).toEqual([{ ...classes[0], subclassRef: { ...subclassRef, format: '2024' } }]);
    expect(after?.hp).toEqual(storedCharacter?.hp);
    expect(after?.updatedAt).toBe(storedCharacter?.updatedAt);
    expect(game().pendingDmNotices.filter((n) => n.includes('Hit Point maximum rose'))).toEqual([]);
    // Run again: nothing to change.
    expect(await game().refreshClassEditions()).toBe(false);
  });

  it("adds Draconic Resilience's Hit Points the Sorcerer levels gained before missed, once, with a normal save and a DM notice", async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    const graph = await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 } } });
    const before = await db.characters.get(graph.character?.id as string);
    await game().loadCampaign('a-camp');
    // SRD 5.2.1 Draconic Sorcery: 3 at Sorcerer 3, then 1 at each of levels 4 and 5.
    await vi.waitFor(() => expect(game().character?.hp).toMatchObject({ max: 32, current: 25 }));
    await whenPersisted();
    const after = await db.characters.get(graph.character?.id as string);
    expect(after?.hp).toMatchObject({ max: 32, current: 25 });
    expect(after?.classes[0].ref?.format).toBe('2024');
    expect(after?.updatedAt).not.toBe(before?.updatedAt);
    await vi.waitFor(() => expect(game().pendingDmNotices.filter((n) => n.includes('Hit Point maximum rose by 5 to 32'))).toHaveLength(1));
    // Once: nothing more is owed.
    expect(await game().refreshClassEditions()).toBe(false);
    expect(game().character?.hp.max).toBe(32);
  });

  it('an Edition changed in review and back adds nothing: the maximum keeps what was given, with one notice', async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    const graph = await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 } } });
    try {
      await game().loadCampaign('a-camp');
      await vi.waitFor(() => expect(game().character?.hp.max).toBe(32));
      await whenPersisted();
      for (const edition of ['2014', '2024', '2014', '2024'] as const) {
        builderGate.sorcerer = edition;
        expect(await game().refreshClassEditions()).toBe(true);
        expect(game().character?.classes[0].ref?.format).toBe(edition);
        expect(game().character?.hp).toMatchObject({ max: 32, current: 25 });
      }
      await whenPersisted();
      expect((await db.characters.get(graph.character?.id as string))?.hp.max).toBe(32);
      expect(game().pendingDmNotices.filter((n) => n.includes('Hit Point maximum rose'))).toHaveLength(1);
    } finally {
      builderGate.sorcerer = '2024';
    }
  });

  it("tells the topped-up hero's own DM, even when the player leaves the table before the save lands", async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    const graph = await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 } } });
    await seedCampaign('b');
    const topUp = (n: string) => n.includes('Hit Point maximum rose by 5 to 32');
    // The top-up's save waits at putCharacter while the player opens another campaign.
    const real = vi.mocked(storage.putCharacter).getMockImplementation();
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(storage.putCharacter).mockImplementationOnce(async (c) => {
      await held;
      return real?.(c);
    });
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(game().character?.hp.max).toBe(32));
    game().unloadCampaign();
    await game().loadCampaign('b-camp');
    release();
    await vi.waitFor(async () => expect((await db.campaigns.get('a-camp'))?.pendingDmNotices?.filter(topUp)).toHaveLength(1));
    await whenPersisted();
    expect((await db.characters.get(graph.character?.id as string))?.hp.max).toBe(32);
    expect(game().pendingDmNotices.filter(topUp)).toEqual([]);
    expect((await db.campaigns.get('b-camp'))?.pendingDmNotices?.filter(topUp) ?? []).toEqual([]);
  });

  it('stores neither the Hit Points nor the notice when the top-up save is refused (the campaign is open at the table in another tab)', async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    const graph = await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 } } });
    vi.mocked(storage.isCampaignOpenElsewhere).mockResolvedValue(true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const refusals = vi.spyOn(storage, 'isCampaignOpenElsewhere');
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(refusals).toHaveBeenCalled());
    await whenPersisted();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await whenPersisted();
    expect((await db.characters.get(graph.character?.id as string))?.hp.max).toBe(27);
    expect((await db.campaigns.get('a-camp'))?.pendingDmNotices?.filter((n) => n.includes('Hit Point maximum rose')) ?? []).toEqual([]);
    // Memory takes both back (all or nothing): no later write can save one without the other.
    await vi.waitFor(() => expect(game().character?.hp.max).toBe(27));
    expect(game().character?.classes[0].ref?.format).toBeUndefined();
    expect(game().pendingDmNotices.filter((n) => n.includes('Hit Point maximum rose'))).toEqual([]);
  });

  it("keeps a later write's changes when the top-up's own save fails after it: that write saves both", async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    const graph = await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 }, xp: 100 } });
    const topUp = (n: string) => n.includes('Hit Point maximum rose by 5 to 32');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The top-up's write waits, then fails; the sheet's next write (queued behind it) succeeds.
    const real = vi.mocked(storage.putCharacter).getMockImplementation();
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    vi.mocked(storage.putCharacter).mockImplementation(async (c) => {
      if (c.hp.max === 32 && calls++ === 0) {
        await held;
        throw new Error('The disk is full.');
      }
      return real?.(c);
    });
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(calls).toBe(1));
    const later = game().updateCharacter((c) => ({ ...c, xp: c.xp + 10 }));
    release();
    await later;
    await whenPersisted();
    expect(game().character).toMatchObject({ xp: 110, hp: { max: 32 } });
    expect(await db.characters.get(graph.character?.id as string)).toMatchObject({ xp: 110, hp: { max: 32 } });
    expect((await db.campaigns.get('a-camp'))?.pendingDmNotices?.filter(topUp)).toHaveLength(1);
  });

  it("saves the failed top-up's notice once, even when the later write that stored it saved a notice after it", async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 }, xp: 100 } });
    const topUp = (n: string) => n.includes('Hit Point maximum rose by 5 to 32');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The top-up's write waits, then fails; the sheet's next write and a notice (queued behind it) succeed.
    const real = vi.mocked(storage.putCharacter).getMockImplementation();
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    vi.mocked(storage.putCharacter).mockImplementation(async (c) => {
      if (c.hp.max === 32 && calls++ === 0) {
        await held;
        throw new Error('The disk is full.');
      }
      return real?.(c);
    });
    const adds = vi.spyOn(storage, 'addPendingDmNotice');
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(calls).toBe(1));
    const later = game().updateCharacter((c) => ({ ...c, xp: c.xp + 10 }));
    game().queueDmNotice('Player renamed a quest.');
    release();
    await later;
    // The top-up then saves its notice on its own (the merge write), after the later write already stored it.
    await vi.waitFor(() => expect(adds.mock.calls.some(([, notice]) => topUp(notice))).toBe(true));
    await whenPersisted();
    const notices = (await db.campaigns.get('a-camp'))?.pendingDmNotices ?? [];
    expect(notices.filter(topUp)).toHaveLength(1);
    expect(notices.at(-1)).toBe('Player renamed a quest.');
  });

  it("keeps both when the hero's row was stored and the campaign row failed, and saves the notice at once (a reload keeps it)", async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    const graph = await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 } } });
    const topUp = (n: string) => n.includes('Hit Point maximum rose by 5 to 32');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The campaign row's write fails once, after the hero's row is stored (two separate writes).
    const real = vi.mocked(storage.putCampaignKeepingNotices).getMockImplementation();
    let failed = false;
    vi.mocked(storage.putCampaignKeepingNotices).mockImplementation(async (c, seen) => {
      if (!failed && (c.pendingDmNotices ?? []).some(topUp)) {
        failed = true;
        throw new Error('The disk is full.');
      }
      return real ? real(c, seen) : [];
    });
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(failed).toBe(true));
    await whenPersisted();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await db.characters.get(graph.character?.id as string))?.hp.max).toBe(32);
    expect(game().character?.hp.max).toBe(32);
    expect(game().pendingDmNotices.filter(topUp)).toHaveLength(1);
    await vi.waitFor(async () => expect((await db.campaigns.get('a-camp'))?.pendingDmNotices?.filter(topUp)).toHaveLength(1));
    // Back to the table with no other write first (the builder's reload), then leaving and coming back.
    await game().loadCampaign('a-camp');
    expect(game().character?.hp.max).toBe(32);
    expect(game().pendingDmNotices.filter(topUp)).toHaveLength(1);
    game().unloadCampaign();
    await game().loadCampaign('a-camp');
    expect(game().pendingDmNotices.filter(topUp)).toHaveLength(1);
  });

  it("keeps both when the failed top-up's row can't be read back either (unsure: the DM may hear twice, never not at all)", async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 } } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = vi.mocked(storage.putCharacter).getMockImplementation();
    let failed = false;
    vi.mocked(storage.putCharacter).mockImplementation(async (c) => {
      if (!failed && c.hp.max === 32) {
        failed = true;
        throw new Error('The connection closed.');
      }
      return real?.(c);
    });
    const read = vi.spyOn(storage, 'getCharacter').mockRejectedValue(new Error('The connection closed.'));
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    await whenPersisted();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(game().character?.hp.max).toBe(32);
    expect(game().pendingDmNotices.filter((n) => n.includes('Hit Point maximum rose by 5 to 32'))).toHaveLength(1);
    await vi.waitFor(async () => expect((await db.campaigns.get('a-camp'))?.pendingDmNotices?.filter((n) => n.includes('Hit Point maximum rose'))).toHaveLength(1));
    // The next load tops up for real and tells the DM once: the stored notice says the same.
    read.mockRestore();
    game().unloadCampaign();
    await game().loadCampaign('a-camp');
    await vi.waitFor(async () => expect((await db.characters.get('a-char'))?.hp.max).toBe(32));
    await whenPersisted();
    expect(game().pendingDmNotices.filter((n) => n.includes('Hit Point maximum rose'))).toHaveLength(1);
  });

  it('saves the notice of a half-saved top-up even when the player left the table before the write failed', async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    const graph = await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 } } });
    const topUp = (n: string) => n.includes('Hit Point maximum rose by 5 to 32');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = vi.mocked(storage.putCampaignKeepingNotices).getMockImplementation();
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached = false;
    vi.mocked(storage.putCampaignKeepingNotices).mockImplementation(async (c, seen) => {
      if (!reached && (c.pendingDmNotices ?? []).some(topUp)) {
        reached = true;
        await held;
        throw new Error('The disk is full.');
      }
      return real ? real(c, seen) : [];
    });
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(reached).toBe(true));
    game().unloadCampaign();
    release();
    await vi.waitFor(async () => expect((await db.campaigns.get('a-camp'))?.pendingDmNotices?.filter(topUp)).toHaveLength(1));
    expect((await db.characters.get(graph.character?.id as string))?.hp.max).toBe(32);
  });

  it('saves the notice when the top-up fails but memory has moved on with the raise (a later write will store it)', async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 } } });
    const topUp = (n: string) => n.includes('Hit Point maximum rose by 5 to 32');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = vi.mocked(storage.putCharacter).getMockImplementation();
    let failed = false;
    vi.mocked(storage.putCharacter).mockImplementation(async (c) => {
      if (!failed && c.hp.max === 32) {
        failed = true;
        throw new Error('The disk is full.');
      }
      return real?.(c);
    });
    // While the failed write's row is read back, memory moves on with the raise (as an as-is write would).
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = vi.spyOn(storage, 'getCharacter').mockImplementation(async (id) => {
      await held;
      return db.characters.get(id);
    });
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    const current = game().character;
    if (current) useGame.setState({ character: { ...current } });
    release();
    await vi.waitFor(async () => expect((await db.campaigns.get('a-camp'))?.pendingDmNotices?.filter(topUp)).toHaveLength(1));
    expect(game().character?.hp.max).toBe(32);
  });

  it('takes the top-up and its notice back when its save fails: nothing saves one alone, and the next load tops up once', async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:sorcerer', kind: 'class' as const, entryName: 'Sorcerer', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const, ref }];
    const features = [{ id: 'dr', name: 'Draconic Resilience', source: 'subclass' as const, description: '' }];
    const graph = await seedCampaign('a', { character: { classes, features, hp: { max: 27, current: 20, temp: 0 } } });
    const topUp = (n: string) => n.includes('Hit Point maximum rose by 5 to 32');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The top-up's own write fails once (a full disk, a closed connection).
    const real = vi.mocked(storage.putCharacter).getMockImplementation();
    let failed = false;
    vi.mocked(storage.putCharacter).mockImplementation(async (c) => {
      if (!failed && c.hp.max === 32) {
        failed = true;
        throw new Error('The disk is full.');
      }
      return real?.(c);
    });
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(failed).toBe(true));
    await vi.waitFor(() => expect(game().character?.hp.max).toBe(27));
    await whenPersisted();
    expect(game().pendingDmNotices.filter(topUp)).toEqual([]);
    // A write of the campaign row alone carries no notice, and the sheet's next write no raised maximum.
    await game().appendLog({ kind: 'player', text: 'I look around.' });
    await game().updateCharacter((c) => ({ ...c, xp: c.xp + 10 }));
    expect((await db.characters.get(graph.character?.id as string))?.hp.max).toBe(27);
    expect((await db.campaigns.get('a-camp'))?.pendingDmNotices?.filter(topUp) ?? []).toEqual([]);
    // The next load tops up, once.
    game().unloadCampaign();
    await game().loadCampaign('a-camp');
    await vi.waitFor(async () => expect((await db.characters.get(graph.character?.id as string))?.hp.max).toBe(32));
    await whenPersisted();
    expect((await db.campaigns.get('a-camp'))?.pendingDmNotices?.filter(topUp)).toHaveLength(1);
    expect(game().pendingDmNotices.filter(topUp)).toHaveLength(1);
  });

  it('writes nothing over a campaign replaced (a GitHub pull, a save-file import) while it waits for the builder data', async () => {
    const ref = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: 'lib:gloam:class:wickwright', kind: 'class' as const, entryName: 'Wickwright', textHash: '', textCopied: false };
    const classes = [{ classId: 'lib:gloam:class:wickwright', name: 'Wickwright', level: 2, hitDie: 8 as const, casterType: 'half' as const, ref }];
    let release = () => undefined as void;
    builderGate.wait = new Promise<void>((resolve) => (release = resolve));
    try {
      const graph = await seedCampaign('a', { character: { classes } });
      await game().loadCampaign('a-camp');
      const waiting = game().refreshClassEditions();
      // The pull lands: a newer hero in the row, then the change event (the store reloads).
      const pulled = { ...(await db.characters.get(graph.character?.id as string))!, name: 'Pulled Name' };
      await db.characters.put(pulled);
      emitCampaignChange({ type: 'replaced', campaignId: 'a-camp' });
      release();
      expect(await waiting).toBe(false);
      await vi.waitFor(() => expect(game().character?.name).toBe('Pulled Name'));
      await whenPersisted();
      // The reload's own refresh records the edition on the pulled hero; the stale copy was never written.
      await vi.waitFor(async () => expect((await db.characters.get(graph.character?.id as string))?.classes[0].ref?.format).toBe('2024'));
      expect((await db.characters.get(graph.character?.id as string))?.name).toBe('Pulled Name');
    } finally {
      builderGate.wait = null;
    }
  });
});

describe('restoreImportedText (spec §7.4)', () => {
  const placeholder = importedPlaceholder(GLOAMWOOD_TITLE);
  const ember = EXPECTED_MERGED.classes.find((c) => c.id === 'srd:class:fighter')?.subclasses.find((x) => x.name === 'Ember Warden');
  const def = ember?.features[0];
  if (!def?.ref) throw new Error('fixture changed');
  const pulledFeature = { id: 'f-ember', name: 'Ember Ward', source: 'subclass' as const, sourceName: 'Ember Warden 3', description: placeholder, ref: { ...def.ref, redacted: true as const } };

  it('fills book text back after a load and writes the character as is (same updatedAt, campaign row untouched)', async () => {
    const graph = await seedCampaign('a', { character: { features: [...sampleCharacter().features, pulledFeature] } });
    const storedCampaign = await db.campaigns.get('a-camp');
    const storedCharacter = await db.characters.get(graph.character?.id as string);
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(game().character?.features.find((f) => f.id === 'f-ember')?.description).toBe(def.description));
    await whenPersisted();
    const after = await db.characters.get(graph.character?.id as string);
    expect(after?.features.find((f) => f.id === 'f-ember')).toMatchObject({ description: def.description, ref: { entryId: def.ref?.entryId } });
    expect(after?.features.find((f) => f.id === 'f-ember')?.ref?.redacted).toBeUndefined();
    expect(after?.updatedAt).toBe(storedCharacter?.updatedAt);
    expect(game().character?.updatedAt).toBe(storedCharacter?.updatedAt);
    expect(await db.campaigns.get('a-camp')).toEqual(storedCampaign);
    expect(game().campaign?.updatedAt).toBe(storedCampaign?.updatedAt);
    // Run again: nothing left to restore.
    expect(await game().restoreImportedText()).toBeNull();
  });

  it('restores nothing onto a campaign replaced while it read the library (the reload restores the new one)', async () => {
    let release = () => undefined as void;
    const graph = await seedCampaign('a', { character: { features: [...sampleCharacter().features, pulledFeature] } });
    builderGate.wait = new Promise<void>((resolve) => (release = resolve));
    try {
      await game().loadCampaign('a-camp');
      const waiting = game().restoreImportedText();
      const pulled = { ...(await db.characters.get(graph.character?.id as string))!, name: 'Pulled Name' };
      await db.characters.put(pulled);
      emitCampaignChange({ type: 'replaced', campaignId: 'a-camp' });
      release();
      expect(await waiting).toBeNull();
      await vi.waitFor(() => expect(game().character?.name).toBe('Pulled Name'));
      await whenPersisted();
      await vi.waitFor(async () => expect((await db.characters.get(graph.character?.id as string))?.features.find((f) => f.id === 'f-ember')?.description).toBe(def.description));
      expect((await db.characters.get(graph.character?.id as string))?.name).toBe('Pulled Name');
    } finally {
      builderGate.wait = null;
    }
  });

  it('reports what stays missing and writes nothing', async () => {
    const unknown = { ...pulledFeature, ref: { ...pulledFeature.ref, entryId: 'lib:elsewhere:subclass:x', entryName: 'Unknown Order', part: 'Unknown Gift', textHash: 'ffff' } };
    await loadSeeded('a', { character: { features: [unknown] } });
    vi.mocked(storage.putCharacter).mockClear();
    const report = await game().restoreImportedText();
    expect(report).toEqual({ restored: 0, differs: 0, missing: [{ book: GLOAMWOOD_TITLE, entryName: 'Unknown Order', part: 'Unknown Gift' }] });
    await whenPersisted();
    expect(storage.putCharacter).not.toHaveBeenCalled();
  });

  it('P3: a ruling written over a pulled placeholder drops the stale `redacted`; a write that keeps the placeholder keeps it', async () => {
    // A book this device can't restore from, so the placeholder stays after the load.
    const unknown = { ...pulledFeature, ref: { ...pulledFeature.ref, entryId: 'lib:elsewhere:subclass:x', entryName: 'Unknown Order', part: 'Unknown Gift', textHash: 'ffff' } };
    const graph = await loadSeeded('a', { character: { features: [unknown] } });
    const stored = async () => (await db.characters.get(graph.character?.id as string))?.features.find((f) => f.id === 'f-ember');
    await game().updateCharacter((c) => ({ ...c, heroicInspiration: !c.heroicInspiration }));
    await whenPersisted();
    expect(await stored()).toMatchObject({ description: placeholder, ref: { redacted: true } });
    const ruling = 'DM ruling: once per turn, add 1d4 fire damage.';
    await game().updateCharacter((c) => ({ ...c, features: c.features.map((f) => (f.id === 'f-ember' ? { ...f, description: ruling } : f)) }));
    await whenPersisted();
    const after = await stored();
    expect(after).toMatchObject({ description: ruling, ref: { textCopied: true, entryId: 'lib:elsewhere:subclass:x' } });
    expect(after?.ref?.redacted).toBeUndefined();
  });

  it('P3: leaves a ruling the DM wrote over a pulled placeholder alone (its stale `redacted` asks for nothing)', async () => {
    const ruling = { ...pulledFeature, description: 'DM ruling: once per turn, add 1d4 fire damage.' };
    const before = libraryLookup.calls;
    await loadSeeded('a', { character: { features: [ruling] } });
    expect(await game().restoreImportedText()).toBeNull();
    expect(libraryLookup.calls).toBe(before);
    expect(game().character?.features.find((f) => f.id === 'f-ember')?.description).toBe(ruling.description);
  });

  it("fills the second hero's book text back after a load too, leaving the lead in focus", async () => {
    const graph = await seedCampaign('a', { secondHero: { features: [pulledFeature] } });
    const stored = await db.characters.get('a-char-2');
    await game().loadCampaign('a-camp');
    await vi.waitFor(() => expect(game().party[1]?.features.find((f) => f.id === 'f-ember')?.description).toBe(def.description));
    expect(game().character).toEqual(graph.character);
    await whenPersisted();
    const after = await db.characters.get('a-char-2');
    expect(after?.features.find((f) => f.id === 'f-ember')?.description).toBe(def.description);
    expect(after?.updatedAt).toBe(stored?.updatedAt);
    expect(await game().restoreImportedText('a-char-2')).toBeNull();
  });

  it('is a no-op (null, the library untouched) without a ref needing it', async () => {
    await loadSeeded('a');
    const before = libraryLookup.calls;
    expect(await game().restoreImportedText()).toBeNull();
    expect(libraryLookup.calls).toBe(before);
    game().unloadCampaign();
    expect(await game().restoreImportedText()).toBeNull();
  });
});

describe('loading', () => {
  it('loads every record and the active session with its transcript', async () => {
    const graph = await loadSeeded('a');
    const s = game();
    expect(s).toMatchObject({ campaignId: 'a-camp', loading: false, loadError: null });
    expect(s.campaign).toEqual(graph.campaign);
    expect(s.character).toEqual(graph.character);
    expect(s.sessions.map((x) => x.id)).toEqual(['a-sess-1', 'a-sess-2']);
    expect(s.activeSession?.id).toBe('a-sess-2');
    expect(s.transcript.map((m) => m.id)).toEqual(['a-t3', 'a-t4', 'a-t5']);
    expect(s.log).toHaveLength(12);
    expect(s.combat?.round).toBe(2);
    expect(s.journal).toHaveLength(4);
    expect(s.quests).toHaveLength(2);
    expect(s.clocks).toHaveLength(2);
    expect(s.homebrew.map((h) => h.name)).toEqual(['Fireblade']);
  });

  it('reports a missing campaign', async () => {
    await game().loadCampaign('missing');
    expect(game()).toMatchObject({ campaign: null, loading: false, loadError: expect.stringMatching(/could not be found/) });
  });

  it('switching campaigns replaces the state and cancels pending interactions', async () => {
    await loadSeeded('a');
    await seedCampaign('b');
    game().queueDmNotice('Player edited the sheet.');
    const pending = game().requestInteraction({ kind: 'confirm', id: 'i1', title: 'Sure?', body: '' });
    const rejected = expect(pending).rejects.toThrow('cancelled');

    await game().loadCampaign('b-camp');

    await rejected;
    expect(game()).toMatchObject({ campaignId: 'b-camp', interaction: null, pendingDmNotices: [] });
    expect(game().log.every((e) => e.campaignId === 'b-camp')).toBe(true);
  });

  it('unloadCampaign clears everything; actions then reject clearly', async () => {
    await loadSeeded('a');
    game().unloadCampaign();
    expect(game()).toMatchObject({ campaignId: null, campaign: null, log: [], character: null });
    await expect(game().appendLog({ kind: 'player', text: 'hi' })).rejects.toThrow('No campaign is loaded.');
  });
});

describe('updateCampaign', () => {
  it('patches or maps the campaign, bumps updatedAt and persists', async () => {
    const graph = await loadSeeded('a');
    const patched = await game().updateCampaign({ name: 'Renamed', id: 'hijack' });
    expect(patched).toMatchObject({ id: 'a-camp', name: 'Renamed' });
    expect(patched.updatedAt).toBeGreaterThan(graph.campaign.updatedAt);

    const mapped = await game().updateCampaign((c) => ({ ...c, tension: c.tension + 1 }));
    expect(mapped.tension).toBe(6);
    expect(mapped.updatedAt).toBeGreaterThan(patched.updatedAt);
    expect(await storage.getCampaign('a-camp')).toEqual(mapped);
    expect(game().campaign).toEqual(mapped);
  });
});

describe('display log', () => {
  it('appendLog assigns seq = last + 1, the active session, and persists', async () => {
    await loadSeeded('a');
    const first = await game().appendLog({ kind: 'player', text: 'I open the door.' });
    const second = await game().appendLog({ kind: 'dm', text: 'It creaks.', streaming: true });

    expect(first).toMatchObject({ seq: 13, campaignId: 'a-camp', sessionId: 'a-sess-2', kind: 'player' });
    expect(second.seq).toBe(14);
    expect(first.id).not.toBe(second.id);
    expect(game().log.at(-1)).toEqual(second);
    expect(await db.log.get(second.id)).toEqual(second);
  });

  it('uses a null sessionId outside a session, and starts at seq 1', async () => {
    const c = await storage.createCampaign({ name: 'Fresh', premise: '', settings: sampleSettings() });
    await game().loadCampaign(c.id);
    const entry = await game().appendLog({ kind: 'system', level: 'info', text: 'Welcome' });
    expect(entry).toMatchObject({ seq: 1, sessionId: null });
  });

  it('keeps seq unique and every entry persisted under rapid, unawaited appends', async () => {
    await loadSeeded('a');
    const writes = Array.from({ length: 25 }, (_, i) => game().appendLog({ kind: 'player', text: `line ${i}` }));
    expect(game().log.slice(-25).map((e) => e.seq)).toEqual(Array.from({ length: 25 }, (_, i) => 13 + i));
    const entries = await Promise.all(writes);
    const stored = await db.log.where('campaignId').equals('a-camp').sortBy('seq');
    expect(stored.slice(-25)).toEqual(entries);
  });

  it('updateLog with persist:false changes memory only; persist:true saves', async () => {
    await loadSeeded('a');
    const entry = await game().appendLog({ kind: 'dm', text: '', streaming: true });

    for (const text of ['The', 'The fog', 'The fog parts.']) {
      await game().updateLog(entry.id, { text }, { persist: false });
    }
    expect(game().log.at(-1)).toMatchObject({ text: 'The fog parts.', streaming: true });
    expect(await db.log.get(entry.id)).toMatchObject({ text: '', streaming: true });

    await game().updateLog(entry.id, { text: 'The fog parts.', streaming: false, seq: 99, id: 'x' } as Partial<LogEntry>);
    const stored = await db.log.get(entry.id);
    expect(stored).toMatchObject({ text: 'The fog parts.', streaming: false, seq: entry.seq, id: entry.id });
    expect(game().log.at(-1)).toEqual(stored);
  });

  it('updateLog ignores unknown entries and removeLog deletes', async () => {
    await loadSeeded('a');
    await expect(game().updateLog('nope', { text: 'x' } as Partial<LogEntry>)).resolves.toBeUndefined();
    const [a, b] = game().log;
    await game().removeLog([a.id, b.id]);
    expect(game().log.map((e) => e.id)).not.toContain(a.id);
    expect(await db.log.bulkGet([a.id, b.id])).toEqual([undefined, undefined]);
  });
});

describe('character', () => {
  it('updateCharacter applies a pure update, bumps updatedAt and persists', async () => {
    const graph = await loadSeeded('a');
    const next = await game().updateCharacter((c) => ({ ...c, hp: { ...c.hp, current: 5 } }));
    expect(next.hp.current).toBe(5);
    expect(next.updatedAt).toBeGreaterThan(graph.character?.updatedAt ?? 0);
    expect(await db.characters.get('a-char')).toEqual(next);
    expect(game().campaign?.updatedAt).toBeGreaterThan(graph.campaign.updatedAt);
  });

  it('serializes rapid updates without losing any', async () => {
    await loadSeeded('a');
    const writes = Array.from({ length: 30 }, () => game().updateCharacter((c) => ({ ...c, xp: c.xp + 10 })));
    await Promise.all(writes);
    expect(game().character?.xp).toBe(900 + 300);
    expect((await db.characters.get('a-char'))?.xp).toBe(1200);
  });

  it('rejects when the campaign has no character yet', async () => {
    const c = await storage.createCampaign({ name: 'Fresh', premise: '', settings: sampleSettings() });
    await game().loadCampaign(c.id);
    await expect(game().updateCharacter((x) => x)).rejects.toThrow(/no character/);
  });

  it('setCharacter links the character and removes the one it replaces', async () => {
    await loadSeeded('a');
    await game().setCharacter(sampleCharacter({ id: 'new-char', campaignId: 'whatever', name: 'Tam' }));
    expect(game().campaign?.characterId).toBe('new-char');
    expect(game().character).toMatchObject({ id: 'new-char', campaignId: 'a-camp' });
    expect(await db.characters.get('a-char')).toBeUndefined();
    expect((await storage.getCampaign('a-camp'))?.characterId).toBe('new-char');
    expect((await storage.loadCampaignRecords('a-camp'))?.character?.name).toBe('Tam');
  });
});

describe('two heroes', () => {
  const seats = (...ids: string[]) => ids.map((characterId) => ({ characterId }));
  const stored = async () => db.campaigns.get('a-camp');

  it('loads both heroes in seat order with the lead in focus; one hero is a party of one', async () => {
    const graph = await loadSeeded('a', { secondHero: {} });
    expect(game().party.map((h) => h.id)).toEqual(['a-char', 'a-char-2']);
    expect(game().party).toEqual([graph.character, graph.otherHeroes?.[0]]);
    expect(game().character).toEqual(graph.character);
    await loadSeeded('b');
    expect(game().party).toEqual([game().character]);
    expect(game().party.map((h) => h.id)).toEqual(['b-char']);
  });

  it('updateCharacter with a hero id changes and stores only that hero', async () => {
    const graph = await loadSeeded('a', { secondHero: {} });
    const next = await game().updateCharacter((c) => ({ ...c, hp: { ...c.hp, current: 9 } }), 'a-char-2');
    expect(next).toMatchObject({ id: 'a-char-2', name: 'Linnet Corbie', hp: { current: 9 } });
    expect(game().party[1]).toEqual(next);
    expect(game().character).toEqual(graph.character);
    expect(await db.characters.get('a-char-2')).toEqual(next);
    expect(await db.characters.get('a-char')).toEqual(graph.character);
    await expect(game().updateCharacter((c) => c, 'a-char-9')).rejects.toThrow("That hero isn't part of this campaign.");
  });

  it('refuses to give a hero the other hero\'s name (updateCharacter or setCharacter), and stores nothing', async () => {
    const graph = await loadSeeded('a', { secondHero: {} });
    const [mira, linnet] = [graph.character as Character, graph.otherHeroes?.[0] as Character];
    await whenPersisted();
    const before = await stored();
    await expect(game().updateCharacter((c) => ({ ...c, name: 'mira voss' }), 'a-char-2')).rejects.toThrow(
      'The other hero is already called mira voss: give this hero another name.',
    );
    await expect(game().setCharacter({ ...linnet, name: 'Mira Voss' })).rejects.toThrow('The other hero is already called Mira Voss: give this hero another name.');
    await expect(game().setCharacter({ ...mira, name: ' Linnet Corbie' })).rejects.toThrow(
      'The other hero is already called Linnet Corbie: give this hero another name.',
    );
    await whenPersisted();
    expect(game().party).toEqual([mira, linnet]);
    expect(await db.characters.bulkGet(['a-char', 'a-char-2'])).toEqual([mira, linnet]);
    expect(await stored()).toEqual(before);
  });

  it("setCharacter of the second hero's id keeps its seat and brings it into focus; a new sheet takes the lead's seat", async () => {
    const graph = await loadSeeded('a', { secondHero: {} });
    await game().setCharacter({ ...(graph.otherHeroes?.[0] as Character), name: 'Linnet Vale', campaignId: 'elsewhere' });
    expect(game().character).toMatchObject({ id: 'a-char-2', name: 'Linnet Vale', campaignId: 'a-camp' });
    expect(game().party.map((h) => h.name)).toEqual(['Mira Voss', 'Linnet Vale']);
    expect(game().campaign).toMatchObject({ characterId: 'a-char', party: seats('a-char', 'a-char-2') });
    await whenPersisted();
    expect((await db.characters.get('a-char-2'))?.name).toBe('Linnet Vale');
    expect(await db.characters.get('a-char')).toEqual(graph.character);
    expect((await stored())?.party).toEqual(seats('a-char', 'a-char-2'));

    await game().setCharacter(sampleCharacter({ id: 'a-rook', name: 'Rook' }));
    expect(game().party.map((h) => h.id)).toEqual(['a-rook', 'a-char-2']);
    expect(game().character?.id).toBe('a-rook');
    expect(game().campaign).toMatchObject({ characterId: 'a-rook', party: seats('a-rook', 'a-char-2') });
    await whenPersisted();
    expect(await db.characters.get('a-char')).toBeUndefined();
    expect((await storage.loadCampaignRecords('a-camp'))?.otherHeroes?.map((h) => h.name)).toEqual(['Linnet Vale']);
  });

  it("a one-hero campaign's setCharacter writes no party key", async () => {
    await loadSeeded('a');
    await game().setCharacter(sampleCharacter({ id: 'a-rook', name: 'Rook' }));
    await whenPersisted();
    expect(game().campaign).not.toHaveProperty('party');
    expect(await stored()).not.toHaveProperty('party');
    expect(game().party.map((h) => h.id)).toEqual(['a-rook']);
  });

  describe('addHero', () => {
    const join = 'Linnet Corbie joins the party at level 3: a second player now plays Linnet Corbie at this device. Bring Linnet Corbie into the story early in this session.';

    it('refuses without a first hero, during a session or a fight, with a name taken, and after the second', async () => {
      const fresh = await storage.createCampaign({ name: 'Fresh', premise: '', settings: sampleSettings(), twoHeroes: true });
      await game().loadCampaign(fresh.id);
      await expect(game().addHero(sampleSecondHero())).rejects.toThrow('Build the first hero before adding a second.');
      await loadSeeded('a');
      const linnet = sampleSecondHero({ id: 'a-char-2' });
      await expect(game().addHero(linnet)).rejects.toThrow('End the session at the table first, then add the hero.');
      await game().endActiveSession();
      await expect(game().addHero(linnet)).rejects.toThrow('Finish the fight before adding a hero.');
      await game().setCombat(null);
      await expect(game().addHero({ ...linnet, name: 'MIRA VOSS' })).rejects.toThrow('Another hero or a companion is already called MIRA VOSS.');
      expect(game().party.map((h) => h.id)).toEqual(['a-char']);
      await game().addHero(linnet);
      await expect(game().addHero(sampleSecondHero({ id: 'a-rook', name: 'Rook' }))).rejects.toThrow('This campaign already has two heroes.');
    });

    it('seats the second hero after the lead, in focus and stored, with a join notice once a session has been played', async () => {
      await loadSeeded('a', { campaign: { activeSessionId: null } });
      await game().setCombat(null);
      await game().addHero(sampleSecondHero({ id: 'a-char-2', campaignId: 'elsewhere' }));
      expect(game().character).toMatchObject({ id: 'a-char-2', campaignId: 'a-camp' });
      expect(game().party.map((h) => h.id)).toEqual(['a-char', 'a-char-2']);
      expect(game().campaign?.party).toEqual(seats('a-char', 'a-char-2'));
      expect(game().pendingDmNotices).toEqual([join]);
      await whenPersisted();
      expect(await db.characters.get('a-char-2')).toMatchObject({ name: 'Linnet Corbie', campaignId: 'a-camp' });
      expect(await stored()).toMatchObject({ characterId: 'a-char', party: seats('a-char', 'a-char-2'), pendingDmNotices: [join] });
      await game().loadCampaign('a-camp');
      expect(game().party.map((h) => h.id)).toEqual(['a-char', 'a-char-2']);
      expect(game().character?.id).toBe('a-char');
    });

    it("fills a waiting campaign's seats, with no notice before session 1 (the first session meets both heroes)", async () => {
      const fresh = await storage.createCampaign({ name: 'Fresh', premise: '', settings: sampleSettings(), twoHeroes: true });
      await game().loadCampaign(fresh.id);
      expect(game().campaign?.party).toEqual([]);
      await game().setCharacter(sampleCharacter({ id: 'lead' }));
      expect(game().campaign?.party).toEqual(seats('lead'));
      await game().addHero(sampleSecondHero({ id: 'second' }));
      expect(game().campaign?.party).toEqual(seats('lead', 'second'));
      expect(game().pendingDmNotices).toEqual([]);
      await whenPersisted();
      expect((await db.campaigns.get(fresh.id))?.party).toEqual(seats('lead', 'second'));
    });
  });

  it("focusHero shows a hero's sheet; an unknown id changes nothing", async () => {
    await loadSeeded('a', { secondHero: {} });
    game().focusHero('a-char-2');
    expect(game().character?.id).toBe('a-char-2');
    game().focusHero('nobody');
    expect(game().character?.id).toBe('a-char-2');
    game().focusHero('a-char');
    expect(game().character?.id).toBe('a-char');
  });

  describe('setAway', () => {
    const away = "Linnet Corbie is away: keep Linnet Corbie off-screen (out of scenes, rolls, rests and fights) until Linnet Corbie's player is back.";
    const back = 'Linnet Corbie is back: bring Linnet Corbie back into the story at a fitting moment.';

    it('refuses an unknown hero, one hero, a fight, and both heroes away', async () => {
      await loadSeeded('a');
      await expect(game().setAway('nobody', true)).rejects.toThrow("That hero isn't part of this campaign.");
      await expect(game().setAway('a-char', true)).rejects.toThrow('Only a campaign with two heroes can leave one behind.');
      await loadSeeded('b', { secondHero: {} });
      await expect(game().setAway('b-char-2', true)).rejects.toThrow('Finish the fight first.');
      await game().setCombat(null);
      await game().setAway('b-char-2', true);
      await expect(game().setAway('b-char', true)).rejects.toThrow('One hero has to stay at the table.');
    });

    it("stores the seat and tells the DM, naming the hero, without moving the focus; the same state again does nothing", async () => {
      await loadSeeded('a', { secondHero: {} });
      await game().setCombat(null);
      await game().setAway('a-char-2', true);
      expect(game().campaign?.party).toEqual([{ characterId: 'a-char' }, { characterId: 'a-char-2', away: true }]);
      expect(game().character?.id).toBe('a-char');
      expect((await stored())?.party).toEqual([{ characterId: 'a-char' }, { characterId: 'a-char-2', away: true }]);
      await game().setAway('a-char-2', true);
      await game().setAway('a-char-2', false);
      expect(game().campaign?.party).toEqual(seats('a-char', 'a-char-2'));
      expect(game().pendingDmNotices).toEqual([away, back]);
      await whenPersisted();
      expect(await stored()).toMatchObject({ party: seats('a-char', 'a-char-2'), pendingDmNotices: [away, back] });
    });
  });

  it('queueDmNotice names the hero a notice is about, with two heroes only', async () => {
    await loadSeeded('a', { secondHero: {} });
    game().queueDmNotice('Player set HP to 9/21.', 'a-char-2');
    game().queueDmNotice('Player is now concentrating on Bless.', 'a-char-2');
    game().queueDmNotice('The fog lifts.');
    const named = ["Linnet Corbie's player set HP to 9/21.", 'Linnet Corbie is now concentrating on Bless.', 'The fog lifts.'];
    expect(game().pendingDmNotices).toEqual(named);
    await whenPersisted();
    expect((await stored())?.pendingDmNotices).toEqual(named);
    await loadSeeded('b');
    game().queueDmNotice('Player set HP to 9/17.', 'b-char');
    expect(game().pendingDmNotices).toEqual(['Player set HP to 9/17.']);
  });
});

describe('sessions', () => {
  it('startSession and endActiveSession keep the campaign consistent', async () => {
    const c = await storage.createCampaign({ name: 'Fresh', premise: '', settings: sampleSettings() });
    await game().loadCampaign(c.id);

    await game().startSession(sampleSession({ id: 's1', campaignId: c.id, number: 1 }));
    let campaign = await storage.getCampaign(c.id);
    expect(campaign).toMatchObject({ activeSessionId: 's1', sessionCount: 1, status: 'active' });
    expect(campaign?.lastPlayedAt).toEqual(expect.any(Number));
    expect(game().activeSession).toMatchObject({ id: 's1', status: 'active', endedAt: null });

    await game().appendTranscript([{ role: 'user', content: 'Begin.' }]);
    const ended = await game().endActiveSession({ recap: 'We began.' });
    expect(ended).toMatchObject({ id: 's1', status: 'ended', recap: 'We began.' });
    expect(ended?.endedAt).toEqual(expect.any(Number));
    expect(game()).toMatchObject({ activeSession: null, transcript: [] });
    campaign = await storage.getCampaign(c.id);
    expect(campaign).toMatchObject({ activeSessionId: null, sessionCount: 1, status: 'active' });
    expect(await db.sessions.get('s1')).toEqual(ended);
    expect(await game().endActiveSession()).toBeNull();

    await game().startSession(sampleSession({ id: 's2', campaignId: c.id, number: 2 }));
    expect(game().campaign).toMatchObject({ activeSessionId: 's2', sessionCount: 2 });
    expect(game().sessions.map((x) => x.id)).toEqual(['s1', 's2']);
    expect(game().transcript).toEqual([]);
  });

  it('updateSession patches the active session (or one by id)', async () => {
    await loadSeeded('a');
    const updated = await game().updateSession({ contextTokens: 42_000 });
    expect(updated.contextTokens).toBe(42_000);
    expect(game().activeSession).toEqual(updated);
    expect(game().sessions[1]).toEqual(updated);
    await game().updateSession({ recap: 'Edited recap' }, 'a-sess-1');
    expect((await db.sessions.get('a-sess-1'))?.recap).toBe('Edited recap');
    await expect(game().updateSession({}, 'nope')).rejects.toThrow(/not part of this campaign/);
  });
});

describe('transcript', () => {
  it('appends with per-session seq and persists', async () => {
    await loadSeeded('a');
    const added = await game().appendTranscript([
      { role: 'user', content: 'Next turn' },
      { role: 'assistant', content: [{ type: 'text', text: 'Narration' }] },
    ]);
    expect(added.map((m) => m.seq)).toEqual([4, 5]);
    expect(added.every((m) => m.sessionId === 'a-sess-2')).toBe(true);
    expect(game().transcript.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect((await storage.getTranscript('a-sess-2')).map((m) => m.id)).toEqual(game().transcript.map((m) => m.id));
  });

  it('requires an active session', async () => {
    await loadSeeded('a', { campaign: { activeSessionId: null } });
    await expect(game().appendTranscript([{ role: 'user', content: 'x' }])).rejects.toThrow(/No active session/);
  });

  it('truncateTranscriptAfter removes only later messages, in memory and storage', async () => {
    await loadSeeded('a');
    await game().appendTranscript([{ role: 'user', content: 'Regenerate me' }]);

    await game().truncateTranscriptAfter(2);

    expect(game().transcript.map((m) => m.seq)).toEqual([1, 2]);
    expect((await storage.getTranscript('a-sess-2')).map((m) => m.seq)).toEqual([1, 2]);
    expect((await storage.getTranscript('a-sess-1')).map((m) => m.seq)).toEqual([1, 2]);
    // Appending continues from the new end.
    const [next] = await game().appendTranscript([{ role: 'user', content: 'Again' }]);
    expect(next.seq).toBe(3);
  });
});

describe('journal, quests and clocks', () => {
  it('upsertJournal merges by kind + name, appends tags without duplicates and tracks sessions', async () => {
    await loadSeeded('a');
    const [tam, newcomer, place] = await game().upsertJournal([
      { kind: 'npc', name: '  old TAM ', status: 'hostile', tags: ['Witness', 'smuggler', 'smuggler'], summary: undefined },
      { kind: 'npc', name: 'Vela', summary: 'A harbor pilot.', tags: ['pilot'] },
      { kind: 'location', name: 'Old Tam', summary: 'The net shed named after him.' },
    ]);

    expect(tam).toMatchObject({
      id: 'a-j-1',
      name: 'Old Tam',
      status: 'hostile',
      summary: 'A one-eyed net mender who saw the lantern light itself.',
      tags: ['dockhand', 'witness', 'smuggler'],
      firstSession: 1,
      lastSession: 2,
    });
    expect(newcomer).toMatchObject({ name: 'Vela', firstSession: 2, lastSession: 2, secret: false, campaignId: 'a-camp' });
    expect(place.id).not.toBe('a-j-1');
    expect(game().journal).toHaveLength(6);
    expect(await db.journal.get('a-j-1')).toEqual(tam);
    expect(await db.journal.get(newcomer.id)).toEqual(newcomer);
  });

  it('does not merge different names that contain no Latin letters', async () => {
    await loadSeeded('a');
    await game().upsertJournal([
      { kind: 'npc', name: 'Иван', summary: 'A ferryman.' },
      { kind: 'npc', name: '龍', summary: 'A dragon.' },
      { kind: 'npc', name: 'иван', status: 'ally' },
    ]);
    const added = game().journal.filter((j) => j.id.length > 10);
    expect(added.map((j) => [j.name, j.summary, j.status])).toEqual([
      ['Иван', 'A ferryman.', 'ally'],
      ['龍', 'A dragon.', undefined],
    ]);
    await game().upsertClock({ name: 'Ярость', segments: 6 });
    await game().upsertClock({ name: 'Ψ', segments: 4, filled: 2 });
    expect(game().clocks.map((c) => c.name)).toEqual(['The tide turns', 'Something stirs below', 'Ярость', 'Ψ']);
  });

  it('upsertJournal renames when matched by id, and uses the session count outside a session', async () => {
    await loadSeeded('a', { campaign: { activeSessionId: null, sessionCount: 4 } });
    const [renamed] = await game().upsertJournal([{ id: 'a-j-1', kind: 'npc', name: 'Tam the Elder' }]);
    expect(renamed).toMatchObject({ id: 'a-j-1', name: 'Tam the Elder', lastSession: 4 });
  });

  it('upsertQuest matches the title case-insensitively and keeps objective ids', async () => {
    await loadSeeded('a');
    const quest = await game().upsertQuest({
      title: 'find keeper halvard',
      status: 'completed',
      objectives: [
        { id: '', text: 'Question Old Tam', done: true },
        { id: '', text: 'Open the lantern room', done: true },
      ],
    });
    expect(quest).toMatchObject({ id: 'a-q-1', title: 'Find Keeper Halvard', status: 'completed', giver: 'Yourself' });
    expect(quest.objectives[0].id).toBe('o-1');
    expect(quest.objectives[1].id).toEqual(expect.any(String));
    expect(await db.quests.get('a-q-1')).toEqual(quest);

    const fresh = await game().upsertQuest({ title: 'Map the drowned ruins' });
    expect(fresh).toMatchObject({ status: 'active', summary: '', objectives: [], campaignId: 'a-camp' });
    expect(game().quests).toHaveLength(3);
  });

  it('keeps objective ids unique and records owned by the loaded campaign', async () => {
    await loadSeeded('a');
    const quest = await game().upsertQuest({
      title: 'Find Keeper Halvard',
      objectives: [
        { id: '', text: 'Question Old Tam', done: true },
        { id: '', text: 'question old tam', done: false },
      ],
    });
    expect(new Set(quest.objectives.map((o) => o.id)).size).toBe(2);

    // A caller spreading a whole record (campaignId included) can't move it to another campaign.
    const [entry] = game().journal;
    const [updated] = await game().upsertJournal([{ ...entry, campaignId: 'elsewhere', summary: 'Edited' } as typeof entry]);
    expect(updated).toMatchObject({ id: entry.id, campaignId: 'a-camp', summary: 'Edited' });
  });

  it('upsertClock clamps filled to 0..segments', async () => {
    await loadSeeded('a');
    expect((await game().upsertClock({ name: 'THE TIDE TURNS', filled: 9 })).filled).toBe(4);
    expect((await game().upsertClock({ name: 'the tide turns', filled: -3 })).filled).toBe(0);
    const shrunk = await game().upsertClock({ name: 'Something stirs below', segments: 1 });
    expect(shrunk).toMatchObject({ id: 'a-clk-2', segments: 1, filled: 1 });
    const created = await game().upsertClock({ name: 'Rival expedition', segments: 6, filled: 8, kind: 'progress' });
    expect(created).toMatchObject({ segments: 6, filled: 6, kind: 'progress', secret: false, resolved: false });
    expect(await db.clocks.get(created.id)).toEqual(created);
    expect(game().clocks).toHaveLength(3);
  });

  it('deletes journal entries, quests and clocks', async () => {
    await loadSeeded('a');
    await game().deleteJournal('a-j-1');
    await game().deleteQuest('a-q-1');
    await game().deleteClock('a-clk-1');
    expect(await db.journal.get('a-j-1')).toBeUndefined();
    expect(await db.quests.get('a-q-1')).toBeUndefined();
    expect(await db.clocks.get('a-clk-1')).toBeUndefined();
    expect(game().journal.map((j) => j.id)).not.toContain('a-j-1');
  });
});

describe('combat, homebrew and usage', () => {
  it('setCombat saves and clears the tracker', async () => {
    await loadSeeded('a');
    await game().setCombat(null);
    expect(game().combat).toBeNull();
    expect(await db.combat.get('a-camp')).toBeUndefined();
  });

  it('saveHomebrew and deleteHomebrew keep the campaign + shared list', async () => {
    await loadSeeded('a');
    const saved = await game().saveHomebrew({
      id: 'hb:shared',
      sourceId: 'homebrew',
      sourceName: 'Homebrew',
      kind: 'boon',
      name: 'Boon of the Tide',
      text: 'Breathe water.',
      campaignId: null,
      origin: 'dm',
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
    });
    expect(saved.createdAt).toBeGreaterThan(0);
    expect(game().homebrew.map((h) => h.name)).toEqual(['Boon of the Tide', 'Fireblade']);
    expect(await db.homebrew.get('hb:shared')).toEqual(saved);
    await game().deleteHomebrew('hb:a-fireblade');
    expect(game().homebrew.map((h) => h.id)).toEqual(['hb:shared']);
    expect(await db.homebrew.get('hb:a-fireblade')).toBeUndefined();
  });

  it('addUsage sums into the campaign and the active session', async () => {
    await loadSeeded('a');
    const delta = { ...zeroUsage(), requests: 1, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, estimatedCostUsd: 0.25 };
    await game().addUsage(delta);
    await game().addUsage(delta);
    const expected = { ...zeroUsage(), requests: 2, inputTokens: 2000, outputTokens: 400, cacheReadTokens: 1600, estimatedCostUsd: 0.5 };
    expect(game().campaign?.usage).toEqual(expected);
    expect(game().activeSession?.usage).toEqual(expected);
    expect(game().sessions[1].usage).toEqual(expected);
    expect((await storage.getCampaign('a-camp'))?.usage).toEqual(expected);
    expect((await db.sessions.get('a-sess-2'))?.usage).toEqual(expected);
    expect((await db.sessions.get('a-sess-1'))?.usage).toEqual(zeroUsage());
  });
});

describe('write-through behaviour', () => {
  it('bumps campaign.updatedAt strictly on every persisted change (what cloud sync compares)', async () => {
    await loadSeeded('a');
    const stamps: number[] = [game().campaign?.updatedAt ?? 0];
    const record = () => stamps.push(game().campaign?.updatedAt ?? 0);
    await game().appendLog({ kind: 'player', text: 'a' });
    record();
    await game().upsertJournal([{ kind: 'lore', name: 'Tides' }]);
    record();
    await game().setCombat(null);
    record();
    const entry = game().log.at(-1);
    if (entry) await game().updateLog(entry.id, { text: 'memory only' } as Partial<LogEntry>, { persist: false });
    expect(game().campaign?.updatedAt).toBe(stamps.at(-1));
    for (let i = 1; i < stamps.length; i += 1) expect(stamps[i]).toBeGreaterThan(stamps[i - 1]);
    expect((await storage.getCampaign('a-camp'))?.updatedAt).toBe(stamps.at(-1));
  });

  it('surfaces a failed write as console.error plus a rejected promise, and keeps going', async () => {
    await loadSeeded('a');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(storage.putLog).mockRejectedValueOnce(new Error('QuotaExceededError'));

    await expect(game().appendLog({ kind: 'player', text: 'lost' })).rejects.toThrow("Couldn't save the log: QuotaExceededError");
    expect(consoleError).toHaveBeenCalled();

    const saved = await game().appendLog({ kind: 'player', text: 'kept' });
    expect(await db.log.get(saved.id)).toEqual(saved);
  });

  it('reloads when the loaded campaign is replaced by an import, and unloads when it is deleted', async () => {
    await loadSeeded('a');
    const bundle = await storage.exportCampaignBundle('a-camp');
    await game().updateCampaign({ name: 'Changed after the backup' });

    await storage.importCampaignBundle(bundle, 'replace');
    await vi.waitFor(() => expect(game().campaign?.name).toBe('Campaign a'));
    expect(game().loading).toBe(false);

    await storage.deleteCampaign('a-camp');
    // The id stays, so a table still showing it can explain what happened.
    expect(game()).toMatchObject({ campaignId: 'a-camp', campaign: null, log: [], loadError: 'This campaign has been deleted.' });
  });
});

describe('interactions and DM notices', () => {
  const roll = (id: string) =>
    ({
      kind: 'roll',
      id,
      request: { rollType: 'skill', skill: 'stealth', revealDc: false, advantage: 'normal', reason: 'Sneak past' },
      modifier: 2,
      label: 'Stealth check (DEX)',
    }) as const;
  const response: InteractionResponse = { kind: 'confirm', confirmed: true };

  it('resolves the waiting tool and clears the interaction', async () => {
    const answer = game().requestInteraction(roll('r1'));
    expect(game().interaction).toEqual(roll('r1'));
    game().resolveInteraction('r1', response);
    await expect(answer).resolves.toEqual(response);
    expect(game().interaction).toBeNull();
    // A late duplicate answer is ignored.
    game().resolveInteraction('r1', response);
  });

  it("cancelInteraction rejects with Error('cancelled')", async () => {
    const answer = game().requestInteraction(roll('r1'));
    const rejected = expect(answer).rejects.toThrow(new Error('cancelled'));
    game().cancelInteraction('r1', 'player left');
    await rejected;
    expect(game().interaction).toBeNull();
  });

  it('shows one interaction at a time, in order', async () => {
    const first = game().requestInteraction(roll('r1'));
    const second = game().requestInteraction(roll('r2'));
    expect(game().interaction?.id).toBe('r1');
    game().resolveInteraction('r1', response);
    await first;
    expect(game().interaction?.id).toBe('r2');
    game().resolveInteraction('r2', response);
    await second;
    expect(game().interaction).toBeNull();
  });

  it('queues DM notices (no duplicates: a retry of the newest is queued once) and hands them over once', () => {
    game().queueDmNotice('Player edited HP.');
    game().queueDmNotice('Player edited HP.');
    game().queueDmNotice('  ');
    game().queueDmNotice('Player renamed a quest.');
    expect(game().takeDmNotices()).toEqual(['Player edited HP.', 'Player renamed a quest.']);
    expect(game().takeDmNotices()).toEqual([]);
    expect(game().pendingDmNotices).toEqual([]);
  });

  it('queues a repeat that follows another notice: a change made, undone and made again is three notes', () => {
    for (const notice of ['Player gained Heroic Inspiration', 'Player spent Heroic Inspiration', 'Player gained Heroic Inspiration']) {
      game().queueDmNotice(notice);
    }
    expect(game().takeDmNotices()).toEqual(['Player gained Heroic Inspiration', 'Player spent Heroic Inspiration', 'Player gained Heroic Inspiration']);
  });

  it('setDmStatus merges', () => {
    game().setDmStatus({ phase: 'thinking', activity: 'The DM is thinking…' });
    game().setDmStatus({ activity: 'Rolling for the goblins…' });
    expect(game().dm).toEqual({ phase: 'thinking', activity: 'Rolling for the goblins…', error: null, retryable: false });
    game().setDmStatus({ phase: 'idle', activity: null });
  });
});

describe('DM notices are saved with the campaign', () => {
  const stored = async (id = 'a-camp') => (await storage.getCampaign(id))?.pendingDmNotices;

  it('survive leaving the table and a reload, and come back with the campaign', async () => {
    await loadSeeded('a');
    game().queueDmNotice('Safety: the player added "spiders" to the lines.');
    game().queueDmNotice('Safety: the player added "spiders" to the lines.');
    await whenPersisted('a-camp');
    expect(await stored()).toEqual(['Safety: the player added "spiders" to the lines.']);

    game().unloadCampaign();
    expect(game().pendingDmNotices).toEqual([]);
    await game().loadCampaign('a-camp');
    expect(game().pendingDmNotices).toEqual(['Safety: the player added "spiders" to the lines.']);
    expect(game().campaign?.pendingDmNotices).toEqual(['Safety: the player added "spiders" to the lines.']);
  });

  it('are cleared from storage by the save that delivers them; a failed append keeps them', async () => {
    await loadSeeded('a');
    game().queueDmNotice('The player edited their HP: 12 → 17.');
    await whenPersisted('a-camp');

    expect(game().takeDmNotices()).toEqual(['The player edited their HP: 12 → 17.']);
    expect(game().pendingDmNotices).toEqual([]);
    expect(await stored()).toEqual(['The player edited their HP: 12 → 17.']);

    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db.transcript, 'bulkPut').mockRejectedValueOnce(new Error('QuotaExceededError'));
    await expect(game().appendTranscript([{ role: 'user', content: 'turn' }])).rejects.toThrow(/QuotaExceededError/);
    expect(await stored()).toEqual(['The player edited their HP: 12 → 17.']);

    await game().appendTranscript([{ role: 'user', content: 'turn, again' }]);
    expect(await stored()).toEqual([]);
  });

  it('queueCampaignNotice saves to a campaign that is not loaded, and goes through the store when it is', async () => {
    const b = await seedCampaign('b');
    await loadSeeded('a');
    const notice = 'The player retired the homebrew “Tidecaller’s Boon” in the Library.';

    await queueCampaignNotice('b-camp', `  ${notice} `);
    await queueCampaignNotice('b-camp', notice);
    expect(await stored('b-camp')).toEqual([notice]);
    expect((await storage.getCampaign('b-camp'))?.updatedAt).toBeGreaterThan(b.campaign.updatedAt);
    expect(game().pendingDmNotices).toEqual([]);

    await queueCampaignNotice('a-camp', 'The player edited the homebrew “Fireblade” in the Library.');
    expect(game().pendingDmNotices).toEqual(['The player edited the homebrew “Fireblade” in the Library.']);
    expect(await stored()).toEqual(['The player edited the homebrew “Fireblade” in the Library.']);

    await game().loadCampaign('b-camp');
    expect(game().pendingDmNotices).toEqual([notice]);

    // A campaign that doesn't exist is ignored, never created.
    await queueCampaignNotice('missing', 'Hello?');
    expect(await storage.getCampaign('missing')).toBeUndefined();
  });

  it('keeps notices queued elsewhere (the Library, another tab) when the store saves, and picks them up', async () => {
    await loadSeeded('a');
    game().queueDmNotice('Mine.');
    await whenPersisted('a-camp');
    await storage.addPendingDmNotice('a-camp', 'From the Library in another tab.');

    await game().appendLog({ kind: 'player', text: 'I look around.' });

    expect(await stored()).toEqual(['Mine.', 'From the Library in another tab.']);
    expect(game().pendingDmNotices).toEqual(['Mine.', 'From the Library in another tab.']);
    expect(game().takeDmNotices()).toEqual(['Mine.', 'From the Library in another tab.']);
    await game().appendTranscript([{ role: 'user', content: 'turn' }]);
    expect(await stored()).toEqual([]);
  });

  it('stay in memory when nothing is loaded', () => {
    game().queueDmNotice('Loose note.');
    expect(game().pendingDmNotices).toEqual(['Loose note.']);
  });

  /** Edit the sheet as the player does: each change through the sheet's useSheetEdit (saved, then its notice queued). */
  async function editSheet(...changes: ((c: Character) => SheetChange)[]): Promise<void> {
    const { result, unmount } = renderHook(() => useSheetEdit());
    for (const change of changes) {
      await act(async () => {
        await result.current(change);
      });
    }
    unmount();
  }

  it('keep Heroic Inspiration gained, spent and gained again on the sheet: the DM hears all three, the last that it was gained', async () => {
    await loadSeeded('a', { character: { heroicInspiration: false } });
    await editSheet(...[true, false, true].map((value) => (c: Character) => inspirationChange(c, value)));
    const said = ['Player gained Heroic Inspiration', 'Player spent Heroic Inspiration', 'Player gained Heroic Inspiration'];
    expect(game().character?.heroicInspiration).toBe(true);
    expect(game().pendingDmNotices).toEqual(said);
    await whenPersisted('a-camp');
    expect(await stored()).toEqual(said);
    // A reload keeps all three for the DM's next turn, in order.
    game().unloadCampaign();
    await game().loadCampaign('a-camp');
    expect(game().takeDmNotices()).toEqual(said);
  });

  it('keep a Hit Point maximum drain entered, ended with its × and entered again: the last note says it is in force', async () => {
    await loadSeeded('a'); // 12 of 17 HP
    const drain = { name: 'Life Drain', change: -5, ends: 'long-rest' } as const;
    await editSheet(
      (c) => hpMaxChange(c, drain),
      (c) => endHpMaxChange(c, 'Life Drain', 'long-rest'), // its × on the Hit Points bar
      (c) => hpMaxChange(c, drain),
    );
    const lowered = 'Player changed their Hit Point maximum: HP maximum 17 → 12 (Life Drain −5, until a Long Rest)';
    const said = [lowered, 'Player ended a Hit Point maximum adjustment: Life Drain −5 ends: HP maximum 12 → 17', lowered];
    expect(game().character?.hp).toMatchObject({ max: 12, current: 12 });
    expect(game().character?.hpMaxAdjustments).toEqual([{ name: 'Life Drain', amount: -5, ends: 'long-rest' }]);
    expect(game().pendingDmNotices).toEqual(said);
    await whenPersisted('a-camp');
    expect(await stored()).toEqual(said);
    game().unloadCampaign();
    await game().loadCampaign('a-camp');
    expect(game().takeDmNotices()).toEqual(said);
  });

  const edited = 'The player edited the homebrew “Fireblade” in the Library.';
  const retired = 'The player retired the homebrew “Tidecaller’s Boon” in the Library.';

  it('keep a repeat queued elsewhere (the Library, another tab) when the store saves, and pick it up in order', async () => {
    await loadSeeded('a');
    await queueCampaignNotice('a-camp', edited);
    // The Library in another tab: the Boon retired, then Fireblade edited again.
    for (const notice of [retired, edited]) await storage.addPendingDmNotice('a-camp', notice);
    expect(await stored()).toEqual([edited, retired, edited]);

    await game().appendLog({ kind: 'player', text: 'I look around.' });
    expect(await stored()).toEqual([edited, retired, edited]);
    expect(game().takeDmNotices()).toEqual([edited, retired, edited]);
    await game().appendTranscript([{ role: 'user', content: 'turn' }]);
    expect(await stored()).toEqual([]);
  });

  it('pick up a repeat queued elsewhere when this tab saves a notice of its own', async () => {
    await loadSeeded('a');
    game().queueDmNotice('Mine.');
    await whenPersisted('a-camp');
    for (const notice of [edited, retired, edited]) await storage.addPendingDmNotice('a-camp', notice);
    // This tab's next notice is added after them, and the ones queued elsewhere come into memory, the repeat too.
    game().queueDmNotice('Mine, again.');
    await whenPersisted('a-camp');
    expect(await stored()).toEqual(['Mine.', edited, retired, edited, 'Mine, again.']);
    expect(game().pendingDmNotices).toEqual(['Mine.', 'Mine, again.', edited, retired, edited]);
  });

  const gained = 'Player gained Heroic Inspiration';
  const spent = 'Player spent Heroic Inspiration';

  it("go back ahead of those queued since when their turn is set aside, in memory and on the record, through a reload", async () => {
    await loadSeeded('a');
    game().queueDmNotice(gained);
    await whenPersisted('a-camp');
    // A turn takes the notice; its append lands (the record lets go of it), then its request fails.
    const taken = game().takeDmNotices();
    const [turn] = await game().appendTranscript([{ role: 'user', content: 'turn' }]);
    expect(await stored()).toEqual([]);
    game().queueDmNotice(spent);
    // The player's next message sets that turn aside: trimmed from the end, its notices put back.
    await game().truncateTranscriptAfter(turn.seq - 1, { putBack: taken });
    expect(game().pendingDmNotices).toEqual([gained, spent]);
    expect(await stored()).toEqual([gained, spent]);
    game().unloadCampaign();
    await game().loadCampaign('a-camp');
    expect(game().takeDmNotices()).toEqual([gained, spent]);
  });

  it('go back with none dropped as a retry: the same roll before and after the failed turn is two rolls', async () => {
    await loadSeeded('a');
    const roll = 'The player rolled Stealth on their own: 15 (12 + 3).';
    game().queueDmNotice(roll);
    const taken = game().takeDmNotices();
    const [turn] = await game().appendTranscript([{ role: 'user', content: 'turn' }]);
    game().queueDmNotice(roll);
    await game().truncateTranscriptAfter(turn.seq - 1, { putBack: [...taken, ' '] });
    expect(game().pendingDmNotices).toEqual([roll, roll]);
    expect(await stored()).toEqual([roll, roll]);
  });

  it('keep a set-aside turn when the write that trims it fails halfway (as if the tab closed), to be set aside again', async () => {
    await loadSeeded('a');
    game().queueDmNotice(gained);
    await whenPersisted('a-camp');
    // A turn takes the notice and is saved with it, then its request fails; the player spends it from the sheet.
    const taken = game().takeDmNotices();
    const notes = `Notes from the app since your last turn:\n- ${gained}`;
    const [turn] = await game().appendTranscript([
      { role: 'user', content: 'turn' },
      { role: 'system', content: notes },
    ]);
    game().queueDmNotice(spent);
    await whenPersisted('a-camp');
    // Setting the turn aside fails after the trim, at the campaign record.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db.campaigns, 'put').mockRejectedValueOnce(new Error('The tab closed.'));
    await expect(game().truncateTranscriptAfter(turn.seq - 1, { putBack: taken })).rejects.toThrow(/The tab closed/);
    // Storage holds none of that write: the turn and its notes are still in the transcript, and the record holds only
    // what was queued since. Nothing is lost.
    const tail = async () => (await storage.loadCampaignRecords('a-camp'))?.transcript.filter((m) => m.seq >= turn.seq).map((m) => m.param);
    expect(await tail()).toEqual([{ role: 'user', content: 'turn' }, { role: 'system', content: notes }]);
    expect(await stored()).toEqual([spent]);
    // Reopened, the turn is still unanswered: setting it aside again stores both notices, in order.
    game().unloadCampaign();
    await game().loadCampaign('a-camp');
    await game().truncateTranscriptAfter(turn.seq - 1, { putBack: taken });
    expect(await tail()).toEqual([]);
    expect(await stored()).toEqual([gained, spent]);
  });

  it('are stored in one place when the write of the turn that delivers them fails halfway (as if the tab closed)', async () => {
    await loadSeeded('a');
    game().queueDmNotice(gained);
    await whenPersisted('a-camp');
    const before = (await storage.loadCampaignRecords('a-camp'))?.transcript.map((m) => m.id);
    // A turn takes the notice; its write fails after the turn's messages, at the record that lets go of the notice.
    const taken = game().takeDmNotices();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db.campaigns, 'put').mockRejectedValueOnce(new Error('The tab closed.'));
    const turn = game().appendTranscript([
      { role: 'user', content: 'turn' },
      { role: 'system', content: `Notes from the app since your last turn:\n- ${taken.join('\n- ')}` },
    ]);
    await expect(turn).rejects.toThrow(/The tab closed/);
    // None of the turn is stored, and the record still holds the notice: reopened, the DM hears it once.
    expect((await storage.loadCampaignRecords('a-camp'))?.transcript.map((m) => m.id)).toEqual(before);
    expect(await stored()).toEqual([gained]);
    game().unloadCampaign();
    await game().loadCampaign('a-camp');
    expect(game().pendingDmNotices).toEqual([gained]);
    expect(game().transcript.filter((m) => JSON.stringify(m.param).includes(gained))).toEqual([]);
  });

  it("keep an unanswered turn's notes when folding a note into them fails halfway (as if the tab closed)", async () => {
    await loadSeeded('a');
    game().queueDmNotice(gained);
    await whenPersisted('a-camp');
    const notes = `Notes from the app since your last turn:\n- ${game().takeDmNotices().join('\n- ')}`;
    const [turn] = await game().appendTranscript([
      { role: 'user', content: 'turn' },
      { role: 'system', content: notes },
    ]);
    // Its request fails; Retry folds a late note into the turn's notes (trimmed and added again), and that write fails
    // after the trim and the new message, at the campaign record.
    const folded = { role: 'system' as const, content: [{ type: 'text' as const, text: notes }, { type: 'text' as const, text: 'Late moves.' }] };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db.campaigns, 'put').mockRejectedValueOnce(new Error('The tab closed.'));
    await expect(game().appendTranscript([folded], { trimAfter: turn.seq })).rejects.toThrow(/The tab closed/);
    // The turn's notes are still stored as they were, not trimmed and lost.
    const tail = async () => (await storage.loadCampaignRecords('a-camp'))?.transcript.filter((m) => m.seq >= turn.seq).map((m) => m.param);
    expect(await tail()).toEqual([{ role: 'user', content: 'turn' }, { role: 'system', content: notes }]);
    // Reopened, the fold goes through, in one write.
    game().unloadCampaign();
    await game().loadCampaign('a-camp');
    const [note] = await game().appendTranscript([folded], { trimAfter: turn.seq });
    expect(note.seq).toBe(turn.seq + 1);
    expect(await tail()).toEqual([{ role: 'user', content: 'turn' }, folded]);
    expect(game().transcript.slice(-2).map((m) => m.param)).toEqual([{ role: 'user', content: 'turn' }, folded]);
  });

  it('go back ahead of those queued since, once, when the append that took them failed (the record kept them)', async () => {
    await loadSeeded('a');
    game().queueDmNotice(gained);
    await whenPersisted('a-camp');
    const taken = game().takeDmNotices();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db.transcript, 'bulkPut').mockRejectedValueOnce(new Error('QuotaExceededError'));
    await expect(game().appendTranscript([{ role: 'user', content: 'turn' }])).rejects.toThrow(/QuotaExceededError/);
    game().queueDmNotice(spent);
    await whenPersisted('a-camp');
    expect(await stored()).toEqual([gained, spent]);
    const turn = game().transcript.at(-1);
    if (!turn) throw new Error('the unsaved turn stays in memory');
    await game().truncateTranscriptAfter(turn.seq - 1, { putBack: taken });
    expect(game().pendingDmNotices).toEqual([gained, spent]);
    expect(await stored()).toEqual([gained, spent]);
  });

  it("take another tab's copy as this tab's own when the same notice comes straight after it (a retry)", async () => {
    await loadSeeded('a');
    game().queueDmNotice('Mine.');
    await whenPersisted('a-camp');
    await storage.addPendingDmNotice('a-camp', retired);
    game().queueDmNotice(retired);
    await whenPersisted('a-camp');
    // Stored once, and held once: the stored copy isn't picked up as a second one.
    expect(await stored()).toEqual(['Mine.', retired]);
    expect(game().pendingDmNotices).toEqual(['Mine.', retired]);
  });
});

describe('one tab at a time', () => {
  it('refuses to write a campaign another tab has open at the table, and leaves storage alone', async () => {
    await loadSeeded('a');
    const { exportedAt: _before, ...before } = await storage.exportCampaignBundle('a-camp');
    vi.mocked(storage.isCampaignOpenElsewhere).mockResolvedValue(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(game().appendLog({ kind: 'player', text: 'from a stale tab' })).rejects.toThrow(storage.OPEN_ELSEWHERE_ERROR);
    await expect(game().updateCharacter((c) => ({ ...c, xp: 0 }))).rejects.toThrow(/open at the table in another tab/);
    await expect(game().appendTranscript([{ role: 'user', content: 'stale' }])).rejects.toThrow(/another tab/);

    expect(warn).toHaveBeenCalled();
    const { exportedAt: _after, ...after } = await storage.exportCampaignBundle('a-camp');
    expect(after).toEqual(before);

    // A note for the DM is only added to the stored record: the tab at the table picks it up.
    game().queueDmNotice('From the stale tab.');
    await whenPersisted('a-camp');
    expect((await storage.getCampaign('a-camp'))?.pendingDmNotices).toEqual(['From the stale tab.']);
  });

  it('drops writes queued before the campaign was replaced (another tab pulled or imported it)', async () => {
    await loadSeeded('a');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realPutLog = vi.mocked(storage.putLog).getMockImplementation();
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    vi.mocked(storage.putLog).mockImplementationOnce(async (entries) => {
      await gate;
      await realPutLog?.(entries);
    });

    const first = game().appendLog({ kind: 'player', text: 'already saving' });
    const second = game().appendLog({ kind: 'player', text: 'still queued' });
    await vi.waitFor(() => expect(storage.putLog).toHaveBeenCalled());
    emitCampaignChange({ type: 'replaced', campaignId: 'a-camp' });
    open();

    await first;
    await expect(second).rejects.toThrow(/replaced or deleted/);
    const texts = (await db.log.where('campaignId').equals('a-camp').toArray()).flatMap((e) => (e.kind === 'player' ? [e.text] : []));
    expect(texts).toContain('already saving');
    expect(texts).not.toContain('still queued');
    await vi.waitFor(() => expect(game().loading).toBe(false));
  });
});

describe('narration cut off mid-stream', () => {
  it('is settled (no longer streaming) when the campaign is opened fresh, and saved that way', async () => {
    await loadSeeded('a');
    const entry = await game().appendLog({ kind: 'dm', text: 'The cellar door', streaming: true });
    // The tab went away mid-stream: the entry was saved once, still streaming.
    game().unloadCampaign();

    await game().loadCampaign('a-camp');

    expect(game().log.find((e) => e.id === entry.id)).toMatchObject({ text: 'The cellar door', streaming: false });
    await whenPersisted('a-camp');
    expect(await db.log.get(entry.id)).toMatchObject({ text: 'The cellar door', streaming: false });
  });

  it('is left alone by a reload of the campaign this tab shows (it may still be streaming here)', async () => {
    await loadSeeded('a');
    const entry = await game().appendLog({ kind: 'dm', text: 'The cellar door', streaming: true });
    await game().reload();
    expect(game().log.find((e) => e.id === entry.id)).toMatchObject({ streaming: true });
    await game().updateLog(entry.id, { text: 'The cellar door creaks open.', streaming: false } as Partial<LogEntry>);
    expect(await db.log.get(entry.id)).toMatchObject({ text: 'The cellar door creaks open.', streaming: false });
  });

  it('is saved every few seconds while it streams', async () => {
    await loadSeeded('a');
    let clock = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const entry = await game().appendLog({ kind: 'dm', text: 'The', streaming: true });
    const patch = (text: string) => game().updateLog(entry.id, { text } as Partial<LogEntry>, { persist: false });

    await patch('The fog');
    clock += STREAM_CHECKPOINT_MS - 1;
    await patch('The fog parts');
    await whenPersisted('a-camp');
    expect(await db.log.get(entry.id)).toMatchObject({ text: 'The', streaming: true });

    clock += 1;
    await patch('The fog parts, and');
    await whenPersisted('a-camp');
    expect(await db.log.get(entry.id)).toMatchObject({ text: 'The fog parts, and', streaming: true });
    expect((await storage.getCampaign('a-camp'))?.updatedAt).toBe(game().campaign?.updatedAt);
  });
});

// ---------------------------------------------------------------------------
// Battle map (spec §6): updateCombat, loading, the hero's own move and its undo
// ---------------------------------------------------------------------------

const B6 = { x: 1, y: 5 };
const C5 = { x: 2, y: 4 };
const C7 = { x: 2, y: 6 };
const D8 = { x: 3, y: 7 };

const moveTo = (to?: GridPoint, patch: Partial<HeroMoveRequest> = {}): HeroMoveRequest => ({
  to,
  prefer: 'safest',
  dash: false,
  disengage: false,
  standUp: false,
  ...patch,
});

/** Campaign a, loaded, in a fight on the warehouse map (the hero's turn unless the state says otherwise). */
async function loadMapped(combat: CombatState = sampleMappedCombat({ heroTurn: true })) {
  const graph = await seedCampaign('a');
  await db.combat.put({ campaignId: 'a-camp', state: combat });
  await game().loadCampaign('a-camp');
  return graph;
}

/** The fixture with Bandit 1 at C5, next to the hero (B6) and Old Tam (B5): leaving it provokes (M24). */
function banditAdjacent(): CombatState {
  const state = sampleMappedCombat({ heroTurn: true });
  return { ...state, combatants: state.combatants.map((c) => (c.id === 'c-2' ? { ...c, position: C5 } : c)) };
}

/** How many times the store's state is set while `run` runs. */
async function countSets(run: () => Promise<unknown>): Promise<number> {
  let sets = 0;
  const unsubscribe = useGame.subscribe(() => (sets += 1));
  try {
    await run();
  } finally {
    unsubscribe();
  }
  return sets;
}

const heroOf = (c: CombatState | null) => c?.combatants.find((x) => x.isPlayer);
const snapshot = (before: CombatState, after: CombatState, patch: Partial<HeroMoveSnapshot> = {}): HeroMoveSnapshot => ({
  before,
  after,
  stoodUp: false,
  revealedHidden: false,
  ...patch,
});

describe('battle map: updateCombat', () => {
  it('applies a pure update to the latest combat, bumps updatedAt and persists', async () => {
    const graph = await loadMapped();
    const next = await game().updateCombat((c) => ({ ...c, round: c.round + 1 }));
    expect(next.round).toBe(3);
    expect(game().combat).toBe(next);
    expect(game().campaign?.updatedAt).toBeGreaterThan(graph.campaign.updatedAt);
    expect((await db.combat.get('a-camp'))?.state).toEqual(next);
    expect((await storage.getCampaign('a-camp'))?.updatedAt).toBe(game().campaign?.updatedAt);
  });

  it('is functional: unawaited updates each see the one before (a DM write during a player move loses nothing)', async () => {
    await loadMapped();
    const writes = Array.from({ length: 10 }, (_, i) =>
      game().updateCombat((c) => ({ ...c, round: c.round + 1, encounterName: `update ${i}` })),
    );
    expect(game().combat?.round).toBe(12);
    await Promise.all(writes);
    expect((await db.combat.get('a-camp'))?.state).toMatchObject({ round: 12, encounterName: 'update 9' });
  });

  it('skips the write when fn returns the same object', async () => {
    await loadMapped();
    const before = game().combat;
    const updatedAt = game().campaign?.updatedAt;
    vi.mocked(storage.putCombat).mockClear();
    const sets = await countSets(() => game().updateCombat((c) => c));
    expect(sets).toBe(0);
    expect(game().combat).toBe(before);
    expect(game().campaign?.updatedAt).toBe(updatedAt);
    expect(storage.putCombat).not.toHaveBeenCalled();
  });

  it('rejects without a combat or a campaign, and never ends a fight (that is setCombat(null))', async () => {
    await loadSeeded('a');
    await game().setCombat(null);
    await expect(game().updateCombat((c) => c)).rejects.toThrow('There is no combat running.');
    await game().setCombat(sampleMappedCombat());
    await expect(game().updateCombat(() => null as unknown as CombatState)).rejects.toThrow(/setCombat\(null\)/);
    expect(game().combat).toEqual(sampleMappedCombat());
    game().unloadCampaign();
    await expect(game().updateCombat((c) => c)).rejects.toThrow('No campaign is loaded.');
  });
});

describe('battle map: loading a fight', () => {
  it('reads the stored combat leniently and writes nothing back', async () => {
    const graph = await seedCampaign('a');
    const fixture = sampleMappedCombat();
    const [mira, bandit1, ...others] = fixture.combatants;
    const { conditions: _conditions, ...noConditions } = bandit1;
    const stored = {
      ...fixture,
      combatants: [{ ...mira, position: { x: 99, y: 5 } }, noConditions, ...others],
      map: { ...fixture.map, width: 100, terrain: [...(fixture.map?.terrain ?? []), { id: 't40', kind: 'lava', rects: [] }] },
    };
    await db.combat.put({ campaignId: 'a-camp', state: stored as unknown as CombatState });
    vi.mocked(storage.putCombat).mockClear();

    await game().loadCampaign('a-camp');

    const combat = game().combat;
    expect(combat?.map).toMatchObject({ width: 40, height: 12 });
    expect(combat?.map?.terrain).toHaveLength(7);
    expect(heroOf(combat)).not.toHaveProperty('position');
    expect(combat?.combatants[1].conditions).toEqual([]);
    await whenPersisted('a-camp');
    expect(storage.putCombat).not.toHaveBeenCalled();
    expect((await db.combat.get('a-camp'))?.state).toEqual(stored);
    expect((await storage.getCampaign('a-camp'))?.updatedAt).toBe(graph.campaign.updatedAt);
  });

  it('loads an old fight (no map) unchanged', async () => {
    const graph = await loadSeeded('a');
    expect(game().combat).toEqual(graph.combat);
  });
});

describe('battle map: commitHeroMove gates (spec §6.2, checked in this order)', () => {
  const busy = { phase: 'thinking' as const, activity: null, error: null, retryable: false };
  const ask = { kind: 'confirm' as const, id: 'i-1', title: 'Opportunity Attack', body: '…' };

  it('no-map: no fight, a finished fight, or a fight without a map', async () => {
    await loadSeeded('a');
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'no-map' });
    await game().setCombat({ ...sampleMappedCombat({ heroTurn: true }), active: false });
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'no-map' });
    await game().setCombat(null);
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'no-map' });
    game().unloadCampaign();
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'no-map' });
  });

  it("not-your-turn: on any other creature's turn, a hidden one included (it reads the same), before any other gate", async () => {
    await loadMapped(sampleMappedCombat());
    useGame.setState({ dm: busy, interaction: ask, activeSession: null });
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'not-your-turn' });
    await game().updateCombat((c) => ({ ...c, turnIndex: 2 })); // the Cutthroat (hidden)
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'not-your-turn' });
  });

  it('dm-busy, then interaction, then no-session, then unplaced', async () => {
    await loadMapped();
    useGame.setState({ dm: busy, interaction: ask, activeSession: null });
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'dm-busy' });
    useGame.setState({ dm: initialDmStatus });
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'interaction' });
    useGame.setState({ interaction: null });
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'no-session' });
    await game().loadCampaign('a-camp');
    await game().updateCombat((c) => ({ ...c, combatants: c.combatants.map(({ position, ...x }) => (x.isPlayer ? x : { ...x, position })) }));
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'unplaced' });
    // Nothing was written by a refused move.
    expect(game().heroMoveUndo).toEqual([]);
  });

  it('an errored DM is not busy', async () => {
    await loadMapped();
    useGame.setState({ dm: { ...initialDmStatus, phase: 'error' }, activeSession: null });
    expect(await game().commitHeroMove(moveTo(C7))).toEqual({ ok: false, block: 'no-session' });
  });

  it('stop-pending: a stop by the player blocks until the DM has answered the message that carried it', async () => {
    await loadMapped(sampleStopCombat());
    const pending = await game().commitHeroMove(moveTo({ x: 0, y: 6 }));
    expect(pending).toEqual({ ok: false, block: 'stop-pending' });

    // The player sends: the session stamps the stop with the user message's seq (stampMapTold).
    const [sent] = await game().appendTranscript([{ role: 'user', content: 'I keep moving to A7.' }]);
    await game().updateCombat((c) => ({ ...c, map: c.map && { ...c.map, stop: c.map.stop && { ...c.map.stop, toldSeq: sent.seq } } }));
    expect(await game().commitHeroMove(moveTo({ x: 0, y: 6 }))).toEqual({ ok: false, block: 'stop-pending' });
    // The request failed and the turn was set aside: the stamp points at a message that no longer exists.
    await game().truncateTranscriptAfter(sent.seq - 1);
    await game().appendTranscript([{ role: 'user', content: 'Again: I keep moving to A7.' }]);
    expect(await game().commitHeroMove(moveTo({ x: 0, y: 6 }))).toEqual({ ok: false, block: 'stop-pending' });
  });

  it('a stop from an earlier round is stale and no longer blocks', () => {
    const state = sampleStopCombat();
    const stale = { ...state, round: 4 };
    expect(pendingPlayerStop(state, [])).toBe(state.map?.stop);
    expect(pendingPlayerStop(stale, [])).toBeNull();
  });

  it("refused: the engine's refusal is passed through and nothing changes", async () => {
    await loadMapped();
    const before = game().combat;
    const result = await game().commitHeroMove(moveTo({ x: 15, y: 11 })); // far beyond 30 ft
    expect(result).toMatchObject({ ok: false, block: 'refused', refusal: { code: 'too-far' } });
    expect(game().combat).toBe(before);
    expect(game().heroMoveUndo).toEqual([]);
  });
});

describe('battle map: commitHeroMove writes', () => {
  it('one set and one persist chain per move; the move can be undone', async () => {
    await loadMapped();
    const before = game().combat;
    vi.mocked(storage.putCombat).mockClear();
    vi.mocked(storage.putCharacter).mockClear();
    let result: HeroMoveResult | undefined;
    const sets = await countSets(async () => {
      result = await game().commitHeroMove(moveTo(C7));
    });
    expect(sets).toBe(1);
    expect(result).toMatchObject({ ok: true, outcome: { status: 'moved', move: { by: 'player', from: B6, to: C7, costFt: 5 } } });
    expect(heroOf(game().combat)?.position).toEqual(C7);
    expect(storage.putCombat).toHaveBeenCalledTimes(1);
    expect(storage.putCharacter).not.toHaveBeenCalled();
    expect((await db.combat.get('a-camp'))?.state).toEqual(game().combat);
    expect(game().heroMoveUndo).toEqual([snapshot(before as CombatState, game().combat as CombatState)]);
    expect(canUndoHeroMove(game())).toBe(true);
  });

  it("a move to the square the hero is on writes nothing and adds no undo step (spec §3.10)", async () => {
    await loadMapped();
    const before = game().combat;
    vi.mocked(storage.putCombat).mockClear();
    let result: HeroMoveResult | undefined;
    const sets = await countSets(async () => {
      result = await game().commitHeroMove(moveTo(B6));
    });
    expect(result).toMatchObject({ ok: true, outcome: { status: 'moved', move: { path: [] } } });
    expect(sets).toBe(0);
    expect(game().combat).toBe(before);
    expect(storage.putCombat).not.toHaveBeenCalled();
    expect(game().heroMoveUndo).toEqual([]);
  });

  it('standing up writes the Character (Prone removed) before the combat', async () => {
    await loadMapped();
    await game().updateCharacter((c) => ({ ...c, conditions: [{ id: 'prone' }] }));
    vi.mocked(storage.putCombat).mockClear();
    vi.mocked(storage.putCharacter).mockClear();

    const result = await game().commitHeroMove(moveTo(undefined, { standUp: true }));

    expect(result).toMatchObject({ ok: true, outcome: { heroStoodUp: true } });
    expect(game().character?.conditions).toEqual([]);
    expect(storage.putCharacter).toHaveBeenCalledTimes(1);
    expect(storage.putCombat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(storage.putCharacter).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(storage.putCombat).mock.invocationCallOrder[0]);
    expect((await db.characters.get('a-char'))?.conditions).toEqual([]);
    expect(game().heroMoveUndo.at(-1)?.stoodUp).toBe(true);
  });

  it("a move that leaves an enemy's reach stops there, and the next one waits for the DM's reply", async () => {
    await loadMapped(banditAdjacent());
    const first = await game().commitHeroMove(moveTo(D8));
    expect(first).toMatchObject({
      ok: true,
      outcome: { status: 'stopped', stoppedFor: { kind: 'opportunity-attack', reactorIds: ['c-2'] } },
    });
    expect(heroOf(game().combat)?.position).toEqual(B6);
    expect(game().combat?.map?.stop).toMatchObject({ by: 'player', moverId: 'c-1', destination: D8 });
    expect(await game().commitHeroMove(moveTo(D8))).toEqual({ ok: false, block: 'stop-pending' });

    const [sent] = await game().appendTranscript([{ role: 'user', content: 'I keep moving to D8.' }]);
    await game().updateCombat((c) => ({ ...c, map: c.map && { ...c.map, stop: c.map.stop && { ...c.map.stop, toldSeq: sent.seq } } }));
    expect(await game().commitHeroMove(moveTo(D8))).toEqual({ ok: false, block: 'stop-pending' });
    await game().appendTranscript([{ role: 'assistant', content: [{ type: 'text', text: 'The bandit lunges and misses.' }] }]);

    const second = await game().commitHeroMove(moveTo(D8));
    expect(second).toMatchObject({ ok: true, outcome: { status: 'moved', move: { from: B6, to: D8, costFt: 10 } } });
    expect(game().combat?.combatants.find((c) => c.id === 'c-2')?.reactionUsed).toBe(true);
  });
});

describe('battle map: undoHeroMove', () => {
  it('restores the combat from before the move by identity, newest first, one move per call', async () => {
    await loadMapped();
    const c0 = game().combat as CombatState;
    const c1 = { ...c0, round: 5 };
    const c2 = { ...c1, round: 6 };
    useGame.setState({ combat: c2, heroMoveUndo: [snapshot(c0, c1), snapshot(c1, c2)] });

    expect(await game().undoHeroMove()).toBe(true);
    expect(game().combat).toBe(c1);
    expect(game().heroMoveUndo).toEqual([snapshot(c0, c1)]);
    expect(canUndoHeroMove(game())).toBe(true);
    expect(await game().undoHeroMove()).toBe(true);
    expect(game().combat).toBe(c0);
    expect((await db.combat.get('a-camp'))?.state).toEqual(c0);
    expect(game().heroMoveUndo).toEqual([]);
    expect(canUndoHeroMove(game())).toBe(false);
    expect(await game().undoHeroMove()).toBe(false);
  });

  it('re-adds Prone after undoing a stand-up without overwriting a later sheet edit (Character first)', async () => {
    await loadMapped();
    const c0 = game().combat as CombatState;
    const c1 = { ...c0, round: 5 };
    useGame.setState({ combat: c1, heroMoveUndo: [snapshot(c0, c1, { stoodUp: true })] });
    await game().updateCharacter((c) => ({ ...c, hp: { ...c.hp, current: 3 } }));
    vi.mocked(storage.putCombat).mockClear();
    vi.mocked(storage.putCharacter).mockClear();

    expect(await game().undoHeroMove()).toBe(true);

    expect(game().character?.conditions.map((c) => c.id)).toEqual(['prone']);
    expect(game().character?.hp.current).toBe(3);
    expect(vi.mocked(storage.putCharacter).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(storage.putCombat).mock.invocationCallOrder[0]);
    expect((await db.characters.get('a-char'))?.conditions.map((c) => c.id)).toEqual(['prone']);
  });

  it('is refused once anything else wrote the combat (the <game_state> stamp at send, a DM tool)', async () => {
    await loadMapped();
    const c0 = game().combat as CombatState;
    const c1 = { ...c0, round: 5 };
    useGame.setState({ combat: c1, heroMoveUndo: [snapshot(c0, c1)] });
    await game().updateCombat((c) => ({ ...c, map: c.map && { ...c.map } })); // the stamp
    expect(canUndoHeroMove(game())).toBe(false);
    expect(await game().undoHeroMove()).toBe(false);

    useGame.setState({ combat: c1, heroMoveUndo: [snapshot(c0, c1)] });
    await game().setCombat({ ...c1, round: 6 }); // a DM tool
    expect(await game().undoHeroMove()).toBe(false);
    expect(game().combat?.round).toBe(6);
  });

  it('is refused while the DM is busy or asks something, and for a move that ran into something hidden', async () => {
    await loadMapped();
    const c0 = game().combat as CombatState;
    const c1 = { ...c0, round: 5 };
    useGame.setState({ combat: c1, heroMoveUndo: [snapshot(c0, c1)], dm: { ...initialDmStatus, phase: 'tool' } });
    expect(await game().undoHeroMove()).toBe(false);
    useGame.setState({ dm: initialDmStatus, interaction: { kind: 'confirm', id: 'i-1', title: 'Opportunity Attack', body: '…' } });
    expect(await game().undoHeroMove()).toBe(false);
    useGame.setState({ interaction: null, heroMoveUndo: [snapshot(c0, c1, { revealedHidden: true })] });
    expect(canUndoHeroMove(game())).toBe(false);
    expect(await game().undoHeroMove()).toBe(false);
    expect(game().combat).toBe(c1);
  });

  it("can't undo a move that ran into something hidden, so moving and undoing can't probe (C24, D49)", async () => {
    const state = sampleMappedCombat({ heroTurn: true });
    // The Cutthroat (hidden) stands on C6, in the way of the route the player sees: B6 → C6 → D6.
    await loadMapped({ ...state, combatants: state.combatants.map((c) => (c.id === 'c-5' ? { ...c, position: { x: 2, y: 5 } } : c)) });

    const result = await game().commitHeroMove(moveTo({ x: 3, y: 5 }));

    expect(result).toMatchObject({ ok: true, outcome: { status: 'stopped', stoppedFor: { kind: 'unseen' }, revealedHidden: true } });
    expect(heroOf(game().combat)?.position).toEqual(B6);
    expect(game().heroMoveUndo.at(-1)?.revealedHidden).toBe(true);
    expect(canUndoHeroMove(game())).toBe(false);
    expect(await game().undoHeroMove()).toBe(false);
  });

  it('undoes a real move, and a new move after an outside write starts a fresh stack', async () => {
    await loadMapped();
    const start = game().combat;
    await game().commitHeroMove(moveTo(C7));
    expect(await game().undoHeroMove()).toBe(true);
    expect(game().combat).toBe(start);
    expect(heroOf(game().combat)?.position).toEqual(B6);

    await game().commitHeroMove(moveTo(C7));
    await game().updateCombat((c) => ({ ...c })); // stamped at send
    await game().commitHeroMove(moveTo(D8));
    expect(game().heroMoveUndo).toHaveLength(1);
    expect(await game().undoHeroMove()).toBe(true);
    expect(await game().undoHeroMove()).toBe(false);
    expect(heroOf(game().combat)?.position).toEqual(C7);
  });
});

describe('battle map: hero move undo stack', () => {
  it('starts empty and clears on load, on unload and when a DM run starts (a busy setDmStatus)', async () => {
    expect(game().heroMoveUndo).toEqual([]);
    await loadMapped();
    expect(game().heroMoveUndo).toEqual([]);
    const c0 = game().combat as CombatState;
    const stack = [snapshot(c0, { ...c0 })];

    useGame.setState({ heroMoveUndo: stack });
    game().setDmStatus({ phase: 'idle', activity: null });
    game().setDmStatus({ phase: 'error', error: 'Overloaded' });
    expect(game().heroMoveUndo).toBe(stack);
    game().setDmStatus({ phase: 'thinking', activity: 'The DM is thinking…' });
    expect(game().heroMoveUndo).toEqual([]);
    game().setDmStatus({ phase: 'idle', activity: null, error: null });

    useGame.setState({ heroMoveUndo: stack });
    await game().reload();
    expect(game().heroMoveUndo).toEqual([]);

    useGame.setState({ heroMoveUndo: stack });
    game().unloadCampaign();
    expect(game().heroMoveUndo).toEqual([]);
  });

  it('canUndoHeroMove: only while the newest move is still the combat, the DM is idle and nothing is asked', () => {
    const before = sampleMappedCombat({ heroTurn: true });
    const after = sampleMappedCombat({ heroTurn: true });
    const idle = { ...game(), combat: after, heroMoveUndo: [snapshot(before, after)] };
    expect(canUndoHeroMove({ ...idle, heroMoveUndo: [] })).toBe(false);
    expect(canUndoHeroMove(idle)).toBe(true);
    expect(canUndoHeroMove({ ...idle, dm: { ...idle.dm, phase: 'error' } })).toBe(true);
    // Any later write (the <game_state> stamp at send, a DM tool) replaces the combat object.
    expect(canUndoHeroMove({ ...idle, combat: sampleMappedCombat({ heroTurn: true }) })).toBe(false);
    expect(canUndoHeroMove({ ...idle, dm: { ...idle.dm, phase: 'thinking' } })).toBe(false);
    expect(canUndoHeroMove({ ...idle, interaction: { kind: 'confirm', id: 'i-1', title: 'Opportunity Attack', body: '…' } })).toBe(false);
    expect(canUndoHeroMove({ ...idle, heroMoveUndo: [snapshot(before, after, { revealedHidden: true })] })).toBe(false);
  });

  it('heroMoveBlock mirrors the gates for display (the UI never needs to guess)', async () => {
    await loadMapped();
    expect(heroMoveBlock(game())).toBeNull();
    useGame.setState({ dm: { ...initialDmStatus, phase: 'streaming' } });
    expect(heroMoveBlock(game())).toBe('dm-busy');
  });
});

describe('shared campaigns (A9)', () => {
  /** Campaign a with two heroes, shared from this device (seated on `seat`); the live session is a-sess-2. */
  function share(seat = 'a-char', overrides: Parameters<typeof shareRecord>[0] = {}): void {
    const file = sharedHead({
      campaignId: 'a-camp',
      heroes: [
        { id: 'a-char', name: 'Mira Voss' },
        { id: 'a-char-2', name: 'Linnet Corbie' },
      ],
      seats: { 'device-a': seat },
      live: { sessionId: 'a-sess-2', turns: [2] },
    });
    writeShare('a-camp', shareRecord({ branch: 'party-a-camp', seat, file, sharedSeq: 3, ...overrides }));
  }

  afterEach(() => {
    setSharedWriteBlock('a-camp', null);
  });

  it('refreshLoadedCampaign keeps focus, never sets loading, resets an error status and refuses a write from the old copy', async () => {
    await loadSeeded('a', { secondHero: {} });
    share();
    game().focusHero('a-char-2');
    useGame.setState({ dm: { phase: 'error', activity: null, error: 'Overloaded.', retryable: true } });
    const loading: boolean[] = [];
    const unsubscribe = useGame.subscribe((state) => loading.push(state.loading));

    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const applied = runCampaignTask('a-camp', async () => {
      await gate;
      await db.campaigns.update('a-camp', { name: 'Renamed on the other device' });
      await refreshLoadedCampaign('a-camp', 'a-char');
    });
    // Made from the copy on screen while the move was being stored.
    const stale = game().updateCampaign({ tension: 7 });
    release();
    await applied;
    await expect(stale).rejects.toThrow(`Couldn't save the campaign: ${SHARED_REPLACED}`);
    unsubscribe();

    expect(loading).not.toContain(true);
    expect(game().character?.id).toBe('a-char-2');
    expect(game().campaign?.name).toBe('Renamed on the other device');
    expect(game().campaign?.tension).not.toBe(7);
    expect((await db.campaigns.get('a-camp'))?.tension).not.toBe(7);
    expect(game().dm).toEqual(initialDmStatus);
    // Writes made after the refresh go through.
    await game().updateCampaign({ tension: 2 });
    expect((await db.campaigns.get('a-camp'))?.tension).toBe(2);
  });

  it('refreshLoadedCampaign focuses the seat when the hero in focus left, and does nothing for another campaign', async () => {
    await loadSeeded('a', { secondHero: {} });
    share('a-char-2');
    await refreshLoadedCampaign('b-camp', null);
    useGame.setState({ character: null });
    await runCampaignTask('a-camp', () => refreshLoadedCampaign('a-camp', 'a-char-2'));
    expect(game().character?.id).toBe('a-char-2');
  });

  it('the write block refuses writes with its words; a campaign that isn\'t shared has none', async () => {
    await loadSeeded('a', { secondHero: {} });
    share();
    const words = 'Changes wait until the latest moves have arrived from GitHub.';
    setSharedWriteBlock('a-camp', words);
    const stored = (await db.campaigns.get('a-camp'))?.tension;
    await expect(game().updateCampaign({ tension: 9 })).rejects.toThrow(`Couldn't save the campaign: ${words}`);
    expect((await db.campaigns.get('a-camp'))?.tension).toBe(stored);
    setSharedWriteBlock('a-camp', null);
    await game().updateCampaign({ tension: 9 });
    expect((await db.campaigns.get('a-camp'))?.tension).toBe(9);
  });

  it('markSharedWrite follows the writes of a shared campaign only', async () => {
    const heard: string[] = [];
    const stop = onSharedWrite((id) => heard.push(id));
    await loadSeeded('b');
    await game().updateCampaign({ tension: 1 });
    expect(heard).toEqual([]);
    expect(readShare('b-camp')).toBeNull();

    await loadSeeded('a', { secondHero: {} });
    share();
    await game().updateCampaign({ tension: 1 });
    await game().appendLog({ kind: 'system', text: 'A note.', level: 'info' });
    stop();
    expect(heard).toEqual(['a-camp', 'a-camp']);
    expect(readShare('a-camp')?.dirty).toBe(2);
  });

  it('keeps createdAt increasing when the clock is behind the last row (shared only)', async () => {
    await loadSeeded('a', { secondHero: {} });
    share();
    const lastRow = Math.max(game().transcript.at(-1)?.createdAt ?? 0, game().log.at(-1)?.createdAt ?? 0);
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const [message] = await game().appendTranscript([{ role: 'user', content: 'Mira Voss lights the lamp.' }]);
    expect(message.createdAt).toBe(lastRow + 1);
    const entry = await game().appendLog({ kind: 'system', text: 'A note.', level: 'info' });
    expect(entry.createdAt).toBe(lastRow + 2);

    await loadSeeded('b');
    const [solo] = await game().appendTranscript([{ role: 'user', content: 'Mira Voss waits.' }]);
    expect(solo.createdAt).toBe(1_000);
  });

  it('trims note the shared rows they reach (truncateTranscriptAfter and appendTranscript with trimAfter)', async () => {
    await loadSeeded('a', { secondHero: {} });
    share();
    await game().truncateTranscriptAfter(1);
    expect(readShare('a-camp')?.trimFrom).toBe(2);
    updateShare('a-camp', { trimFrom: null });
    await game().appendTranscript([{ role: 'user', content: 'Mira Voss tries again.' }], { trimAfter: 1 });
    expect(readShare('a-camp')?.trimFrom).toBe(2);
  });

  it('markLevelUpReady marks the seat at the hero\'s level, once, for a shared campaign only', async () => {
    await loadSeeded('a', { secondHero: {} });
    await game().markLevelUpReady('a-char-2');
    expect(game().campaign?.party?.[1].levelUpAt).toBeUndefined();

    share();
    const level = characterLevel(game().party[1]);
    await game().markLevelUpReady('a-char-2');
    expect(game().campaign?.party?.[1]).toEqual({ characterId: 'a-char-2', levelUpAt: level });
    expect((await db.campaigns.get('a-camp'))?.party?.[1]).toEqual({ characterId: 'a-char-2', levelUpAt: level });
    const updatedAt = game().campaign?.updatedAt;
    await game().markLevelUpReady('a-char-2');
    expect(game().campaign?.updatedAt).toBe(updatedAt);
  });

  it("Away then Back keeps the seat's levelUpAt: it clears only when the hero's level moves past it", async () => {
    await loadSeeded('a', { secondHero: {} });
    await game().setCombat(null);
    share();
    await game().markLevelUpReady('a-char-2');
    const level = characterLevel(game().party[1]);
    await game().setAway('a-char-2', true);
    expect(game().campaign?.party?.[1]).toEqual({ characterId: 'a-char-2', away: true, levelUpAt: level });
    await game().setAway('a-char-2', false);
    expect(game().campaign?.party?.[1]).toEqual({ characterId: 'a-char-2', levelUpAt: level });
    expect((await db.campaigns.get('a-camp'))?.party?.[1]).toEqual({ characterId: 'a-char-2', levelUpAt: level });
  });

  it('a shared load skips the book restore and focuses the seat; queueCampaignNotice skips it', async () => {
    const placeholder = importedPlaceholder(GLOAMWOOD_TITLE);
    const ember = EXPECTED_MERGED.classes.find((c) => c.id === 'srd:class:fighter')?.subclasses.find((x) => x.name === 'Ember Warden');
    const def = ember?.features[0];
    if (!def?.ref) throw new Error('fixture changed');
    const pulled = { id: 'f-ember', name: 'Ember Ward', source: 'subclass' as const, description: placeholder, ref: { ...def.ref, redacted: true as const } };
    await seedCampaign('a', { secondHero: {}, character: { features: [...sampleCharacter().features, pulled] } });
    share('a-char-2');
    const calls = libraryLookup.calls;
    await game().loadCampaign('a-camp');
    await whenPersisted();
    expect(game().character?.id).toBe('a-char-2');
    expect(libraryLookup.calls).toBe(calls);
    expect(game().party[0].features.find((f) => f.id === 'f-ember')?.description).toBe(placeholder);

    game().unloadCampaign();
    const before = (await db.campaigns.get('a-camp'))?.pendingDmNotices;
    await queueCampaignNotice('a-camp', 'The Library changed.');
    expect((await db.campaigns.get('a-camp'))?.pendingDmNotices).toEqual(before);
  });
});

