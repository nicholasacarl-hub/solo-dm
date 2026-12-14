/**
 * The DM's roll tools on the real engine: a damage total below 0 counts as 0, in the tool result and in the log
 * (srd:rule:damage-and-healing-damage-rolls, SRD 5.2.1 "Damage Rolls": "If there's a penalty to the damage, it's
 * possible to deal 0 damage but not negative damage."). Other rolls keep their totals. The hero's traits apply to
 * request_player_roll and to start_combat's Initiative roll as they do to the sheet's rolls (engine rollSituation).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/data', () => import('../testing/fakeData'));
vi.mock('@/state/gameStore', () => import('../testing/fakeGameStoreModule'));

import { sampleCharacter, samplePartyCampaign, sampleSecondHero } from '@/test/fixtures';
import type { Character, PlayerRollMode, RollLogEntry } from '@/types';
import { deps, resetDmDeps, setDmDeps } from '../deps';
import { fakeSharedTable } from '../testing/fakeShared';
import { autoRespond } from '../testing/fakeStore';
import { dialogRoll, setupHarness } from '../testing/harness';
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

describe("the hero's traits on the DM's rolls: request_player_roll and start_combat (srd:rule:d20-tests-advantage-disadvantage-they-don-t-stack)", () => {
  /** Auto mode on the real engine; the d20s show `faces` in turn, then 10 (randomInt reads ⌊next × 20⌋). */
  function heroSetup(character: Character, ...faces: number[]) {
    const h = setupHarness({ withSession: true, campaignSettings: { playerRollMode: 'auto' }, character });
    setDmDeps({ rng: { next: () => ((faces.shift() ?? 10) - 0.5) / 20 } });
    const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
    const playerRoll = () => h.s().log.filter((e) => e.kind === 'roll' && e.actor === 'player').at(-1);
    return { ...h, playerRoll, run: (name: string, input: unknown) => runTool(name, input, ctx) };
  }
  const human = (extra: Partial<Character> = {}) => sampleCharacter({ species: 'Human', speciesId: 'srd:species:human', features: [], ...extra });
  const gnome = () =>
    human({ species: 'Gnome (Rock Gnome lineage)', speciesId: 'srd:species:gnome', features: [{ id: 'gc', name: 'Gnomish Cunning', source: 'species', sourceName: 'Gnome', description: '' }] });
  const barbarian = (level: number, extra: Partial<Character> = {}) =>
    human({ classes: [{ classId: 'srd:class:barbarian', name: 'Barbarian', level, hitDie: 12, casterType: 'none' }], spellcasting: undefined, ...extra });
  const champion = () =>
    human({ classes: [{ classId: 'srd:class:fighter', name: 'Fighter', level: 3, hitDie: 10, casterType: 'none', subclass: 'Champion', subclassId: 'srd:subclass:champion' }], spellcasting: undefined });
  const SHEET = "The hero's sheet adds";
  const FEY = '\nCheck: Fey Ancestry: Advantage on saving throws to avoid or end the Charmed condition.';
  const WOLF = { name: 'Wolf', side: 'enemy', ac: 13, hp_max: 11, initiative_bonus: 2 };

  it("Gnomish Cunning on a Wisdom save, named, and a DM's own Advantage changes nothing (srd:species:gnome)", async () => {
    const lure = { roll_type: 'save', ability: 'wis', dc: 13, reason: 'Resist the lure' };
    let h = heroSetup(gnome(), 4, 16);
    let out = await h.run('request_player_roll', lure);
    expect(out.content).toContain(`\n${SHEET} Advantage (Gnomish Cunning), so this is rolled with Advantage (they don't stack; one of each cancels out).`);
    expect(h.playerRoll()).toMatchObject({ rollType: 'save', roll: { natural: 16, total: 19, advantage: 'advantage' } });

    h = heroSetup(gnome(), 4, 16);
    out = await h.run('request_player_roll', { ...lure, advantage: 'advantage' });
    expect(out.content).toContain(`${SHEET} Advantage (Gnomish Cunning); you asked for Advantage, so this is rolled with Advantage (they don't stack; one of each cancels out).`);
    expect(h.playerRoll()).toMatchObject({ roll: { natural: 16, advantage: 'advantage' } });

    // Not a Dexterity save.
    h = heroSetup(gnome(), 4, 16);
    out = await h.run('request_player_roll', { roll_type: 'save', ability: 'dex', dc: 13, reason: 'Dodge the falling net' });
    expect(out.content).not.toContain(SHEET);
    expect(h.playerRoll()).toMatchObject({ roll: { natural: 4, advantage: 'normal' } });
  });

  it('Danger Sense on a Dexterity save from Barbarian 2, not while Incapacitated, cancelled by Restrained (srd:rule:barbarian-danger-sense; srd:condition:incapacitated; srd:condition:restrained)', async () => {
    const blast = { roll_type: 'save', ability: 'dex', dc: 15, reason: 'Leap clear of the blast' };
    let h = heroSetup(barbarian(2), 3, 18);
    let out = await h.run('request_player_roll', blast);
    expect(out.content).toContain(`${SHEET} Advantage (Danger Sense), so this is rolled with Advantage (they don't stack; one of each cancels out).`);
    expect(h.playerRoll()).toMatchObject({ roll: { natural: 18, advantage: 'advantage' } });

    h = heroSetup(barbarian(2, { conditions: [{ id: 'incapacitated' }] }), 3, 18);
    out = await h.run('request_player_roll', blast);
    expect(out.content).not.toContain(SHEET);
    expect(h.playerRoll()).toMatchObject({ roll: { natural: 3, advantage: 'normal' } });

    h = heroSetup(barbarian(2, { conditions: [{ id: 'restrained' }] }), 3, 18);
    out = await h.run('request_player_roll', blast);
    expect(out.content).toContain(
      `${SHEET} Advantage (Danger Sense) and Disadvantage (Restrained), so this is rolled with a normal roll (they don't stack; one of each cancels out).`,
    );
  });

  it("an older edition's Danger Sense isn't applied, but a Dexterity save without Advantage notes it for the DM (srd:rule:barbarian-danger-sense)", async () => {
    const blast = { roll_type: 'save', ability: 'dex', dc: 15, reason: 'Leap clear of the blast' };
    const book = { sourceId: 'lamp', sourceTitle: 'The Lamp Folio', entryId: 'lib:lamp:class:barbarian', kind: 'class' as const, entryName: 'Barbarian', textHash: '', textCopied: false };
    /** The Lamp Folio's older Barbarian 7 and the Danger Sense copied from it (its ref names the class). */
    const older = () =>
      human({
        classes: [{ classId: 'lib:lamp:class:barbarian', name: 'Barbarian', level: 7, hitDie: 12, casterType: 'none', ref: { ...book, format: '2014' } }],
        features: [{ id: 'ds', name: 'Danger Sense', source: 'class', sourceName: 'Barbarian', description: '', ref: { ...book, part: 'Danger Sense' } }],
        spellcasting: undefined,
      });
    let h = heroSetup(older(), 3, 18);
    let out = await h.run('request_player_roll', blast);
    expect(out.content).toContain('\nCheck: Danger Sense: Advantage on some saving throws; see the trait.');
    expect(out.content).not.toContain(SHEET);
    expect(h.playerRoll()).toMatchObject({ roll: { natural: 3, advantage: 'normal' } });

    // The DM counted it: no note.
    h = heroSetup(older(), 3, 18);
    out = await h.run('request_player_roll', { ...blast, advantage: 'advantage' });
    expect(out.content).not.toContain('Check: Danger Sense');
    expect(h.playerRoll()).toMatchObject({ roll: { natural: 18, advantage: 'advantage' } });
  });

  it("Feral Instinct on the hero's Initiative, request_player_roll's and start_combat's, NPC initiative as before (srd:rule:barbarian-feral-instinct; srd:rule:surprise)", async () => {
    let h = heroSetup(barbarian(7), 5, 15);
    let out = await h.run('request_player_roll', { roll_type: 'initiative', reason: 'Ambush at the ford' });
    expect(out.content).toContain(`${SHEET} Advantage (Feral Instinct), so this is rolled with Advantage (they don't stack; one of each cancels out).`);

    // The Wolf's d20 comes after the hero's two, from the same rng, as before.
    h = heroSetup(barbarian(7), 5, 15);
    out = await h.run('start_combat', { encounter_name: 'Wolves at the ford', combatants: [WOLF] });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain(
      `Mira Voss: initiative 17\n${SHEET} Advantage (Feral Instinct), so this is rolled with Advantage (they don't stack; one of each cancels out).\nWolf: initiative 12 [d20 (10) + 2 = 12]`,
    );
    expect(h.playerRoll()).toMatchObject({ rollType: 'initiative', roll: { natural: 15, total: 17, advantage: 'advantage' } });

    // Surprised: the Disadvantage start_combat asks for cancels Feral Instinct's Advantage, one d20 each.
    h = heroSetup(barbarian(7), 5, 15);
    out = await h.run('start_combat', { encounter_name: 'Wolves at the ford', combatants: [WOLF], player_surprised: true });
    expect(out.content).toContain(
      `Mira Voss: initiative 7\n${SHEET} Advantage (Feral Instinct); you asked for Disadvantage, so this is rolled with a normal roll (they don't stack; one of each cancels out).\nWolf: initiative 17 [d20 (15) + 2 = 17]`,
    );
  });

  it('Remarkable Athlete on a Strength (Athletics) check, not a Dexterity one (srd:rule:fighter-champion-remarkable-athlete)', async () => {
    const climb = { roll_type: 'skill', skill: 'athletics', dc: 12, reason: 'Climb the wet wall' };
    let h = heroSetup(champion(), 6, 14);
    let out = await h.run('request_player_roll', climb);
    expect(out.content).toContain(`${SHEET} Advantage (Remarkable Athlete), so this is rolled with Advantage (they don't stack; one of each cancels out).`);

    h = heroSetup(champion(), 6, 14);
    out = await h.run('request_player_roll', { ...climb, ability: 'dex' });
    expect(out.content).not.toContain(SHEET);
  });

  it("an Elf's save without Advantage notes Fey Ancestry for the DM; one asked with Advantage doesn't; an automatic failure reads exactly as before (srd:species:elf; srd:condition:stunned)", async () => {
    let h = heroSetup(sampleCharacter(), 9);
    let out = await h.run('request_player_roll', { roll_type: 'save', ability: 'con', dc: 12, reason: 'Hold the spell' });
    expect(out.content).toContain(FEY);
    expect(out.content).not.toContain(SHEET);
    expect(h.playerRoll()).toMatchObject({ roll: { natural: 9, advantage: 'normal' } });

    const siren = { roll_type: 'save', ability: 'wis', dc: 13, reason: 'Resist the siren' };
    h = heroSetup(sampleCharacter(), 9, 12);
    out = await h.run('request_player_roll', { ...siren, advantage: 'advantage' });
    expect(out.content).not.toContain('Check: Fey Ancestry');
    expect(h.playerRoll()).toMatchObject({ roll: { natural: 12, advantage: 'advantage' } });

    // Fey Ancestry would cancel a Disadvantage, so the note stays.
    h = heroSetup(sampleCharacter(), 9, 12);
    out = await h.run('request_player_roll', { ...siren, advantage: 'disadvantage' });
    expect(out.content).toContain(FEY);
    expect(h.playerRoll()).toMatchObject({ roll: { natural: 9, advantage: 'disadvantage' } });

    h = heroSetup(sampleCharacter({ conditions: [{ id: 'stunned' }] }));
    out = await h.run('request_player_roll', { roll_type: 'save', ability: 'dex', dc: 15, reason: 'A falling portcullis' });
    expect(out.content).toBe(
      'Dexterity saving throw: automatic failure vs DC 15 — Stunned: automatically fails Strength and Dexterity saving throws. No dice were rolled.',
    );
  });
});

describe("a hero played on the other device: the app rolls, a death saving throw waits (party batch 2, B5)", () => {
  const SEATS = samplePartyCampaign().party!;
  const ROLLED = "Rolled by the app: Linnet Corbie's player isn't at this device.";
  const DYING = { hp: { max: 21, current: 0, temp: 0 } };
  const LISTEN = { hero: 'Linnet Corbie', roll_type: 'skill', skill: 'perception', dc: 12, reason: 'Listen at the door' };

  /** Mira Voss played here, Linnet Corbie on the other device; every roll dialog is recorded and answered with a 10. */
  function shared(mode: PlayerRollMode, linnet: Partial<Character> = {}) {
    const heroes = [sampleCharacter(), sampleSecondHero(linnet)];
    const { table } = fakeSharedTable({ seat: 'char-1', playsHere: (id) => id === 'char-1' });
    const h = setupHarness({
      withSession: true,
      campaignSettings: { playerRollMode: mode },
      campaign: { party: SEATS },
      character: heroes[0],
      state: { party: heroes },
      shared: table,
    });
    setDmDeps({ rng: { next: () => 0.5 } });
    const asked: (string | undefined)[] = [];
    autoRespond(h.store, (req) => {
      if (req.kind !== 'roll') return null;
      asked.push(req.characterId);
      return { kind: 'roll', response: { result: dialogRoll(10, req.modifier, req.request.dc), manual: mode === 'physical' } };
    });
    const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
    const rolls = () => h.s().log.filter((e): e is RollLogEntry => e.kind === 'roll');
    return { ...h, asked, rolls, run: (name: string, input: unknown) => runTool(name, input, ctx) };
  }

  it.each(['prompt', 'physical'] as const)("in '%s' mode rolls that hero's check itself, says so, and marks the roll card (T1)", async (mode) => {
    const h = shared(mode);
    const out = await h.run('request_player_roll', LISTEN);
    expect(out.isError).toBeUndefined();
    expect(out.content.split('\n')).toContain(ROLLED);
    expect(out.content).not.toContain("physical dice");
    expect(h.asked).toEqual([]);
    expect(h.rolls()).toHaveLength(1);
    expect(h.rolls()[0]).toMatchObject({ actor: 'player', characterId: 'char-2' });
    expect(h.rolls()[0].purpose).toMatch(/ — Listen at the door \(rolled by the app\)$/);

    // The hero played here rolls in the dialog, as before.
    const own = await h.run('request_player_roll', { ...LISTEN, hero: 'Mira Voss', reason: 'Listen too' });
    expect(own.content).not.toContain('Rolled by the app');
    expect(h.asked).toEqual(['char-1']);
    expect(h.rolls()[1].purpose).toMatch(/ — Listen too$/);
  });

  it("in 'auto' mode changes nothing: no note, no mark", async () => {
    const h = shared('auto');
    const out = await h.run('request_player_roll', LISTEN);
    expect(out.isError).toBeUndefined();
    expect(out.content).not.toContain('Rolled by the app');
    expect(h.rolls()[0].purpose).toMatch(/ — Listen at the door$/);
  });

  it("makes that hero's death saving throw wait in every mode, after the dead, conscious and stable checks (T3)", async () => {
    const T3 =
      "Linnet Corbie's player isn't at this device, so Linnet Corbie's death saving throw waits: end your response at Linnet Corbie's turn (choices Linnet Corbie), and call request_player_roll for it in reply to a message from Linnet Corbie's player.";
    const save = { hero: 'Linnet Corbie', roll_type: 'death-save', reason: 'Bleeding out on the pier' };
    for (const mode of ['auto', 'prompt', 'physical'] as const) {
      const h = shared(mode, DYING);
      expect(await h.run('request_player_roll', save), mode).toEqual({ isError: true, content: T3 });
      expect(h.rolls()).toHaveLength(0);
      expect(h.asked).toEqual([]);
      expect(h.s().party[1].deathSaves).toEqual(sampleSecondHero().deathSaves);
    }
    const checks: [Partial<Character>, string][] = [
      [{}, 'The hero is not at 0 HP, so no death saving throw is needed.'],
      [{ ...DYING, deathSaves: { successes: 3, failures: 0, stable: true, dead: false } }, 'The hero is stable; they no longer make death saving throws.'],
      [{ ...DYING, deathSaves: { successes: 0, failures: 3, stable: false, dead: true } }, 'The hero is dead; there are no death saves to make.'],
    ];
    for (const [linnet, refusal] of checks) {
      expect(await shared('prompt', linnet).run('request_player_roll', save)).toEqual({ isError: true, content: refusal });
    }
    // The hero played here makes the save in the dialog, as before.
    const here = shared('prompt');
    here.store.setState({ party: [sampleCharacter(DYING), sampleSecondHero()] });
    const own = await here.run('request_player_roll', { ...save, hero: 'Mira Voss' });
    expect(own.isError).toBeUndefined();
    expect(here.asked).toEqual(['char-1']);
  });
});
