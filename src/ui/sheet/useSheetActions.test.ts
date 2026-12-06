/**
 * The sheet's own rolls on the real engine: a damage roll (an attack's damage button) never totals below 0, tapped or
 * entered from physical dice (srd:rule:damage-and-healing-damage-rolls, SRD 5.2.1 "Damage Rolls": "If there's a
 * penalty to the damage, it's possible to deal 0 damage but not negative damage."). Other rolls keep their totals.
 */
import { describe, expect, it } from 'vitest';
import { rerollNaturalOne, rollD20Test, type Rng } from '@/engine/dice';
import { manualResult, plainBreakdown, rollNow, type SheetRoll } from './useSheetActions';

const FLOORED = "→ 0 (damage can't be negative)";
const club: SheetRoll = { kind: 'dice', damage: true, expression: '1d4-10', label: 'Club damage' };

describe('sheet damage rolls never total below 0 (srd:rule:damage-and-healing-damage-rolls)', () => {
  it('counts a tapped damage total below 0 as 0 and keeps what the dice came to', () => {
    // A d4 shows 1 to 4, so 1d4 − 10 is always −9 to −6.
    const r = rollNow(club);
    expect(r.total).toBe(0);
    expect(r.clampedFrom).toBeGreaterThanOrEqual(-9);
    expect(r.clampedFrom).toBeLessThanOrEqual(-6);
    expect(r.breakdown.endsWith(FLOORED)).toBe(true);
  });

  it('counts a physical-dice damage total below 0 as 0, as entered', () => {
    const r = manualResult({ ...club, expression: '1d4-3' }, -2);
    expect(r).toMatchObject({ total: 0, clampedFrom: -2, breakdown: `1d4-3 = −2 (physical dice) ${FLOORED}` });
  });

  it('leaves other rolls their totals: dice that are not damage, and a d20 test', () => {
    const custom = rollNow({ kind: 'dice', expression: '1d4-10', label: 'Roll 1d4-10' });
    expect(custom.total).toBeLessThanOrEqual(-6);
    expect(custom).not.toHaveProperty('clampedFrom');
    expect(manualResult({ kind: 'dice', expression: '1d4-3', label: 'Roll 1d4-3' }, -2)).toMatchObject({ total: -2 });
    expect(rollNow({ kind: 'd20', modifier: -25, label: 'Strength check (STR)' }).total).toBeLessThanOrEqual(-5);
  });
});

describe("a roll's toast is plain text: dropped dice and Luck's reroll in words (plainBreakdown)", () => {
  const d20s = (...faces: number[]): Rng => ({ next: () => ((faces.shift() ?? 10) - 0.5) / 20 });

  it('says a die Disadvantage drops as "dropped" (srd:rule:d20-tests-advantage-disadvantage)', () => {
    const r = rollD20Test(5, { advantage: 'disadvantage', rng: d20s(15, 6) });
    expect(r.breakdown).toBe('d20 (~~15~~, 6) + 5 = 11');
    expect(plainBreakdown(r.breakdown)).toBe('d20 (15 dropped, 6) + 5 = 11');
  });

  it('says Luck\'s reroll as "rerolled", and a rerolled die Disadvantage then drops as both (srd:species:halfling)', () => {
    const luck = rerollNaturalOne(rollD20Test(5, { rng: d20s(1) }), { rng: d20s(14) });
    expect(plainBreakdown(luck.breakdown)).toBe('d20 (1 rerolled → 14, Luck) + 5 = 19');
    const both = rerollNaturalOne(rollD20Test(5, { advantage: 'disadvantage', rng: d20s(1, 9) }), { rng: d20s(15) });
    expect(both.breakdown).toBe('2d20 (~~1~~ → ~~15~~, 9, Luck) + 5 = 14');
    expect(plainBreakdown(both.breakdown)).toBe('2d20 (1 rerolled → 15 dropped, 9, Luck) + 5 = 14');
  });

  it('leaves a breakdown without marks as it is', () => {
    expect(plainBreakdown('d20 (12) + 5 = 17')).toBe('d20 (12) + 5 = 17');
    expect(plainBreakdown('1d8+3 = 9 (physical dice)')).toBe('1d8+3 = 9 (physical dice)');
  });
});
