import { describe, expect, it } from 'vitest';
import type { Character, ClassLevel, Feature, ImportedRef, PlayerRollRequest } from '@/types';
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
    // Arcana, not Athletics: Remarkable Athlete gives Advantage there (srd:rule:fighter-champion-remarkable-athlete).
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

describe('traits the app applies on its own, and the ones it notes for the DM', () => {
  /** Mira Voss as a Human with no features: no species trait or class feature of her own. */
  const human = (overrides: Partial<Character> = {}) => mira({ species: 'Human', speciesId: 'srd:species:human', features: [], ...overrides });
  const trait = (name: string, sourceName: string, source: Feature['source'] = 'species'): Feature => ({ id: name, name, source, sourceName, description: '' });
  const gnome = (overrides: Partial<Character> = {}) =>
    human({ species: 'Gnome (Rock Gnome lineage)', speciesId: 'srd:species:gnome', features: [trait('Gnomish Cunning', 'Gnome')], ...overrides });
  const cls = (name: string, level: number, extra: Partial<ClassLevel> = {}): ClassLevel =>
    ({ classId: `srd:class:${name.toLowerCase()}`, name, level, hitDie: 10, casterType: 'none', ...extra });
  const barbarian = (level: number, overrides: Partial<Character> = {}) => human({ classes: [cls('Barbarian', level, { hitDie: 12 })], ...overrides });
  const champion = (level = 3, overrides: Partial<Character> = {}) =>
    human({ classes: [cls('Fighter', level, { subclass: 'Champion', subclassId: 'srd:subclass:champion' })], ...overrides });
  const save = (ability: NonNullable<PlayerRollRequest['ability']>, patch: Partial<PlayerRollRequest> = {}) => req({ rollType: 'save', ability, ...patch });
  const initiative = req({ rollType: 'initiative' });
  const adv = (c: Character, r: PlayerRollRequest) => rollSituation(c, r).advantage;
  /** A ref to an entry of The Lamp Folio: an option-level ref records the edition, a copied feature's records none. */
  const lampRef = (entryId: string, kind: ImportedRef['kind'], entryName: string, format?: '2024' | '2014'): ImportedRef => ({
    sourceId: 'lamp', sourceTitle: 'The Lamp Folio', entryId, kind, entryName, textHash: '', textCopied: false, ...(format ? { format } : {}),
  });
  /** The book's Barbarian 7 (its ref records the edition) and features copied from it (refFor: their refs name it). */
  const book = (format?: '2024' | '2014', ...copied: string[]) =>
    human({
      classes: [cls('Barbarian', 7, { classId: 'lib:lamp:class:barbarian', hitDie: 12, ref: lampRef('lib:lamp:class:barbarian', 'class', 'Barbarian', format) })],
      features: copied.map((name) => ({ ...trait(name, 'Barbarian', 'class'), ref: { ...lampRef('lib:lamp:class:barbarian', 'class', 'Barbarian'), part: name } })),
    });
  /** The book's Fighter 7 and Champion (both refs record the edition) and the subclass's copied Remarkable Athlete. */
  const bookChampion = (format?: '2024' | '2014') =>
    human({
      classes: [
        cls('Fighter', 7, {
          classId: 'lib:lamp:class:fighter', ref: lampRef('lib:lamp:class:fighter', 'class', 'Fighter', format),
          subclass: 'Champion', subclassId: 'lib:lamp:subclass:champion', subclassRef: lampRef('lib:lamp:subclass:champion', 'subclass', 'Champion', format),
        }),
      ],
      features: [{ ...trait('Remarkable Athlete', 'Champion', 'subclass'), ref: { ...lampRef('lib:lamp:subclass:champion', 'subclass', 'Champion'), part: 'Remarkable Athlete' } }],
    });
  const NONE = { advantage: [], disadvantage: [], autoFail: null, notes: [] };

  it('Gnomish Cunning: Advantage on Intelligence, Wisdom and Charisma saves only (srd:species:gnome)', () => {
    for (const a of ['int', 'wis', 'cha'] as const) expect(adv(gnome(), save(a)), a).toEqual(['Gnomish Cunning']);
    for (const a of ['str', 'dex', 'con'] as const) expect(adv(gnome(), save(a)), a).toEqual([]);
    expect(adv(gnome(), req({ skill: 'arcana' }))).toEqual([]);
    expect(adv(gnome(), initiative)).toEqual([]);
    // By the species word, as Luck is found, while the sheet records no species traits.
    expect(adv(human({ species: 'Gnome' }), save('int'))).toEqual(['Gnomish Cunning']);
    // From any source: a DM's boon of the name.
    expect(adv(human({ features: [trait('Gnomish Cunning', 'A boon', 'boon')] }), save('int'))).toEqual(['Gnomish Cunning']);
    // A sheet that lists its species traits without it, or another name, doesn't have it.
    expect(adv(gnome({ features: [trait('Darkvision', 'Gnome')] }), save('int'))).toEqual([]);
    expect(adv(gnome({ features: [trait('Gnomish Wiles', 'Gnome')] }), save('int'))).toEqual([]);
    // By the species word only where the SRD's words fit: a book's species recorded as 2024 (an older gnome's trait is
    // narrower), with no species traits on the sheet.
    const bookGnome = (format?: '2024' | '2014') =>
      human({ species: 'Gnome', speciesId: 'lib:lamp:species:gnome', speciesRef: lampRef('lib:lamp:species:gnome', 'species', 'Gnome', format) });
    for (const g of [bookGnome('2014'), bookGnome()]) expect(adv(g, save('int')), g.speciesRef?.format).toEqual([]);
    expect(adv(bookGnome('2024'), save('int'))).toEqual(['Gnomish Cunning']);
    // A feature of the name still counts, from any source.
    expect(adv({ ...bookGnome('2014'), features: [trait('Gnomish Cunning', 'Gnome')] }, save('int'))).toEqual(['Gnomish Cunning']);
    expect(planUnpromptedRoll(gnome(), req({ rollType: 'save', ability: 'wis', reason: 'Unprompted roll' }))).toMatchObject({
      advantage: 'advantage',
      words: ['with Advantage (Gnomish Cunning)'],
    });
  });

  it('Danger Sense: Advantage on Dexterity saves from Barbarian 2, unless the hero is Incapacitated (srd:rule:barbarian-danger-sense; srd:condition:incapacitated; srd:condition:restrained)', () => {
    expect(adv(barbarian(2), save('dex'))).toEqual(['Danger Sense']);
    expect(adv(barbarian(1), save('dex'))).toEqual([]);
    expect(adv(barbarian(2), save('str'))).toEqual([]);
    expect(rollSituation(barbarian(2, { conditions: [{ id: 'incapacitated' }] }), save('dex'))).toEqual(NONE);
    // Stunned includes Incapacitated, and the save fails without a roll (srd:condition:stunned).
    expect(rollSituation(barbarian(2, { conditions: [{ id: 'stunned' }] }), save('dex'))).toMatchObject({
      advantage: [],
      autoFail: 'Stunned: automatically fails Strength and Dexterity saving throws.',
    });
    const restrained = rollSituation(barbarian(2, { conditions: [{ id: 'restrained' }] }), save('dex'));
    expect(restrained).toMatchObject({ advantage: ['Danger Sense'], disadvantage: ['Restrained'] });
    expect(combineAdvantage('normal', restrained)).toBe('normal');
  });

  it('Feral Instinct: Advantage on Initiative from Barbarian 7 (srd:rule:barbarian-feral-instinct; srd:condition:invisible; srd:condition:incapacitated; srd:rule:surprise)', () => {
    expect(adv(barbarian(7), initiative)).toEqual(['Feral Instinct']);
    expect(adv(barbarian(6), initiative)).toEqual([]);
    expect(adv(barbarian(7), save('dex'))).toEqual(['Danger Sense']);
    const invisible = rollSituation(barbarian(7, { conditions: [{ id: 'invisible' }] }), initiative);
    expect(invisible.advantage).toEqual(['Invisible', 'Feral Instinct']);
    expect(combineAdvantage('normal', invisible)).toBe('advantage');
    const incapacitated = rollSituation(barbarian(7, { conditions: [{ id: 'incapacitated' }] }), initiative);
    expect(incapacitated).toMatchObject({ advantage: ['Feral Instinct'], disadvantage: ['Incapacitated (surprised)'] });
    expect(combineAdvantage('normal', incapacitated)).toBe('normal');
    // The DM's surprise Disadvantage cancels it too.
    expect(combineAdvantage('disadvantage', rollSituation(barbarian(7), initiative))).toBe('normal');
  });

  it('Remarkable Athlete: Advantage on Initiative and Strength (Athletics) checks from Champion 3 (srd:rule:fighter-champion-remarkable-athlete; srd:condition:poisoned)', () => {
    expect(adv(champion(), initiative)).toEqual(['Remarkable Athlete']);
    expect(adv(champion(), req({ skill: 'athletics' }))).toEqual(['Remarkable Athlete']);
    // Athletics made with Dexterity, a plain Strength check, a Strength save, another skill: none.
    for (const r of [req({ skill: 'athletics', ability: 'dex' }), req({ rollType: 'ability', ability: 'str' }), save('str'), req({ skill: 'acrobatics' })]) {
      expect(adv(champion(), r)).toEqual([]);
    }
    expect(adv(champion(2), initiative)).toEqual([]);
    expect(adv(human({ classes: [cls('Fighter', 3, { subclass: 'Lamp Guard' })] }), initiative)).toEqual([]);
    const poisoned = rollSituation(champion(3, { conditions: [{ id: 'poisoned' }] }), req({ skill: 'athletics' }));
    expect(poisoned).toMatchObject({ advantage: ['Remarkable Athlete'], disadvantage: ['Poisoned'] });
    expect(combineAdvantage('normal', poisoned)).toBe('normal');
    const both = human({ classes: [cls('Fighter', 3, { subclass: 'Champion', subclassId: 'srd:subclass:champion' }), cls('Barbarian', 7, { hitDie: 12 })] });
    expect(adv(both, initiative)).toEqual(['Remarkable Athlete', 'Feral Instinct']);
  });

  it("a class feature is found as the critical range is: each class's own levels, a 2024 book's class, or a feature of its name (srd:rule:multiclassing-class-features; srd:class:barbarian; srd:subclass:champion)", () => {
    expect(adv(human({ classes: [cls('Barbarian', 2, { hitDie: 12 }), cls('Wizard', 3)] }), save('dex'))).toEqual(['Danger Sense']);
    expect(adv(human({ classes: [cls('Fighter', 5), cls('Barbarian', 1)] }), save('dex'))).toEqual([]);
    // A DM's own class of the name.
    expect(adv(human({ classes: [cls('Barbarian', 2, { classId: 'class:barbarian' })] }), save('dex'))).toEqual(['Danger Sense']);
    expect(adv(book('2024'), initiative)).toEqual(['Feral Instinct']);
    expect(adv(book('2014'), initiative)).toEqual([]);
    expect(adv(book(), initiative)).toEqual([]);
    expect(adv({ ...book('2014'), features: [trait('Feral Instinct', 'Barbarian 7', 'class')] }, initiative)).toEqual(['Feral Instinct']);
    expect(adv(human({ features: [trait('Danger Sense (Barbarian)', 'Barbarian 2', 'class')] }), save('dex'))).toEqual(['Danger Sense']);
    // A book's Champion counts by its feature only.
    const libChampion = human({ classes: [cls('Fighter', 3, { subclass: 'Champion', subclassId: 'lib:lamp:subclass:champion' })] });
    expect(adv(libChampion, initiative)).toEqual([]);
    expect(adv({ ...libChampion, features: [trait('Remarkable Athlete', 'Fighter 3', 'subclass')] }, initiative)).toEqual(['Remarkable Athlete']);
  });

  it("an older edition's Danger Sense or Remarkable Athlete, copied from the hero's own book class or subclass, isn't counted; its Feral Instinct is (srd:rule:barbarian-danger-sense; srd:rule:fighter-champion-remarkable-athlete; srd:rule:barbarian-feral-instinct)", () => {
    expect(adv(book('2014', 'Danger Sense'), save('dex'))).toEqual([]);
    // An unmarked edition isn't 2024, as rulesClassFor reads it.
    expect(adv(book(undefined, 'Danger Sense'), save('dex'))).toEqual([]);
    expect(adv(book('2024', 'Danger Sense'), save('dex'))).toEqual(['Danger Sense']);
    expect(adv(book('2014', 'Feral Instinct'), initiative)).toEqual(['Feral Instinct']);
    expect(adv(bookChampion('2014'), initiative)).toEqual([]);
    expect(adv(bookChampion('2014'), req({ skill: 'athletics' }))).toEqual([]);
    expect(adv(bookChampion('2024'), initiative)).toEqual(['Remarkable Athlete']);
    // A copy whose entry isn't the hero's own: a feature the DM added in the book's words.
    expect(adv(human({ features: book('2014', 'Danger Sense').features }), save('dex'))).toEqual(['Danger Sense']);
    // A DM's feature with no ref, beside the older book's class.
    expect(adv({ ...book('2014'), features: [trait('Danger Sense', 'Barbarian 2', 'class')] }, save('dex'))).toEqual(['Danger Sense']);
  });

  it("an older edition's Danger Sense, not counted, is noted for the DM on a Dexterity save the dice decide without Advantage; an older Remarkable Athlete isn't (srd:rule:barbarian-danger-sense; srd:condition:incapacitated; srd:rule:fighter-champion-remarkable-athlete)", () => {
    const older = { ...NONE, notes: ['Danger Sense: Advantage on some saving throws; see the trait.'] };
    expect(rollSituation(book('2014', 'Danger Sense'), save('dex'))).toEqual(older);
    expect(rollSituation(book(undefined, 'Danger Sense'), save('dex'))).toEqual(older);
    // The trait would cancel a Disadvantage; Advantage already holds, so it would change nothing.
    expect(rollSituation(book('2014', 'Danger Sense'), save('dex', { advantage: 'disadvantage' }))).toEqual(older);
    expect(rollSituation(book('2014', 'Danger Sense'), save('dex', { advantage: 'advantage' }))).toEqual(NONE);
    // Not another save, not while Incapacitated, not without the copy.
    expect(rollSituation(book('2014', 'Danger Sense'), save('str'))).toEqual(NONE);
    expect(rollSituation({ ...book('2014', 'Danger Sense'), conditions: [{ id: 'incapacitated' }] }, save('dex'))).toEqual(NONE);
    expect(rollSituation(book('2014'), save('dex'))).toEqual(NONE);
    // Counted ones carry their Advantage and no note: a 2024 book's copy, or the hero's SRD Barbarian levels.
    expect(rollSituation(book('2024', 'Danger Sense'), save('dex'))).toEqual({ ...NONE, advantage: ['Danger Sense'] });
    const multiclass = book('2014', 'Danger Sense');
    expect(rollSituation({ ...multiclass, classes: [...multiclass.classes, cls('Barbarian', 2, { hitDie: 12 })] }, save('dex'))).toEqual({ ...NONE, advantage: ['Danger Sense'] });
    // The sheet's own roll: in the DM's notice only.
    const plan = planUnpromptedRoll(book('2014', 'Danger Sense'), req({ rollType: 'save', ability: 'dex', reason: 'Unprompted roll' }));
    expect(finishUnpromptedRoll(plan, rollD20Test(2, { rng: { next: () => 0.5 } }))).toMatchObject({ words: [], notes: ['Check: ' + older.notes[0]] });
    // An older Remarkable Athlete gives no Advantage: nothing to note.
    expect(rollSituation(bookChampion('2014'), initiative)).toEqual(NONE);
    expect(rollSituation(bookChampion('2014'), req({ skill: 'athletics' }))).toEqual(NONE);
  });

  it("a subclass ref that records no edition reads its class's of the same book, the ref kept in step (srd:rule:fighter-champion-remarkable-athlete)", () => {
    /** The book's Champion, taken before refs recorded editions, on a Fighter of `sourceId` recorded as `format`. */
    const unmarked = (format: '2024' | '2014', sourceId = 'lamp') => {
      const hero = bookChampion();
      return { ...hero, classes: hero.classes.map((cl) => ({ ...cl, ref: { ...lampRef('lib:lamp:class:fighter', 'class', 'Fighter', format), sourceId } })) };
    };
    expect(adv(unmarked('2024'), initiative)).toEqual(['Remarkable Athlete']);
    expect(adv(unmarked('2024'), req({ skill: 'athletics' }))).toEqual(['Remarkable Athlete']);
    expect(adv(unmarked('2014'), initiative)).toEqual([]);
    // Another book's class says nothing of the subclass's edition: unmarked, it isn't 2024.
    expect(adv(unmarked('2024', 'another'), initiative)).toEqual([]);
    // A subclass ref that records its edition keeps it: an older subclass on a 2024 book's Fighter.
    const mixed = bookChampion('2014');
    const fighter2024 = { ...mixed, classes: mixed.classes.map((cl) => ({ ...cl, ref: lampRef('lib:lamp:class:fighter', 'class', 'Fighter', '2024') })) };
    expect(adv(fighter2024, initiative)).toEqual([]);
  });

  it('Brave, Fey Ancestry and Dwarven Resilience: a note on a save the dice decide without Advantage, of any ability (srd:species:halfling; srd:species:elf; srd:species:dwarf; srd:rule:d20-tests-advantage-disadvantage-they-don-t-stack)', () => {
    const fey = 'Fey Ancestry: Advantage on saving throws to avoid or end the Charmed condition.';
    for (const a of ['str', 'dex', 'con', 'int', 'wis', 'cha'] as const) {
      expect(rollSituation(mira(), save(a)), a).toMatchObject({ advantage: [], notes: [fey] });
    }
    const halfling = human({ species: 'Halfling', features: [trait('Brave', 'Halfling'), trait('Luck', 'Halfling')] });
    expect(rollSituation(halfling, save('wis')).notes).toEqual(['Brave: Advantage on saving throws to avoid or end the Frightened condition.']);
    const resilience = ['Dwarven Resilience: Advantage on saving throws to avoid or end the Poisoned condition.'];
    expect(rollSituation(human({ species: 'Dwarf', features: [trait('Dwarven Resilience', 'Dwarf')] }), save('con')).notes).toEqual(resilience);
    // No species traits recorded: the species word.
    expect(rollSituation(human({ species: 'Lamplit Dwarf' }), save('con')).notes).toEqual(resilience);
    // Advantage already holds, so the trait changes nothing; it would cancel a Disadvantage.
    expect(rollSituation(mira(), save('wis', { advantage: 'advantage' })).notes).toEqual([]);
    expect(rollSituation(mira(), save('wis', { advantage: 'disadvantage' })).notes).toEqual([fey]);
    // The sheet's own Advantage.
    const cunning = mira({ features: [...mira().features, trait('Gnomish Cunning', 'A boon', 'boon')] });
    expect(rollSituation(cunning, save('wis'))).toMatchObject({ advantage: ['Gnomish Cunning'], notes: [] });
    expect(rollSituation(cunning, save('con'))).toMatchObject({ advantage: [], notes: [fey] });
    // A book's species: the SRD sentence only for one recorded as 2024.
    const dwarf = (format?: '2024' | '2014') =>
      human({ species: 'Lamplit Dwarf', speciesRef: lampRef('lib:lamp:species:dwarf', 'species', 'Dwarf', format), features: [trait('Dwarven Resilience', 'Dwarf')] });
    for (const d of [dwarf('2014'), dwarf()]) expect(rollSituation(d, save('con')).notes).toEqual(['Dwarven Resilience: Advantage on some saving throws; see the trait.']);
    expect(rollSituation(dwarf('2024'), save('con')).notes).toEqual(resilience);
    // An automatic failure: nothing is rolled (srd:condition:stunned).
    expect(rollSituation(mira({ conditions: [{ id: 'stunned' }] }), save('dex')).notes).toEqual([]);
    // Not a death save, a check, an attack or Initiative.
    for (const r of [req({ rollType: 'death-save' }), req({ skill: 'arcana' }), req({ rollType: 'attack', attackName: 'Dagger' }), initiative]) {
      expect(rollSituation(mira(), r).notes, r.rollType).toEqual([]);
    }
    const plan = planUnpromptedRoll(mira(), req({ rollType: 'save', ability: 'int', reason: 'Unprompted roll' }));
    expect(plan).toMatchObject({ advantage: 'normal', words: [] });
    expect(finishUnpromptedRoll(plan, rollD20Test(5, { rng: { next: () => 0.5 } }))).toMatchObject({ words: [], notes: ['Check: ' + fey] });
  });

  it('a roll none of them touches reads exactly as before (srd:rule:fighter-champion-improved-critical)', () => {
    expect(rollSituation(human(), save('int'))).toEqual(NONE);
    expect(rollSituation(barbarian(6), initiative)).toEqual(NONE);
    expect(rollSituation(champion(), req({ rollType: 'attack', attackName: 'Dagger' }))).toEqual({ ...NONE, critRange: 19 });
  });
});
