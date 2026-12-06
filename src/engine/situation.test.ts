import { describe, expect, it } from 'vitest';
import type { Character, PlayerRollRequest } from '@/types';
import { sampleCharacter } from '@/test/fixtures';
import { rollD20Test, type Rng } from './dice';
import { combineAdvantage, finishUnpromptedRoll, hasLuckTrait, luckRerolls, planUnpromptedRoll, rollSituation } from './situation';

const mira = (overrides: Partial<Character> = {}) => sampleCharacter(overrides);
const req = (patch: Partial<PlayerRollRequest>): PlayerRollRequest => ({ rollType: 'skill', revealDc: false, advantage: 'normal', reason: 'test', ...patch });

describe('combineAdvantage (SRD 5.2.1 Advantage)', () => {
  it("doesn't stack and cancels out", () => {
    expect(combineAdvantage('advantage', 'advantage')).toBe('advantage');
    expect(combineAdvantage('advantage', 'disadvantage', 'disadvantage')).toBe('normal');
    expect(combineAdvantage('normal', undefined)).toBe('normal');
    expect(combineAdvantage('normal', { advantage: [], disadvantage: ['Poisoned'], autoFail: null, notes: [] })).toBe('disadvantage');
  });
});

describe('rollSituation', () => {
  it('conditions that hamper attacks and checks', () => {
    const poisoned = mira({ conditions: [{ id: 'poisoned' }, { id: 'prone' }] });
    expect(rollSituation(poisoned, req({ rollType: 'attack', attackName: 'Dagger' })).disadvantage).toEqual(['Poisoned', 'Prone']);
    expect(rollSituation(poisoned, req({ skill: 'arcana' })).disadvantage).toEqual(['Poisoned']);
    expect(rollSituation(poisoned, req({ rollType: 'save', ability: 'con' })).disadvantage).toEqual([]);
    const scared = rollSituation(mira({ conditions: [{ id: 'frightened' }] }), req({ skill: 'stealth' }));
    expect(scared.disadvantage).toEqual([]);
    expect(scared.notes[0]).toMatch(/source of fear is in sight/);
  });

  it('Invisible grants Advantage on attacks and initiative', () => {
    const unseen = mira({ conditions: [{ id: 'invisible' }] });
    expect(rollSituation(unseen, req({ rollType: 'attack', attackName: 'Dagger' })).advantage).toEqual(['Invisible']);
    expect(combineAdvantage('normal', rollSituation(unseen, req({ rollType: 'initiative' })))).toBe('advantage');
  });

  it('automatic failures on Strength and Dexterity saves', () => {
    const stunned = mira({ conditions: [{ id: 'stunned' }] });
    expect(rollSituation(stunned, req({ rollType: 'save', ability: 'dex' })).autoFail).toMatch(/^Stunned: automatically fails/);
    expect(rollSituation(stunned, req({ rollType: 'save', ability: 'wis' })).autoFail).toBeNull();
    expect(rollSituation(mira({ conditions: [{ id: 'restrained' }] }), req({ rollType: 'save', ability: 'dex' })).disadvantage).toEqual(['Restrained']);
  });

  it('armor: Stealth Disadvantage and untrained armor', () => {
    const plate = mira({
      armorTraining: ['Heavy armor'],
      inventory: [{ id: 'p', name: 'Plate Armor', quantity: 1, equipped: true, category: 'armor' }],
    });
    expect(rollSituation(plate, req({ skill: 'stealth' })).disadvantage).toEqual(['Plate Armor (Stealth)']);
    expect(rollSituation(plate, req({ skill: 'arcana' })).disadvantage).toEqual([]);
    const untrained = { ...plate, armorTraining: [] };
    expect(rollSituation(untrained, req({ rollType: 'attack', attackName: 'Dagger' })).disadvantage).toEqual(['Plate Armor (untrained)']);
    expect(rollSituation(untrained, req({ rollType: 'save', ability: 'wis' })).disadvantage).toEqual([]);
  });

  it('SRD magic armor: the Stealth and training of the armor it is made of, less what the item says (srd:magic-item:elven-chain; srd:magic-item:mithral-armor)', () => {
    const wearing = (name: string, slug: string, armorTraining: string[] = []) =>
      mira({ armorTraining, inventory: [{ id: 'm', name, quantity: 1, equipped: true, category: 'magic-item', magic: true, compendiumId: `srd:magic-item:${slug}` }] });
    // "You are considered trained with this armor even if you lack training with Medium or Heavy armor": as Chain Mail
    // it keeps Chain Mail's Stealth Disadvantage.
    const chain = wearing('Elven Chain (Chain Mail)', 'elven-chain');
    expect(rollSituation(chain, req({ skill: 'stealth' })).disadvantage).toEqual(['Elven Chain (Chain Mail) (Stealth)']);
    expect(rollSituation(chain, req({ rollType: 'attack', attackName: 'Dagger' })).disadvantage).toEqual([]);
    // "If the armor normally imposes Disadvantage on Dexterity (Stealth) checks …, the mithral version of the armor
    // doesn't", but its training stays Heavy armor's (srd:rule:equipment-armor-training).
    expect(rollSituation(wearing('Mithral Armor (Plate Armor)', 'mithral-armor', ['Heavy armor']), req({ skill: 'stealth' })).disadvantage).toEqual([]);
    const untrained = wearing('Mithral Armor (Plate Armor)', 'mithral-armor');
    expect(rollSituation(untrained, req({ skill: 'stealth' })).disadvantage).toEqual(['Mithral Armor (Plate Armor) (untrained)']);
    expect(rollSituation(untrained, req({ rollType: 'save', ability: 'str' })).disadvantage).toEqual(['Mithral Armor (Plate Armor) (untrained)']);
    // Named without its armor: of unknown type, so neither (srd:rule:magic-item-categories-armor).
    expect(rollSituation(wearing('Elven Chain', 'elven-chain'), req({ skill: 'stealth' })).disadvantage).toEqual([]);
  });

  it("a Champion's weapon attacks score a Critical Hit on 19–20 (SRD 5.2.1 Champion: Improved Critical)", () => {
    const champion = mira({ classes: [{ classId: 'srd:class:fighter', name: 'Fighter', level: 3, hitDie: 10, casterType: 'none', subclass: 'Champion' }] });
    expect(rollSituation(champion, req({ rollType: 'attack', attackName: 'Dagger' })).critRange).toBe(19);
    expect(rollSituation(champion, req({ rollType: 'attack', attackName: 'Fire Bolt' })).critRange).toBeUndefined();
    expect(rollSituation(champion, req({ skill: 'athletics' })).critRange).toBeUndefined();
    expect(rollSituation(mira(), req({ rollType: 'attack', attackName: 'Dagger' })).critRange).toBeUndefined();
  });

  it('Halfling Luck on every D20 Test, death saves included (SRD 5.2.1 Halfling)', () => {
    const halfling = mira({ species: 'Halfling', features: [{ id: 'luck', name: 'Luck', source: 'species', sourceName: 'Halfling', description: '' }] });
    expect(rollSituation(halfling, req({ skill: 'stealth' })).luck).toMatch(/^Luck \(Halfling\)/);
    expect(rollSituation(halfling, req({ rollType: 'save', ability: 'dex' })).luck).toBeDefined();
    expect(rollSituation(halfling, req({ rollType: 'death-save' })).luck).toBeDefined();
    expect(rollSituation(halfling, req({ rollType: 'damage', attackName: 'Dagger' })).luck).toBeUndefined();
    expect(hasLuckTrait(mira({ species: 'Halfling', features: [] }))).toBe(true); // no traits recorded
    expect(hasLuckTrait(mira())).toBe(false);
  });

  it('ignores rolls that are not d20 tests', () => {
    expect(rollSituation(mira({ conditions: [{ id: 'poisoned' }] }), req({ rollType: 'damage', attackName: 'Dagger' }))).toEqual({
      advantage: [],
      disadvantage: [],
      autoFail: null,
      notes: [],
    });
  });
});

describe('planUnpromptedRoll and finishUnpromptedRoll: a d20 test the player makes on their own', () => {
  /** The app's dice, face by face (randomInt reads ⌊next × 20⌋); a 10 once the faces run out. */
  const d20s = (...faces: number[]): Rng => ({ next: () => ((faces.shift() ?? 10) - 0.5) / 20 });
  const unprompted = (patch: Partial<PlayerRollRequest>) => req({ reason: 'Unprompted roll', ...patch });
  const halfling = (overrides: Partial<Character> = {}) =>
    mira({ species: 'Halfling', features: [{ id: 'luck', name: 'Luck', source: 'species', sourceName: 'Halfling', description: '' }], ...overrides });
  const champion = mira({ classes: [{ classId: 'srd:class:fighter', name: 'Fighter', level: 3, hitDie: 10, casterType: 'none', subclass: 'Champion' }] });

  it('a roll with nothing to say: rolled as asked, no words and no notes', () => {
    const plan = planUnpromptedRoll(mira(), unprompted({ skill: 'arcana' }));
    expect(plan).toMatchObject({ advantage: 'normal', words: [] });
    expect(plan.situation.autoFail).toBeNull();
    const rolled = rollD20Test(5, { rng: d20s(15) });
    expect(finishUnpromptedRoll(plan, rolled)).toEqual({ result: rolled, words: [], notes: [] });
  });

  it('Poisoned: Disadvantage on an ability check, named in words (srd:condition:poisoned)', () => {
    const plan = planUnpromptedRoll(mira({ conditions: [{ id: 'poisoned' }] }), unprompted({ skill: 'arcana' }));
    expect(plan.advantage).toBe('disadvantage');
    expect(plan.words).toEqual(['with Disadvantage (Poisoned)']);
    const { result, words } = finishUnpromptedRoll(plan, rollD20Test(5, { advantage: plan.advantage, rng: d20s(15, 6) }));
    expect(result).toMatchObject({ natural: 6, total: 11, advantage: 'disadvantage' });
    expect(words).toEqual(['with Disadvantage (Poisoned)']);
  });

  it('every source of Disadvantage in one list: a condition, then worn armor (srd:condition:poisoned; srd:rule:armor)', () => {
    const chain = mira({
      conditions: [{ id: 'poisoned' }],
      armorTraining: ['Heavy armor'],
      inventory: [{ id: 'c', name: 'Chain Mail', quantity: 1, equipped: true, category: 'armor' }],
    });
    expect(planUnpromptedRoll(chain, unprompted({ skill: 'stealth' }))).toMatchObject({
      advantage: 'disadvantage',
      words: ['with Disadvantage (Poisoned, Chain Mail (Stealth))'],
    });
  });

  it('Invisible: Advantage on an attack, in words, and what the DM must judge as a note (srd:condition:invisible)', () => {
    const plan = planUnpromptedRoll(mira({ conditions: [{ id: 'invisible' }] }), unprompted({ rollType: 'attack', attackName: 'Dagger' }));
    expect(plan.advantage).toBe('advantage');
    expect(plan.words).toEqual(['with Advantage (Invisible)']);
    const { result, words, notes } = finishUnpromptedRoll(plan, rollD20Test(4, { advantage: plan.advantage, rng: d20s(3, 17) }));
    expect(result.natural).toBe(17);
    expect(words).toEqual(['with Advantage (Invisible)']);
    // The DM's alone: no pronoun for the hero.
    expect(notes).toEqual(['Check: Invisible: no Advantage against a creature that can see the hero.']);
  });

  it('Advantage and Disadvantage cancel out, however many of each: one d20 (srd:rule:d20-tests-advantage-disadvantage-they-don-t-stack)', () => {
    const attack = unprompted({ rollType: 'attack', attackName: 'Dagger' });
    const one = planUnpromptedRoll(mira({ conditions: [{ id: 'invisible' }, { id: 'poisoned' }] }), attack);
    expect(one).toMatchObject({ advantage: 'normal', words: ['Advantage (Invisible) and Disadvantage (Poisoned) cancel out'] });
    const two = planUnpromptedRoll(mira({ conditions: [{ id: 'invisible' }, { id: 'poisoned' }, { id: 'prone' }] }), attack);
    expect(two).toMatchObject({ advantage: 'normal', words: ['Advantage (Invisible) and Disadvantage (Poisoned, Prone) cancel out'] });
    const rolled = rollD20Test(4, { advantage: two.advantage, rng: d20s(8) });
    expect(rolled.dice).toHaveLength(1);
    expect(finishUnpromptedRoll(two, rolled).words).toEqual(['Advantage (Invisible) and Disadvantage (Poisoned, Prone) cancel out']);
  });

  it('Frightened: a note for the DM to judge, not a Disadvantage of its own (srd:condition:frightened)', () => {
    const plan = planUnpromptedRoll(mira({ conditions: [{ id: 'frightened' }] }), unprompted({ skill: 'athletics' }));
    expect(plan).toMatchObject({ advantage: 'normal', words: [] });
    expect(finishUnpromptedRoll(plan, rollD20Test(-1, { rng: d20s(12) })).notes).toEqual([
      'Check: Frightened: Disadvantage while the source of fear is in sight.',
    ]);
  });

  it('Stunned: a Dexterity save fails automatically, so the plan says why and the sheet rolls nothing (srd:condition:stunned)', () => {
    const plan = planUnpromptedRoll(mira({ conditions: [{ id: 'stunned' }] }), unprompted({ rollType: 'save', ability: 'dex' }));
    expect(plan.situation.autoFail).toBe('Stunned: automatically fails Strength and Dexterity saving throws.');
    expect(planUnpromptedRoll(mira({ conditions: [{ id: 'stunned' }] }), unprompted({ rollType: 'save', ability: 'int' })).situation.autoFail).toBeNull();
  });

  it('Halfling Luck rerolls a natural 1 once and the new roll stands, a second 1 included (srd:species:halfling)', () => {
    const plan = planUnpromptedRoll(halfling(), unprompted({ skill: 'stealth' }));
    expect(plan.situation.luck).toBeDefined();
    const one = rollD20Test(4, { rng: d20s(1) });
    expect(luckRerolls(plan.situation, one)).toBe(true);
    const rerolled = finishUnpromptedRoll(plan, one, { rng: d20s(14) });
    expect(rerolled.result).toMatchObject({ natural: 14, total: 18, breakdown: 'd20 (~~1~~ → 14, Luck) + 4 = 18' });
    expect(rerolled.words).toEqual(['Luck rerolled a natural 1']);
    // Once: a second 1 stands.
    const again = finishUnpromptedRoll(plan, one, { rng: d20s(1) });
    expect(again.result).toMatchObject({ natural: 1, total: 5, isFumble: true });
    expect(again.words).toEqual(['Luck rerolled a natural 1']);
    // On physical dice, the d20 the player rolled again.
    expect(finishUnpromptedRoll(plan, one, { value: 12 }).result.natural).toBe(12);
    // Any other face stands as rolled, and so does a 1 without Luck.
    const seven = rollD20Test(4, { rng: d20s(7) });
    expect(luckRerolls(plan.situation, seven)).toBe(false);
    expect(finishUnpromptedRoll(plan, seven, { rng: d20s(14) })).toEqual({ result: seven, words: [], notes: [] });
    const miraPlan = planUnpromptedRoll(mira(), unprompted({ skill: 'stealth' }));
    expect(luckRerolls(miraPlan.situation, one)).toBe(false);
    expect(finishUnpromptedRoll(miraPlan, one, { rng: d20s(14) }).result.natural).toBe(1);
  });

  it('Luck on a death saving throw, a D20 Test too (srd:species:halfling; srd:rule:death-saving-throw)', () => {
    const plan = planUnpromptedRoll(halfling(), unprompted({ rollType: 'death-save' }));
    expect(plan).toMatchObject({ advantage: 'normal', words: [] });
    const { result, words } = finishUnpromptedRoll(plan, rollD20Test(0, { rng: d20s(1) }), { rng: d20s(15) });
    expect(result.natural).toBe(15);
    expect(words).toEqual(['Luck rerolled a natural 1']);
  });

  it('Luck with Disadvantage rerolls only the 1, and the other d20 still counts (srd:rule:d20-tests-advantage-disadvantage-interactions-with-rerolls)', () => {
    const plan = planUnpromptedRoll(halfling({ conditions: [{ id: 'poisoned' }] }), unprompted({ skill: 'stealth' }));
    expect(plan.advantage).toBe('disadvantage');
    const rolled = rollD20Test(4, { advantage: plan.advantage, rng: d20s(1, 4) });
    expect(rolled.natural).toBe(1);
    const { result, words } = finishUnpromptedRoll(plan, rolled, { rng: d20s(12) });
    expect(result).toMatchObject({ natural: 4, total: 8 });
    expect(words).toEqual(['with Disadvantage (Poisoned)', 'Luck rerolled a natural 1']);
  });

  it("a Champion's natural 19 with a weapon is a Critical Hit, said in words; a natural 20 needs none (srd:rule:fighter-champion-improved-critical)", () => {
    const dagger = planUnpromptedRoll(champion, unprompted({ rollType: 'attack', attackName: 'Dagger' }));
    const nineteen = finishUnpromptedRoll(dagger, rollD20Test(4, { rng: d20s(19) }));
    expect(nineteen.result).toMatchObject({ natural: 19, isCritical: true });
    expect(nineteen.words).toEqual(['a natural 19 is a Critical Hit (wider critical range)']);
    const twenty = finishUnpromptedRoll(dagger, rollD20Test(4, { rng: d20s(20) }));
    expect(twenty.result.isCritical).toBe(true);
    expect(twenty.words).toEqual([]);
    // Not a spell attack, a check, or another hero's weapon.
    const fireBolt = planUnpromptedRoll(champion, unprompted({ rollType: 'attack', attackName: 'Fire Bolt' }));
    expect(finishUnpromptedRoll(fireBolt, rollD20Test(5, { rng: d20s(19) }))).toMatchObject({ result: { isCritical: false }, words: [] });
    // Arcana, not Athletics: Remarkable Athlete's Advantage there is the DM's to give (srd:subclass:champion).
    const check = planUnpromptedRoll(champion, unprompted({ skill: 'arcana' }));
    expect(finishUnpromptedRoll(check, rollD20Test(5, { rng: d20s(19) }))).toMatchObject({ result: { isCritical: false }, words: [] });
    const miraDagger = planUnpromptedRoll(mira(), unprompted({ rollType: 'attack', attackName: 'Dagger' }));
    expect(finishUnpromptedRoll(miraDagger, rollD20Test(4, { rng: d20s(19) }))).toMatchObject({ result: { isCritical: false }, words: [] });
  });

  it("Luck first, then the attack's critical range: a 1 rerolled into a 19 is a Champion's Critical Hit (srd:species:halfling)", () => {
    const hero = halfling({ classes: champion.classes });
    const plan = planUnpromptedRoll(hero, unprompted({ rollType: 'attack', attackName: 'Dagger' }));
    const { result, words } = finishUnpromptedRoll(plan, rollD20Test(4, { rng: d20s(1) }), { rng: d20s(19) });
    expect(result).toMatchObject({ natural: 19, isCritical: true, isFumble: false });
    expect(words).toEqual(['Luck rerolled a natural 1', 'a natural 19 is a Critical Hit (wider critical range)']);
  });
});
