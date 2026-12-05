/**
 * The sheet's own rolls on the real engine: a damage roll (an attack's damage button) never totals below 0, tapped or
 * entered from physical dice (srd:rule:damage-and-healing-damage-rolls, SRD 5.2.1 "Damage Rolls": "If there's a
 * penalty to the damage, it's possible to deal 0 damage but not negative damage."). Other rolls keep their totals.
 */
import { describe, expect, it } from 'vitest';
import { manualResult, rollNow, type SheetRoll } from './useSheetActions';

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
