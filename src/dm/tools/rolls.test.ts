/**
 * The DM's roll tools on the real engine: a damage total below 0 counts as 0, in the tool result and in the log
 * (srd:rule:damage-and-healing-damage-rolls, SRD 5.2.1 "Damage Rolls": "If there's a penalty to the damage, it's
 * possible to deal 0 damage but not negative damage."). Other rolls keep their totals.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/data', () => import('../testing/fakeData'));
vi.mock('@/state/gameStore', () => import('../testing/fakeGameStoreModule'));

import { sampleCharacter } from '@/test/fixtures';
import { deps, resetDmDeps, setDmDeps } from '../deps';
import { setupHarness } from '../testing/harness';
import type { ToolContext } from './context';
import { runTool } from './handlers';

afterEach(() => resetDmDeps());

const FLOORED = "→ 0 (damage can't be negative)";

/** A hero whose Dagger deals 1d4 − 3 (STR and DEX 4), rolling in auto mode, every die showing 1. */
function setup() {
  const h = setupHarness({
    withSession: true,
    campaignSettings: { playerRollMode: 'auto' },
    character: sampleCharacter({ abilityScores: { str: 4, dex: 4, con: 13, int: 17, wis: 12, cha: 10 } }),
  });
  setDmDeps({ rng: { next: () => 0.01 } });
  // The harness's deps are from before the rng: a fresh context.
  const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
  const lastRoll = () => h.s().log.filter((e) => e.kind === 'roll').at(-1);
  return { ...h, lastRoll, run: (name: string, input: unknown) => runTool(name, input, ctx) };
}

describe('damage totals never go below 0 on the DM side (srd:rule:damage-and-healing-damage-rolls)', () => {
  it("counts the hero's damage roll below 0 as 0, and the tool result and the log say what it came to", async () => {
    const h = setup();
    const out = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', reason: 'A feeble jab' });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain(`Dagger damage: 0 [d4 (1) − 3 = −2 ${FLOORED}]`);
    expect(h.lastRoll()).toMatchObject({ actor: 'player', rollType: 'damage', roll: { total: 0, clampedFrom: -2 } });
  });

  it("floors a Critical Hit's damage after its doubled dice and the modifier (srd:rule:damage-and-healing-critical-hits)", async () => {
    const h = setup();
    const out = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', critical: true, reason: 'A lucky jab' });
    expect(out.content).toContain(`Dagger damage (critical): 0 [2d4 (1, 1) − 3 = −1 ${FLOORED}]`);
    expect(h.lastRoll()).toMatchObject({ roll: { total: 0, clampedFrom: -1 } });
  });

  it("floors a damage expression the DM gives for the hero's roll", async () => {
    const h = setup();
    const out = await h.run('request_player_roll', { roll_type: 'damage', expression: '1d4-5', reason: 'A blunted spike' });
    expect(out.content).toContain(`Damage: 0 [d4 (1) − 5 = −4 ${FLOORED}]`);
    expect(h.lastRoll()).toMatchObject({ roll: { total: 0, clampedFrom: -4 } });
  });

  it("floors the DM's own Critical Hit damage in roll_dice (its `critical` is damage), for the log too", async () => {
    const h = setup();
    const out = await h.run('roll_dice', { expression: '1d4-3', purpose: 'Mudfang club damage', critical: true });
    expect(out.content).toContain(`Mudfang club damage: 0 [2d4 (1, 1) − 3 = −1 ${FLOORED}]`);
    expect(h.lastRoll()).toMatchObject({ actor: 'dm', purpose: 'Mudfang club damage', roll: { total: 0, clampedFrom: -1 } });
  });

  it('leaves the total of a roll not known to be damage: a custom roll, a Hit Point Die, roll_dice without `critical`', async () => {
    const h = setup();
    const custom = await h.run('request_player_roll', { roll_type: 'custom', expression: '1d4-3', reason: 'A strange omen' });
    expect(custom.content).toContain('Roll 1d4-3: -2 [d4 (1) − 3 = −2]');
    expect(h.lastRoll()).toMatchObject({ rollType: 'custom', roll: { total: -2 } });
    expect(h.lastRoll()).not.toHaveProperty('roll.clampedFrom');
    // Not the damage rule's to floor (Hit Point Dice have their own rules).
    const hitDie = await h.run('request_player_roll', { roll_type: 'hit-die', expression: '1d4-3', reason: 'Short Rest' });
    expect(hitDie.content).toContain('Hit Point Die: ');
    expect(hitDie.content).not.toContain(FLOORED);
    expect(h.lastRoll()).toMatchObject({ rollType: 'hit-die' });
    expect(h.lastRoll()).not.toHaveProperty('roll.clampedFrom');
    // roll_dice's purpose is free text: without `critical`, nothing says the roll is damage.
    const dm = await h.run('roll_dice', { expression: '1d4-3', purpose: 'Mudfang club damage' });
    expect(dm.content).toContain('Mudfang club damage: -2 [d4 (1) − 3 = −2]');
    expect(h.lastRoll()).toMatchObject({ actor: 'dm', roll: { total: -2 } });
    expect(h.lastRoll()).not.toHaveProperty('roll.clampedFrom');
  });
});

describe('what the tool result names and repeats', () => {
  it('gives a fixed amount once ("Damage: 1", not "Damage: 1 [1]"); a roll with dice keeps its breakdown', async () => {
    const h = setup();
    const needle = await h.run('request_player_roll', { roll_type: 'damage', expression: '1', reason: 'A needle' });
    expect(needle.content).toBe('Damage: 1');
    const trap = await h.run('roll_dice', { expression: '1', purpose: 'Needle trap damage' });
    expect(trap.content).toBe('Needle trap damage: 1');
    const dice = await h.run('roll_dice', { expression: '1d4+1', purpose: 'Needle trap damage' });
    expect(dice.content).toBe('Needle trap damage: 2 [d4 (1) + 1 = 2]');
  });

  it('names a custom roll by the expression as asked; the logged roll keeps its normalized expression', async () => {
    const h = setup();
    const out = await h.run('request_player_roll', { roll_type: 'custom', expression: '4d6dl1', reason: 'A new ability score' });
    expect(out.content).toBe('Roll 4d6dl1: 3 [4d6 (1, 1, 1, ~~1~~) = 3]');
    expect(h.lastRoll()).toMatchObject({ purpose: 'Roll 4d6dl1 — A new ability score', rollType: 'custom', roll: { expression: '4d6kh3', total: 3 } });
  });
});
