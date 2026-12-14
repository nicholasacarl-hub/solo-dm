import { describe, expect, it } from 'vitest';
import type { Campaign, Combatant, CombatState } from '@/types';
import { sampleCampaign, sampleCharacter, sampleParty, samplePartyCampaign, samplePartyCombat, sampleSecondHero } from '@/test/fixtures';
import {
  awaitingSecondHero,
  findHero,
  heroIds,
  heroName,
  heroRow,
  inSeatOrder,
  isAway,
  isDead,
  MAX_HEROES,
  normalizeParty,
  sheetOf,
  sheetsOf,
  withLeadSeat,
  withoutParty,
  xpShares,
} from './party';

const row = (combat: CombatState, id: string): Combatant => {
  const found = combat.combatants.find((c) => c.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};

describe('seats (Campaign.party)', () => {
  it('heroIds: the one hero without seats, the seats in order with two, none while waiting with no hero', () => {
    expect(heroIds(sampleCampaign())).toEqual(['char-1']);
    expect(heroIds(samplePartyCampaign())).toEqual(['char-1', 'char-2']);
    expect(heroIds(samplePartyCampaign({ party: [{ characterId: 'char-2' }, { characterId: 'char-1' }] }))).toEqual(['char-2', 'char-1']);
    // Made for two, no hero built yet.
    expect(heroIds(sampleCampaign({ characterId: null, party: [] }))).toEqual([]);
    // Made for two, the first hero built: that hero's seat.
    expect(heroIds(sampleCampaign({ party: [{ characterId: 'char-1' }] }))).toEqual(['char-1']);
    expect(heroIds(sampleCampaign({ characterId: null }))).toEqual([]);
    expect(heroIds(null)).toEqual([]);
    expect(MAX_HEROES).toBe(2);
  });

  it('inSeatOrder: the sheets in seat order, a sheet without a seat left out', () => {
    const [mira, linnet] = sampleParty();
    expect(inSeatOrder(samplePartyCampaign(), [linnet, mira]).map((c) => c.id)).toEqual(['char-1', 'char-2']);
    expect(inSeatOrder(samplePartyCampaign(), [mira, null, undefined]).map((c) => c.id)).toEqual(['char-1']);
    expect(inSeatOrder(sampleCampaign(), [mira, linnet]).map((c) => c.id)).toEqual(['char-1']);
    expect(inSeatOrder(sampleCampaign({ characterId: null }), [mira])).toEqual([]);
  });

  it('awaitingSecondHero: a campaign made for two with fewer than two seats', () => {
    expect(awaitingSecondHero(sampleCampaign({ characterId: null, party: [] }))).toBe(true);
    expect(awaitingSecondHero(sampleCampaign({ party: [{ characterId: 'char-1' }] }))).toBe(true);
    expect(awaitingSecondHero(samplePartyCampaign())).toBe(false);
    expect(awaitingSecondHero(sampleCampaign())).toBe(false);
    expect(awaitingSecondHero(null)).toBe(false);
  });

  it('isAway: only a seat marked away, never with one hero', () => {
    const campaign = samplePartyCampaign({ party: [{ characterId: 'char-1' }, { characterId: 'char-2', away: true }] });
    expect(isAway(campaign, 'char-2')).toBe(true);
    expect(isAway(campaign, 'char-1')).toBe(false);
    expect(isAway(samplePartyCampaign(), 'char-2')).toBe(false);
    expect(isAway(sampleCampaign(), 'char-1')).toBe(false);
    expect(isAway(null, 'char-1')).toBe(false);
  });

  it('withLeadSeat: the first seat names the new lead (its away mark kept), or a first seat when there is none', () => {
    expect(withLeadSeat([{ characterId: 'char-1' }, { characterId: 'char-2' }], 'char-9')).toEqual([{ characterId: 'char-9' }, { characterId: 'char-2' }]);
    expect(withLeadSeat([], 'char-9')).toEqual([{ characterId: 'char-9' }]);
  });

  it('withoutParty: "start without them" leaves no party key', () => {
    const solo = withoutParty(sampleCampaign({ party: [{ characterId: 'char-1' }] }));
    expect('party' in solo).toBe(false);
    expect(solo).toEqual(sampleCampaign());
    expect(heroIds(solo)).toEqual(['char-1']);
  });
});

describe('heroes', () => {
  it('heroName: the trimmed name, or "The hero" when it is blank', () => {
    expect(heroName(sampleSecondHero({ name: '  Linnet Corbie ' }))).toBe('Linnet Corbie');
    expect(heroName(sampleCharacter({ name: '   ' }))).toBe('The hero');
  });

  it('isDead: by the death saves, or at Exhaustion 6 (srd:condition:exhaustion: "You die if your Exhaustion level is 6.")', () => {
    const hero = sampleCharacter();
    expect(isDead(hero)).toBe(false);
    expect(isDead({ ...hero, deathSaves: { successes: 0, failures: 3, stable: false, dead: true } })).toBe(true);
    expect(isDead({ ...hero, exhaustion: 6 })).toBe(true);
    // Alive otherwise: Exhaustion 5, or dying with failures short of three.
    expect(isDead({ ...hero, exhaustion: 5 })).toBe(false);
    const dying = sampleCharacter({ hp: { max: 17, current: 0, temp: 0 }, deathSaves: { successes: 1, failures: 2, stable: false, dead: false } });
    expect(isDead(dying)).toBe(false);
  });

  it('findHero: the full name (any case and spacing), else a first name only one hero has', () => {
    const party = sampleParty();
    expect(findHero(party, 'Linnet Corbie')?.id).toBe('char-2');
    expect(findHero(party, '  linnet   CORBIE ')?.id).toBe('char-2');
    expect(findHero(party, 'mira')?.id).toBe('char-1');
    expect(findHero(party, 'Linnet')?.id).toBe('char-2');
    // A first name both heroes have says neither.
    const namesakes = [sampleCharacter(), sampleSecondHero({ name: 'Mira Corbie' })];
    expect(findHero(namesakes, 'Mira')).toBeNull();
    expect(findHero(namesakes, 'Mira Corbie')?.id).toBe('char-2');
    // An unknown or empty name finds nobody.
    expect(findHero(party, 'Rook')).toBeNull();
    expect(findHero(party, '  ')).toBeNull();
  });

  it('sheetsOf: one sheet, both sheets or none', () => {
    const party = sampleParty();
    expect(sheetsOf(party[0])).toEqual([party[0]]);
    expect(sheetsOf(party)).toBe(party);
    expect(sheetsOf(null)).toEqual([]);
  });
});

describe('the fight', () => {
  it('heroRow: with one hero the row without an id; with two, by id; an away hero has none', () => {
    const solo = { ...samplePartyCombat(), combatants: samplePartyCombat().combatants.filter((c) => c.id !== 'c-10').map((c) => ({ ...c, characterId: undefined })) };
    expect(heroRow(solo)?.id).toBe('c-1');
    expect(heroRow(solo, 'char-1')?.id).toBe('c-1');
    const both = samplePartyCombat();
    expect(heroRow(both, 'char-1')?.id).toBe('c-1');
    expect(heroRow(both, 'char-2')?.id).toBe('c-10');
    // Linnet away: the fight has only Mira's row.
    const without = { ...both, combatants: both.combatants.filter((c) => c.id !== 'c-10') };
    expect(heroRow(without, 'char-2')).toBeUndefined();
  });

  it("sheetOf: the sheet a hero row plays (one hero: the one sheet); a creature's row plays none", () => {
    const combat = samplePartyCombat();
    const party = sampleParty();
    expect(sheetOf(row(combat, 'c-1'), party)?.id).toBe('char-1');
    expect(sheetOf(row(combat, 'c-10'), party)?.id).toBe('char-2');
    expect(sheetOf(row(combat, 'c-2'), party)).toBeUndefined();
    expect(sheetOf({ ...row(combat, 'c-1'), characterId: undefined }, [party[0]])?.id).toBe('char-1');
    expect(sheetOf({ ...row(combat, 'c-10'), characterId: 'char-9' }, party)).toBeUndefined();
  });
});

describe('normalizeParty (a save read leniently)', () => {
  const lead = (party: unknown, characterId: string | null = 'char-1'): Campaign =>
    ({ ...sampleCampaign({ characterId }), party }) as Campaign;
  const both = ['char-1', 'char-2'];

  it('drops a seat without a sheet, puts the lead first and keeps at most two seats', () => {
    expect(normalizeParty(lead([{ characterId: 'char-1' }, { characterId: 'char-3' }]), both).party).toEqual([{ characterId: 'char-1' }]);
    expect(normalizeParty(lead([{ characterId: 'char-2' }, { characterId: 'char-1' }]), both).party).toEqual([{ characterId: 'char-1' }, { characterId: 'char-2' }]);
    const three = lead([{ characterId: 'char-1' }, { characterId: 'char-2' }, { characterId: 'char-3' }]);
    expect(normalizeParty(three, [...both, 'char-3']).party).toEqual([{ characterId: 'char-1' }, { characterId: 'char-2' }]);
    // A repeated seat goes; a seat that isn't a seat goes.
    expect(normalizeParty(lead([{ characterId: 'char-1' }, { characterId: 'char-1' }, 'char-2', { characterId: '' }]), both).party).toEqual([{ characterId: 'char-1' }]);
  });

  it('never leaves both heroes away, nor a lone seat away', () => {
    const away = lead([{ characterId: 'char-1', away: true }, { characterId: 'char-2', away: true }]);
    expect(normalizeParty(away, both).party).toEqual([{ characterId: 'char-1' }, { characterId: 'char-2', away: true }]);
    expect(normalizeParty(lead([{ characterId: 'char-1', away: true }]), ['char-1']).party).toEqual([{ characterId: 'char-1' }]);
    // One hero away stays away; an away mark that isn't true is no mark.
    expect(normalizeParty(lead([{ characterId: 'char-1' }, { characterId: 'char-2', away: true }]), both).party).toEqual([
      { characterId: 'char-1' },
      { characterId: 'char-2', away: true },
    ]);
    expect(normalizeParty(lead([{ characterId: 'char-1' }, { characterId: 'char-2', away: 'yes' }]), both).party).toEqual([{ characterId: 'char-1' }, { characterId: 'char-2' }]);
  });

  it("keeps a seat's levelUpAt only as a level from 1 to 19, also on a lone seat that loses its away mark", () => {
    for (const levelUpAt of [1, 7, 19]) {
      expect(normalizeParty(lead([{ characterId: 'char-1' }, { characterId: 'char-2', levelUpAt }]), both).party).toEqual([
        { characterId: 'char-1' },
        { characterId: 'char-2', levelUpAt },
      ]);
    }
    for (const levelUpAt of [0, 20, 2.5, '3', null, -1]) {
      expect(normalizeParty(lead([{ characterId: 'char-1', levelUpAt }, { characterId: 'char-2' }]), both).party).toEqual([
        { characterId: 'char-1' },
        { characterId: 'char-2' },
      ]);
    }
    expect(normalizeParty(lead([{ characterId: 'char-1', away: true, levelUpAt: 4 }]), ['char-1']).party).toEqual([{ characterId: 'char-1', levelUpAt: 4 }]);
    expect(normalizeParty(lead([{ characterId: 'char-2', away: true, levelUpAt: 3 }, { characterId: 'char-1', away: true }]), both).party).toEqual([
      { characterId: 'char-1' },
      { characterId: 'char-2', away: true, levelUpAt: 3 },
    ]);
  });

  it('reads a party that is not a list as the lead alone, and a waiting campaign keeps its empty seats', () => {
    expect(normalizeParty(lead('char-2'), both).party).toEqual([{ characterId: 'char-1' }]);
    expect(normalizeParty(lead({ characterId: 'char-2' }), both).party).toEqual([{ characterId: 'char-1' }]);
    expect(normalizeParty(lead([], null), []).party).toEqual([]);
  });

  it('gives each sheet a seat when a save without a party key carries two, and leaves a one-hero save as it is', () => {
    const noKey = sampleCampaign();
    expect(normalizeParty(noKey, both).party).toEqual([{ characterId: 'char-1' }, { characterId: 'char-2' }]);
    expect(normalizeParty(noKey, ['char-1'])).toBe(noKey);
    expect(normalizeParty(noKey, [])).toBe(noKey);
  });

  it('reads a party of null (a hand-edited save) as no party key', () => {
    const solo = normalizeParty(lead(null), ['char-1']);
    expect(solo).not.toHaveProperty('party');
    expect(awaitingSecondHero(solo)).toBe(false);
    expect(normalizeParty(lead(null), both).party).toEqual([{ characterId: 'char-1' }, { characterId: 'char-2' }]);
  });
});

describe('xpShares (srd:rule:experience-points: "characters earn Experience Points (XP), which are awarded by the Game Master")', () => {
  const hero = (id: string, extra: { fought?: boolean; away?: boolean; dead?: boolean } = {}) => ({ id, fought: true, away: false, dead: false, ...extra });

  it('splits the award evenly between the living heroes who fought, rounded down (srd:rule:round-down: "Whenever you divide or multiply a number in the game, round down if you end up with a fraction")', () => {
    expect(xpShares(301, [hero('char-1'), hero('char-2')])).toEqual({ share: 150, ids: ['char-1', 'char-2'] });
  });

  it('gives a hero who was away the same share: with one hero fighting, both get the whole award', () => {
    expect(xpShares(300, [hero('char-1'), hero('char-2', { fought: false, away: true })])).toEqual({ share: 300, ids: ['char-1', 'char-2'] });
  });

  it("gives a dead hero nothing and doesn't count one: the living hero gets the whole award", () => {
    expect(xpShares(300, [hero('char-1'), hero('char-2', { dead: true })])).toEqual({ share: 300, ids: ['char-1'] });
    // A hero who neither fought nor was away gets nothing.
    expect(xpShares(300, [hero('char-1'), hero('char-2', { fought: false })])).toEqual({ share: 300, ids: ['char-1'] });
  });

  it('is null when no hero who fought lives', () => {
    expect(xpShares(300, [hero('char-1', { dead: true }), hero('char-2', { fought: false, away: true })])).toBeNull();
    expect(xpShares(300, [])).toBeNull();
  });
});
