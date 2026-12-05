import { describe, expect, it } from 'vitest';
import {
  DiceError,
  applyAttackRollRules,
  averageRoll,
  criticalDice,
  cryptoRng,
  d20Expression,
  diceRange,
  isValidDice,
  manualD20Result,
  manualDamageResult,
  manualRollResult,
  normalizeDice,
  parseDice,
  randomInt,
  rerollNaturalOne,
  rollD20Test,
  rollDamage,
  rollDice,
  rollDie,
  rollsADie,
  seededRng,
  type Rng,
} from './dice';

/** An Rng that makes the given die faces come up, in order. */
function faces(...rolls: Array<[value: number, sides: number]>): Rng {
  let i = 0;
  return { next: () => (rolls[i] ? (rolls[i][0] - 0.5) / rolls[i++][1] : 0.5) };
}

describe('parseDice', () => {
  it('parses dice, flat terms and defaults', () => {
    expect(parseDice('2d6+3')).toEqual([
      { kind: 'dice', sign: 1, count: 2, sides: 6 },
      { kind: 'flat', sign: 1, value: 3 },
    ]);
    expect(parseDice('d20')).toEqual([{ kind: 'dice', sign: 1, count: 1, sides: 20 }]);
    expect(parseDice('D%')).toEqual([{ kind: 'dice', sign: 1, count: 1, sides: 100 }]);
    expect(parseDice('5')).toEqual([{ kind: 'flat', sign: 1, value: 5 }]);
    expect(parseDice('-1')).toEqual([{ kind: 'flat', sign: -1, value: 1 }]);
  });

  it('parses keep / drop suffixes', () => {
    expect(parseDice('4d6kh3')[0]).toEqual({ kind: 'dice', sign: 1, count: 4, sides: 6, keep: { mode: 'kh', n: 3 } });
    expect(parseDice('2d20kl1')[0]).toMatchObject({ keep: { mode: 'kl', n: 1 } });
    expect(parseDice('4d6dl1')[0]).toMatchObject({ keep: { mode: 'kh', n: 3 } });
    expect(parseDice('4d6dh1')[0]).toMatchObject({ keep: { mode: 'kl', n: 3 } });
    expect(parseDice('2d20k')[0]).toMatchObject({ keep: { mode: 'kh', n: 1 } });
    // Keeping every die is the same as no keep at all.
    expect(parseDice('4d6kh4')[0]).not.toHaveProperty('keep');
  });

  it('accepts spaces around operators and a typographic minus', () => {
    expect(parseDice(' 1d20 + 5 ')).toHaveLength(2);
    expect(parseDice('1d20 − 2')[1]).toEqual({ kind: 'flat', sign: -1, value: 2 });
    expect(parseDice('1d8+2d6+3')).toHaveLength(3);
  });

  it('throws helpful DiceErrors', () => {
    expect(() => parseDice('2dd6')).toThrow(DiceError);
    expect(() => parseDice('2dd6')).toThrow("Couldn't read '2dd6' — try something like 2d6+3");
    expect(() => parseDice('')).toThrow(/Nothing to roll/);
    expect(() => parseDice('101d6')).toThrow(/Too many dice/);
    expect(() => parseDice('1d0')).toThrow(/impossible die/);
    expect(() => parseDice('1d1001')).toThrow(/impossible die/);
    expect(() => parseDice('0d6')).toThrow(/rolls no dice/);
    expect(() => parseDice('4d6kh5')).toThrow(/Can't keep 5 of 4/);
    expect(() => parseDice('4d6dl4')).toThrow(/keep at least 1/);
    expect(() => parseDice('2d6 3')).toThrow(/Couldn't read/);
    expect(() => parseDice('1d20+')).toThrow(/Couldn't read/);
    expect(() => parseDice('fireball')).toThrow(/Couldn't read 'fireball'/);
  });

  it('validates and normalizes', () => {
    expect(isValidDice('1d20+5')).toBe(true);
    expect(isValidDice('2dd6')).toBe(false);
    expect(normalizeDice('1d20 + 5')).toBe('1d20+5');
    expect(normalizeDice('D20')).toBe('1d20');
    expect(normalizeDice('d%')).toBe('1d100');
    expect(normalizeDice('4d6dl1')).toBe('4d6kh3');
    expect(normalizeDice('-1 + d4')).toBe('-1+1d4');
  });
});

describe('rngs', () => {
  it('seededRng is deterministic and in [0, 1)', () => {
    const a = seededRng(42);
    const b = seededRng(42);
    const seqA = Array.from({ length: 50 }, () => a.next());
    const seqB = Array.from({ length: 50 }, () => b.next());
    expect(seqA).toEqual(seqB);
    expect(seqA.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(seededRng(43).next()).not.toBe(seededRng(42).next());
  });

  it('cryptoRng and randomInt stay in range and cover every face', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 600; i++) {
      const x = cryptoRng.next();
      expect(x >= 0 && x < 1).toBe(true);
      seen.add(rollDie(6));
    }
    expect([...seen].sort()).toEqual([1, 2, 3, 4, 5, 6]);
    const ints = Array.from({ length: 200 }, () => randomInt(3, seededRng(7)));
    expect(ints.every((n) => n >= 0 && n < 3)).toBe(true);
  });

  it('seeded rolls are reproducible', () => {
    expect(rollDice('4d6kh3', { rng: seededRng(9) })).toEqual(rollDice('4d6kh3', { rng: seededRng(9) }));
  });
});

describe('rollDice', () => {
  it('rolls and explains an expression', () => {
    const r = rollDice('2d6+3', { rng: faces([3, 6], [5, 6]) });
    expect(r.total).toBe(11);
    expect(r.modifier).toBe(3);
    expect(r.dice).toEqual([
      { sides: 6, value: 3 },
      { sides: 6, value: 5 },
    ]);
    expect(r.expression).toBe('2d6+3');
    expect(r.breakdown).toBe('2d6 (3, 5) + 3 = 11');
    expect(r.natural).toBeUndefined();
  });

  it('keeps the highest dice and flags dropped ones', () => {
    const r = rollDice('4d6kh3', { rng: faces([6, 6], [1, 6], [4, 6], [5, 6]) });
    expect(r.total).toBe(15);
    expect(r.dice.filter((d) => d.dropped)).toEqual([{ sides: 6, value: 1, dropped: true }]);
    expect(r.breakdown).toBe('4d6 (6, ~~1~~, 4, 5) = 15');
  });

  it('doubles dice on a critical hit', () => {
    const r = rollDice('1d8+3', { critical: true, rng: faces([8, 8], [2, 8]) });
    expect(r.expression).toBe('2d8+3');
    expect(r.dice).toHaveLength(2);
    expect(r.total).toBe(13);
    expect(criticalDice('1d8+2d6+3')).toBe('2d8+4d6+3');
    expect(rollDice('4d6kh3', { critical: true, rng: seededRng(1) }).dice).toHaveLength(8);
  });

  it('marks a single-d20 expression as a d20 test', () => {
    const r = rollDice('1d20+5', { rng: faces([20, 20]) });
    expect(r).toMatchObject({ natural: 20, isCritical: true, isFumble: false, advantage: 'normal', total: 25 });
    const bless = rollDice('1d20+1d4+2', { rng: faces([1, 20], [3, 4]) });
    expect(bless).toMatchObject({ natural: 1, isFumble: true, total: 6 });
  });

  it('handles constants and negative terms', () => {
    expect(rollDice('5')).toMatchObject({ total: 5, breakdown: '5', dice: [] });
    const r = rollDice('1d20-3', { rng: faces([2, 20]) });
    expect(r.total).toBe(-1);
    expect(r.breakdown).toBe('d20 (2) − 3 = −1');
  });

});

// srd:rule:damage-and-healing-damage-rolls — "If there's a penalty to the damage, it's possible to deal 0 damage but
// not negative damage."
describe('damage totals never go below 0 (SRD 5.2.1 "Damage Rolls", srd:rule:damage-and-healing-damage-rolls)', () => {
  it('rollDamage counts a total below 0 as 0, keeping the raw total in clampedFrom and the breakdown', () => {
    expect(rollDamage('1d4-3', { rng: faces([1, 4]) })).toEqual({
      expression: '1d4-3',
      total: 0,
      clampedFrom: -2,
      dice: [{ sides: 4, value: 1 }],
      modifier: -3,
      breakdown: "d4 (1) − 3 = −2 → 0 (damage can't be negative)",
    });
  });

  // srd:rule:damage-and-healing-critical-hits — the doubled dice are rolled first; the floor comes after the modifier.
  it('floors a Critical Hit after its doubled dice and modifier (srd:rule:damage-and-healing-critical-hits)', () => {
    const r = rollDamage('1d4-3', { critical: true, rng: faces([1, 4], [1, 4]) });
    expect(r).toMatchObject({ expression: '2d4-3', total: 0, clampedFrom: -1, dice: [{ sides: 4, value: 1 }, { sides: 4, value: 1 }] });
    expect(r.breakdown).toBe("2d4 (1, 1) − 3 = −1 → 0 (damage can't be negative)");
  });

  it('leaves a total of 0 or more as it is, with no clampedFrom', () => {
    const zero = rollDamage('1d4-3', { rng: faces([3, 4]) });
    expect(zero).toEqual({ expression: '1d4-3', total: 0, dice: [{ sides: 4, value: 3 }], modifier: -3, breakdown: 'd4 (3) − 3 = 0' });
    expect(rollDamage('1d4-3', { rng: faces([4, 4]) })).toEqual(rollDice('1d4-3', { rng: faces([4, 4]) }));
  });

  it("rollDice keeps a total below 0: a roll that isn't damage isn't floored", () => {
    const r = rollDice('1d4-3', { rng: faces([1, 4]) });
    expect(r.total).toBe(-2);
    expect(r).not.toHaveProperty('clampedFrom');
  });

  it('manualDamageResult floors a physical-dice total below 0 the same way', () => {
    expect(manualDamageResult('1d4 - 3', -2)).toEqual({
      expression: '1d4-3',
      total: 0,
      clampedFrom: -2,
      dice: [],
      modifier: -3,
      breakdown: "1d4-3 = −2 (physical dice) → 0 (damage can't be negative)",
    });
    expect(manualDamageResult('1d4-3', 1)).toEqual(manualRollResult('1d4-3', 1));
    expect(manualDamageResult('1d4-3', 0)).toEqual(manualRollResult('1d4-3', 0));
    // Not damage: a hand-rolled total keeps its sign.
    expect(manualRollResult('1d4-3', -2)).toMatchObject({ total: -2, breakdown: '1d4-3 = −2 (physical dice)' });
    expect(manualRollResult('1d4-3', -2)).not.toHaveProperty('clampedFrom');
  });

  it('manualDamageResult still refuses a bad expression or a total that is not a whole number', () => {
    expect(() => manualDamageResult('2dd6', -2)).toThrow(DiceError);
    expect(() => manualDamageResult('1d4-3', -1.5)).toThrow(DiceError);
    expect(() => manualDamageResult('1d4-3', Number.NaN)).toThrow(DiceError);
  });
});

describe('d20 tests', () => {
  it('advantage keeps the higher die and records both', () => {
    const r = rollD20Test(5, { advantage: 'advantage', rng: faces([17, 20], [4, 20]) });
    expect(r.expression).toBe('2d20kh1+5');
    expect(r.natural).toBe(17);
    expect(r.total).toBe(22);
    expect(r.dice).toEqual([
      { sides: 20, value: 17 },
      { sides: 20, value: 4, dropped: true },
    ]);
    expect(r.breakdown).toBe('d20 (17, ~~4~~) + 5 = 22');
    expect(r.advantage).toBe('advantage');
  });

  it('disadvantage keeps the lower die', () => {
    const r = rollD20Test(5, { advantage: 'disadvantage', rng: faces([17, 20], [4, 20]) });
    expect(r.expression).toBe('2d20kl1+5');
    expect(r.natural).toBe(4);
    expect(r.total).toBe(9);
    expect(r.dice[0].dropped).toBe(true);
  });

  it('compares against a DC and flags crits and fumbles', () => {
    expect(rollD20Test(2, { dc: 15, rng: faces([13, 20]) })).toMatchObject({ total: 15, dc: 15, success: true });
    expect(rollD20Test(2, { dc: 15, rng: faces([12, 20]) })).toMatchObject({ success: false });
    expect(rollD20Test(0, { rng: faces([20, 20]) })).toMatchObject({ isCritical: true, expression: '1d20', breakdown: 'd20 (20) = 20' });
    expect(rollD20Test(-2, { rng: faces([1, 20]) })).toMatchObject({ isFumble: true, expression: '1d20-2', total: -1 });
    expect(rollD20Test(3)).not.toHaveProperty('success');
  });

  it('applies attack-roll rules for natural 1s and 20s', () => {
    const nat20 = rollD20Test(0, { dc: 30, rng: faces([20, 20]) });
    expect(nat20.success).toBe(false);
    expect(applyAttackRollRules(nat20).success).toBe(true);
    const nat1 = rollD20Test(20, { dc: 5, rng: faces([1, 20]) });
    expect(applyAttackRollRules(nat1).success).toBe(false);
    const nat19 = rollD20Test(5, { dc: 12, rng: faces([19, 20]) });
    expect(applyAttackRollRules(nat19).isCritical).toBe(false);
    expect(applyAttackRollRules(nat19, { critRange: 19 }).isCritical).toBe(true);
  });

  it('builds d20 expressions', () => {
    expect(d20Expression(5, 'advantage')).toBe('2d20kh1+5');
    expect(d20Expression(-1)).toBe('1d20-1');
    expect(d20Expression(0, 'disadvantage')).toBe('2d20kl1');
  });
});

describe('rerollNaturalOne (SRD 5.2.1 Halfling: Luck)', () => {
  it('rerolls a natural 1 once and uses the new roll', () => {
    const first = rollD20Test(3, { dc: 10, rng: faces([1, 20]) });
    expect(first).toMatchObject({ natural: 1, isFumble: true, success: false });
    const lucky = rerollNaturalOne(first, { rng: faces([12, 20]) });
    expect(lucky).toMatchObject({ natural: 12, total: 15, dc: 10, success: true, isFumble: false, isCritical: false, modifier: 3 });
    expect(lucky.breakdown).toBe('d20 (~~1~~ → 12, Luck) + 3 = 15');
    expect(lucky.dice).toEqual([{ sides: 20, value: 12 }]);
    expect(rerollNaturalOne(lucky, { rng: faces([1, 20]) })).toBe(lucky); // only a 1 is rerolled
  });

  it('with Disadvantage the other die still counts; with Advantage both dice were 1s', () => {
    const dis = rollD20Test(0, { advantage: 'disadvantage', rng: faces([1, 20], [8, 20]) });
    const better = rerollNaturalOne(dis, { rng: faces([15, 20]) });
    expect(better).toMatchObject({ natural: 8, total: 8, advantage: 'disadvantage' });
    expect(better.breakdown).toBe('2d20 (~~1~~ → ~~15~~, 8, Luck) = 8');
    const adv = rollD20Test(-1, { advantage: 'advantage', rng: faces([1, 20], [1, 20]) });
    const saved = rerollNaturalOne(adv, { rng: faces([20, 20]) });
    expect(saved).toMatchObject({ natural: 20, total: 19, isCritical: true });
    expect(saved.breakdown).toBe('2d20 (~~1~~ → 20, ~~1~~, Luck) − 1 = 19');
  });

  it('takes the reroll the player made on physical dice, and a second 1 stands', () => {
    const entered = manualD20Result(1, 2, { advantage: 'disadvantage', dc: 10 });
    const lucky = rerollNaturalOne(entered, { value: 9 }); // the d20 they keep after rerolling the 1
    expect(lucky).toMatchObject({ natural: 9, total: 11, success: true, isFumble: false, advantage: 'disadvantage' });
    expect(lucky.breakdown).toBe('d20 (~~1~~ → 9, Luck) + 2 = 11');
    expect(rerollNaturalOne(manualD20Result(1, 0), { value: 1 })).toMatchObject({ natural: 1, isFumble: true });
    expect(() => rerollNaturalOne(entered, { value: 21 })).toThrow(DiceError);
    expect(rerollNaturalOne(manualD20Result(4, 0), { value: 20 }).natural).toBe(4); // only a 1 is rerolled
  });
});

describe('manual (physical dice) results', () => {
  it('builds a d20 test result from a natural roll', () => {
    const r = manualD20Result(17, 5, { dc: 20 });
    expect(r).toMatchObject({ natural: 17, total: 22, success: true, modifier: 5, breakdown: 'd20 (17) + 5 = 22' });
    expect(manualD20Result(20, -1)).toMatchObject({ isCritical: true, total: 19 });
    expect(manualD20Result(12, 3, { advantage: 'advantage' })).toMatchObject({ expression: '2d20kh1+3', advantage: 'advantage' });
    expect(() => manualD20Result(21, 0)).toThrow(DiceError);
    expect(() => manualD20Result(2.5, 0)).toThrow(DiceError);
  });

  it('builds a result from a hand-rolled total', () => {
    const r = manualRollResult('2d6 + 3', 11);
    expect(r).toMatchObject({ expression: '2d6+3', total: 11, modifier: 3, dice: [] });
    expect(r.breakdown).toContain('physical dice');
    expect(manualRollResult('1d20+2', 22).natural).toBe(20);
    expect(() => manualRollResult('2d6', Number.NaN)).toThrow(DiceError);
    expect(() => manualRollResult('2dd6', 4)).toThrow(DiceError);
  });
});

/** The message of the DiceError a call throws: the line the dice dialogs show. Fails when it throws none. */
function refusal(call: () => unknown): string {
  try {
    call();
  } catch (err) {
    if (err instanceof DiceError) return err.message;
    throw err;
  }
  throw new Error('Expected a DiceError, but nothing was thrown');
}

// srd:rule:damage-and-healing-damage-rolls — "You roll the damage dice, add any modifiers, and deal the damage to your
// target." A total entered from physical dice is what those dice and modifiers came to, so the dice must be able to
// roll it: diceRange gives the lowest and highest totals they can come to.
describe('a physical-dice total is one the dice can roll (srd:rule:damage-and-healing-damage-rolls)', () => {
  it('takes the lowest and highest totals and refuses one below or above, naming the expression and its range', () => {
    expect(manualRollResult('2d6+3', 5)).toMatchObject({ total: 5, breakdown: '2d6+3 = 5 (physical dice)' });
    expect(manualRollResult('2d6 + 3', 15)).toMatchObject({ total: 15, breakdown: '2d6+3 = 15 (physical dice)' });
    expect(refusal(() => manualRollResult('2d6+3', 4))).toBe('2d6+3 can total 5 to 15.');
    // The message names the expression as the player was asked to roll it.
    expect(refusal(() => manualRollResult('2d6 + 3', 16))).toBe('2d6 + 3 can total 5 to 15.');
  });

  it('writes a total below 0 with a real minus sign: 1d4-3 totals −2 to 1, so 99 is refused', () => {
    expect(manualRollResult('1d4-3', -2).total).toBe(-2);
    expect(manualRollResult('1d4-3', 1).total).toBe(1);
    expect(refusal(() => manualRollResult('1d4-3', -3))).toBe('1d4-3 can total −2 to 1.');
    expect(refusal(() => manualRollResult('1d4-3', 2))).toBe('1d4-3 can total −2 to 1.');
    expect(refusal(() => manualRollResult('1d4-3', 99))).toBe('1d4-3 can total −2 to 1.');
    expect(refusal(() => manualRollResult('1d4-6', 0))).toBe('1d4-6 can total −5 to −2.');
  });

  // srd:rule:step-3-ability-scores-generate-your-scores — "Roll four d6s and record the total of the highest three
  // dice."
  it('counts only the dice kept: 4d6kh3 totals 3 to 18 (srd:rule:step-3-ability-scores-generate-your-scores)', () => {
    expect(manualRollResult('4d6kh3', 3).total).toBe(3);
    expect(manualRollResult('4d6kh3', 18).total).toBe(18);
    expect(refusal(() => manualRollResult('4d6kh3', 2))).toBe('4d6kh3 can total 3 to 18.');
    expect(refusal(() => manualRollResult('4d6kh3', 19))).toBe('4d6kh3 can total 3 to 18.');
    // Dropping the lowest is the same roll, named as asked.
    expect(refusal(() => manualRollResult('4d6dl1', 24))).toBe('4d6dl1 can total 3 to 18.');
    expect(refusal(() => manualRollResult('2d20kl1+1', 22))).toBe('2d20kl1+1 can total 2 to 21.');
  });

  it('says so plainly when the dice can roll only one total', () => {
    expect(manualRollResult('1d1+2', 3).total).toBe(3);
    expect(refusal(() => manualRollResult('1d1+2', 4))).toBe('1d1+2 can only total 3.');
    expect(refusal(() => manualRollResult('1d1-4', 0))).toBe('1d1-4 can only total −3.');
  });

  it('takes a damage total below 0 that the dice can roll and then counts it as 0; one they cannot roll is refused', () => {
    expect(manualDamageResult('1d4-3', -2)).toMatchObject({ total: 0, clampedFrom: -2 });
    expect(refusal(() => manualDamageResult('1d4-3', -3))).toBe('1d4-3 can total −2 to 1.');
    expect(refusal(() => manualDamageResult('1d4-3', 5))).toBe('1d4-3 can total −2 to 1.');
  });

  // srd:rule:damage-and-healing-critical-hits — "Roll the attack's damage dice twice, add them together, and add any
  // relevant modifiers as normal."
  it("checks a Critical Hit's total against its doubled dice (srd:rule:damage-and-healing-critical-hits)", () => {
    const doubled = criticalDice('1d6-3');
    expect(doubled).toBe('2d6-3');
    // 9 is more than 1d6-3 can total, and within what the doubled dice can.
    expect(refusal(() => manualDamageResult('1d6-3', 9))).toBe('1d6-3 can total −2 to 3.');
    expect(manualDamageResult(doubled, 9)).toMatchObject({ total: 9, breakdown: '2d6-3 = 9 (physical dice)' });
    expect(manualDamageResult(doubled, -1)).toMatchObject({ total: 0, clampedFrom: -1 });
    expect(refusal(() => manualDamageResult(doubled, 10))).toBe('2d6-3 can total −1 to 9.');
    expect(refusal(() => manualDamageResult(doubled, -2))).toBe('2d6-3 can total −1 to 9.');
  });

  // srd:rule:damage-and-healing-damage-rolls — "you don't add your ability modifier to a fixed damage amount that
  // doesn't use a roll, such as the damage of a Blowgun."
  it('tells a fixed amount, which has nothing to roll, from dice (srd:rule:damage-and-healing-damage-rolls)', () => {
    expect(rollsADie('1')).toBe(false);
    expect(rollsADie('1+3')).toBe(false);
    expect(rollsADie('1d4+2')).toBe(true);
    expect(rollsADie('3-1d4')).toBe(true);
    // One that can't be read counts as dice, so the roll asked for reports the problem.
    expect(rollsADie('2dd6')).toBe(true);
  });
});

describe('averages and ranges', () => {
  it('computes exact averages, including keep-highest/lowest', () => {
    expect(averageRoll('2d6+3')).toBe(10);
    expect(averageRoll('1d8')).toBe(4.5);
    expect(averageRoll('d20-1')).toBe(9.5);
    expect(averageRoll('5')).toBe(5);
    expect(averageRoll('4d6kh3')).toBeCloseTo(15869 / 1296, 5);
    expect(averageRoll('2d20kh1')).toBeCloseTo(13.825, 5);
    expect(averageRoll('2d20kl1')).toBeCloseTo(7.175, 5);
  });

  it('computes min and max totals', () => {
    expect(diceRange('2d6+3')).toEqual({ min: 5, max: 15 });
    expect(diceRange('1d4-1d6')).toEqual({ min: -5, max: 3 });
    expect(diceRange('4d6kh3')).toEqual({ min: 3, max: 18 });
  });
});
