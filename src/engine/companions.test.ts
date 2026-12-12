import { describe, expect, it } from 'vitest';
import { sampleCampaign, sampleCompanions } from '@/test/fixtures';
import type { ActiveCondition, Combatant, CombatState, Companion } from '@/types';
import {
  changeCompanionConditions,
  companionCombatant,
  companionConditionsNaming,
  companionInFight,
  companionInitiative,
  companionText,
  createCompanion,
  damageCompanion,
  exhaustionOf,
  findCompanion,
  healCompanion,
  longRestCompanions,
  partyLine,
  partyView,
  readCompanions,
  stackedExhaustion,
  withCompanions,
  writeBackCompanions,
} from './companions';

/** Brindle (SRD 5.2.1 Mastiff: AC 12, HP 5, initiative +2), from the fixture, with changes. */
const brindle = (over: Partial<Companion> = {}): Companion => ({ ...sampleCompanions()[0], ...over });
/** Sella (SRD 5.2.1 Guard: AC 16, HP 11, initiative +1), from the fixture, with changes. */
const sella = (over: Partial<Companion> = {}): Companion => ({ ...sampleCompanions()[1], ...over });
/** Tam (SRD 5.2.1 Commoner: AC 10, HP 4, initiative +0), down at 0 HP, without map stats. */
const tam = (over: Partial<Companion> = {}): Companion => ({
  id: 'comp-3',
  name: 'Tam',
  statBlockId: 'srd:monster:commoner',
  statBlockName: 'Commoner',
  ac: 10,
  initiativeBonus: 0,
  hp: { max: 4, current: 0, temp: 0 },
  conditions: [],
  ...over,
});

const hero: Combatant = {
  id: 'c-1',
  name: 'Mira Voss',
  side: 'player',
  isPlayer: true,
  initiative: 17,
  initiativeBonus: 2,
  ac: 12,
  conditions: [],
  defeated: false,
};
/** A fight of the hero and these rows (active unless told otherwise). */
const fight = (rows: Combatant[], active = true): CombatState => ({
  active,
  round: 1,
  turnIndex: 0,
  combatants: [hero, ...rows],
  startedAt: 1,
});
/** One entry read back through readCompanions. */
const read = (entry: unknown): Companion | undefined => readCompanions({ companions: [entry] })[0];

describe('readCompanions', () => {
  it('returns the stored list unchanged, and none without a list', () => {
    expect(readCompanions({ companions: sampleCompanions() })).toEqual(sampleCompanions());
    expect(readCompanions(null)).toEqual([]);
    expect(readCompanions(undefined)).toEqual([]);
    expect(readCompanions({})).toEqual([]);
    expect(readCompanions({ companions: 'x' })).toEqual([]);
  });

  it('leaves out an entry without its stat block, one without Hit Points and one that is not an object, in order', () => {
    const { statBlockId: _id, ...noBlock } = brindle({ id: 'comp-7', name: 'Rook' });
    const noHp = { ...tam(), hp: { max: 0, current: 0, temp: 0 } };
    expect(readCompanions({ companions: [noBlock, sella(), noHp, 'Tam', null, brindle()] })).toEqual([sella(), brindle()]);
  });

  it('clamps current HP to 0..max (missing: max) and temporary HP to 0 or more', () => {
    expect(read({ ...brindle(), hp: { max: 5, current: 9, temp: 0 } })?.hp).toEqual({ max: 5, current: 5, temp: 0 });
    expect(read({ ...brindle(), hp: { max: 5, current: -2, temp: 0 } })?.hp).toEqual({ max: 5, current: 0, temp: 0 });
    expect(read({ ...brindle(), hp: { max: 5 } })?.hp).toEqual({ max: 5, current: 5, temp: 0 });
    expect(read({ ...brindle(), hp: { max: 5, current: 3, temp: -4 } })?.hp).toEqual({ max: 5, current: 3, temp: 0 });
  });

  it('keeps `away` only when it is true, and drops a condition without an id', () => {
    expect(read({ ...brindle(), away: true })?.away).toBe(true);
    expect(read({ ...brindle(), away: 'yes' })).not.toHaveProperty('away');
    expect(read({ ...brindle(), away: false })).not.toHaveProperty('away');
    const conditions = [{ id: 'poisoned', source: 'Giant spider venom' }, { source: 'Web' }, { id: '  ' }, 'prone'];
    expect(read({ ...brindle(), conditions })?.conditions).toEqual([{ id: 'poisoned', source: 'Giant spider venom' }]);
    expect(read({ ...brindle(), conditions: 'prone' })?.conditions).toEqual([]);
  });

  it('leaves out damaged map stats: a reach of 3, an unknown size, speeds without a number of feet', () => {
    const odd = read({ ...brindle(), reachFt: 3, size: 'Enormous' });
    expect(odd).not.toHaveProperty('reachFt');
    expect(odd).not.toHaveProperty('size');
    expect(read({ ...brindle(), speeds: { walk: 'fast' } })).not.toHaveProperty('speeds');
    expect(read({ ...brindle(), speeds: { walk: 40, fly: -5, hover: true } })?.speeds).toEqual({ walk: 40, hover: true });
  });

  it("keeps a field it doesn't know (a newer version's survives this one's writes)", () => {
    expect(read({ ...brindle(), mood: 'wary' })).toEqual({ ...brindle(), mood: 'wary' });
  });
});

describe('withCompanions', () => {
  it('leaves the key out for an empty list, also when the campaign had one', () => {
    expect(withCompanions(sampleCampaign(), [])).not.toHaveProperty('companions');
    expect(withCompanions(sampleCampaign({ companions: sampleCompanions() }), [])).not.toHaveProperty('companions');
  });

  it('holds a copy of the list and keeps every other field', () => {
    const campaign = sampleCampaign();
    const list = sampleCompanions();
    const next = withCompanions(campaign, list);
    expect(next).toEqual({ ...sampleCampaign(), companions: sampleCompanions() });
    expect(next.companions).not.toBe(list);
    expect(campaign).not.toHaveProperty('companions');
  });
});

describe('findCompanion', () => {
  it("finds a companion by its name, whatever the case and spacing; part of a name isn't one", () => {
    const list = sampleCompanions();
    expect(findCompanion(list, 'brindle')?.id).toBe('comp-1');
    expect(findCompanion(list, ' Brindle ')?.id).toBe('comp-1');
    expect(findCompanion(list, 'SELLA')?.id).toBe('comp-2');
    expect(findCompanion(list, 'Bri')).toBeUndefined();
  });
});

describe('createCompanion', () => {
  it('starts at full Hit Points with no temporary HP and no conditions, its name trimmed', () => {
    const made = createCompanion({
      id: 'comp-1',
      name: '  Brindle ',
      statBlockId: 'srd:monster:mastiff',
      statBlockName: 'Mastiff',
      ac: 12,
      initiativeBonus: 2,
      hpMax: 5,
      size: 'Medium',
      speeds: { walk: 40 },
      reachFt: 5,
    });
    expect(made).toStrictEqual(brindle());
  });

  it('has map stats only when the stat block gave them', () => {
    const made = createCompanion({
      id: 'comp-3',
      name: 'Tam',
      statBlockId: 'srd:monster:commoner',
      statBlockName: 'Commoner',
      ac: 10,
      initiativeBonus: 0,
      hpMax: 4,
    });
    expect(made).toStrictEqual(tam({ hp: { max: 4, current: 4, temp: 0 } }));
  });
});

describe('damageCompanion (srd:rule:damage-and-healing-temporary-hit-points; srd:rule:hit-points)', () => {
  it('takes damage from its Hit Points, never below 0 ("you can\'t have less than 0", srd:rule:hit-points)', () => {
    const start = brindle();
    const hit = damageCompanion(start, 3);
    expect(hit.companion.hp).toEqual({ max: 5, current: 2, temp: 0 });
    expect(hit.line).toBe('Brindle takes 3 damage (HP 5 → 2)');
    expect(start.hp.current).toBe(5);
    const down = damageCompanion(hit.companion, 9);
    expect(down.companion.hp).toEqual({ max: 5, current: 0, temp: 0 });
    expect(down.line).toBe('Brindle takes 9 damage (HP 2 → 0)');
    expect(damageCompanion(brindle(), 0).line).toBe('Brindle takes 0 damage (HP 5 → 5)');
  });

  it('loses temporary HP first ("those points are lost first", srd:rule:damage-and-healing-temporary-hit-points)', () => {
    const hit = damageCompanion(brindle({ hp: { max: 5, current: 5, temp: 2 } }), 3);
    expect(hit.companion.hp).toEqual({ max: 5, current: 4, temp: 0 });
    expect(hit.line).toBe('Brindle takes 3 damage (HP 5 → 4, 2 absorbed by temporary HP)');
  });
});

describe('healCompanion (srd:rule:damage-and-healing-healing; srd:rule:damage-and-healing-dropping-to-0-hit-points-falling-unconscious; srd:condition:unconscious)', () => {
  it('heals up to its maximum ("Your Hit Points can\'t exceed your Hit Point maximum", srd:rule:damage-and-healing-healing)', () => {
    const healed = healCompanion(brindle({ hp: { max: 5, current: 2, temp: 0 } }), 10);
    expect(healed.companion.hp).toEqual({ max: 5, current: 5, temp: 0 });
    expect(healed.line).toBe('Brindle regains 3 HP (HP 2 → 5)');
  });

  it('ends a recorded Unconscious from 0 HP ("until you regain any Hit Points", srd:rule:damage-and-healing-dropping-to-0-hit-points-falling-unconscious) and leaves it Prone ("When this condition ends, you remain Prone.", srd:condition:unconscious)', () => {
    const out = brindle({ hp: { max: 5, current: 0, temp: 0 }, conditions: [{ id: 'unconscious', source: 'Fell to the ogre' }] });
    const woke = healCompanion(out, 3);
    expect(woke.companion.hp).toEqual({ max: 5, current: 3, temp: 0 });
    expect(woke.companion.conditions).toEqual([{ id: 'prone', source: 'Fell unconscious' }]);
    expect(woke.line).toBe('Brindle regains 3 HP (HP 0 → 3); Unconscious ends, still Prone');
    expect(out.conditions).toEqual([{ id: 'unconscious', source: 'Fell to the ogre' }]);
  });

  it('keeps one Prone when it was already Prone', () => {
    const out = brindle({ hp: { max: 5, current: 0, temp: 0 }, conditions: [{ id: 'unconscious' }, { id: 'prone', source: 'Tripped' }] });
    expect(healCompanion(out, 3).companion.conditions).toEqual([{ id: 'prone', source: 'Tripped' }]);
  });

  it('changes only the Hit Points from 0 HP without Unconscious, and nothing ends on 0 healing', () => {
    const plain = healCompanion(brindle({ hp: { max: 5, current: 0, temp: 0 }, conditions: [{ id: 'poisoned' }] }), 3);
    expect(plain.companion).toEqual(brindle({ hp: { max: 5, current: 3, temp: 0 }, conditions: [{ id: 'poisoned' }] }));
    expect(plain.line).toBe('Brindle regains 3 HP (HP 0 → 3)');
    const none = healCompanion(brindle({ hp: { max: 5, current: 0, temp: 0 }, conditions: [{ id: 'unconscious' }] }), 0);
    expect(none.companion.conditions).toEqual([{ id: 'unconscious' }]);
    expect(none.line).toBe('Brindle regains 0 HP (HP 0 → 0)');
  });
});

describe('changeCompanionConditions, exhaustionOf, stackedExhaustion (srd:condition:exhaustion)', () => {
  const poisoned: ActiveCondition = { id: 'poisoned', source: 'Giant spider venom', duration: '1 hour' };

  it('adds a standard condition with its source and duration, and replaces one of its kind', () => {
    const r = changeCompanionConditions(brindle(), [{ condition: 'Poisoned', source: 'Giant spider venom', duration: '1 hour' }], []);
    expect(r).toEqual({ companion: brindle({ conditions: [poisoned] }), added: [poisoned], removed: [], missed: [] });
    const again = changeCompanionConditions(r.companion, [{ condition: 'poisoned', source: 'Rotten meat' }], []);
    expect(again.companion.conditions).toEqual([{ id: 'poisoned', source: 'Rotten meat' }]);
  });

  it('removes a condition by name, and a name it lacks goes to `missed`', () => {
    const c = brindle({ conditions: [{ id: 'prone' }, poisoned] });
    const up = changeCompanionConditions(c, [], ['prone']);
    expect(up.companion.conditions).toEqual([poisoned]);
    expect(up.removed).toEqual([{ id: 'prone' }]);
    const miss = changeCompanionConditions(c, [], [' Frightened ']);
    expect(miss.missed).toEqual(['Frightened']);
    expect(miss.removed).toEqual([]);
    expect(miss.companion.conditions).toEqual(c.conditions);
  });

  it('keeps a homebrew name as given', () => {
    const r = changeCompanionConditions(brindle(), [{ condition: 'Mark of the Hunt' }], []);
    expect(r.companion.conditions).toEqual([{ id: 'Mark of the Hunt' }]);
  });

  it('stacks Exhaustion a level at a time, up to 6 ("Each time you receive it, you gain 1 Exhaustion level. You die if your Exhaustion level is 6.")', () => {
    const once = changeCompanionConditions(brindle(), [{ condition: 'Exhaustion' }], []);
    expect(once.companion.conditions).toEqual([{ id: 'exhaustion' }]);
    expect(exhaustionOf(once.companion.conditions)).toBe(1);
    const twice = changeCompanionConditions(once.companion, [{ condition: 'exhaustion' }], []);
    expect(twice.companion.conditions).toEqual([{ id: 'exhaustion', level: 2 }]);
    const five = brindle({ conditions: [{ id: 'exhaustion', level: 5 }] });
    expect(changeCompanionConditions(five, [{ condition: 'Exhaustion' }], []).companion.conditions).toEqual([{ id: 'exhaustion', level: 6 }]);
    const six = brindle({ conditions: [{ id: 'exhaustion', level: 6 }] });
    expect(changeCompanionConditions(six, [{ condition: 'Exhaustion' }], []).companion.conditions).toEqual([{ id: 'exhaustion', level: 6 }]);
  });

  it('gains a level for each Exhaustion in one call, as in separate calls ("Each time you receive it, you gain 1 Exhaustion level.")', () => {
    const two = brindle({ conditions: [{ id: 'exhaustion', level: 2 }] });
    const both = changeCompanionConditions(two, [{ condition: 'Exhaustion' }, { condition: 'exhaustion' }], []);
    const first = changeCompanionConditions(two, [{ condition: 'Exhaustion' }], []).companion;
    expect(both.companion.conditions).toEqual([{ id: 'exhaustion', level: 4 }]);
    expect(both.companion).toEqual(changeCompanionConditions(first, [{ condition: 'exhaustion' }], []).companion);
    const four = brindle({ conditions: [{ id: 'exhaustion', level: 4 }] });
    const dead = changeCompanionConditions(four, [{ condition: 'Exhaustion' }, { condition: 'Exhaustion' }], []);
    expect(dead.companion.conditions).toEqual([{ id: 'exhaustion', level: 6 }]);
    const fresh = changeCompanionConditions(brindle(), [{ condition: 'Exhaustion' }, { condition: 'Exhaustion' }], ['Exhaustion']);
    expect(fresh.companion.conditions).toEqual([{ id: 'exhaustion', level: 2 }]);
    const twice = changeCompanionConditions(brindle(), [{ condition: 'Poisoned', source: 'Web' }, { condition: 'poisoned', source: 'Venom' }], []);
    expect(twice.companion.conditions).toEqual([{ id: 'poisoned', source: 'Venom' }]);
  });

  it('ends every level when Exhaustion is removed, and starts again at level 1 when it is removed and added in one call', () => {
    const three = brindle({ conditions: [{ id: 'exhaustion', level: 3 }, { id: 'prone' }] });
    const rested = changeCompanionConditions(three, [], ['exhaustion']);
    expect(rested.companion.conditions).toEqual([{ id: 'prone' }]);
    expect(exhaustionOf(rested.companion.conditions)).toBe(0);
    const fresh = changeCompanionConditions(three, [{ condition: 'Exhaustion' }], ['Exhaustion']);
    expect(fresh.companion.conditions).toEqual([{ id: 'prone' }, { id: 'exhaustion' }]);
    expect(exhaustionOf(fresh.companion.conditions)).toBe(1);
  });

  it('reads a stored level clamped to 1..6 (none stored: 1)', () => {
    expect(exhaustionOf([])).toBe(0);
    expect(exhaustionOf([{ id: 'exhaustion' }])).toBe(1);
    expect(exhaustionOf([{ id: 'exhaustion', level: 9 }])).toBe(6);
    expect(exhaustionOf([{ id: 'exhaustion', level: 0 }])).toBe(1);
  });

  it('stacks only Exhaustion on Exhaustion; anything else comes back as given', () => {
    expect(stackedExhaustion([{ id: 'exhaustion', level: 2 }], { id: 'exhaustion', source: 'Forced march' })).toEqual({
      id: 'exhaustion',
      source: 'Forced march',
      level: 3,
    });
    expect(stackedExhaustion([], { id: 'exhaustion' })).toEqual({ id: 'exhaustion' });
    expect(stackedExhaustion([{ id: 'exhaustion', level: 2 }], { id: 'poisoned' })).toEqual({ id: 'poisoned' });
  });
});

describe('longRestCompanions (srd:rule:long-rest; srd:condition:exhaustion; srd:rule:damage-and-healing-temporary-hit-points)', () => {
  it('restores all Hit Points ("Regain All HP."), loses temporary HP and ends Exhaustion at level 1 ("Exhaustion Reduced.")', () => {
    const tired = brindle({ hp: { max: 5, current: 2, temp: 3 }, conditions: [{ id: 'exhaustion' }] });
    const { companions, lines } = longRestCompanions([tired]);
    expect(companions).toEqual([brindle()]);
    expect(lines).toEqual(['Brindle HP 5/5, Exhaustion ends']);
  });

  it('lowers Exhaustion by one level, keeps the other conditions, and rests an away companion too', () => {
    const worn = sella({
      away: true,
      hp: { max: 11, current: 4, temp: 0 },
      conditions: [{ id: 'exhaustion', level: 3, source: 'Forced march' }, { id: 'poisoned' }],
    });
    const { companions, lines } = longRestCompanions([worn, brindle()]);
    expect(companions[0]).toEqual(
      sella({ away: true, conditions: [{ id: 'exhaustion', level: 2, source: 'Forced march' }, { id: 'poisoned' }] }),
    );
    expect(lines).toEqual(['Sella HP 11/11, Exhaustion 3 → 2', 'Brindle HP 5/5']);
  });

  it('leaves one at 0 HP as it is ("To start a Long Rest, you must have at least 1 Hit Point.")', () => {
    const down = tam({ conditions: [{ id: 'exhaustion', level: 2 }] });
    const { companions, lines } = longRestCompanions([down]);
    expect(companions[0]).toBe(down);
    expect(lines).toEqual(['Tam stays at 0 HP (a Long Rest needs at least 1 HP)']);
  });

  it('leaves one at Exhaustion 6 as it is ("You die if your Exhaustion level is 6.", srd:condition:exhaustion; srd:rule:dead)', () => {
    const dead = brindle({ hp: { max: 5, current: 3, temp: 0 }, conditions: [{ id: 'exhaustion', level: 6 }] });
    const { companions, lines } = longRestCompanions([dead, sella({ hp: { max: 11, current: 4, temp: 0 } })]);
    expect(companions[0]).toBe(dead);
    expect(companions[1]).toEqual(sella());
    expect(lines).toEqual(['Brindle stays at Exhaustion 6 (dead by the rules)', 'Sella HP 11/11']);
  });
});

describe('companionInitiative (srd:rule:combat-the-order-of-combat-initiative: "a Dexterity check")', () => {
  it('rolls with its initiative bonus, without conditions', () => {
    expect(companionInitiative(brindle(), false)).toEqual({ modifier: 2, advantage: 'normal' });
  });

  it('has Disadvantage when surprised (srd:rule:combat-the-order-of-combat-initiative, "Surprise.")', () => {
    expect(companionInitiative(brindle(), true)).toEqual({ modifier: 2, advantage: 'disadvantage' });
  });

  it('has Disadvantage while Poisoned (srd:condition:poisoned: "You have Disadvantage on attack rolls and ability checks.")', () => {
    expect(companionInitiative(brindle({ conditions: [{ id: 'poisoned' }] }), false).advantage).toBe('disadvantage');
  });

  it('has Disadvantage while Unconscious (srd:condition:unconscious: "You have the Incapacitated and Prone conditions"; srd:condition:incapacitated, "Surprised.")', () => {
    expect(companionInitiative(brindle({ conditions: [{ id: 'unconscious' }] }), false).advantage).toBe('disadvantage');
    expect(companionInitiative(brindle({ conditions: [{ id: 'incapacitated' }] }), false).advantage).toBe('disadvantage');
  });

  it('has Advantage while Invisible (srd:condition:invisible, "Surprise."), which cancels being surprised', () => {
    expect(companionInitiative(brindle({ conditions: [{ id: 'invisible' }] }), false)).toEqual({ modifier: 2, advantage: 'advantage' });
    expect(companionInitiative(brindle({ conditions: [{ id: 'invisible' }] }), true).advantage).toBe('normal');
  });

  it('rolls 2 lower per Exhaustion level (srd:condition:exhaustion, "D20 Tests Affected.")', () => {
    expect(companionInitiative(brindle({ conditions: [{ id: 'exhaustion', level: 2 }] }), false)).toEqual({ modifier: -2, advantage: 'normal' });
  });
});

describe('companionCombatant (srd:rule:ally)', () => {
  it("is an ally at the companion's HP and conditions, never hidden, linked by companionId", () => {
    const c = brindle({ hp: { max: 5, current: 3, temp: 1 }, conditions: [{ id: 'poisoned', source: 'Giant spider venom' }] });
    expect(companionCombatant(c, { id: 'row-1', initiative: 14 })).toStrictEqual({
      id: 'row-1',
      name: 'Brindle',
      side: 'ally',
      isPlayer: false,
      initiative: 14,
      initiativeBonus: 2,
      ac: 12,
      hp: { max: 5, current: 3, temp: 1 },
      conditions: [{ id: 'poisoned', source: 'Giant spider venom' }],
      statBlockId: 'srd:monster:mastiff',
      statBlockName: 'Mastiff',
      defeated: false,
      hideHp: false,
      companionId: 'comp-1',
      size: 'Medium',
      speeds: { walk: 40 },
      reachFt: 5,
    });
  });

  it("copies the HP, conditions and speeds: changing the row leaves the companion's alone", () => {
    const c = brindle({ conditions: [{ id: 'poisoned', source: 'Giant spider venom' }] });
    const row = companionCombatant(c, { id: 'row-1', initiative: 14 });
    row.conditions.push({ id: 'prone' });
    row.conditions[0].source = 'Changed';
    if (row.hp) row.hp.current = 0;
    if (row.speeds) row.speeds.walk = 10;
    expect(c).toEqual(brindle({ conditions: [{ id: 'poisoned', source: 'Giant spider venom' }] }));
  });

  it('has map stats only when the companion has them', () => {
    const row = companionCombatant(tam({ hp: { max: 4, current: 4, temp: 0 } }), { id: 'row-3', initiative: 9 });
    expect(row).not.toHaveProperty('size');
    expect(row).not.toHaveProperty('speeds');
    expect(row).not.toHaveProperty('reachFt');
    expect(companionCombatant(tam(), { id: 'row-3', initiative: 9 }).defeated).toBe(true);
  });
});

describe('writeBackCompanions', () => {
  const row = (c: Companion, extra: Partial<Combatant> = {}): Combatant => ({
    ...companionCombatant(c, { id: `row-${c.id}`, initiative: 12 }),
    ...extra,
  });

  it("takes each row's current and temporary HP and conditions; the maximum, `away` and the rest stay", () => {
    const list = [brindle({ away: true }), sella()];
    const rows = [hero, row(brindle(), { hp: { max: 5, current: 2, temp: 1 }, conditions: [{ id: 'prone' }] })];
    const after = writeBackCompanions(list, rows);
    expect(after[0]).toEqual(brindle({ away: true, hp: { max: 5, current: 2, temp: 1 }, conditions: [{ id: 'prone' }] }));
    expect(after[1]).toBe(list[1]);
    rows[1].conditions.push({ id: 'poisoned' });
    expect(after[0].conditions).toEqual([{ id: 'prone' }]);
  });

  it('changes nothing when the same rows are written twice', () => {
    const rows = [hero, row(brindle(), { hp: { max: 5, current: 2, temp: 0 }, conditions: [{ id: 'prone' }] })];
    const once = writeBackCompanions(sampleCompanions(), rows);
    expect(writeBackCompanions(once, rows)).toEqual(once);
  });

  it("clamps a row's current HP to the companion's maximum, which the row never changes", () => {
    const after = writeBackCompanions([brindle()], [row(brindle(), { hp: { max: 12, current: 9, temp: 0 } })]);
    expect(after[0].hp).toEqual({ max: 5, current: 5, temp: 0 });
  });

  it("reads no player row and no row without Hit Points as a companion's", () => {
    const list = sampleCompanions();
    const heroRow = { ...hero, companionId: 'comp-1', hp: { max: 17, current: 1, temp: 0 } };
    const { hp: _hp, ...noHp } = row(sella());
    expect(writeBackCompanions(list, [heroRow, noHp])).toEqual(sampleCompanions());
  });
});

describe('companionInFight, partyView', () => {
  const rowAt2 = (): Combatant => ({
    ...companionCombatant(brindle(), { id: 'row-1', initiative: 12 }),
    hp: { max: 5, current: 2, temp: 0 },
    conditions: [{ id: 'prone' }],
  });

  it('counts only an active fight with its row', () => {
    const live = fight([rowAt2()]);
    expect(companionInFight(live, 'comp-1')).toBe(true);
    expect(companionInFight(live, 'comp-2')).toBe(false);
    expect(companionInFight(fight([rowAt2()], false), 'comp-1')).toBe(false);
    expect(companionInFight(null, 'comp-1')).toBe(false);
    expect(companionInFight(undefined, 'comp-1')).toBe(false);
  });

  it("shows the fight row's Hit Points and conditions while an active fight has one, else the companion's", () => {
    const [b, s] = sampleCompanions();
    expect(partyView([b, s], fight([rowAt2()]))).toEqual([
      { companion: b, hp: { max: 5, current: 2, temp: 0 }, conditions: [{ id: 'prone' }] },
      { companion: s, hp: { max: 11, current: 11, temp: 0 }, conditions: [] },
    ]);
    expect(partyView([b, s], fight([rowAt2()], false))).toEqual([
      { companion: b, hp: b.hp, conditions: [] },
      { companion: s, hp: s.hp, conditions: [] },
    ]);
    expect(partyView([b], null)).toEqual([{ companion: b, hp: b.hp, conditions: [] }]);
    expect(partyView([], fight([rowAt2()]))).toEqual([]);
  });
});

describe('companionConditionsNaming (srd:rule:concentration: "If the effect\'s creator loses Concentration, the effect ends.")', () => {
  const invisible: ActiveCondition = { id: 'invisible', source: 'Greater Invisibility' };
  const paralyzed: ActiveCondition = { id: 'paralyzed', duration: 'Hold Person, up to 1 minute' };
  const list = [brindle({ conditions: [invisible, { id: 'prone' }] }), sella({ conditions: [paralyzed] })];

  it('names a condition whose source names the spell, also for a noted name ("Greater Invisibility (scroll)")', () => {
    const named = [{ who: 'Brindle', isHero: false, condition: invisible }];
    expect(companionConditionsNaming(list, 'Greater Invisibility')).toEqual(named);
    expect(companionConditionsNaming(list, 'Greater Invisibility (scroll)')).toEqual(named);
  });

  it('names a condition whose duration names the spell; one with neither, and no companions, name nothing', () => {
    expect(companionConditionsNaming(list, 'Hold Person')).toEqual([{ who: 'Sella', isHero: false, condition: paralyzed }]);
    expect(companionConditionsNaming(list, 'Bless')).toEqual([]);
    expect(companionConditionsNaming([], 'Greater Invisibility')).toEqual([]);
  });
});

describe('companionText, partyLine', () => {
  const hurt = () =>
    brindle({ hp: { max: 5, current: 3, temp: 0 }, conditions: [{ id: 'poisoned', source: 'Giant spider venom', duration: '1 hour' }] });

  it('is no line without companions', () => {
    expect(partyLine([], null)).toBeNull();
    expect(partyLine([], fight([]))).toBeNull();
  });

  it('lists each companion with AC, HP and conditions, the stat block when its name differs, and "away"', () => {
    expect(partyLine([hurt(), sella({ away: true })], null)).toBe(
      'Companions: Brindle (Mastiff): AC 12, HP 3/5, Poisoned (1 hour; Giant spider venom) · Sella (Guard, away): AC 16, HP 11/11',
    );
  });

  it('shows no parentheses for a companion named after its stat block, temporary HP, and an Exhaustion level', () => {
    expect(companionText(brindle({ name: 'Mastiff' }))).toBe('Mastiff: AC 12, HP 5/5');
    expect(companionText(brindle({ hp: { max: 5, current: 5, temp: 2 } }))).toBe('Brindle (Mastiff): AC 12, HP 5/5 (+2 temp)');
    expect(companionText(brindle({ conditions: [{ id: 'exhaustion', level: 2, source: 'Forced march' }] }))).toBe(
      'Brindle (Mastiff): AC 12, HP 5/5, Exhaustion 2',
    );
  });

  it("leaves the numbers to the fight's tracker for a companion with a row in an active fight", () => {
    const list = [hurt(), sella({ away: true })];
    const live = fight([companionCombatant(list[0], { id: 'row-1', initiative: 14 })]);
    expect(companionText(list[0], true)).toBe('Brindle (Mastiff): in the fight');
    expect(partyLine(list, live)).toBe('Companions: Brindle (Mastiff): in the fight · Sella (Guard, away): AC 16, HP 11/11');
    expect(partyLine(list, { ...live, active: false })).toBe(partyLine(list, null));
  });
});
