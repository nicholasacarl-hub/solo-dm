import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/engine', () => import('../testing/fakeEngine'));
vi.mock('@/data', () => import('../testing/fakeData'));
vi.mock('@/state/gameStore', () => import('../testing/fakeGameStoreModule'));

import { createRulesIndex } from '@/data/search';
import { materializeEntries } from '@/data/structured/materialize';
import { sampleCombat, sampleCompanions } from '@/test/fixtures';
import { gloamwoodEntries, gloamwoodEntryId, gloamwoodRecords, gloamwoodSource, GLOAMWOOD_TITLE } from '@/test/structuredFixtures';
import type { Combatant, CombatState, Companion, CompendiumEntry, LogEntry, ToolLogEntry } from '@/types';
import { deps, resetDmDeps, setDmDeps } from '../deps';
import { SAMPLE_RULES } from '../testing/fakeData';
import { fakeDice } from '../testing/fakeEngine';
import { setupHarness, type Harness, type HarnessOptions } from '../testing/harness';
import { companionDownLine, companionExhaustedLine } from './combat';
import type { ToolContext, ToolOutcome } from './context';
import { runTool } from './handlers';

beforeEach(() => fakeDice.reset());
afterEach(() => resetDmDeps());

const MASTIFF: CompendiumEntry = {
  id: 'srd:monster:mastiff',
  sourceId: 'srd-5.2.1',
  sourceName: 'SRD 5.2.1',
  kind: 'monster',
  name: 'Mastiff',
  summary: 'CR 1/8 (25 XP) · Medium Beast',
  text: '_**Bite.**_ _Melee Attack Roll:_ +3, reach 5 ft. _Hit:_ 4 (1d6 + 1) Piercing damage.',
  data: { size: 'Medium', speeds: { walk: 40 }, ac: 12, hp: 5, hitDice: '1d8 + 1', initiative: 2 },
};
const LAMP_HOUND: CompendiumEntry = {
  id: 'homebrew:monster:lamp-hound',
  sourceId: 'homebrew',
  sourceName: 'Homebrew',
  kind: 'monster',
  name: 'Lamp Hound',
  text: 'A hound that carries a lantern in its jaws.',
  data: { size: 'Medium', speeds: { walk: 40 }, ac: 13, hp: 22, initiative: 1 },
};

type Run = (input: unknown) => Promise<ToolOutcome>;

function setup(opts: HarnessOptions = {}): Harness & { run: Run } {
  const h = setupHarness({
    withSession: true,
    rules: [...SAMPLE_RULES, MASTIFF, LAMP_HOUND],
    ...opts,
    campaignSettings: { playerRollMode: 'auto', ...opts.campaignSettings },
  });
  const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
  return { ...h, run: (input) => runTool('update_companion', input, ctx) };
}

const toolLines = (log: LogEntry[]) => log.filter((e): e is ToolLogEntry => e.kind === 'tool');
const stored = (h: Harness) => h.s().campaign?.companions ?? [];

/** The sample companions (Brindle the Mastiff, Sella the Guard), Brindle changed as given. */
function withBrindle(patch: Partial<Companion>): Companion[] {
  const [brindle, sella] = sampleCompanions();
  return [{ ...brindle, ...patch }, sella];
}

/** The sample companions with Sella away. */
const sellaAway = (): Companion[] => sampleCompanions().map((c) => (c.name === 'Sella' ? { ...c, away: true } : c));

/** Brindle's row in a fight, as start_combat makes it (an ally linked by companionId). */
const BRINDLE_ROW: Combatant = {
  id: 'c-5',
  name: 'Brindle',
  side: 'ally',
  isPlayer: false,
  initiative: 12,
  initiativeBonus: 2,
  ac: 12,
  hp: { max: 5, current: 5, temp: 0 },
  conditions: [],
  statBlockId: 'srd:monster:mastiff',
  statBlockName: 'Mastiff',
  defeated: false,
  hideHp: false,
  companionId: 'comp-1',
};

/** The sample fight with Brindle in it. */
function fightWithBrindle(): CombatState {
  const combat = sampleCombat();
  return { ...combat, combatants: [...combat.combatants, BRINDLE_ROW] };
}

const PARTY = 'Companions: Brindle (Mastiff): AC 12, HP 5/5 · Sella (Guard): AC 16, HP 11/11';

describe('update_companion add', () => {
  it('adds a companion from an SRD stat block at full Hit Points, with the stat block map stats', async () => {
    // A companion is a monster the DM runs: "A monster is a creature controlled by the GM" (srd:rule:monster).
    const h = setup();
    const out = await h.run({ action: 'add', name: ' Brindle ', stat_block: 'Mastiff', reason: 'Hired at the docks' });
    expect(out).toEqual({
      content: [
        'Brindle (Mastiff) joins the party',
        'AC 12, initiative +2 and HP 5 from the stat block (SRD 5.2.1).',
        'Companions: Brindle (Mastiff): AC 12, HP 5/5',
      ].join('\n'),
    });
    expect(stored(h)).toEqual([
      {
        id: 'id-1',
        name: 'Brindle',
        statBlockId: 'srd:monster:mastiff',
        statBlockName: 'Mastiff',
        ac: 12,
        initiativeBonus: 2,
        hp: { max: 5, current: 5, temp: 0 },
        conditions: [],
        size: 'Medium',
        speeds: { walk: 40 },
        reachFt: 5,
      },
    ]);
    expect(toolLines(h.s().log)).toEqual([
      expect.objectContaining({ tool: 'update_companion', icon: 'info', summary: 'Brindle (Mastiff) joins the party', detail: 'Hired at the docks' }),
    ]);
  });

  it("names the stat block only when it isn't the companion's name", async () => {
    const h = setup({ campaign: { companions: sampleCompanions() } });
    const out = await h.run({ action: 'add', name: 'mastiff', stat_block: 'Mastiff' });
    expect(out.content).toBe(
      ['mastiff joins the party', 'AC 12, initiative +2 and HP 5 from the stat block (SRD 5.2.1).', `${PARTY} · mastiff: AC 12, HP 5/5`].join('\n'),
    );
    expect(toolLines(h.s().log)[0]).not.toHaveProperty('detail');
  });

  it('takes the numbers from a book the player reviewed, naming the book', async () => {
    setup({ campaignSettings: { enabledSources: ['srd-5.2.1', 'gloam'] } });
    const accepted = gloamwoodRecords('gloam', { status: 'accepted' }).filter((r) => r.data !== null);
    const index = createRulesIndex([MASTIFF, ...materializeEntries(gloamwoodEntries(), accepted, [gloamwoodSource()])]);
    setDmDeps({ rulesIndex: async () => index });
    const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
    const out = await runTool('update_companion', { action: 'add', name: 'Wisp', stat_block: 'Glimmerwing Drake' }, ctx);
    expect(out.content).toBe(
      [
        'Wisp (Glimmerwing Drake) joins the party',
        `AC 17, initiative +2 and HP 52 from the stat block (${GLOAMWOOD_TITLE}).`,
        'Companions: Wisp (Glimmerwing Drake): AC 17, HP 52/52',
      ].join('\n'),
    );
    expect(ctx.deps.store().campaign?.companions?.[0]).toEqual({
      id: 'id-1',
      name: 'Wisp',
      statBlockId: gloamwoodEntryId('Glimmerwing Drake'),
      statBlockName: 'Glimmerwing Drake',
      ac: 17,
      initiativeBonus: 2,
      hp: { max: 52, current: 52, temp: 0 },
      conditions: [],
      size: 'Large',
      speeds: { walk: 30, fly: 60, hover: true },
      reachFt: 10,
    });
  });

  it('refuses a stat block without numbers the app can use, or none at all, writing and logging nothing', async () => {
    const h = setup();
    const before = h.s().campaign;
    const homebrew = await h.run({ action: 'add', name: 'Lamp Hound', stat_block: 'Lamp Hound' });
    expect(homebrew).toEqual({
      isError: true,
      content:
        "Lamp Hound (Homebrew) has no AC, Hit Points and initiative the app can use: a companion's stat block comes from the SRD or a book the player reviewed.",
    });
    const unknown = await h.run({ action: 'add', name: 'Brindle', stat_block: 'Dire Lamp' });
    expect(unknown).toEqual({
      isError: true,
      content: 'No stat block named "Dire Lamp" was found (the SRD\'s or one the player reviewed): find one with lookup_rules.',
    });
    expect(h.s().campaign).toBe(before);
    expect(h.s().log).toHaveLength(0);
  });

  it('is an input error without a stat block or a name', async () => {
    const h = setup();
    expect(await h.run({ action: 'add', name: 'Brindle' })).toEqual({
      isError: true,
      content: 'update_companion add needs `stat_block`: the SRD\'s stat block or one the player reviewed ("Mastiff", "Guard").',
    });
    expect(await h.run({ action: 'add', name: '   ', stat_block: 'Mastiff' })).toEqual({
      isError: true,
      content: "update_companion needs `name`: the companion's own name.",
    });
    expect(h.s().campaign).not.toHaveProperty('companions');
    expect(h.s().log).toHaveLength(0);
  });

  it('refuses during a fight, for the hero, for a name taken, and past four companions', async () => {
    const fight = setup({ state: { combat: sampleCombat() } });
    expect(await fight.run({ action: 'add', name: 'Brindle', stat_block: 'Mastiff' })).toEqual({
      isError: true,
      content:
        'Companions join between fights: in this fight, run Brindle as an ally with update_combat add; after end_combat, add Brindle, then apply what the fight left with damage and conditions (a new companion starts at full Hit Points).',
    });
    expect(fight.s().campaign).not.toHaveProperty('companions');

    const four = [...sampleCompanions(), ...sampleCompanions().map((c, i) => ({ ...c, id: `comp-${i + 3}`, name: ['Tam', 'Pip'][i] }))];
    const h = setup({ campaign: { companions: sampleCompanions() } });
    const before = h.s().campaign;
    expect(await h.run({ action: 'add', name: ' Mira Voss ', stat_block: 'Mastiff' })).toEqual({
      isError: true,
      content: "Mira Voss is the hero's name: give the companion another name.",
    });
    expect(await h.run({ action: 'add', name: '  bRINDLE ', stat_block: 'Mastiff' })).toEqual({
      isError: true,
      content: 'The hero already has a companion named Brindle: give this one another name.',
    });
    expect(h.s().campaign).toBe(before);
    expect(h.s().log).toHaveLength(0);

    const full = setup({ campaign: { companions: four } });
    expect(await full.run({ action: 'add', name: 'Rex', stat_block: 'Mastiff' })).toEqual({
      isError: true,
      content: 'The hero already has 4 companions, the most the app keeps: remove one first (update_companion remove).',
    });
    expect(stored(full)).toHaveLength(4);
    expect(full.s().log).toHaveLength(0);
  });
});

describe('update_companion damage, heal and conditions between fights', () => {
  it("changes Hit Points by the DM's amounts and logs the engine's line", async () => {
    const h = setup({ campaign: { companions: sampleCompanions() } });
    const hit = await h.run({ action: 'damage', name: 'brindle', amount: 3, reason: 'Bandit scimitar' });
    expect(hit).toEqual({ content: ['Brindle takes 3 damage (HP 5 → 2)', 'Companions: Brindle (Mastiff): AC 12, HP 2/5 · Sella (Guard): AC 16, HP 11/11'].join('\n') });
    expect(stored(h)[0].hp).toEqual({ max: 5, current: 2, temp: 0 });
    // Healing stops at the maximum: "Your Hit Points can't exceed your Hit Point maximum"
    // (srd:rule:damage-and-healing-healing).
    const healed = await h.run({ action: 'heal', name: 'Brindle', amount: 9 });
    expect(healed).toEqual({ content: ['Brindle regains 3 HP (HP 2 → 5)', PARTY].join('\n') });
    expect(stored(h)[0].hp).toEqual({ max: 5, current: 5, temp: 0 });
    expect(toolLines(h.s().log)).toEqual([
      expect.objectContaining({ tool: 'update_companion', icon: 'hp', summary: 'Brindle takes 3 damage (HP 5 → 2)', detail: 'Bandit scimitar' }),
      expect.objectContaining({ tool: 'update_companion', icon: 'heal', summary: 'Brindle regains 3 HP (HP 2 → 5)' }),
    ]);
  });

  it('tells the DM what 0 HP means for a companion (srd:rule:damage-and-healing-dropping-to-0-hit-points-instant-death)', async () => {
    const h = setup({ campaign: { companions: sampleCompanions() } });
    const out = await h.run({ action: 'damage', name: 'Brindle', amount: 8 });
    expect(out.content).toBe(
      ['Brindle takes 8 damage (HP 5 → 0)', companionDownLine('Brindle'), 'Companions: Brindle (Mastiff): AC 12, HP 0/5 · Sella (Guard): AC 16, HP 11/11'].join('\n'),
    );
    expect(companionDownLine('Brindle')).toContain('you roll Brindle\'s death saving throws with roll_dice');
    // Damage that leaves HP above 0 adds no such line.
    const h2 = setup({ campaign: { companions: sampleCompanions() } });
    expect((await h2.run({ action: 'damage', name: 'Sella', amount: 2 })).content).not.toContain('is at 0 HP');
  });

  it('ends Unconscious when healing brings a companion up from 0 HP, which stays Prone (srd:condition:unconscious)', async () => {
    const h = setup({ campaign: { companions: withBrindle({ hp: { max: 5, current: 0, temp: 0 }, conditions: [{ id: 'unconscious' }] }) } });
    const out = await h.run({ action: 'heal', name: 'Brindle', amount: 1 });
    expect(out.content).toBe(
      [
        'Brindle regains 1 HP (HP 0 → 1); Unconscious ends, still Prone',
        'Companions: Brindle (Mastiff): AC 12, HP 1/5, Prone (Fell unconscious) · Sella (Guard): AC 16, HP 11/11',
      ].join('\n'),
    );
    expect(stored(h)[0].conditions).toEqual([{ id: 'prone', source: 'Fell unconscious' }]);
  });

  it('adds and removes conditions as update_combat does, logging the change', async () => {
    const h = setup({ campaign: { companions: sampleCompanions() } });
    const added = await h.run({
      action: 'conditions',
      name: 'Brindle',
      conditions_add: [{ condition: 'Poisoned', source: 'Giant spider venom', duration: '1 hour' }],
      reason: 'Bitten in the cellar',
    });
    expect(added).toEqual({
      content: ['Brindle: +poisoned', 'Companions: Brindle (Mastiff): AC 12, HP 5/5, Poisoned (1 hour; Giant spider venom) · Sella (Guard): AC 16, HP 11/11'].join('\n'),
    });
    expect(stored(h)[0].conditions).toEqual([{ id: 'poisoned', source: 'Giant spider venom', duration: '1 hour' }]);
    const swapped = await h.run({ action: 'conditions', name: 'Brindle', conditions_add: [{ condition: 'prone' }], conditions_remove: ['poisoned'] });
    expect(swapped.content).toBe(['Brindle: +prone −poisoned', 'Companions: Brindle (Mastiff): AC 12, HP 5/5, Prone · Sella (Guard): AC 16, HP 11/11'].join('\n'));
    expect(stored(h)[0].conditions).toEqual([{ id: 'prone' }]);
    expect(toolLines(h.s().log)).toEqual([
      expect.objectContaining({ tool: 'update_companion', icon: 'condition', summary: 'Brindle: +poisoned', detail: 'Bitten in the cellar' }),
      expect.objectContaining({ tool: 'update_companion', icon: 'condition', summary: 'Brindle: +prone −poisoned' }),
    ]);
  });

  it('stacks Exhaustion, and at level 6 tells the DM that it kills (srd:condition:exhaustion)', async () => {
    // "This condition is cumulative. Each time you receive it, you gain 1 Exhaustion level. You die if your Exhaustion
    // level is 6."
    const h = setup({ campaign: { companions: sampleCompanions() } });
    await h.run({ action: 'conditions', name: 'Brindle', conditions_add: [{ condition: 'Exhaustion' }] });
    const twice = await h.run({ action: 'conditions', name: 'Brindle', conditions_add: [{ condition: 'Exhaustion' }] });
    expect(stored(h)[0].conditions).toEqual([{ id: 'exhaustion', level: 2 }]);
    expect(twice.content).toBe(['Brindle: +exhaustion', 'Companions: Brindle (Mastiff): AC 12, HP 5/5, Exhaustion 2 · Sella (Guard): AC 16, HP 11/11'].join('\n'));

    const worn = setup({ campaign: { companions: withBrindle({ conditions: [{ id: 'exhaustion', level: 5 }] }) } });
    const out = await worn.run({ action: 'conditions', name: 'Brindle', conditions_add: [{ condition: 'exhaustion' }] });
    expect(out.content).toBe(
      ['Brindle: +exhaustion', companionExhaustedLine('Brindle'), 'Companions: Brindle (Mastiff): AC 12, HP 5/5, Exhaustion 6 · Sella (Guard): AC 16, HP 11/11'].join('\n'),
    );
    expect(stored(worn)[0].conditions).toEqual([{ id: 'exhaustion', level: 6 }]);
  });

  it('says what it could not remove, and writes nothing when nothing changed', async () => {
    const h = setup({ campaign: { companions: withBrindle({ conditions: [{ id: 'prone' }] }) } });
    const before = h.s().campaign;
    const out = await h.run({ action: 'conditions', name: 'Brindle', conditions_remove: ['Poisoned'] });
    expect(out).toEqual({
      content: [
        'Brindle: no change',
        'Not removed: Brindle has no "Poisoned" (Brindle has prone).',
        'Companions: Brindle (Mastiff): AC 12, HP 5/5, Prone · Sella (Guard): AC 16, HP 11/11',
      ].join('\n'),
    });
    expect(h.s().campaign).toBe(before);
    expect(h.s().log).toHaveLength(0);
    const bare = await h.run({ action: 'conditions', name: 'Sella', conditions_remove: ['Prone'] });
    expect(bare.content.split('\n')[1]).toBe('Not removed: Sella has no "Prone".');
  });

  it('is an input error without an amount or a list', async () => {
    const h = setup({ campaign: { companions: sampleCompanions() } });
    expect(await h.run({ action: 'damage', name: 'Brindle' })).toEqual({ isError: true, content: 'update_companion damage needs an amount.' });
    expect(await h.run({ action: 'heal', name: 'Brindle' })).toEqual({ isError: true, content: 'update_companion heal needs an amount.' });
    const noList = { isError: true, content: 'update_companion conditions needs conditions_add or conditions_remove.' };
    expect(await h.run({ action: 'conditions', name: 'Brindle' })).toEqual(noList);
    expect(await h.run({ action: 'conditions', name: 'Brindle', conditions_add: [], conditions_remove: [] })).toEqual(noList);
    expect(h.s().log).toHaveLength(0);
  });

  it('refuses them for a companion in the fight, naming the update_combat call', async () => {
    const h = setup({ campaign: { companions: sampleCompanions() }, state: { combat: fightWithBrindle() } });
    const before = h.s().campaign;
    expect(await h.run({ action: 'damage', name: 'Brindle', amount: 2 })).toEqual({
      isError: true,
      content: 'Brindle is in the fight: use update_combat damage with target "Brindle".',
    });
    expect(await h.run({ action: 'heal', name: 'Brindle', amount: 2 })).toEqual({
      isError: true,
      content: 'Brindle is in the fight: use update_combat heal with target "Brindle".',
    });
    expect(await h.run({ action: 'conditions', name: 'Brindle', conditions_add: [{ condition: 'Prone' }] })).toEqual({
      isError: true,
      content: 'Brindle is in the fight: use update_combat conditions with target "Brindle".',
    });
    expect(h.s().campaign).toBe(before);
    expect(h.s().log).toHaveLength(0);
    // Sella has no row in this fight, so Sella's own record changes.
    const sella = await h.run({ action: 'damage', name: 'Sella', amount: 2 });
    expect(sella.content).toBe('Sella takes 2 damage (HP 11 → 9)\nCompanions: Brindle (Mastiff): in the fight · Sella (Guard): AC 16, HP 9/11');
  });
});

describe('update_companion away and rejoin', () => {
  it('leaves a companion behind and brings it back, each said once', async () => {
    const h = setup({ campaign: { companions: sampleCompanions() } });
    const away = await h.run({ action: 'away', name: 'Sella', reason: 'Stays to guard the boat' });
    const awayParty = 'Companions: Brindle (Mastiff): AC 12, HP 5/5 · Sella (Guard, away): AC 16, HP 11/11';
    expect(away).toEqual({ content: ['Sella stays behind', 'Sella joins no fight until update_companion rejoin.', awayParty].join('\n') });
    expect(stored(h)[1].away).toBe(true);
    const marked = h.s().campaign;
    expect(await h.run({ action: 'away', name: 'Sella' })).toEqual({ content: ['Sella is already away.', awayParty].join('\n') });
    expect(h.s().campaign).toBe(marked);

    const back = await h.run({ action: 'rejoin', name: 'sella', reason: 'Caught up at the gate' });
    expect(back).toEqual({ content: ['Sella is back with the hero.', PARTY].join('\n') });
    expect(stored(h)[1]).not.toHaveProperty('away');
    const rejoined = h.s().campaign;
    expect(await h.run({ action: 'rejoin', name: 'Sella' })).toEqual({ content: ['Sella is already with the hero.', PARTY].join('\n') });
    expect(h.s().campaign).toBe(rejoined);
    expect(toolLines(h.s().log)).toEqual([
      expect.objectContaining({ tool: 'update_companion', icon: 'info', summary: 'Sella stays behind', detail: 'Stays to guard the boat' }),
      expect.objectContaining({ tool: 'update_companion', icon: 'info', summary: 'Sella is back with the hero', detail: 'Caught up at the gate' }),
    ]);
  });

  it('refuses away for a companion in the fight; a rejoin during a fight changes no row', async () => {
    const h = setup({ campaign: { companions: sellaAway() }, state: { combat: fightWithBrindle() } });
    expect(await h.run({ action: 'away', name: 'Brindle' })).toEqual({
      isError: true,
      content:
        'Brindle is in the fight: take Brindle out with update_combat remove first (the Hit Points and conditions are kept), then update_companion away.',
    });
    const fight = h.s().combat;
    const back = await h.run({ action: 'rejoin', name: 'Sella' });
    expect(back).toEqual({
      content: ['Sella is back with the hero and joins the next fight.', 'Companions: Brindle (Mastiff): in the fight · Sella (Guard): AC 16, HP 11/11'].join('\n'),
    });
    expect(h.s().combat).toBe(fight);
    expect(stored(h)[1]).not.toHaveProperty('away');
  });

  it('promises the next fight on a rejoin only to a companion that can fight (srd:condition:exhaustion)', async () => {
    // start_combat leaves out one at 0 HP (until healed) or at Exhaustion 6 ("You die if your Exhaustion level is 6.").
    const companions = sampleCompanions().map((c) =>
      c.name === 'Sella' ? { ...c, away: true, hp: { max: 11, current: 0, temp: 0 } } : { ...c, away: true, conditions: [{ id: 'exhaustion', level: 6 }] },
    );
    const h = setup({ campaign: { companions }, state: { combat: sampleCombat() } });
    expect((await h.run({ action: 'rejoin', name: 'Sella' })).content.split('\n')[0]).toBe('Sella is back with the hero.');
    expect((await h.run({ action: 'rejoin', name: 'Brindle' })).content.split('\n')[0]).toBe('Brindle is back with the hero.');
    expect(stored(h).map((c) => c.away)).toEqual([undefined, undefined]);
  });
});

describe('update_companion remove', () => {
  it('removes the record, and the key with the last one', async () => {
    const h = setup({ campaign: { companions: sampleCompanions() } });
    const out = await h.run({ action: 'remove', name: 'Sella', reason: 'Paid off at the inn' });
    expect(out).toEqual({ content: 'Sella leaves the party\nCompanions: Brindle (Mastiff): AC 12, HP 5/5' });
    expect(stored(h).map((c) => c.name)).toEqual(['Brindle']);
    const last = await h.run({ action: 'remove', name: 'Brindle', reason: 'Fell to the ogre' });
    expect(last).toEqual({ content: 'Brindle leaves the party\nCompanions: none' });
    expect(h.s().campaign).not.toHaveProperty('companions');
    expect(toolLines(h.s().log)).toEqual([
      expect.objectContaining({ tool: 'update_companion', icon: 'info', summary: 'Sella leaves the party', detail: 'Paid off at the inn' }),
      expect.objectContaining({ tool: 'update_companion', icon: 'info', summary: 'Brindle leaves the party', detail: 'Fell to the ogre' }),
    ]);
  });

  it('refuses a companion in the fight, and removes one without a row', async () => {
    const h = setup({ campaign: { companions: sellaAway() }, state: { combat: fightWithBrindle() } });
    const before = h.s().campaign;
    expect(await h.run({ action: 'remove', name: 'Brindle' })).toEqual({
      isError: true,
      content:
        'Brindle is in the fight: take Brindle out with update_combat remove first (the Hit Points and conditions are kept), or wait for end_combat; then update_companion remove.',
    });
    expect(h.s().campaign).toBe(before);
    expect(h.s().log).toHaveLength(0);
    const fight = h.s().combat;
    const out = await h.run({ action: 'remove', name: 'Sella' });
    expect(out).toEqual({ content: 'Sella leaves the party\nCompanions: Brindle (Mastiff): in the fight' });
    expect(stored(h).map((c) => c.name)).toEqual(['Brindle']);
    expect(h.s().combat).toBe(fight);
  });
});

describe('update_companion input and results', () => {
  it('is an input error to send a field with another action', async () => {
    const h = setup({ campaign: { companions: sampleCompanions() } });
    expect(await h.run({ action: 'add', name: 'Rex', stat_block: 'Mastiff', amount: 3 })).toEqual({
      isError: true,
      content: '`amount` goes with action damage or heal.',
    });
    expect(await h.run({ action: 'heal', name: 'Brindle', amount: 2, stat_block: 'Mastiff' })).toEqual({
      isError: true,
      content: '`stat_block` goes with action add.',
    });
    expect(await h.run({ action: 'damage', name: 'Brindle', amount: 1, conditions_add: [{ condition: 'Prone' }] })).toEqual({
      isError: true,
      content: '`conditions_add` and `conditions_remove` go with action conditions.',
    });
    expect(stored(h)).toEqual(sampleCompanions());
    expect(h.s().log).toHaveLength(0);
  });

  it('names the companions when no companion has the name', async () => {
    const h = setup({ campaign: { companions: sampleCompanions() } });
    expect(await h.run({ action: 'heal', name: 'Rex', amount: 2 })).toEqual({ isError: true, content: `No companion named "Rex". ${PARTY}` });
    expect(h.s().log).toHaveLength(0);
  });

  it('ends every result with the companions as they are now', async () => {
    const h = setup();
    const steps: [unknown, string][] = [
      [{ action: 'add', name: 'Brindle', stat_block: 'Mastiff' }, 'Companions: Brindle (Mastiff): AC 12, HP 5/5'],
      [{ action: 'add', name: 'Patch', stat_block: 'Mastiff' }, 'Companions: Brindle (Mastiff): AC 12, HP 5/5 · Patch (Mastiff): AC 12, HP 5/5'],
      [{ action: 'damage', name: 'Brindle', amount: 2 }, 'Companions: Brindle (Mastiff): AC 12, HP 3/5 · Patch (Mastiff): AC 12, HP 5/5'],
      [{ action: 'heal', name: 'Brindle', amount: 1 }, 'Companions: Brindle (Mastiff): AC 12, HP 4/5 · Patch (Mastiff): AC 12, HP 5/5'],
      [
        { action: 'conditions', name: 'Patch', conditions_add: [{ condition: 'Prone' }] },
        'Companions: Brindle (Mastiff): AC 12, HP 4/5 · Patch (Mastiff): AC 12, HP 5/5, Prone',
      ],
      [{ action: 'away', name: 'Patch' }, 'Companions: Brindle (Mastiff): AC 12, HP 4/5 · Patch (Mastiff, away): AC 12, HP 5/5, Prone'],
      [{ action: 'rejoin', name: 'Patch' }, 'Companions: Brindle (Mastiff): AC 12, HP 4/5 · Patch (Mastiff): AC 12, HP 5/5, Prone'],
      [{ action: 'remove', name: 'Brindle' }, 'Companions: Patch (Mastiff): AC 12, HP 5/5, Prone'],
      [{ action: 'remove', name: 'Patch' }, 'Companions: none'],
    ];
    for (const [input, party] of steps) {
      const out = await h.run(input);
      expect(out.isError).toBeUndefined();
      expect(out.content.split('\n').at(-1)).toBe(party);
    }
    expect(await h.run({ action: 'away', name: 'Brindle' })).toEqual({ isError: true, content: 'No companion named "Brindle". Companions: none' });
  });
});
