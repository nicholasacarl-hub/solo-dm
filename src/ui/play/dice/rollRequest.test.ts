import { describe, expect, it, vi } from 'vitest';
import { sampleCharacter } from '@/test/fixtures';
import type { PlayerRollRequest } from '@/types';
import {
  criticalExpression,
  diceExpression,
  effectiveDc,
  formatParts,
  luckRerollInstructions,
  modifierParts,
  physicalInstructions,
  rollKind,
  withAttackRollRules,
} from './rollRequest';

vi.mock('@/engine', () => import('../testing/engineMock'));

const req = (r: Partial<PlayerRollRequest>): PlayerRollRequest => ({
  rollType: 'skill',
  revealDc: true,
  advantage: 'normal',
  reason: 'Test',
  ...r,
});

describe('roll request helpers', () => {
  it('tells d20 tests from dice pools', () => {
    expect(rollKind(req({ rollType: 'save' }))).toBe('d20');
    expect(rollKind(req({ rollType: 'damage', expression: '1d8' }))).toBe('dice');
    expect(rollKind(req({ rollType: 'custom' }))).toBe('d20');
    expect(rollKind(req({ rollType: 'custom', expression: '1d100' }))).toBe('dice');
    expect(effectiveDc(req({ rollType: 'death-save' }))).toBe(10);
  });

  it('doubles damage dice on a critical hit', () => {
    expect(criticalExpression('1d8+3')).toBe('2d8+3');
    expect(criticalExpression('2d6+1d4-1')).toBe('4d6+2d4-1');
    expect(criticalExpression('not dice')).toBe('not dice');
  });

  it('finds damage dice from the sheet when the request has none', () => {
    const mira = sampleCharacter();
    expect(diceExpression(req({ rollType: 'damage', expression: '2d6' }), mira)).toBe('2d6');
    expect(diceExpression(req({ rollType: 'damage', attackName: 'dagger' }), mira)).toBe('1d4+2');
    // Given both, the DM's own dice (the Light extra attack with her other Dagger, which adds no DEX): as given.
    expect(diceExpression(req({ rollType: 'damage', attackName: 'Dagger', expression: '1d4' }), mira)).toBe('1d4');
    expect(diceExpression(req({ rollType: 'hit-die' }), mira)).toBe('1d6');
  });

  it("takes a Blowgun's fixed 1 from the sheet without DEX, and a critical hit has no dice to double", () => {
    // srd:rule:damage-and-healing-damage-rolls: "you don't add your ability modifier to a fixed damage amount that
    // doesn't use a roll, such as the damage of a Blowgun." (The engine stand-in runs the engine's own rule for it.)
    const base = sampleCharacter();
    const blowgun = { id: 'atk-bg', name: 'Blowgun', ability: 'dex' as const, proficient: true, damage: '1', damageType: 'piercing' };
    const mira = { ...base, attacks: [...base.attacks, blowgun] };
    expect(diceExpression(req({ rollType: 'damage', attackName: 'Blowgun' }), mira)).toBe('1');
    expect(criticalExpression('1')).toBe('1');
  });

  it('explains a skill modifier from the sheet', () => {
    const mira = sampleCharacter();
    expect(modifierParts(mira, req({ skill: 'arcana' }), 5)).toEqual([
      { label: 'INT', value: 3 },
      { label: 'Proficiency', value: 2 },
    ]);
    expect(formatParts(modifierParts(mira, req({ skill: 'arcana' }), 5))).toBe('INT +3 · Proficiency +2');
  });

  it('names a wielded magic weapon\'s +N in an attack\'s breakdown (srd:magic-item:weapon-1-2-or-3: "You have a bonus to attack rolls and damage rolls made with this magic weapon.")', () => {
    const base = sampleCharacter();
    const mira = { ...base, inventory: [...base.inventory, { id: 'plus', name: '+1 Dagger', quantity: 1, category: 'weapon' as const, magic: true, equipped: true }] };
    expect(formatParts(modifierParts(mira, req({ rollType: 'attack', attackName: 'Dagger' }), 5))).toBe('Dagger +2 · Proficiency +2 · Magic weapon +1');
    // Put away, it isn't counted, so it isn't named.
    const away = { ...mira, inventory: mira.inventory.map((i) => (i.id === 'plus' ? { ...i, equipped: false } : i)) };
    expect(formatParts(modifierParts(away, req({ rollType: 'attack', attackName: 'Dagger' }), 4))).toBe('Dagger +2 · Proficiency +2');
    // A book's numbers, uneven (+2 to attack rolls, +1 to damage rolls): the attack's part is the attack's +2.
    const book = { ...base, inventory: [...base.inventory, { id: 'book', name: 'Dagger, +2', quantity: 1, category: 'weapon' as const, magic: true, equipped: true, bonuses: { attack: 2, damage: 1 } }] };
    expect(formatParts(modifierParts(book, req({ rollType: 'attack', attackName: 'Dagger' }), 6))).toBe('Dagger +2 · Proficiency +2 · Magic weapon +2');
    // A book's numbers for damage only: the attack roll's total holds none of them, so its breakdown names none.
    const toDamage = { ...base, inventory: [...base.inventory, { id: 'dmg', name: '+1 Dagger', quantity: 1, category: 'weapon' as const, magic: true, equipped: true, bonuses: { damage: 1 } }] };
    expect(formatParts(modifierParts(toDamage, req({ rollType: 'attack', attackName: 'Dagger' }), 4))).toBe('Dagger +2 · Proficiency +2');
    // Attuned and not put away (the sheet's Attune leaves Equip off), it's wielded too: counted, so named.
    const attuned = { ...base, inventory: [...base.inventory, { id: 'att', name: '+1 Dagger', quantity: 1, category: 'magic-item' as const, magic: true, attuned: true }] };
    expect(formatParts(modifierParts(attuned, req({ rollType: 'attack', attackName: 'Dagger' }), 5))).toBe('Dagger +2 · Proficiency +2 · Magic weapon +1');
    // Added as Gear on the sheet (no magic flag) and equipped: its name's +1 counts, so it's named too.
    const gear = { ...base, inventory: [...base.inventory, { id: 'gear', name: '+1 Dagger', quantity: 1, category: 'gear' as const, equipped: true }] };
    expect(formatParts(modifierParts(gear, req({ rollType: 'attack', attackName: 'Dagger' }), 5))).toBe('Dagger +2 · Proficiency +2 · Magic weapon +1');
  });

  it("explains a weapon off the sheet as the engine priced it, never as a sheet attack whose name holds its name or is held in it", () => {
    const base = sampleCharacter();
    const greatclub = { id: 'atk-greatclub', name: 'Greatclub', ability: 'str' as const, proficient: true, damage: '1d8', damageType: 'bludgeoning' };
    const hero = { ...base, attacks: [...base.attacks, greatclub], inventory: [...base.inventory, { id: 'gc', name: '+1 Greatclub', quantity: 1, category: 'weapon' as const, magic: true, equipped: true }] };
    // "Club" with `ability` is STR + proficiency: the roll tool keeps a sheet attack's own name, so this one is off it.
    expect(formatParts(modifierParts(hero, req({ rollType: 'attack', attackName: 'Club', ability: 'str' }), 1))).toBe('Modifier +1');
    // Nor the other way round: an off-sheet weapon whose name holds a sheet attack's (srd:magic-item:dagger-of-venom).
    expect(formatParts(modifierParts(hero, req({ rollType: 'attack', attackName: 'Dagger of Venom', ability: 'dex' }), 4))).toBe('Modifier +4');
    // Nor one that ends with it or adds a note: other daggers off the sheet, rolled with `ability` as the refusal asks.
    expect(formatParts(modifierParts(hero, req({ rollType: 'attack', attackName: 'Thrown Dagger', ability: 'dex' }), 4))).toBe('Modifier +4');
    expect(formatParts(modifierParts(hero, req({ rollType: 'attack', attackName: 'Dagger (thrown)', ability: 'dex' }), 4))).toBe('Modifier +4');
    expect(formatParts(modifierParts(hero, req({ rollType: 'attack', attackName: 'Greatclub' }), 2))).toBe('Greatclub −1 · Proficiency +2 · Magic weapon +1');
  });

  it('puts what the sheet cannot explain under "Other"', () => {
    const mira = sampleCharacter({ exhaustion: 1 });
    expect(modifierParts(mira, req({ rollType: 'save', ability: 'wis' }), 2)).toEqual([
      { label: 'WIS', value: 1 },
      { label: 'Proficiency', value: 2 },
      { label: 'Exhaustion', value: -2 },
      { label: 'Other', value: 1 },
    ]);
    expect(modifierParts(null, req({ skill: 'stealth' }), 4)).toEqual([{ label: 'Modifier', value: 4 }]);
  });

  it('writes physical-dice instructions', () => {
    expect(physicalInstructions(req({ advantage: 'advantage' }), null)).toBe(
      'Advantage: roll two d20s and enter the higher.',
    );
    expect(physicalInstructions(req({ rollType: 'damage' }), '2d6+3')).toBe(
      'Roll 2d6+3 and enter the total, including the +3.',
    );
    expect(physicalInstructions(req({ rollType: 'hit-die' }), '1d8')).toBe('Roll 1d8 and enter the total.');
  });

  it('asks for only the d20 that showed 1 on a Luck reroll (SRD 5.2.1 Halfling: Luck)', () => {
    expect(luckRerollInstructions(req({}))).toBe('Luck: roll your d20 again and enter the new number.');
    // With Advantage the kept d20 is a 1 only when both were.
    expect(luckRerollInstructions(req({ advantage: 'advantage' }))).toBe('Luck: both d20s showed 1. Roll one of them again and enter the new number.');
    expect(luckRerollInstructions(req({ advantage: 'disadvantage' }))).toBe('Luck: roll the d20 that showed 1 again, then enter the lower of your two d20s.');
  });

  it('applies natural 20 / natural 1 to attack rolls', () => {
    const base = { expression: '1d20+4', total: 24, dice: [], modifier: 4, breakdown: '', dc: 25, success: false };
    expect(withAttackRollRules({ ...base, natural: 20 }).success).toBe(true);
    expect(withAttackRollRules({ ...base, natural: 1, total: 30, success: true }).success).toBe(false);
    expect(withAttackRollRules({ ...base, natural: 12 }).success).toBe(false);
  });
});
