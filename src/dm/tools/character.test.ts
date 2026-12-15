/**
 * The DM's character tools with content from the player's books (spec §5.5, §6.4, §6.6), on the real
 * engine with the merged builder data of the invented Gloamwood fixture: level_up adds an imported
 * class's or subclass's features with their text and refs (SRD 5.2.1 "Level Advancement"), keeps the
 * DM's extra features and SRD behavior; inventory_add, spells_add and features_add link exact names.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/engine', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/engine')>();
  return { ...real, levelUp: vi.fn(real.levelUp) };
});
vi.mock('@/data', () => import('../testing/fakeData'));
vi.mock('@/state/gameStore', () => import('../testing/fakeGameStoreModule'));

import compendiumRaw from '../../../public/srd/compendium.json?raw';
import { createRulesIndex } from '@/data/search';
import { refreshBookTableCounts } from '@/data/options/featureUses';
import { gainedFeatures, keptRulings, refreshFeatureUses } from '@/data/options/leveling';
import { knownSpellFromEntry } from '@/data/options/levelUpChoices';
import { owedSpells } from '@/data/options/spellPicks';
import { characterSheetText, featureToRewrite, levelUp, manualRollResult, nameUseCount, recomputeSlots, weaponCritRange } from '@/engine';
import {
  sampleCharacter,
  sampleCombat,
  sampleCompanions,
  sampleMappedCombat,
  samplePartyCampaign,
  samplePartyCombat,
  sampleSecondHero,
} from '@/test/fixtures';
import { EXPECTED_MERGED, GLOAMWOOD_MARKERS, GLOAMWOOD_TITLE, gloamwoodEntryId, importedRef, SRD_BUILDER_DATA, TEXT } from '@/test/structuredFixtures';
import {
  HOMEBREW_SOURCE_ID,
  type Attack,
  type BuilderData,
  type Character,
  type ClassFeatureDef,
  type ClassLevel,
  type ClassOption,
  type Combatant,
  type CombatState,
  type Companion,
  type CompendiumEntry,
  type FeatOption,
  type Feature,
  type FeatureSource,
  type HomebrewEntry,
  type ImportedRef,
  type InteractionRequest,
  type InteractionResponse,
  type KnownSpell,
  type MapEffect,
  type OptionSource,
  type SubclassOption,
  type TranscriptMessage,
} from '@/types';
import { redactImportedDeep } from '@/storage/backup';
import { redactCopiedImports } from '@/storage/redact';
import { campaignGraph } from '@/storage/testData';
import type { CampaignData } from '@/storage/types';
import { formatParts, modifierParts } from '@/ui/play/dice/rollRequest';
import { concentrationChange } from '@/ui/sheet/sheetChanges';
import { deps, resetDmDeps, setDmDeps } from '../deps';
import { SAMPLE_RULES } from '../testing/fakeData';
import { fakeSharedTable } from '../testing/fakeShared';
import { autoRespond } from '../testing/fakeStore';
import { dialogRoll, setupHarness, type HarnessOptions } from '../testing/harness';
import { acSpellLines } from './character';
import type { ToolContext } from './context';
import { DM_TOOLS, TOOL_SCHEMAS } from './definitions';
import { runTool } from './handlers';
import { heroConcentration } from './spellEffects';

afterEach(() => {
  resetDmDeps();
  vi.mocked(levelUp).mockClear();
});

const entry = (id: string, name: string, kind: CompendiumEntry['kind'], data: Record<string, unknown> = {}): CompendiumEntry => {
  const book = id.startsWith('lib:');
  return { id, sourceId: book ? 'gloam' : 'srd-5.2.1', sourceName: book ? GLOAMWOOD_TITLE : 'SRD 5.2.1', kind, name, text: `${name}.`, data };
};
const RULES: CompendiumEntry[] = [
  ...SAMPLE_RULES,
  entry('srd:spell:faerie-fire', 'Faerie Fire', 'spell', { level: 1, concentration: true }),
  entry('srd:spell:sleep', 'Sleep', 'spell', { level: 1, concentration: true }),
  entry(gloamwoodEntryId('Ashen Choir'), 'Ashen Choir', 'spell', { recordId: 'rec:gloam:spell:ashen-choir', level: 2, ritual: false, concentration: false }),
  entry(gloamwoodEntryId("Warden's Mail"), "Warden's Mail", 'magic-item', { recordId: 'rec:gloam:magic-item:wardens-mail', rarity: 'rare', attunement: false, bonuses: { ac: 1 } }),
  entry(gloamwoodEntryId('Lantern of Hollow Light'), 'Lantern of Hollow Light', 'magic-item', { recordId: 'rec:gloam:magic-item:lantern', rarity: 'uncommon', attunement: true }),
  entry('srd:item:rope', 'Rope', 'item', { category: 'gear' }),
];

const classOf = (id: string) => EXPECTED_MERGED.classes.find((c) => c.id === id) as ClassOption;
const FIGHTER = classOf('srd:class:fighter');
const EMBER = FIGHTER.subclasses.find((s) => s.name === 'Ember Warden')!;
const CLERIC_OPTION = classOf('srd:class:cleric');
const DUSK = classOf('srd:class:cleric').subclasses.find((s) => s.name === 'Dusk Domain')!;

function hero(cl: Partial<ClassLevel> & Pick<ClassLevel, 'classId' | 'name' | 'level' | 'hitDie'>, extra: Partial<Character> = {}): Character {
  return {
    ...sampleCharacter(),
    classes: [{ casterType: 'none', ...cl }],
    hitDice: [{ die: cl.hitDie, total: cl.level, spent: 0 }],
    hp: { max: 30, current: 30, temp: 0 },
    features: [],
    spellcasting: undefined,
    inventory: [],
    armorClass: 12,
    acFormula: '10 + DEX',
    abilityScores: { str: 16, dex: 14, con: 13, int: 14, wis: 12, cha: 8 },
    armorTraining: ['Light armor', 'Medium armor', 'Heavy armor', 'Shields'],
    ...extra,
  };
}

function setup(opts: HarnessOptions = {}) {
  const h = setupHarness({ withSession: true, rules: RULES, campaignSettings: { enabledSources: ['srd-5.2.1', 'gloam'], ...opts.campaignSettings }, ...opts });
  const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
  return { ...h, run: (name: string, input: unknown) => runTool(name, input, ctx), sheet: () => h.s().character as Character };
}

describe('level_up from the merged builder data', () => {
  it("adds an imported subclass's features with the book's text and refs, and keeps the DM's extras", async () => {
    const h = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 2, hitDie: 10 }) });
    const out = await h.run('level_up', {
      class_name: 'Fighter',
      subclass: 'Ember Warden',
      new_features: [
        { name: 'Ember Ward', description: 'My own summary of the ward.' },
        { name: 'Lantern Oath', description: 'A homebrew boon from the story.' },
      ],
    });
    expect(out.isError).toBeUndefined();
    const c = h.sheet();
    expect(c.classes[0]).toMatchObject({ level: 3, subclass: 'Ember Warden', subclassId: EMBER.id, subclassRef: { entryId: EMBER.id, kind: 'subclass', textCopied: false } });
    const ward = c.features.filter((f) => f.name === 'Ember Ward');
    expect(ward).toHaveLength(1);
    expect(ward[0]).toMatchObject({ source: 'subclass', description: TEXT.emberWard.join('\n\n'), uses: { max: 2, recharge: 'long' }, ref: { part: 'Ember Ward', level: 3, textCopied: true } });
    expect(c.features.find((f) => f.name === 'Kindled Strikes')?.ref?.textCopied).toBe(true);
    expect(c.features.find((f) => f.name === 'Lantern Oath')).toMatchObject({ source: 'class', sourceName: 'Fighter 3', description: 'A homebrew boon from the story.' });
    // The SRD Fighter's own level-3 feature stays the DM's to add, as today.
    expect(c.features.some((f) => f.name === 'Fighter Subclass')).toBe(false);
    // The result names the features and their book, never their text.
    expect(out.content).toContain('- Ember Ward (The Gloamwood Almanac) — get_character_sheet has its text');
    expect(out.content).toContain("Used the book's text instead of your description for: Ember Ward.");
    for (const marker of GLOAMWOOD_MARKERS) expect(out.content).not.toContain(marker);
    // The catalog reaches the engine (AC after the level).
    expect(vi.mocked(levelUp).mock.calls[0][1]).toMatchObject({ classId: FIGHTER.id, subclassId: EMBER.id, equipment: EXPECTED_MERGED.equipment });
  });

  it("adds an imported class's features at the new level, and multiclasses into it by name", async () => {
    const wick = classOf('lib:gloam:class:wickwright');
    const h = setup({ character: hero({ classId: wick.id, name: 'Wickwright', level: 3, hitDie: 8, casterType: 'half', spellcastingAbility: 'int' }) });
    await h.run('level_up', { class_name: 'Wickwright' });
    expect(h.sheet().features.find((f) => f.name === 'Ability Score Improvement')?.ref).toMatchObject({ entryId: wick.id, level: 4, textCopied: true });

    const m = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 3, hitDie: 10, subclass: 'Champion' }) });
    const out = await m.run('level_up', { class_name: 'wickwright' });
    expect(out.isError).toBeUndefined();
    expect(m.sheet().classes[1]).toMatchObject({ classId: wick.id, name: 'Wickwright', level: 1, hitDie: 8, casterType: 'half', spellcastingAbility: 'int', ref: { entryId: wick.id, kind: 'class' } });
    expect(m.sheet().features.map((f) => f.name)).toEqual(['Spellcasting', 'Wick Sense']);
  });

  it("chooses an older subclass with its early features and always-prepared spells (the ones the DM may consult)", async () => {
    const h = setup({ character: hero({ classId: 'srd:class:cleric', name: 'Cleric', level: 2, hitDie: 8, casterType: 'full', spellcastingAbility: 'wis' }) });
    const out = await h.run('level_up', { class_name: 'Cleric', subclass: 'Dusk Domain' });
    const c = h.sheet();
    expect(c.classes[0]).toMatchObject({ subclass: 'Dusk Domain', subclassId: DUSK.id });
    expect(c.features.filter((f) => f.source === 'subclass').map((f) => f.name)).toEqual(['Hearthlight Blessing', 'Channel Divinity: Settling Gloom']);
    expect(c.spellcasting?.spells.map((s) => [s.id, s.name, s.alwaysPrepared])).toEqual([
      ['srd:spell:faerie-fire', 'Faerie Fire', true],
      ['srd:spell:sleep', 'Sleep', true],
      [gloamwoodEntryId('Ashen Choir'), 'Ashen Choir', true],
    ]);
    expect(out.content).toContain('Always prepared now: Faerie Fire, Sleep, Ashen Choir (Dusk Domain).');
    // Darkness isn't in the rules here: added under the subclass's name, as the line says, no class counts it (SRD 5.2.1
    // srd:rule:gaining-spells: "a spell that you always have prepared doesn't count against the number of spells on that
    // list"), so the Cleric's choices stay open. The player's log names it only.
    expect(out.content).toContain(
      'Not in the rules you can consult: Darkness (Dusk Domain). If it applies, add it with update_character spells_add, source "Dusk Domain" (not a class\'s name: an always-prepared spell isn\'t one of its choices).',
    );
    const detail = toolLog(h, 'level_up')?.detail ?? '';
    expect(detail).toContain('Not in the rules here: Darkness (Dusk Domain).');
    expect(detail).not.toContain('update_character');
    const marks = h.sheet().spellcasting?.spellPicks;
    const added = await h.run('update_character', { spells_add: [{ name: 'Darkness', level: 2, source: 'Dusk Domain' }] });
    expect(added.content).not.toContain('Spell choices');
    expect(h.sheet().spellcasting?.spellPicks).toEqual(marks);
  });

  it('keeps a number of uses the DM ruled through a level-up, and lists no growth (FeatureUses.ruled; SRD 5.2.1 Fighter: Second Wind)', async () => {
    const wind = { id: 'f-wind', name: 'Second Wind', source: 'class' as const, sourceName: 'Fighter 1', description: 'Second Wind text.', uses: { max: 2, used: 1, recharge: 'short' as const } };
    const h = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 2, hitDie: 10 }, { features: [wind] }) });
    const ruling = { name: 'Second Wind', source: 'class', description: 'DM ruling: the blessing of the lantern gives you four uses.', uses_max: 4, recharge: 'short' };
    expect((await h.run('update_character', { features_add: [ruling] })).content).toContain('Updated feature: Second Wind');
    const out = await h.run('level_up', { class_name: 'Fighter' });
    expect(out.isError).toBeUndefined();
    expect(out.content).not.toContain('Second Wind 4 →');
    expect(out.content).not.toContain('grew with the level');
    // The result reminds the DM the number is its own.
    expect(out.content).toContain('Kept your ruling: Second Wind 4 uses (a new uses_max in features_add changes it).');
    expect(h.sheet().features).toEqual([{ ...wind, description: ruling.description, uses: { max: 4, used: 1, recharge: 'short', ruled: true } }]);
  });

  it("reminds the DM of every number of uses it ruled at a level-up, namesakes told apart, and of none when it ruled none", async () => {
    const h = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 2, hitDie: 10 }) });
    // Two of one name the DM added, then ruled on (another number each), and one the DM gave uses where it had none.
    await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'Invented trait.', source: 'species', uses_max: 1, recharge: 'short' }] });
    await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'Invented feat.', source: 'feat', uses_max: 3 }] });
    const quiet = await h.run('level_up', { class_name: 'Fighter' });
    expect(quiet.content).not.toContain('Kept your ruling');
    await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'DM ruling: twice.', source: 'species', uses_max: 2, recharge: 'short' }] });
    await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'DM ruling: once.', source: 'feat', uses_max: 1 }] });
    const out = await h.run('level_up', { class_name: 'Fighter' });
    // The labels features_use takes; for each, the features_add call that changes it.
    expect(out.content).toContain(
      'Kept your rulings: Lantern Luck (species) 2 uses and Lantern Luck (feat) 1 use (a new uses_max in features_add changes one; for Lantern Luck (species): name "Lantern Luck", source "species"; for Lantern Luck (feat): name "Lantern Luck", source "feat").',
    );
    // That call for the feat changes the feat, the trait left as it is.
    await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'DM ruling: twice now.', source: 'feat', uses_max: 2 }] });
    expect(h.sheet().features.filter((f) => f.name === 'Lantern Luck').map((f) => [f.source, f.description, f.uses?.max])).toEqual([
      ['species', 'DM ruling: twice.', 2],
      ['feat', 'DM ruling: twice now.', 2],
    ]);
  });

  it('naming the hero’s own book subclass by the name it was given in review since adds none of its features again', async () => {
    const h = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 2, hitDie: 10 }) });
    expect((await h.run('level_up', { class_name: 'Fighter', subclass: 'Ember Warden' })).isError).toBeUndefined();
    const before = h.sheet().features.map((f) => [f.name, f.sourceName]);
    expect(before).toEqual(expect.arrayContaining([['Ember Ward', 'Ember Warden 3'], ['Kindled Strikes', 'Ember Warden 3']]));
    // The player renamed it in review: the same option id, a new name.
    const renamed = { ...EMBER, name: 'Ember Keeper' };
    const data: BuilderData = { ...EXPECTED_MERGED, classes: EXPECTED_MERGED.classes.map((c) => (c.id === FIGHTER.id ? { ...c, subclasses: c.subclasses.map((s) => (s.id === EMBER.id ? renamed : s)) } : c)) };
    const again = setup({ builderData: data, character: h.sheet() });
    expect((await again.run('level_up', { class_name: 'Fighter', subclass: 'Ember Keeper' })).isError).toBeUndefined();
    expect(again.sheet().features.filter((f) => f.name === 'Ember Ward' || f.name === 'Kindled Strikes')).toHaveLength(2);
    // Its id and ref stay, under the name it has now.
    expect(again.sheet().classes[0]).toMatchObject({ level: 4, subclass: 'Ember Keeper', subclassId: EMBER.id, subclassRef: { entryId: EMBER.id } });
  });

  it("a multiclass hero's other subclass's feature of the same name doesn't keep the new subclass's own off the sheet", async () => {
    // An invented book subclass of the SRD Fighter whose level-3 feature is named Fighting Style, and a Paladin's
    // invented oath with a feature of that name already on the sheet.
    const style = { level: 3, name: 'Fighting Style', description: 'Invented: the sentinel’s own style.', ref: { ...EMBER.features[0].ref!, entryId: 'lib:gloam:subclass:lamp-sentinel', entryName: 'Lamp Sentinel', part: 'Fighting Style' } };
    const sentinel: SubclassOption = { ...EMBER, id: 'lib:gloam:subclass:lamp-sentinel', name: 'Lamp Sentinel', features: [style] };
    const data: BuilderData = { ...EXPECTED_MERGED, classes: EXPECTED_MERGED.classes.map((c) => (c.id === FIGHTER.id ? { ...c, subclasses: [...c.subclasses, sentinel] } : c)) };
    const fighter2 = hero({ classId: FIGHTER.id, name: 'Fighter', level: 2, hitDie: 10 });
    const paladin: ClassLevel = { classId: 'srd:class:paladin', name: 'Paladin', level: 5, hitDie: 10, casterType: 'half', subclass: 'Oath of the Wick' };
    const oath = { id: 'f-oath', name: 'Fighting Style', source: 'subclass' as const, sourceName: 'Oath of the Wick 3', description: 'Invented: the oath’s own style.' };
    const h = setup({ builderData: data, character: { ...fighter2, classes: [...fighter2.classes, paladin], features: [oath] } });
    expect((await h.run('level_up', { class_name: 'Fighter', subclass: 'Lamp Sentinel' })).isError).toBeUndefined();
    expect(h.sheet().features.filter((f) => f.name === 'Fighting Style').map((f) => f.sourceName)).toEqual(['Oath of the Wick 3', 'Lamp Sentinel 3']);
  });

  it('names a tie between classes of the same name and uses the hero’s own', async () => {
    const importedFighter: ClassOption = { ...FIGHTER, id: 'lib:gloam:class:fighter', subclasses: [], source: { sourceId: 'gloam', title: GLOAMWOOD_TITLE, recordId: 'rec:gloam:class:fighter', format: '2024', adaptations: [] } };
    const data: BuilderData = { ...EXPECTED_MERGED, classes: [...EXPECTED_MERGED.classes, importedFighter] };
    const h = setup({ builderData: data, character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 3, hitDie: 10, subclass: 'Champion' }) });
    const out = await h.run('level_up', { class_name: 'Fighter' });
    expect(out.content).toContain("Two classes are named Fighter (SRD 5.2.1, The Gloamwood Almanac); used the hero's own.");
    expect(h.sheet().classes).toHaveLength(1);
    expect(h.sheet().classes[0]).toMatchObject({ classId: FIGHTER.id, level: 4 });
  });

  describe("two books' Ember Wardens: the Gloamwood's attached to the SRD Fighter, another 2024 book's Fighter's own (shared)", () => {
    const ashen: OptionSource = { sourceId: 'ashen', title: 'The Ashen Folio', recordId: 'rec:ashen:class:fighter', format: '2024', adaptations: [] };
    const ashenEmber: SubclassOption = {
      ...EMBER,
      id: 'lib:ashen:subclass:ember-warden',
      source: { ...ashen, recordId: 'rec:ashen:subclass:ember-warden' },
      features: EMBER.features.map((f) => ({ ...f, ...(f.ref ? { ref: { ...f.ref, sourceId: 'ashen', sourceTitle: 'The Ashen Folio', bookFingerprint: 'fp-ashen', entryId: 'lib:ashen:subclass:ember-warden' } } : {}) })),
    };
    const ashenFighter: ClassOption = { ...FIGHTER, id: 'lib:ashen:class:fighter', source: ashen, subclasses: [ashenEmber], sharedSubclasses: [...FIGHTER.subclasses] };
    const withAshen = (srd: ClassOption): BuilderData => ({
      ...EXPECTED_MERGED,
      classes: [...EXPECTED_MERGED.classes.map((c) => (c.id === FIGHTER.id ? { ...srd, sharedSubclasses: [ashenEmber] } : c)), ashenFighter],
    });

    it('a hero on the SRD Fighter who names it takes the one attached to the SRD Fighter, by id, and says so', async () => {
      const h = setup({ builderData: withAshen(FIGHTER), character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 2, hitDie: 10 }) });
      const out = await h.run('level_up', { class_name: 'Fighter', subclass: 'Ember Warden' });
      expect(h.sheet().classes[0]).toMatchObject({ level: 3, subclass: 'Ember Warden', subclassId: EMBER.id });
      expect(h.sheet().features.map((f) => f.name)).toEqual(expect.arrayContaining(['Ember Ward', 'Kindled Strikes']));
      expect(out.content).toContain(`Two subclasses of Fighter are named Ember Warden (${GLOAMWOOD_TITLE}, The Ashen Folio); used the one from ${GLOAMWOOD_TITLE}.`);
    });

    it("a hero on the SRD Fighter with the other book's (by id) gets its later features", async () => {
      const subclassRef = importedRef({ entryId: ashenEmber.id, kind: 'subclass', entryName: 'Ember Warden', sourceId: 'ashen', sourceTitle: 'The Ashen Folio', bookFingerprint: 'fp-ashen' });
      const h = setup({ builderData: withAshen(FIGHTER), character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 6, hitDie: 10, subclass: 'Ember Warden', subclassId: ashenEmber.id, subclassRef }) });
      const out = await h.run('level_up', { class_name: 'Fighter' });
      expect(h.sheet().features.map((f) => f.name)).toContain('Smoke Step');
      expect(out.content).toContain('- Smoke Step (The Ashen Folio)');
    });

    it("keeps the other book's (by id) once its class is renamed in review and the classes no longer share", async () => {
      const renamed: BuilderData = { ...EXPECTED_MERGED, classes: [...EXPECTED_MERGED.classes, { ...ashenFighter, name: 'Fighter (Ashen)', sharedSubclasses: undefined }] };
      const subclassRef = importedRef({ entryId: ashenEmber.id, kind: 'subclass', entryName: 'Ember Warden', sourceId: 'ashen', sourceTitle: 'The Ashen Folio', bookFingerprint: 'fp-ashen' });
      const h = setup({ builderData: renamed, character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 6, hitDie: 10, subclass: 'Ember Warden', subclassId: ashenEmber.id, subclassRef }) });
      const out = await h.run('level_up', { class_name: 'Fighter' });
      expect(out.content).toContain('- Smoke Step (The Ashen Folio)');
    });

    it("with the hero's book switched off, the hero's subclass never turns into the other book's", async () => {
      const switchedOff: ClassOption = { ...FIGHTER, subclasses: FIGHTER.subclasses.filter((s) => !s.source) };
      const subclassRef = importedRef({ entryId: EMBER.id, kind: 'subclass', entryName: 'Ember Warden' });
      const h = setup({ builderData: withAshen(switchedOff), character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 6, hitDie: 10, subclass: 'Ember Warden', subclassId: EMBER.id, subclassRef }) });
      const out = await h.run('level_up', { class_name: 'Fighter' });
      expect(out.isError).toBeUndefined();
      expect(h.sheet().features.map((f) => f.name)).not.toContain('Smoke Step');
      expect(out.content).not.toContain("Features from the player's books");
      expect(h.sheet().classes[0]).toMatchObject({ level: 7, subclassId: EMBER.id, subclassRef });
    });
  });

  describe('B2: a subclass the hero already has, named again', () => {
    // A book reprinting an SRD subclass's name (invented features): it sits beside the SRD Champion.
    const bookChampion: SubclassOption = {
      ...EMBER,
      id: 'lib:gloam:subclass:champion',
      name: 'Champion',
      features: [
        ...EMBER.features.filter((f) => f.level === 3),
        { level: 7, name: 'Lantern Stride', description: 'Invented: you stride through dim light.', ref: importedRef({ entryId: 'lib:gloam:subclass:champion', kind: 'subclass', entryName: 'Champion', part: 'Lantern Stride', level: 7, textHash: 'h', textCopied: true }) },
      ],
    };
    const data: BuilderData = { ...EXPECTED_MERGED, classes: EXPECTED_MERGED.classes.map((c) => (c.id === FIGHTER.id ? { ...c, subclasses: [...c.subclasses, bookChampion] } : c)) };
    const subclassRef = importedRef({ entryId: bookChampion.id, kind: 'subclass', entryName: 'Champion' });

    it("keeps the hero's book subclass, its later features and its rules (no SRD Improved Critical)", async () => {
      const h = setup({ builderData: data, character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 6, hitDie: 10, subclass: 'Champion', subclassId: bookChampion.id, subclassRef }) });
      expect(weaponCritRange(h.sheet())).toBe(20);
      const out = await h.run('level_up', { class_name: 'Fighter', subclass: 'Champion' });
      expect(out.isError).toBeUndefined();
      const c = h.sheet();
      expect(c.classes[0]).toMatchObject({ level: 7, subclass: 'Champion', subclassId: bookChampion.id, subclassRef });
      expect(c.features.map((f) => f.name)).toEqual(['Lantern Stride']);
      expect(weaponCritRange(c)).toBe(20);
      expect(out.content).toContain('- Lantern Stride (The Gloamwood Almanac) — get_character_sheet has its text');
    });

    it("a new name a 2024 book's subclass shares with the SRD's takes the book's (the one the player's list offers), and says so", async () => {
      expect(bookChampion.source?.format).toBe('2024');
      const h = setup({ builderData: data, character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 2, hitDie: 10 }) });
      const out = await h.run('level_up', { class_name: 'Fighter', subclass: 'Champion' });
      expect(h.sheet().classes[0]).toMatchObject({ level: 3, subclass: 'Champion', subclassId: bookChampion.id });
      expect(h.sheet().classes[0].subclassRef?.entryId).toBe(bookChampion.id);
      expect(out.content).toContain('Two subclasses of Fighter are named Champion (SRD 5.2.1, The Gloamwood Almanac); used the one from The Gloamwood Almanac.');
    });

    it("a new name an older book's subclass shares takes the SRD's, says so, and keeps no book ref on it", async () => {
      const older: SubclassOption = { ...bookChampion, source: { ...(bookChampion.source as OptionSource), format: '2014' } };
      const olderData: BuilderData = { ...EXPECTED_MERGED, classes: EXPECTED_MERGED.classes.map((c) => (c.id === FIGHTER.id ? { ...c, subclasses: [...c.subclasses, older] } : c)) };
      const h = setup({ builderData: olderData, character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 2, hitDie: 10 }) });
      const out = await h.run('level_up', { class_name: 'Fighter', subclass: 'Champion' });
      expect(h.sheet().classes[0]).toMatchObject({ level: 3, subclass: 'Champion', subclassId: 'srd:subclass:champion' });
      expect(h.sheet().classes[0].subclassRef).toBeUndefined();
      expect(out.content).toContain('Two subclasses of Fighter are named Champion (SRD 5.2.1, The Gloamwood Almanac); used the one from SRD 5.2.1.');
    });
  });

  it("a hero on a 2024 book's Fighter who takes the SRD Champion it shares gets the Champion's features (as the dialog adds them)", async () => {
    const srdFighter = EXPECTED_MERGED.classes.find((c) => c.id === FIGHTER.id)!;
    const bookFighter: ClassOption = { ...srdFighter, id: 'lib:gloam:class:fighter', subclasses: [], sharedSubclasses: [...srdFighter.subclasses], source: { sourceId: 'gloam', title: GLOAMWOOD_TITLE, recordId: 'rec:gloam:class:fighter', format: '2024', adaptations: [] } };
    const champion = srdFighter.subclasses.find((s) => s.name === 'Champion')!;
    const data: BuilderData = { ...EXPECTED_MERGED, classes: [...EXPECTED_MERGED.classes, bookFighter] };
    const h = setup({ builderData: data, character: hero({ classId: bookFighter.id, name: 'Fighter', level: 2, hitDie: 10 }) });
    const out = await h.run('level_up', { class_name: 'Fighter', subclass: 'Champion' });
    expect(out.isError).toBeUndefined();
    expect(h.sheet().classes[0]).toMatchObject({ level: 3, subclassId: champion.id });
    const level3 = champion.features.filter((f) => f.level === 3).map((f) => f.name);
    expect(level3.length).toBeGreaterThan(0);
    for (const name of level3) expect(h.sheet().features.map((f) => f.name)).toContain(name);
  });

  it("tells the DM the player still chooses the Champion's Additional Fighting Style (SRD 5.2.1 Champion, level 7)", async () => {
    const h = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 6, hitDie: 10, subclass: 'Champion', subclassId: 'srd:subclass:champion' }) });
    const out = await h.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Additional Fighting Style', description: 'You gain another Fighting Style feat of your choice.' }] });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Choices the player still needs to make:');
    expect(out.content).toContain('- Fighter 7: Additional Fighting Style — choose another Fighting Style.');
  });

  it("checks the hero's own book class's prerequisites even when the new class isn't in the data", async () => {
    const bookCleric: ClassOption = { ...CLERIC_OPTION, id: 'lib:gloam:class:cleric', subclasses: [], source: { sourceId: 'gloam', title: GLOAMWOOD_TITLE, recordId: 'rec:gloam:class:cleric', format: '2024', adaptations: [] } };
    const data: BuilderData = { ...EXPECTED_MERGED, classes: [...EXPECTED_MERGED.classes, bookCleric] };
    const base = hero({ classId: bookCleric.id, name: 'Cleric', level: 3, hitDie: 8, casterType: 'full', spellcastingAbility: 'wis' });
    const h = setup({ builderData: data, character: { ...base, abilityScores: { ...base.abilityScores, wis: 8 } } });
    const out = await h.run('level_up', { class_name: 'Lamp Seeker', hit_die: 10 });
    expect(out.content).toMatch(/Multiclass prerequisite not met: Cleric needs 13\+ \(Wisdom 8\)/);
  });

  it("says the SRD's text, not the book's, replaced the DM's words for an SRD subclass under a book's class", async () => {
    const srdFighter = EXPECTED_MERGED.classes.find((c) => c.id === FIGHTER.id)!;
    const bookFighter: ClassOption = { ...srdFighter, id: 'lib:gloam:class:fighter', subclasses: [], sharedSubclasses: [...srdFighter.subclasses], source: { sourceId: 'gloam', title: GLOAMWOOD_TITLE, recordId: 'rec:gloam:class:fighter', format: '2024', adaptations: [] } };
    const feature = srdFighter.subclasses.find((s) => s.name === 'Champion')!.features.find((f) => f.level === 3)!;
    const data: BuilderData = { ...EXPECTED_MERGED, classes: [...EXPECTED_MERGED.classes, bookFighter] };
    const h = setup({ builderData: data, character: hero({ classId: bookFighter.id, name: 'Fighter', level: 2, hitDie: 10 }) });
    const out = await h.run('level_up', { class_name: 'Fighter', subclass: 'Champion', new_features: [{ name: feature.name, description: 'A ruling of the DM.' }] });
    expect(out.content).toContain(`Used the SRD's text instead of your description for: ${feature.name}.`);
    expect(out.content).not.toContain("Used the book's text");
  });

  it("warns when the hero doesn't meet a book class's multiclass prerequisites, as for the SRD's", async () => {
    const bookCleric: ClassOption = { ...CLERIC_OPTION, id: 'lib:gloam:class:cleric', subclasses: [], source: { sourceId: 'gloam', title: GLOAMWOOD_TITLE, recordId: 'rec:gloam:class:cleric', format: '2024', adaptations: [] } };
    const data: BuilderData = { ...EXPECTED_MERGED, classes: [...EXPECTED_MERGED.classes, bookCleric] };
    const base = hero({ classId: FIGHTER.id, name: 'Fighter', level: 3, hitDie: 10, subclass: 'Champion' });
    const h = setup({ builderData: data, character: { ...base, abilityScores: { ...base.abilityScores, wis: 8 } } });
    const out = await h.run('level_up', { class_name: 'Cleric' });
    expect(h.sheet().classes.map((cl) => cl.classId)).toEqual([FIGHTER.id, bookCleric.id]);
    expect(out.content).toMatch(/Multiclass prerequisite not met: Cleric needs 13\+ \(Wisdom 8\)/);
  });

  it("multiclasses into a 2024 book's class in place of the SRD class of its name (the player's lists offer the book's)", async () => {
    const bookCleric: ClassOption = { ...CLERIC_OPTION, id: 'lib:gloam:class:cleric', subclasses: [], source: { sourceId: 'gloam', title: GLOAMWOOD_TITLE, recordId: 'rec:gloam:class:cleric', format: '2024', adaptations: [] } };
    const data: BuilderData = { ...EXPECTED_MERGED, classes: [...EXPECTED_MERGED.classes, bookCleric] };
    const h = setup({ builderData: data, character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 3, hitDie: 10, subclass: 'Champion' }) });
    const out = await h.run('level_up', { class_name: 'Cleric' });
    expect(h.sheet().classes.map((cl) => cl.classId)).toEqual([FIGHTER.id, bookCleric.id]);
    expect(out.content).toContain('Two classes are named Cleric (SRD 5.2.1, The Gloamwood Almanac); used the one from The Gloamwood Almanac.');
  });

  it('B6: a 2014 subclass chosen at level 3 brings its older-edition notes to the sheet text and the result, once', async () => {
    const h = setup({ character: hero({ classId: 'srd:class:cleric', name: 'Cleric', level: 2, hitDie: 8, casterType: 'full', spellcastingAbility: 'wis' }) });
    const out = await h.run('level_up', { class_name: 'Cleric', subclass: 'Dusk Domain' });
    const notes = (DUSK.source?.adaptations ?? []).map((a) => a.note);
    expect(notes.map((n) => n.slice(0, 26))).toEqual(['Older edition: you choose ', 'Written for the older rule']);
    expect(h.sheet().adaptationNotes).toEqual(notes);
    expect(characterSheetText(h.sheet())).toContain(['### Older-edition options (app notes)', ...notes.map((n) => `- ${n}`)].join('\n'));
    expect(out.content).toContain(['Older-edition notes now on the sheet (app notes):', ...notes.map((n) => `- ${n}`)].join('\n'));
    const next = await h.run('level_up', { class_name: 'Cleric' });
    expect(h.sheet().adaptationNotes).toEqual(notes);
    expect(next.content).not.toContain('Older-edition notes');
  });

  it("B8: a book's class named like an SRD class keeps its feature's own uses (no SRD Second Wind table)", async () => {
    const SECOND_WIND = 'You have a limited well of stamina. As a Bonus Action, you can regain Hit Points equal to 1d10 plus your Fighter level. Once you use this feature, you must finish a Short or Long Rest before you can use it again.';
    const ref = importedRef({ entryId: 'lib:gloam:class:fighter', kind: 'class', entryName: 'Fighter', part: 'Second Wind', level: 1, textCopied: true });
    const bookFighter: ClassOption = {
      ...FIGHTER,
      id: 'lib:gloam:class:fighter',
      source: { sourceId: 'gloam', title: GLOAMWOOD_TITLE, recordId: 'rec:gloam:class:fighter', format: '2014', adaptations: [] },
      features: [{ level: 1, name: 'Second Wind', description: SECOND_WIND, ref }],
      levelTable: FIGHTER.levelTable.map(({ level, proficiencyBonus, features }) => ({ level, proficiencyBonus, features })),
      subclasses: [],
    };
    const data: BuilderData = { ...EXPECTED_MERGED, classes: [...EXPECTED_MERGED.classes, bookFighter] };
    const wind = { id: 'wind', name: 'Second Wind', source: 'class' as const, sourceName: 'Fighter 1', description: SECOND_WIND, uses: { max: 1, used: 0, recharge: 'short' as const }, ref };
    const h = setup({ builderData: data, character: hero({ classId: bookFighter.id, name: 'Fighter', level: 1, hitDie: 10 }, { features: [wind] }) });
    const out = await h.run('level_up', { class_name: 'Fighter' });
    expect(h.sheet().classes[0]).toMatchObject({ classId: bookFighter.id, level: 2 });
    expect(h.sheet().features.find((f) => f.name === 'Second Wind')?.uses?.max).toBe(1);
    expect(out.content).not.toContain('Second Wind: 1 → 2');
  });

  it('levels an SRD class exactly as without builder data (the DM supplies its features)', async () => {
    const start = hero({ classId: FIGHTER.id, name: 'Fighter', level: 3, hitDie: 10, subclass: 'Champion', subclassId: 'srd:subclass:champion' });
    const input = { class_name: 'Fighter', new_features: [{ name: 'Ability Score Improvement', description: 'Raise scores or take a feat.' }] };
    const withData = setup({ character: start });
    const withoutData = setup({ character: start, builderData: null });
    const a = await withData.run('level_up', input);
    const b = await withoutData.run('level_up', input);
    const strip = (c: Character) => ({ ...c, features: c.features.map(({ id: _id, ...f }) => f), updatedAt: 0 });
    expect(strip(withData.sheet())).toEqual(strip(withoutData.sheet()));
    expect(a.content).toBe(b.content);
    expect(withData.sheet().features).toEqual([expect.objectContaining({ name: 'Ability Score Improvement', source: 'class', sourceName: 'Fighter 4', description: 'Raise scores or take a feat.' })]);
    expect(withData.sheet().features[0].ref).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Spell picks (src/data/options/spellPicks.ts) on the SRD's own class tables
// ---------------------------------------------------------------------------

const SRD_SPELLS = (JSON.parse(compendiumRaw) as CompendiumEntry[]).filter((e) => e.kind === 'spell');
const srdSpell = (name: string): CompendiumEntry => {
  const found = SRD_SPELLS.find((e) => e.name === name);
  if (!found) throw new Error(`no SRD spell ${name}`);
  return found;
};
/** The test's rules index with these SRD 5.2.1 spells added (the always-prepared ones a level-up looks up). */
const rulesWith = (...names: string[]): CompendiumEntry[] => [...RULES, ...names.map(srdSpell)];
/** An SRD spell on the sheet as the builder records it: the entry's id and flags, with this source. */
const held = (name: string, source: string, extra: Partial<KnownSpell> = {}): KnownSpell => knownSpellFromEntry(srdSpell(name), { source, ...extra })!;
/** `n` placeholder spells of a class: exactly what counts, nothing the rules index knows. */
const fill = (className: string, n: number, level: number, prepared = true): KnownSpell[] =>
  Array.from({ length: n }, (_, i) => ({ id: `fill-${className}-${level}-${i}`, name: `${className} spell ${level}-${i}`, level, prepared, source: className }));
const srdOption = (name: string): ClassOption => {
  const found = SRD_BUILDER_DATA.classes.find((c) => c.name === name);
  if (!found) throw new Error(`no SRD class ${name}`);
  return found;
};
const srdEntry = (name: string, level: number, extra: Partial<ClassLevel> = {}): ClassLevel => {
  const o = srdOption(name);
  return { classId: o.id, name: o.name, level, hitDie: o.hitDie, casterType: o.casterType, ...(o.spellcastingAbility ? { spellcastingAbility: o.spellcastingAbility } : {}), ...extra };
};
/** A hero of one SRD class holding these spells, with the slots its level gives. */
function caster(name: string, level: number, spells: KnownSpell[], extra: Partial<ClassLevel> = {}): Character {
  const cl = srdEntry(name, level, extra);
  const base = hero(cl);
  return recomputeSlots({ ...base, spellcasting: { ability: cl.spellcastingAbility ?? 'int', slots: {}, spells, concentratingOn: null } });
}
const toolLog = (h: ReturnType<typeof setup>, tool: string) =>
  (h.s().log as { kind: string; tool?: string; summary?: string; detail?: string }[]).filter((e) => e.kind === 'tool' && e.tool === tool).at(-1);
const RECORD_WIZARD =
  'The player chooses these on their sheet\'s Spells tab, and you\'ll get a note. If they tell you their choices instead, record each with update_character spells_add, source "Wizard" (prepared: false for a spell only added to the spellbook; a spell copied into it, or one a feature adds to it free: source "Wizard (copied)", prepared false unless the player prepares it; to prepare a spell already in it: re-add it by name with prepared true and no source).';

describe('level_up: always-prepared spells and the spell choices still open (SRD 5.2.1, each class\'s Spellcasting)', () => {
  it("Wizard 3 → 4: one line with the sheet's numbers in place of the engine's generic one, and the choices marked open (srd:rule:wizard-spellcasting)", async () => {
    // "Whenever you gain a Wizard level after 1, add two Wizard spells of your choice to your spellbook"; the table's
    // Cantrips 3 → 4 and Prepared Spells 6 → 7. The sample Wizard holds 3 Wizard cantrips (its High Elf cantrip isn't
    // the Wizard's) and a 6-spell book, 5 of them prepared, where a Wizard 4's book holds at least 6 + 2 × 3 = 12.
    const h = setup({ builderData: SRD_BUILDER_DATA });
    const out = await h.run('level_up', { class_name: 'Wizard' });
    expect(out.isError).toBeUndefined();
    // The book catches up from six: each level's two of a level its slots reached then (Wizard 2's: level 1), the book's
    // two level 2 spells holding two of the level 2 places.
    const line = 'Spell choices: Wizard 4 (spells of level 1–2): up to 1 cantrip (the sheet has 3 of 4), 6 spellbook spells (6 of at least 12: 2 up to level 2 and 4 of level 1) and 2 prepared spells (5 of 7).';
    expect(out.content).toContain(`${line} ${RECORD_WIZARD}`);
    expect(out.content).not.toContain('Review your Wizard cantrips');
    expect(out.content).toContain(['Choices the player still needs to make:', '- Wizard 4: Ability Score Improvement — raise one score by 2 or two scores by 1 (max 20), or take another feat you qualify for.', line].join('\n'));
    expect(h.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:wizard' }]);
    // The player's log has the choices too, without the DM's note on recording them.
    const detail = toolLog(h, 'level_up')?.detail ?? '';
    expect(detail.split('\n').at(-1)).toBe(line);
    expect(detail).not.toContain('update_character');
    expect(detail).not.toContain('Review your Wizard cantrips');
  });

  it("Paladin 1 → 2: Divine Smite always prepared from Paladin's Smite, outside the count (srd:rule:paladin-s-smite)", async () => {
    // "You always have the Divine Smite spell prepared"; "If another Paladin feature gives you spells that you always have
    // prepared, those spells don't count against the number of spells you can prepare" (Prepared Spells 2 → 3).
    const start = caster('Paladin', 1, [held('Bless', 'Paladin'), held('Command', 'Paladin')]);
    const h = setup({ builderData: SRD_BUILDER_DATA, rules: rulesWith('Divine Smite'), character: start });
    const out = await h.run('level_up', { class_name: 'Paladin' });
    expect(h.sheet().spellcasting?.spells.find((s) => s.name === 'Divine Smite')).toEqual({
      id: 'srd:spell:divine-smite',
      name: 'Divine Smite',
      level: 1,
      prepared: true,
      alwaysPrepared: true,
      source: "Paladin's Smite",
    });
    expect(out.content).toContain("Always prepared now: Divine Smite (Paladin's Smite).");
    expect(out.content).toContain('Spell choices: Paladin 2 (level 1 spells): up to 1 prepared spell (2 of 3). The player chooses these on their sheet');
    // A Paladin keeps no spellbook and has no cantrips to review.
    expect(out.content).not.toContain('prepared: false for a spell only added to the spellbook');
    expect(out.content).not.toContain('Review your Paladin cantrips');
    expect(h.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:paladin' }]);
    expect(toolLog(h, 'level_up')?.detail).toContain("Always prepared now: Divine Smite (Paladin's Smite).");
    // A name the rules the DM may consult don't have is the DM's to add, as before.
    const unknown = setup({ builderData: SRD_BUILDER_DATA, character: start });
    const told = await unknown.run('level_up', { class_name: 'Paladin' });
    expect(told.content).toContain(
      'Not in the rules you can consult: Divine Smite (Paladin\'s Smite). If it applies, add it with update_character spells_add, source "Paladin\'s Smite" (not a class\'s name: an always-prepared spell isn\'t one of its choices).',
    );
    expect(unknown.sheet().spellcasting?.spells.map((s) => s.name)).toEqual(['Bless', 'Command']);
  });

  it('Paladin 5 → 6 at its table: nothing to choose, so no choices line, no generic line, and the older mark is gone (srd:rule:paladin-spellcasting)', async () => {
    // The Paladin table's Prepared Spells stay 6 at levels 5 and 6; it has no Cantrips column and no swap on gaining a level.
    const always = { alwaysPrepared: true };
    const spells = [
      held('Divine Smite', "Paladin's Smite", always),
      held('Find Steed', 'Faithful Steed', always),
      ...['Bless', 'Command', 'Cure Wounds', 'Heroism', 'Shield of Faith', 'Protection from Evil and Good'].map((n) => held(n, 'Paladin')),
    ];
    const start = caster('Paladin', 5, spells);
    // Paladin 5's choices, left open on the sheet: the newer level replaces them.
    const marked: Character = { ...start, spellcasting: { ...start.spellcasting!, spellPicks: [{ classId: 'srd:class:paladin' }] } };
    const h = setup({ builderData: SRD_BUILDER_DATA, character: marked });
    const out = await h.run('level_up', { class_name: 'Paladin' });
    expect(out.isError).toBeUndefined();
    expect(out.content).not.toContain('Spell choices');
    expect(out.content).not.toContain('Review your Paladin');
    expect(out.content).not.toContain('Always prepared now');
    expect(out.content).toContain('- New Paladin 6 features to add to the sheet: Aura of Protection.');
    expect(h.sheet().spellcasting).not.toHaveProperty('spellPicks');
    expect(h.sheet().spellcasting?.spells).toEqual(spells);
  });

  it("Life Cleric 2 → 3: the domain's Bless and Cure Wounds, picked before, turn always prepared and free their places (srd:rule:cleric-life-domain-spells)", async () => {
    // "you thereafter always have the listed spells prepared" (Cleric 3: Aid, Bless, Cure Wounds, Lesser Restoration);
    // "If another Cleric feature gives you spells that you always have prepared, those spells don't count against the
    // number of spells you can prepare with this feature" (srd:rule:cleric-spellcasting; Prepared Spells 5 → 6).
    const cantrips = ['Guidance', 'Sacred Flame', 'Thaumaturgy'].map((n) => held(n, 'Cleric'));
    const picks = ['Bless', 'Cure Wounds', 'Guiding Bolt', 'Shield of Faith', 'Sanctuary'].map((n) => held(n, 'Cleric'));
    const h = setup({ builderData: SRD_BUILDER_DATA, rules: rulesWith('Aid', 'Lesser Restoration'), character: caster('Cleric', 2, [...cantrips, ...picks]) });
    const out = await h.run('level_up', { class_name: 'Cleric', subclass: 'Life Domain' });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Always prepared now: Aid, Lesser Restoration (Life Domain).');
    expect(out.content).toContain("Now always prepared, no longer counted among the Cleric's spells: Bless, Cure Wounds.");
    const spells = h.sheet().spellcasting?.spells ?? [];
    expect(spells.filter((s) => s.alwaysPrepared).map((s) => [s.id, s.source])).toEqual([
      ['srd:spell:bless', 'Life Domain'],
      ['srd:spell:cure-wounds', 'Life Domain'],
      ['srd:spell:aid', 'Life Domain'],
      ['srd:spell:lesser-restoration', 'Life Domain'],
    ]);
    // Three of the table's six are left the Cleric's own: three to choose where keeping them counted would leave one.
    // A Cleric may also replace a cantrip on gaining a level ("Whenever you gain a Cleric level, you can replace one of
    // your cantrips").
    expect(out.content).toContain('Spell choices: Cleric 3 (spells of level 1–2): up to 3 prepared spells (3 of 6); may also replace one cantrip.');
    expect(h.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:cleric', replaceCantrip: true }]);
    expect(toolLog(h, 'level_up')?.detail).toContain("Now always prepared, no longer counted among the Cleric's spells: Bless, Cure Wounds.");
  });

  it('a spell the DM granted turns always prepared too, but leaves no class\'s count, so it is named with the new spells', async () => {
    const granted = held('Bless', 'Granted in play');
    const h = setup({ builderData: SRD_BUILDER_DATA, rules: rulesWith('Aid', 'Cure Wounds', 'Lesser Restoration'), character: caster('Cleric', 2, [granted]) });
    const out = await h.run('level_up', { class_name: 'Cleric', subclass: 'Life Domain' });
    expect(out.content).toContain('Always prepared now: Aid, Cure Wounds, Lesser Restoration, Bless (Life Domain).');
    expect(out.content).not.toContain('no longer counted');
    expect(h.sheet().spellcasting?.spells[0]).toMatchObject({ id: 'srd:spell:bless', alwaysPrepared: true, source: 'Life Domain' });
  });

  it('Sorcerer 5 → 6: one new prepared spell, and the swaps the level allows, in the line (srd:rule:sorcerer-spellcasting)', async () => {
    // "Whenever you gain a Sorcerer level, you can replace one spell on your list with another Sorcerer spell for which
    // you have spell slots" and "one of your cantrips"; the table: Cantrips 5 at both levels, Prepared Spells 9 → 10.
    const h = setup({ builderData: SRD_BUILDER_DATA, character: caster('Sorcerer', 5, [...fill('Sorcerer', 5, 0), ...fill('Sorcerer', 9, 1)]) });
    const out = await h.run('level_up', { class_name: 'Sorcerer' });
    expect(out.content).toContain(
      'Spell choices: Sorcerer 6 (spells of level 1–3): up to 1 prepared spell (9 of 10); may also replace one spell and one cantrip. The player chooses these on their sheet\'s Spells tab, and you\'ll get a note. If they tell you their choices instead, record each with update_character spells_add, source "Sorcerer", and spells_remove for one they give up.',
    );
    expect(out.content).not.toContain('Review your Sorcerer');
    expect(h.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:sorcerer', replaceSpell: true, replaceCantrip: true }]);
  });

  it("Wizard 3 multiclassing into Cleric 1: the Cleric's level-1 choices at its own cap, no swaps (srd:rule:multiclassing-class-features-spellcasting)", async () => {
    // "You determine what spells you can prepare for each class individually, as if you were a single-classed member of
    // that class": a Cleric 1's three cantrips and four level 1 spells, though the combined slots reach level 2.
    const h = setup({ builderData: SRD_BUILDER_DATA });
    const out = await h.run('level_up', { class_name: 'Cleric' });
    expect(h.sheet().classes.map((cl) => `${cl.name} ${cl.level}`)).toEqual(['Wizard 3', 'Cleric 1']);
    expect(h.sheet().spellcasting?.slots[2]?.max).toBeGreaterThan(0);
    expect(out.content).toContain('Spell choices: Cleric 1 (level 1 spells): up to 3 cantrips (the sheet has 0 of 3) and 4 prepared spells (0 of 4). The player chooses');
    expect(out.content).toContain('source "Cleric".');
    // Nothing to replace at a class's level 1; and the Wizard's spells are the Wizard's, not the Cleric's.
    expect(out.content).not.toContain('may also replace');
    expect(out.content).not.toContain('Review your Cleric');
    expect(out.content).toContain('- Cleric 1: choose your Divine Order.');
    expect(h.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:cleric' }]);
  });

  it("keeps today's text exactly without the builder data, or for a class whose table can't be counted", async () => {
    // Captured before spell picks: the engine's generic line, and no mark on the sheet.
    const TODAY = [
      'Level up! Level 4 (Wizard) · HP +5 (max 22)',
      'Reached level 4 (Wizard 4): +5 HP (fixed 4 +1 CON) → HP max 22.',
      'Choices the player still needs to make:',
      '- Wizard 4: Ability Score Improvement — raise one score by 2 or two scores by 1 (max 20), or take another feat you qualify for.',
      '- Review your Wizard cantrips and prepared spells for level 4 (see the class table).',
      'Status: Mira Voss (Wizard 4) · HP 17/22 · AC 12 · Slots 1st 3/4, 2nd 3/3 · Hit Dice 3/4 d6 · Heroic Inspiration',
    ].join('\n');
    const none = setup({ builderData: null });
    expect((await none.run('level_up', { class_name: 'Wizard' })).content).toBe(TODAY);
    expect(none.sheet().spellcasting).not.toHaveProperty('spellPicks');
    expect(toolLog(none, 'level_up')?.detail?.split('\n').at(-1)).toBe('Review your Wizard cantrips and prepared spells for level 4 (see the class table).');
    // A Wizard whose table has neither a Cantrips nor a Prepared Spells column (as a book's class without them) can't be
    // counted: the same text, and nothing marked.
    const columnless: BuilderData = {
      ...SRD_BUILDER_DATA,
      classes: SRD_BUILDER_DATA.classes.map((c) => (c.name === 'Wizard' ? { ...c, levelTable: c.levelTable.map(({ level, proficiencyBonus, features }) => ({ level, proficiencyBonus, features })) } : c)),
    };
    const uncounted = setup({ builderData: columnless });
    expect((await uncounted.run('level_up', { class_name: 'Wizard' })).content).toBe(TODAY);
    expect(uncounted.sheet().spellcasting).not.toHaveProperty('spellPicks');
  });

  it('two levels before choosing: one open mark, counted live from the table, once (srd:rule:wizard-spellcasting)', async () => {
    // "choose additional Wizard spells until the number of spells on your list matches the number in the table": a Wizard
    // 5 has 4 cantrips, 9 prepared and a book of at least 6 + 2 × 4 = 14 (spells of level 1–3), however many levels passed.
    const h = setup({ builderData: SRD_BUILDER_DATA });
    await h.run('level_up', { class_name: 'Wizard' });
    const out = await h.run('level_up', { class_name: 'Wizard' });
    expect(h.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:wizard' }]);
    expect(out.content).toContain('Spell choices: Wizard 5 (spells of level 1–3): up to 1 cantrip (the sheet has 3 of 4), 8 spellbook spells (6 of at least 14: 2 up to level 3, 2 up to level 2 and 4 of level 1) and 4 prepared spells (5 of 9).');
    // A cantrip the DM recorded between the levels, as the result says to, counts at once.
    const recorded = setup({ builderData: SRD_BUILDER_DATA });
    await recorded.run('level_up', { class_name: 'Wizard' });
    expect((await recorded.run('update_character', { spells_add: [{ name: 'Ray of Frost', level: 0, source: 'Wizard' }] })).isError).toBeUndefined();
    const live = await recorded.run('level_up', { class_name: 'Wizard' });
    expect(live.content).toContain('Spell choices: Wizard 5 (spells of level 1–3): up to 8 spellbook spells (6 of at least 14: 2 up to level 3, 2 up to level 2 and 4 of level 1) and 4 prepared spells (5 of 9).');
    expect(recorded.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:wizard' }]);
  });
});

/** A hero of these SRD class entries (first class's spellcasting ability) holding these spells, with their slots. */
function multiCaster(entries: ClassLevel[], spells: KnownSpell[]): Character {
  const base = caster(entries[0].name, entries[0].level, spells);
  return recomputeSlots({ ...base, classes: entries, hitDice: entries.map((cl) => ({ die: cl.hitDie, total: cl.level, spent: 0 })) });
}
const recordHint = (className: string, extra = '') =>
  `The player chooses these on their sheet's Spells tab, and you'll get a note. If they tell you their choices instead, record each with update_character spells_add, source "${className}"${extra}.`;

describe('level_up and update_character: other classes, spellbooks and choices the DM records (SRD 5.2.1, each class\'s Spellcasting)', () => {
  it("Cleric 5 / Paladin 2 → Paladin 3, Oath of Devotion: the Cleric's Shield of Faith turns always prepared, and the Cleric may choose another (srd:rule:gaining-spells)", async () => {
    // "a spell that you always have prepared doesn't count against the number of spells on that list": the Cleric's list
    // has room for one more ("choose additional Cleric spells until the number of spells on your list matches the number
    // in the Cleric Features table"). The Cleric gained no level: no swaps.
    const spells = [...fill('Cleric', 4, 0), held('Shield of Faith', 'Cleric'), ...fill('Cleric', 8, 1), held('Divine Smite', "Paladin's Smite", { alwaysPrepared: true }), ...fill('Paladin', 3, 1)];
    const h = setup({ builderData: SRD_BUILDER_DATA, rules: rulesWith('Protection from Evil and Good'), character: multiCaster([srdEntry('Cleric', 5), srdEntry('Paladin', 2)], spells) });
    const out = await h.run('level_up', { class_name: 'Paladin', subclass: 'Oath of Devotion' });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Always prepared now: Protection from Evil and Good (Oath of Devotion).');
    expect(out.content).toContain("Now always prepared, no longer counted among the Cleric's spells: Shield of Faith.");
    expect(out.content).toContain(`Spell choices: Paladin 3 (level 1 spells): up to 1 prepared spell (3 of 4). ${recordHint('Paladin')}`);
    expect(out.content).toContain(`Spell choices: Cleric 5 (spells of level 1–3): up to 1 prepared spell (8 of 9). ${recordHint('Cleric')}`);
    expect(h.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:paladin' }, { classId: 'srd:class:cleric' }]);
    expect(toolLog(h, 'level_up')?.detail).toContain('Spell choices: Cleric 5 (spells of level 1–3): up to 1 prepared spell (8 of 9).');
  });

  it("Wizard 3 / Sorcerer 2 → Sorcerer 3, Draconic Sorcery: Chromatic Orb stays in the Wizard's spellbook (srd:rule:wizard-spellcasting)", async () => {
    // "The book contains the level 1+ spells you know": always prepared now, it leaves the Wizard's prepared spells but not
    // its book, whose two per level aren't owed again.
    const wizard = [...fill('Wizard', 3, 0), held('Chromatic Orb', 'Wizard'), ...fill('Wizard', 5, 1), ...fill('Wizard', 4, 1, false)].map((sp, i) => (i >= 9 ? { ...sp, id: `${sp.id}-book`, name: `${sp.name} book` } : sp));
    const spells = [...wizard, ...fill('Sorcerer', 4, 0), ...fill('Sorcerer', 4, 1)];
    const h = setup({ builderData: SRD_BUILDER_DATA, rules: rulesWith('Alter Self', 'Command', "Dragon's Breath"), character: multiCaster([srdEntry('Wizard', 3), srdEntry('Sorcerer', 2)], spells) });
    const out = await h.run('level_up', { class_name: 'Sorcerer', subclass: 'Draconic Sorcery' });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain("Now always prepared, no longer counted among the Wizard's prepared spells (still in the spellbook): Chromatic Orb.");
    expect(out.content).not.toContain("no longer counted among the Wizard's spells");
    expect(h.sheet().spellcasting?.spells.find((sp) => sp.name === 'Chromatic Orb')).toMatchObject({ source: 'Wizard', alwaysPrepared: true });
    expect(out.content).toContain('Spell choices: Wizard 3 (spells of level 1–2): up to 1 prepared spell (5 of 6).');
    expect(out.content).not.toContain('spellbook spell (');
  });

  it("a spell copied into the Wizard's book doesn't use up the next level's two (srd:rule:wizard-spellcasting)", async () => {
    // "Whenever you gain a Wizard level after 1, add two Wizard spells of your choice to your spellbook"; "Copying a Spell
    // into the Book" is apart from those. A Wizard 3 at its table (3 cantrips, a 10-spell book, 6 prepared) copies one.
    const book = [...fill('Wizard', 6, 1), ...fill('Wizard', 4, 1, false).map((sp) => ({ ...sp, id: `${sp.id}-book`, name: `${sp.name} book` }))];
    const h = setup({ builderData: SRD_BUILDER_DATA, character: caster('Wizard', 3, [...fill('Wizard', 3, 0), ...book]) });
    expect((await h.run('update_character', { spells_add: [{ name: 'Invisibility', level: 2, source: 'Wizard (copied)', prepared: false }] })).isError).toBeUndefined();
    const out = await h.run('level_up', { class_name: 'Wizard' });
    expect(out.content).toContain('Spell choices: Wizard 4 (spells of level 1–2): up to 1 cantrip (the sheet has 3 of 4), 2 spellbook spells (10 of at least 12) and 1 prepared spell (6 of 7).');
  });

  it("a copied spell the DM prepares under the class's name stays a copy, outside each level's two (srd:rule:wizard-spellcasting)", async () => {
    // "Copying a Spell into the Book … Afterward you can prepare the spell like the other spells in your spellbook": a
    // Wizard 5 at its table (4 cantrips, a 14-spell book, 9 prepared) prepares its copied Fly after a Long Rest, and the DM
    // gives the class's name as the source. Wizard 6 still adds two ("Whenever you gain a Wizard level after 1, add two
    // Wizard spells of your choice to your spellbook").
    const book = [...fill('Wizard', 9, 1), ...fill('Wizard', 5, 1, false).map((sp) => ({ ...sp, id: `${sp.id}-book`, name: `${sp.name} book` }))];
    const h = setup({ builderData: SRD_BUILDER_DATA, character: caster('Wizard', 5, [...fill('Wizard', 4, 0), ...book, held('Fly', 'Wizard (copied)', { prepared: false })]) });
    const rest = await h.run('take_rest', { kind: 'long' });
    // Copying prepares nothing ("Afterward you can prepare the spell like the other spells in your spellbook").
    expect(rest.content).toContain('re-add one by name with prepared true or false and no source, so it keeps its own; a spell newly copied into the book takes source "Wizard (copied)", prepared false unless the player prepares it)');
    const prepare = await h.run('update_character', {
      spells_add: [
        { name: 'Fly', level: 3, source: 'Wizard', prepared: true },
        { name: 'Wizard spell 1-0', level: 1, source: 'Wizard', prepared: false },
      ],
    });
    expect(prepare.isError).toBeUndefined();
    expect(h.sheet().spellcasting?.spells.find((sp) => sp.name === 'Fly')).toMatchObject({ source: 'Wizard (copied)', prepared: true });
    // The DM hears that the source it gave wasn't taken, and how to make the copy one of a level's two (not the player's log).
    const KEPT_FLY =
      'Fly keeps its source "Wizard (copied)": a spell copied into the spellbook, or added to it free, stays outside the two spells each Wizard level adds to it. If it is one of those two, spells_remove it and spells_add it again with source "Wizard" and prepared true.';
    expect(prepare.content).toContain(`\n${KEPT_FLY}\n`);
    expect(prepare.content).not.toContain('Wizard spell 1-0 keeps');
    expect(toolLog(h, 'update_character')?.detail ?? '').not.toContain('keeps its source');
    expect((await h.run('level_up', { class_name: 'Wizard' })).content).toContain('Spell choices: Wizard 6 (spells of level 1–3): up to 2 spellbook spells (14 of at least 16) and 1 prepared spell (9 of 10).');
    // Taken out and added again, it becomes one of a level's two: the DM's way to make it one.
    const moved = await h.run('update_character', { spells_remove: ['Fly'], spells_add: [{ name: 'Fly', level: 3, source: 'Wizard' }] });
    expect(h.sheet().spellcasting?.spells.find((sp) => sp.name === 'Fly')?.source).toBe('Wizard');
    expect(moved.content).not.toContain('keeps its source');
    // Prepared as one of a level's picks the same way: the level's book spells stay owed.
    const four = [...fill('Wizard', 7, 1), ...fill('Wizard', 5, 1, false).map((sp) => ({ ...sp, id: `${sp.id}-book`, name: `${sp.name} book` }))];
    const w = setup({ builderData: SRD_BUILDER_DATA, character: caster('Wizard', 4, [...fill('Wizard', 4, 0), ...four, held('Invisibility', 'Wizard (copied)', { prepared: false })]) });
    await w.run('level_up', { class_name: 'Wizard' });
    const picked = await w.run('update_character', { spells_add: [{ name: 'Invisibility', level: 2, source: 'Wizard', prepared: true }] });
    expect(picked.content).toContain('Spell choices still open: Wizard 5 (spells of level 1–3): up to 2 spellbook spells (12 of at least 14) and 1 prepared spell (8 of 9).');
    expect(picked.content).toContain('Invisibility keeps its source "Wizard (copied)"');
    // Several at once, one line for their source and prepared state (the re-add keeps it: spells_add prepares a new spell
    // unless told); a free spell (Evocation Savant) is apart from the copies.
    const both = setup({
      builderData: SRD_BUILDER_DATA,
      character: caster('Wizard', 5, [
        held('Fly', 'Wizard (copied)', { prepared: false }),
        held('Haste', 'wizard (copied)', { prepared: false }),
        held('Web', 'Wizard (Evocation Savant)', { prepared: false }),
        held('Slow', 'Wizard (copied)', { prepared: true }),
      ]),
    });
    const kept4 = await both.run('update_character', {
      spells_add: [
        { name: 'Fly', level: 3, source: 'Wizard' },
        { name: 'Web', level: 2, source: 'wizard' },
        { name: 'Haste', level: 3, source: 'Wizard' },
        { name: 'Slow', level: 3, source: 'Wizard' },
      ],
    });
    expect(kept4.content).toContain(
      '\nFly and Haste keep their source "Wizard (copied)": a spell copied into the spellbook, or added to it free, stays outside the two spells each Wizard level adds to it. If one of them is one of those two, spells_remove it and spells_add it again with source "Wizard" and prepared false.\n',
    );
    expect(kept4.content).toContain('\nSlow keeps its source "Wizard (copied)": a spell copied into the spellbook, or added to it free, stays outside the two spells each Wizard level adds to it. If it is one of those two, spells_remove it and spells_add it again with source "Wizard" and prepared true.\n');
    expect(kept4.content).toContain('\nWeb keeps its source "Wizard (Evocation Savant)": a spell copied into the spellbook, or added to it free, stays outside the two spells each Wizard level adds to it. If it is one of those two, spells_remove it and spells_add it again with source "Wizard" and prepared false.\n');
    // Followed as written, the copy becomes the class's own and stays as the player had it.
    await both.run('update_character', { spells_remove: ['Fly'], spells_add: [{ name: 'Fly', level: 3, source: 'Wizard', prepared: false }] });
    expect(both.sheet().spellcasting?.spells.find((sp) => sp.name === 'Fly')).toMatchObject({ source: 'Wizard', prepared: false });
    // Its own copied source restated, or another class's name, says nothing.
    const same = await both.run('update_character', { spells_add: [{ name: 'Haste', level: 3, source: 'Wizard (copied)' }, { name: 'Web', level: 2, source: 'Granted in play' }] });
    expect(same.content).not.toContain('keeps its source');
    // A spell named twice in one call: its last entry with a source is the one its final source answers, so nothing kept
    // is reported for a source the call itself gave (a Cleric keeps no spellbook at all).
    const twice = setup({ builderData: SRD_BUILDER_DATA, character: caster('Wizard', 5, [held('Slow', 'Wizard (copied)', { prepared: false })]) });
    const made = await twice.run('update_character', {
      spells_add: [
        { name: 'Fly', level: 3, source: 'Wizard', prepared: true },
        { name: 'Fly', level: 3, source: 'Wizard (copied)', prepared: false },
        { name: 'Slow', level: 3, source: 'Wizard' },
        { name: 'Slow', level: 3, prepared: true },
      ],
    });
    expect(twice.sheet().spellcasting?.spells.find((sp) => sp.name === 'Fly')?.source).toBe('Wizard (copied)');
    expect(made.content).not.toContain('Fly keeps');
    expect(made.content).toContain('\nSlow keeps its source "Wizard (copied)"');
    const cleric = setup({ builderData: SRD_BUILDER_DATA, character: caster('Cleric', 5, []) });
    const bless = await cleric.run('update_character', { spells_add: [{ name: 'Bless', level: 1, source: 'Cleric' }, { name: 'Bless', level: 1, source: 'Cleric (Life Domain)' }] });
    expect(bless.content).not.toContain('keeps its source');
    // Concentrating on it: removing it ends that, so the DM is told to set it again. Always prepared: no re-add, which
    // would lose that (spells_add can't restore it).
    const copies = caster('Wizard', 5, [held('Fly', 'Wizard (copied)', { prepared: true }), held('Chromatic Orb', 'Wizard (copied)', { prepared: true, alwaysPrepared: true })]);
    const busy = setup({ builderData: SRD_BUILDER_DATA, character: { ...copies, spellcasting: { ...copies.spellcasting!, concentratingOn: 'Fly' } } });
    const kept = await busy.run('update_character', { spells_add: [{ name: 'Fly', level: 3, source: 'Wizard' }, { name: 'Chromatic Orb', level: 1, source: 'Wizard' }] });
    expect(kept.content).toContain('spells_add it again with source "Wizard" and prepared true. Removing Fly ends Concentration on it: set concentration again in a later call.\n');
    expect(kept.content).toContain(
      '\nChromatic Orb keeps its source "Wizard (copied)": a spell copied into the spellbook, or added to it free, stays outside the two spells each Wizard level adds to it. Leave it so: removed and added again, a spell would lose its always-prepared mark.\n',
    );
    // Without the class data, whether "Wizard" keeps a spellbook isn't known: the source given stands.
    const blind = setup({ builderData: null, character: caster('Wizard', 5, [held('Fly', 'Wizard (copied)', { prepared: false })]) });
    const taken = await blind.run('update_character', { spells_add: [{ name: 'Fly', level: 3, source: 'Wizard', prepared: true }] });
    expect(blind.sheet().spellcasting?.spells.find((sp) => sp.name === 'Fly')?.source).toBe('Wizard');
    expect(taken.content).not.toContain('keeps its source');
  });

  it("names a spellbook place's limit when the places left share one below the class's spell level (srd:rule:wizard-spellcasting)", async () => {
    // "Each of these spells must be of a level for which you have spell slots": a Wizard 4 one spell short (a book of
    // eight level 1 and three level 2 spells) owes Wizard 4's place, of level 1–2, besides Wizard 5's two of level 1–3.
    const book = [...fill('Wizard', 7, 1), ...fill('Wizard', 1, 1, false).map((sp) => ({ ...sp, id: `${sp.id}-book`, name: `${sp.name} book` })), ...fill('Wizard', 3, 2, false)];
    const h = setup({ builderData: SRD_BUILDER_DATA, character: caster('Wizard', 4, [...fill('Wizard', 4, 0), ...book]) });
    expect((await h.run('level_up', { class_name: 'Wizard' })).content).toContain('3 spellbook spells (11 of at least 14: 2 up to level 3 and 1 up to level 2)');
    // The player names Fireball and Fly: the place left is Wizard 4's, and the line still says so.
    const out = await h.run('update_character', {
      spells_add: [
        { name: 'Fireball', level: 3, source: 'Wizard', prepared: false },
        { name: 'Fly', level: 3, source: 'Wizard', prepared: false },
      ],
    });
    expect(out.content).toContain('Spell choices still open: Wizard 5 (spells of level 1–3): up to 1 spellbook spell (13 of at least 14: 1 up to level 2) and 2 prepared spells (7 of 9).');
  });

  it('frees no place for a spell turned always prepared that was not prepared, and says so (srd:rule:gaining-spells)', async () => {
    // "A spell that you always have prepared doesn't count against the number of spells on that list": an unprepared spell
    // wasn't on it. Wizard 3 / Sorcerer 2 → Sorcerer 3, Draconic Sorcery, with Chromatic Orb unprepared in the Wizard's book.
    const wizard = [...fill('Wizard', 3, 0), held('Chromatic Orb', 'Wizard', { prepared: false }), ...fill('Wizard', 6, 1), ...fill('Wizard', 3, 1, false)].map((sp, i) =>
      i >= 10 ? { ...sp, id: `${sp.id}-book`, name: `${sp.name} book` } : sp,
    );
    const spells = [...wizard, ...fill('Sorcerer', 4, 0), ...fill('Sorcerer', 4, 1)];
    const h = setup({ builderData: SRD_BUILDER_DATA, rules: rulesWith('Alter Self', 'Command', "Dragon's Breath"), character: multiCaster([srdEntry('Wizard', 3), srdEntry('Sorcerer', 2)], spells) });
    const out = await h.run('level_up', { class_name: 'Sorcerer', subclass: 'Draconic Sorcery' });
    expect(out.content).toContain("Now always prepared (still in the Wizard's spellbook): Chromatic Orb.");
    expect(out.content).not.toContain('no longer counted');
    expect(out.content).not.toContain('Spell choices: Wizard');
    // A Cleric's unticked Shield of Faith, turned by Oath of Devotion, is named with the spells new to the sheet.
    const cleric = [...fill('Cleric', 4, 0), held('Shield of Faith', 'Cleric', { prepared: false }), ...fill('Cleric', 9, 1), held('Divine Smite', "Paladin's Smite", { alwaysPrepared: true }), ...fill('Paladin', 3, 1)];
    const p = setup({ builderData: SRD_BUILDER_DATA, rules: rulesWith('Protection from Evil and Good'), character: multiCaster([srdEntry('Cleric', 5), srdEntry('Paladin', 2)], cleric) });
    const turned = await p.run('level_up', { class_name: 'Paladin', subclass: 'Oath of Devotion' });
    expect(turned.content).toContain('Always prepared now: Protection from Evil and Good, Shield of Faith (Oath of Devotion).');
    expect(turned.content).not.toContain('no longer counted');
    expect(turned.content).not.toContain('Spell choices: Cleric');
  });

  it("a swap and a new spell the DM records settle the Sorcerer's level; part of the choices leaves the rest open (srd:rule:sorcerer-spellcasting)", async () => {
    // "Whenever you gain a Sorcerer level, you can replace one spell on your list": the level_up result tells the DM to
    // record a replacement with spells_remove and spells_add; once nothing is owed, the sheet's reminder clears.
    const spells = [...fill('Sorcerer', 5, 0), held('Burning Hands', 'Sorcerer'), ...fill('Sorcerer', 8, 1)];
    const h = setup({ builderData: SRD_BUILDER_DATA, character: caster('Sorcerer', 5, spells) });
    await h.run('level_up', { class_name: 'Sorcerer' });
    expect(h.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:sorcerer', replaceSpell: true, replaceCantrip: true }]);
    const out = await h.run('update_character', {
      spells_remove: ['Burning Hands'],
      spells_add: [
        { name: 'Haste', level: 3, source: 'Sorcerer' },
        { name: 'Lightning Bolt', level: 3, source: 'Sorcerer' },
      ],
    });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Spell choices for Sorcerer 6 recorded: nothing left to choose.');
    expect(h.sheet().spellcasting).not.toHaveProperty('spellPicks');
    // A Wizard's book recorded in part: still open, with what is left.
    const w = setup({ builderData: SRD_BUILDER_DATA });
    await w.run('level_up', { class_name: 'Wizard' });
    const part = await w.run('update_character', { spells_add: [{ name: 'Ray of Frost', level: 0, source: 'Wizard' }] });
    expect(part.content).toContain('Spell choices still open: Wizard 4 (spells of level 1–2): up to 6 spellbook spells (6 of at least 12: 2 up to level 2 and 4 of level 1) and 2 prepared spells (5 of 7).');
    expect(w.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:wizard' }]);
    // A spell of no class's leaves the choices as they are, and says nothing of them.
    const other = await w.run('update_character', { spells_add: [{ name: 'Fly', level: 3 }] });
    expect(other.content).not.toContain('Spell choices');
    expect(w.sheet().spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:wizard' }]);
  });
});

describe('take_rest long: the prepared spells a class may change now (srd:rule:gaining-spells, "Preparing Spells")', () => {
  const LINE =
    'The player may now change prepared spells on their sheet: Cleric (any), Paladin (one), Wizard (any from the spellbook; one cantrip). Record any they tell you with update_character spells_remove and spells_add, source the class\'s name (the Wizard\'s spellbook spells stay in the book: re-add one by name with prepared true or false and no source, so it keeps its own; a spell newly copied into the book takes source "Wizard (copied)", prepared false unless the player prepares it).';

  it("names each class whose own text allows a change after a Long Rest, and how to record what the player names", async () => {
    // "Preparing Spells": Cleric, Druid and Wizard change their list "Finish a Long Rest: Any", Paladin and Ranger "One";
    // the Wizard's come from its spellbook, and it may replace one cantrip (srd:rule:wizard-spellcasting).
    const start = caster('Cleric', 3, []);
    const classes = [srdEntry('Cleric', 3), srdEntry('Paladin', 2), srdEntry('Sorcerer', 1), srdEntry('Wizard', 1)];
    const h = setup({ builderData: SRD_BUILDER_DATA, character: { ...start, classes } });
    const out = await h.run('take_rest', { kind: 'long' });
    expect(out.isError).toBeUndefined();
    // A Sorcerer changes its spells on gaining a level, never after a rest: it isn't named.
    expect(out.content).toContain(`\n${LINE}\nStatus:`);
    // For the DM: the player's log keeps the rest itself.
    expect(toolLog(h, 'take_rest')?.detail).not.toContain('may now change');
  });

  it('says nothing for classes without such a change, without the builder data, or when the hero died in the rest', async () => {
    const sorcerer = setup({ builderData: SRD_BUILDER_DATA, character: caster('Sorcerer', 3, fill('Sorcerer', 6, 1)) });
    expect((await sorcerer.run('take_rest', { kind: 'long' })).content).not.toContain('may now change');
    const fighter = setup({ builderData: SRD_BUILDER_DATA, character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }) });
    expect((await fighter.run('take_rest', { kind: 'long' })).content).not.toContain('may now change');
    const noData = setup({ builderData: null, character: caster('Cleric', 3, []) });
    expect((await noData.run('take_rest', { kind: 'long' })).content).not.toContain('may now change');
    // Aid's 8 hours end before the rest finishes: a drained Cleric it kept alive dies (srd:spell:aid, srd:rule:long-rest).
    const dying = setup({ builderData: SRD_BUILDER_DATA, character: caster('Cleric', 4, []) });
    await dying.run('update_character', { hp_max: { name: 'Aid', change: 5, ends: 'long-rest' } });
    await dying.run('update_character', { hp: { amount: 33, kind: 'damage', damage_type: 'necrotic', drain: 'Life Drain' } });
    const rest = await dying.run('take_rest', { kind: 'long' });
    expect(rest.content).toContain('Long rest: the hero died');
    expect(rest.content).not.toContain('may now change');
  });
});

describe('update_character spells_add: a spell the sheet already holds', () => {
  const WIZARD = SRD_BUILDER_DATA.classes.find((c) => c.id === 'srd:class:wizard')!;

  it("keeps its source and prepared flag when the call leaves them out, so its class still counts it; a new spell keeps today's defaults", async () => {
    // The sample Wizard's Sleep is in its spellbook, unprepared (srd:rule:wizard-spellcasting: a spellbook spell is
    // prepared only when chosen). Re-added with notes it stays the Wizard's: "Granted in play" and prepared would take it
    // out of the Wizard's book and put it among its prepared spells (spellPicks.ts counts a class's spells by source).
    const h = setup({ builderData: SRD_BUILDER_DATA });
    const by = (name: string) => h.sheet().spellcasting?.spells.find((s) => s.name === name);
    const count = () => owedSpells(h.sheet(), h.sheet().classes[0], WIZARD);
    const before = count();
    const notes = 'Copied from the lighthouse keeper’s logbook.';
    expect((await h.run('update_character', { spells_add: [{ name: 'Sleep', level: 1, notes }, { name: 'Fireball', level: 3 }] })).isError).toBeUndefined();
    expect(by('Sleep')).toMatchObject({ id: 'srd:spell:sleep', source: 'Wizard', prepared: false, notes });
    expect(count()).toEqual(before);
    expect(by('Fireball')).toMatchObject({ id: 'srd:spell:fireball', source: 'Granted in play', prepared: true });
    // What the call gives, it changes: Sleep prepared (still the Wizard's), Shield moved to another source.
    await h.run('update_character', { spells_add: [{ name: 'Sleep', level: 1, prepared: true }, { name: 'Shield', level: 1, source: 'Ring of Spell Storing' }] });
    expect(by('Sleep')).toMatchObject({ source: 'Wizard', prepared: true, notes });
    expect(by('Shield')).toMatchObject({ source: 'Ring of Spell Storing', prepared: true });
    expect(count()?.prepared.held).toBe(before!.prepared.held);
    expect(count()?.spellbook?.held).toBe(before!.spellbook!.held - 1);
    // A spell the sheet holds with no source at all (an older save) stays without one.
    const older = sampleCharacter();
    const sourceless: Character = { ...older, spellcasting: { ...older.spellcasting!, spells: [{ id: 'old-light', name: 'Light', level: 0, prepared: true }] } };
    const old = setup({ character: sourceless });
    await old.run('update_character', { spells_add: [{ name: 'Light', level: 0, notes: 'The lantern trick.' }] });
    expect(old.sheet().spellcasting?.spells).toEqual([{ id: 'old-light', name: 'Light', level: 0, prepared: true, notes: 'The lantern trick.' }]);
  });
});

describe('update_character links names to the rules index and builder data', () => {
  it("features_add puts a feat beside a species trait of its name, and features_use spends the feat's uses", async () => {
    const trait = { id: 't-luck', name: 'Lantern Luck', source: 'species' as const, sourceName: 'Mothkin', description: 'Invented trait: reroll a 1.' };
    const h = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, { features: [trait] }) });
    const added = await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'Invented feat: 3 luck points.', source: 'feat', uses_max: 3, recharge: 'long' }] });
    expect(added.isError).toBeUndefined();
    expect(h.sheet().features.map((f) => [f.name, f.source, f.description])).toEqual([
      ['Lantern Luck', 'species', 'Invented trait: reroll a 1.'],
      ['Lantern Luck', 'feat', 'Invented feat: 3 luck points.'],
    ]);
    await h.run('update_character', { features_use: [{ name: 'Lantern Luck' }] });
    expect(h.sheet().features.map((f) => f.uses?.used)).toEqual([undefined, 1]);
  });

  it('features_use and features_restore reach either of two same-named features with uses: by the amount, or by the name the result gives', async () => {
    const trait = { id: 't-luck', name: 'Lantern Luck', source: 'species' as const, sourceName: 'Mothkin', description: 'Invented trait.', uses: { max: 1, used: 0, recharge: 'short' as const } };
    const h = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, { features: [trait] }) });
    const added = await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'Invented feat: 3 luck points.', source: 'feat', uses_max: 3, recharge: 'long' }] });
    expect(added.content).toContain('Gained feature: Lantern Luck (3 uses, recharges on a Long Rest), beside Lantern Luck (Mothkin)');
    const used = (await h.run('update_character', { features_use: [{ name: 'Lantern Luck' }] })).content;
    expect(used).toContain('Used Lantern Luck (Mothkin) (0/1 left; recharges on a Short or Long Rest). Another Lantern Luck is on the sheet: to use it, name it "Lantern Luck (Granted in play)".');
    await h.run('update_character', { features_use: [{ name: 'Lantern Luck', amount: 2 }, { name: 'Lantern Luck (Granted in play)' }] });
    expect(h.sheet().features.map((f) => f.uses?.used)).toEqual([1, 3]);
    await h.run('update_character', { features_restore: [{ name: 'Lantern Luck (feat)', amount: 2 }] });
    expect(h.sheet().features.map((f) => f.uses?.used)).toEqual([1, 1]);
    // The DM's ruling on the trait keeps where it came from: the names the results gave still find each one.
    expect((await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'DM ruling: the luck also works at dusk.', source: 'species' }] })).content).toContain('Updated feature: Lantern Luck (Mothkin)');
    expect(h.sheet().features.map((f) => f.sourceName)).toEqual(['Mothkin', 'Granted in play']);
    await h.run('update_character', { features_restore: [{ name: 'Lantern Luck (Mothkin)' }] });
    expect(h.sheet().features.map((f) => f.uses?.used)).toEqual([0, 1]);
    await h.run('update_character', { features_use: [{ name: 'Lantern Luck (Granted in play)' }] });
    expect(h.sheet().features.map((f) => f.uses?.used)).toEqual([0, 2]);
  });

  it('a rewrite that changes the source names the feature as the next use or restore takes it', async () => {
    // Two the DM added (both "Granted in play"), told apart by source; a homebrew ruling then rewrites the trait.
    const h = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }) });
    await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'Invented trait.', source: 'species', uses_max: 1, recharge: 'short' }] });
    await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'Invented feat.', source: 'feat', uses_max: 3 }] });
    await h.run('update_character', { features_use: [{ name: 'Lantern Luck (species)' }] });
    const ruled = await h.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'DM ruling: the trait works at dusk too.', source: 'homebrew' }] });
    expect(ruled.content).toContain('Updated feature: Lantern Luck (homebrew)');
    await h.run('update_character', { features_restore: [{ name: 'Lantern Luck (homebrew)' }] });
    expect(h.sheet().features.map((f) => [f.source, f.uses?.used])).toEqual([['homebrew', 0], ['feat', 0]]);
    // Alone on the sheet, the bare name.
    const lone = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }) });
    await lone.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'Invented trait.', source: 'species' }] });
    expect((await lone.run('update_character', { features_add: [{ name: 'Lantern Luck', description: 'Ruling.', source: 'homebrew' }] })).content).toContain('Updated feature: Lantern Luck\n');
  });

  it('links inventory_add items: a book’s magic armor by its numbers, an SRD item, and leaves others as given', async () => {
    const h = setup({ character: hero({ classId: FIGHTER.id, name: 'Fighter', level: 3, hitDie: 10 }) });
    await h.run('update_character', {
      inventory_add: [
        { name: "warden's mail", quantity: 1 },
        { name: 'Lantern of Hollow Light', quantity: 1, description: 'The DM describes how the lantern looks.' },
        { name: 'Rope', quantity: 1 },
        { name: 'Odd Rock', quantity: 1, category: 'treasure' },
      ],
    });
    const [mail, lantern, rope, rock] = h.sheet().inventory;
    expect(mail).toMatchObject({
      name: "Warden's Mail",
      category: 'armor',
      magic: true,
      requiresAttunement: false,
      bonuses: { ac: 1 },
      armor: { kind: 'armor', armorType: 'heavy', baseAc: 16, dexCap: 0 },
      compendiumId: gloamwoodEntryId("Warden's Mail"),
      ref: { kind: 'magic-item', textCopied: false },
    });
    expect(mail.description).not.toMatch(/old smoke/);
    // The DM's words about a book's item: kept on this device, marked copied for exports.
    expect(lantern).toMatchObject({ magic: true, requiresAttunement: true, description: 'The DM describes how the lantern looks.', ref: { textCopied: true } });
    expect(rope).toMatchObject({ name: 'Rope', compendiumId: 'srd:item:rope', category: 'gear' });
    expect(rope.ref).toBeUndefined();
    expect(rock).toMatchObject({ name: 'Odd Rock', category: 'treasure' });
    expect(rock.compendiumId).toBeUndefined();

    // Its stored numbers give the AC without any catalog lookup by name.
    const out = await h.run('update_character', { inventory_update: [{ name: "Warden's Mail", equipped: true }] });
    expect(h.sheet().armorClass).toBe(17);
    expect(out.content).toContain('AC 12 → 17');
  });

  it('links spells_add spells to their entries, with a ref for a book’s spell', async () => {
    const h = setup();
    await h.run('update_character', {
      spells_add: [
        { name: 'Ashen Choir', level: 2, source: 'Granted in play' },
        { name: 'Fireball', level: 3 },
        { name: 'Glimmer Song', level: 1, ritual: false },
      ],
    });
    const spells = h.sheet().spellcasting?.spells ?? [];
    const by = (name: string) => spells.find((s) => s.name === name);
    expect(by('Ashen Choir')).toMatchObject({ id: gloamwoodEntryId('Ashen Choir'), level: 2, ref: { kind: 'spell', textCopied: false } });
    expect(by('Fireball')).toMatchObject({ id: 'srd:spell:fireball' });
    expect(by('Fireball')?.ref).toBeUndefined();
    expect(by('Glimmer Song')).toMatchObject({ level: 1, ritual: false });
    expect(by('Glimmer Song')?.id).not.toMatch(/^(srd|lib):/);
  });

  /** A homebrew spell saved for a campaign (null: shared), as create_homebrew or the Library saves one. */
  const homebrewSpell = (id: string, name: string, campaignId: string | null): HomebrewEntry => ({
    ...entry(id, name, 'spell', { level: 1 }),
    sourceId: HOMEBREW_SOURCE_ID,
    sourceName: 'Homebrew',
    campaignId,
    origin: 'dm',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  });

  it("tags a spells_add spell homebrew when its name is this campaign's or shared homebrew, and links no other campaign's", async () => {
    const h = setup({
      rules: [...RULES, homebrewSpell('hb:cinder-veil', 'Cinder Veil', 'camp-1'), homebrewSpell('hb:lantern-ward', 'Lantern Ward', null), homebrewSpell('hb:ember-lance', 'Ember Lance', 'camp-2')],
    });
    await h.run('update_character', {
      spells_add: [
        { name: 'Cinder Veil', level: 1 },
        { name: 'Lantern Ward', level: 1 },
        { name: 'Ember Lance', level: 1 },
        { name: 'Ashen Choir', level: 2 },
        { name: 'Fireball', level: 3 },
      ],
    });
    const by = (name: string) => h.sheet().spellcasting?.spells.find((s) => s.name === name);
    expect(by('Cinder Veil')).toMatchObject({ id: 'hb:cinder-veil', homebrewId: 'hb:cinder-veil' });
    expect(by('Lantern Ward')).toMatchObject({ id: 'hb:lantern-ward', homebrewId: 'hb:lantern-ward' });
    // Another campaign's homebrew is no spell this DM may consult (its rules search hides it): added as given, as before.
    expect(by('Ember Lance')?.id).not.toMatch(/^hb:/);
    // Neither it, the book's spell nor the SRD's takes a homebrewId.
    for (const name of ['Ember Lance', 'Ashen Choir', 'Fireball']) expect(by(name)).not.toHaveProperty('homebrewId');

    const sheet = (await h.run('get_character_sheet', {})).content;
    expect(sheet).toContain('Cinder Veil (Granted in play, homebrew)');
    expect(sheet).toContain('Lantern Ward (Granted in play, homebrew)');
    expect(sheet).toMatch(/Ember Lance \(Granted in play\)[,\n]/);
    expect(sheet).toMatch(/Ashen Choir \(Granted in play\)[,\n]/);
    expect(sheet).toMatch(/Fireball \(Granted in play\)[,\n]/);
  });

  it('keeps a re-added spell the entry its id names: it takes the homebrewId of that homebrew only', async () => {
    const choirId = gloamwoodEntryId('Ashen Choir');
    const choirRef = { sourceId: 'gloam', sourceTitle: GLOAMWOOD_TITLE, entryId: choirId, kind: 'spell' as const, entryName: 'Ashen Choir', textHash: '', textCopied: false };
    const mira = sampleCharacter();
    const spells = [
      ...mira.spellcasting!.spells,
      // The book's spell, linked before the campaign had homebrew of its name.
      { id: choirId, name: 'Ashen Choir', level: 2, prepared: true, source: 'Granted in play', ref: choirRef },
      // A homebrew spell linked by an earlier version, which didn't record its homebrewId.
      { id: 'hb:cinder-veil', name: 'Cinder Veil', level: 1, prepared: true, source: 'Granted in play' },
    ];
    const h = setup({
      character: { ...mira, spellcasting: { ...mira.spellcasting!, spells } },
      rules: [...RULES, homebrewSpell('hb:ashen-choir', 'Ashen Choir', 'camp-1'), homebrewSpell('hb:cinder-veil', 'Cinder Veil', 'camp-1')],
    });
    // Both names now resolve to this campaign's homebrew, which outranks a book's spell of its name.
    await h.run('update_character', { spells_add: [{ name: 'Ashen Choir', level: 2, prepared: false }, { name: 'Cinder Veil', level: 1, prepared: false }] });
    const by = (name: string) => h.sheet().spellcasting?.spells.find((s) => s.name === name);
    // Still the book's spell (addSpell keeps its id and ref), so not homebrew.
    expect(by('Ashen Choir')).toMatchObject({ id: choirId, prepared: false, ref: choirRef });
    expect(by('Ashen Choir')).not.toHaveProperty('homebrewId');
    // Its id is that homebrew's: it takes the homebrewId it lacked.
    expect(by('Cinder Veil')).toMatchObject({ id: 'hb:cinder-veil', homebrewId: 'hb:cinder-veil', prepared: false });
  });

  it('gives features_add a ref when the name is one imported feat', async () => {
    const h = setup();
    await h.run('update_character', {
      features_add: [
        { name: 'Lantern Bearer', description: 'The DM sums up the feat.', source: 'feat' },
        { name: 'Alert', description: 'Initiative proficiency.', source: 'feat' },
      ],
    });
    const lantern = h.sheet().features.find((f) => f.name === 'Lantern Bearer');
    expect(lantern).toMatchObject({ description: 'The DM sums up the feat.', ref: { kind: 'feat', entryName: 'Lantern Bearer', textCopied: true } });
    expect(h.sheet().features.find((f) => f.name === 'Alert')?.ref).toBeUndefined();
  });
});

describe("a feat's numbers when the DM records it (features_add)", () => {
  const fighter4 = (extra: Partial<Character> = {}) => hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, extra);

  it("gives Alert its Initiative bonus and Tough its Hit Points, and says so (SRD 5.2.1 Alert; the engine's Tough rule)", async () => {
    const h = setup({ character: fighter4() });
    const out = await h.run('update_character', {
      features_add: [
        { name: 'Alert', description: 'Initiative proficiency.', source: 'feat' },
        { name: 'Tough', description: 'Hardier than most.', source: 'feat' },
      ],
    });
    // Fighter 4, DEX 14, HP 30 of 30.
    expect(h.sheet()).toMatchObject({ initiativeBonusExtra: 2, hp: { max: 38, current: 38 } });
    expect(out.content).toContain('Initiative +2 → +4 (Alert: Proficiency Bonus +2)');
    expect(out.content).toContain('HP maximum 30 → 38 (Tough: twice your level, 4)');
    expect(out.content).not.toContain('joined the sheet beside');
    // Beside a class feature of its name (not a transformation's power): no hint.
    const beside = setup({ character: fighter4({ features: [{ id: 'c', name: 'Tough', source: 'class', sourceName: 'Fighter 1', description: 'Invented.' }] }) });
    expect((await beside.run('update_character', { features_add: [{ name: 'Tough', description: 'The feat.', source: 'feat' }] })).content).not.toContain('joined the sheet beside');
    // The DM's words again: the same features, nothing more.
    await h.run('update_character', { features_add: [{ name: 'Tough', description: 'Hardier still.', source: 'feat' }, { name: 'Alert', description: 'Quick.', source: 'feat' }] });
    expect(h.sheet()).toMatchObject({ initiativeBonusExtra: 2, hp: { max: 38 } });
  });

  it("keeps a Tough the DM recorded as a background's feat when it records a species trait of the name, then the feat again: paid once", async () => {
    const h = setup({ character: fighter4() });
    const tough = (source: string, description: string) => ({ features_add: [{ name: 'Tough', description, source }] });
    await h.run('update_character', tough('background', 'The Soldier origin feat.'));
    expect(h.sheet().hp.max).toBe(38);
    const beside = await h.run('update_character', tough('species', 'Invented: a trait of the name.'));
    expect(beside.content).toContain('Gained feature: Tough, beside Tough');
    expect(beside.content).not.toContain('HP maximum');
    // The DM learns which entry stays the feat, and how to change it.
    expect(beside.content).toContain(
      'Tough joined the sheet beside Tough (background), which stays the Tough feat with its Hit Points: a species trait or class feature doesn\'t replace it. To change that entry, record it with source "feat".',
    );
    await h.run('update_character', tough('feat', 'The feat, recorded again.'));
    expect(h.sheet().hp.max).toBe(38);
    expect(h.sheet().features.filter((f) => f.name === 'Tough').map((f) => f.source)).toEqual(['feat', 'species']);
    // Recorded as a feat from the start, a trait of the name never replaced it: no line.
    const asFeat = setup({ character: fighter4() });
    await asFeat.run('update_character', { features_add: [{ name: 'Alert', description: 'The feat.', source: 'feat' }] });
    expect((await asFeat.run('update_character', { features_add: [{ name: 'Alert', description: 'Invented: a trait.', source: 'class' }] })).content).not.toContain('stays the Alert feat');
  });

  it("records the Alert feat beside a transformation's power of its name, so the feat outlives the transformation", async () => {
    const h = setup({ character: fighter4(), campaignSettings: { transformations: 'offered' } });
    const begin = {
      action: 'begin',
      name: 'Wolf Blood',
      reason: 'Invented: a bite under the full moon.',
      summary: 'Invented: the moon sharpens the senses and the temper.',
      origin: 'accepted',
      player_chose_it: true,
      stage: 'Cub',
      how_it_ends: 'Invented: a silver-bell cure.',
      features_add: [{ name: 'Alert', description: 'Invented: keen senses at night.' }],
    };
    expect((await h.run('transform_character', begin)).isError).toBeUndefined();
    const out = await h.run('update_character', { features_add: [{ name: 'Alert', description: 'Initiative proficiency.', source: 'feat' }] });
    expect(h.sheet().features.filter((f) => f.name.startsWith('Alert')).map((f) => f.source)).toEqual(['transformation', 'feat']);
    // The DM learns the power is unchanged and the new one outlasts the transformation; resent, it joins nothing.
    expect(out.content).toContain("Alert joined the sheet beside Wolf Blood's own Alert, and stays when Wolf Blood ends; to change Wolf Blood's, use transform_character advance.");
    const resent = await h.run('update_character', { features_add: [{ name: 'Alert', description: 'Initiative proficiency, amended.', source: 'feat' }] });
    expect(resent.content).not.toContain('joined the sheet beside');
    expect(h.sheet().features.filter((f) => f.name === 'Alert')).toHaveLength(2);
    expect(h.sheet().initiativeBonusExtra).toBe(2);
    expect((await h.run('transform_character', { action: 'end', name: 'Wolf Blood', reason: 'Cured' })).isError).toBeUndefined();
    expect(h.sheet().features.filter((f) => f.name === 'Alert').map((f) => f.source)).toEqual(['feat']);
    expect(h.sheet().initiativeBonusExtra).toBe(2);
  });

  it('keeps the AC in step with a Defense the DM records (SRD 5.2.1 Defense: +1 to Armor Class while wearing armor)', async () => {
    const mail = { id: 'cm', name: 'Chain Mail', quantity: 1, equipped: true, category: 'armor' as const, armor: { kind: 'armor' as const, armorType: 'heavy' as const, baseAc: 16, dexCap: 0 } };
    const h = setup({ character: fighter4({ inventory: [mail], armorClass: 16, acFormula: 'Chain Mail 16' }) });
    const out = await h.run('update_character', { features_add: [{ name: 'Defense', description: 'A Fighting Style feat.', source: 'feat' }] });
    expect(h.sheet().armorClass).toBe(17);
    expect(out.content).toContain('AC 16 → 17');
    // Set by hand to what Defense gives before the DM recorded it: the AC stays, and the DM is asked whether it counted more.
    const handSet = setup({ character: fighter4({ inventory: [mail], armorClass: 17, acFormula: 'set by the DM: Defense' }) });
    const matched = await handSet.run('update_character', { features_add: [{ name: 'Defense', description: 'A Fighting Style feat.', source: 'feat' }] });
    expect(handSet.sheet().armorClass).toBe(17);
    // H1/P1: the example of what a hand-set AC may still have counted is an effect the app doesn't count (Haste).
    expect(matched.content).toContain(
      'AC 17 stays as set by hand; armor and features now give 17 too (Chain Mail 16 + Defense 1). If the hand-set AC counted an effect that still applies (such as Haste), set armor_class to include it.',
    );
    expect(matched.content).not.toContain('a spell such as Shield of Faith');
  });

  it("tells the DM when new gear only matches a hand-set AC that counted a spell (SRD 5.2.1 Shield of Faith: +2 AC)", async () => {
    const mail = { id: 'cm', name: 'Chain Mail', quantity: 1, equipped: true, category: 'armor' as const, armor: { kind: 'armor' as const, armorType: 'heavy' as const, baseAc: 16, dexCap: 0 } };
    const shield = { id: 'sh', name: 'Shield', quantity: 1, equipped: false, category: 'shield' as const, armor: { kind: 'shield' as const, baseAc: 2, dexCap: 0 } };
    const h = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 18, acFormula: 'set by the DM: Shield of Faith' }) });
    const out = await h.run('update_character', { inventory_update: [{ name: 'Shield', equipped: true }] });
    expect(h.sheet().armorClass).toBe(18);
    // H1/P1: an older save's hand-set Shield of Faith with no record is recorded with ac_spells_add, never folded into
    // armor_class (the app then takes its +2 off when the spell ends).
    expect(out.content).toContain(
      'AC 18 stays as set by hand; armor and features now give 18 too (Chain Mail 16 + Shield 2). If it counted Shield of Faith, record it with ac_spells_add ["Shield of Faith"] (the app adds and ends it).',
    );
    expect(out.content).not.toContain('set armor_class to include it');
    // The DM's own armor_class in the same call is final, the same value restated too: nothing to ask.
    const restated = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 18, acFormula: 'set by the DM: Shield of Faith' }) });
    const final = await restated.run('update_character', { inventory_update: [{ name: 'Shield', equipped: true }], armor_class: 18, reason: 'Shield of Faith ends' });
    expect(final.content).not.toContain('stays as set by hand');
  });

  it("says when armor whose stats aren't known is donned over a hand-set AC, rather than that it gives the AC", async () => {
    // Mage Armor set by hand, then homebrew armor the app has no stats for.
    const h = setup({ character: fighter4({ armorClass: 15, acFormula: 'set by the DM: Mage Armor' }) });
    const out = await h.run('update_character', { inventory_add: [{ name: 'Dragonhide Coat', quantity: 1, category: 'armor' }] });
    expect(out.isError).toBeUndefined();
    const donned = await h.run('update_character', { inventory_update: [{ name: 'Dragonhide Coat', equipped: true }] });
    expect(h.sheet().armorClass).toBe(15);
    expect(donned.content).toContain("AC stays 15 (set by hand): Dragonhide Coat's armor stats are unknown, so set armor_class by hand.");
    expect(donned.content).not.toContain('now give 15 too');
  });
});

describe('SRD magic armor the DM adds counts as the armor it is made of (srd:rule:magic-item-categories-armor)', () => {
  // The two SRD entries beside the shared rules, with the compendium's data (neither requires attunement).
  const rules = [
    ...RULES,
    entry('srd:magic-item:elven-chain', 'Elven Chain', 'magic-item', { category: 'armor', rarity: 'rare', attunement: false, baseItem: 'Chain Mail or Chain Shirt' }),
    entry('srd:magic-item:mithral-armor', 'Mithral Armor', 'magic-item', { category: 'armor', rarity: 'uncommon', attunement: false, baseItem: 'Any Medium or Heavy, Except Hide Armor' }),
  ];
  const fighter4 = (extra: Partial<Character> = {}) => hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, extra);

  it('settles a bare Elven Chain in one call: removed, added with its armor in a note, and worn (srd:magic-item:elven-chain)', async () => {
    // Worn under its bare name, it is armor of unknown type, and the sheet keeps its AC.
    const bare = { id: 'ec', name: 'Elven Chain', quantity: 1, equipped: true, category: 'magic-item' as const, magic: true, requiresAttunement: false, compendiumId: 'srd:magic-item:elven-chain' };
    const h = setup({ rules, character: fighter4({ inventory: [bare], armorClass: 12, acFormula: 'Elven Chain (stats unknown — AC kept at 12)' }) });
    const out = await h.run('update_character', {
      inventory_remove: [{ name: 'Elven Chain' }],
      inventory_add: [{ name: 'Elven Chain (Chain Shirt)', quantity: 1 }],
      inventory_update: [{ name: 'Elven Chain (Chain Shirt)', equipped: true }],
    });
    expect(out.isError).toBeUndefined();
    // "You gain a +1 bonus to Armor Class while you wear this armor": a Chain Shirt's 13 + DEX 2, and the +1.
    expect(out.content).toContain('AC 12 → 16 (Elven Chain (Chain Shirt) 13 + DEX 2 + 1 (magic))');
    expect(h.sheet().armorClass).toBe(16);
    expect(h.sheet().inventory).toEqual([expect.objectContaining({ name: 'Elven Chain (Chain Shirt)', compendiumId: 'srd:magic-item:elven-chain', equipped: true })]);
  });

  it("gives the engine's words when the DM dons a bare Elven Chain over an AC the app worked out (srd:magic-item:elven-chain)", async () => {
    const h = setup({ rules, character: fighter4() });
    const out = await h.run('update_character', {
      inventory_add: [{ name: 'Elven Chain', quantity: 1 }],
      inventory_update: [{ name: 'Elven Chain', equipped: true }],
    });
    expect(out.isError).toBeUndefined();
    expect(h.sheet().armorClass).toBe(12);
    // The player's equip notice gets these words too; "set armor_class by hand." is for an AC set by hand (below).
    expect(out.content).toContain(
      'AC kept at 12: Elven Chain can be Chain Mail or Chain Shirt, and its name doesn\'t say which: replace it with one that does, as "Elven Chain (Chain Mail)" or "Elven Chain (Chain Shirt)", or set the AC by hand.',
    );
    expect(out.content).not.toContain('armor_class');
  });

  it('says how to settle a bare Mithral Armor donned over a hand-set AC (srd:magic-item:mithral-armor)', async () => {
    const h = setup({ rules, character: fighter4({ armorClass: 15, acFormula: 'set by the DM: Mage Armor' }) });
    const added = await h.run('update_character', { inventory_add: [{ name: 'Mithral Armor', quantity: 1 }] });
    expect(added.isError).toBeUndefined();
    expect(h.sheet().inventory).toEqual([expect.objectContaining({ name: 'Mithral Armor', compendiumId: 'srd:magic-item:mithral-armor' })]);
    const donned = await h.run('update_character', { inventory_update: [{ name: 'Mithral Armor', equipped: true }] });
    expect(h.sheet().armorClass).toBe(15);
    expect(donned.content).toContain(
      'AC stays 15 (set by hand): Mithral Armor can be any Medium or Heavy armor but Hide Armor, and its name doesn\'t say which: replace it with one that does, as "Mithral Armor (Plate Armor)", or set armor_class by hand.',
    );
  });

  it("a book's Elven Chain takes the bare name, and the name with its armor in a note still links to the SRD's", async () => {
    const h = setup({ rules: [...rules, entry('lib:gloam:910', 'Elven Chain', 'magic-item', { rarity: 'rare', attunement: false })] });
    const out = await h.run('update_character', {
      inventory_add: [
        { name: 'Elven Chain', quantity: 1 },
        { name: 'Elven Chain (Chain Mail)', quantity: 1 },
      ],
    });
    expect(out.isError).toBeUndefined();
    const itemOf = (name: string) => h.sheet().inventory.find((i) => i.name === name);
    expect(itemOf('Elven Chain')).toMatchObject({ compendiumId: 'lib:gloam:910', ref: { entryId: 'lib:gloam:910' } });
    expect(itemOf('Elven Chain (Chain Mail)')).toMatchObject({ compendiumId: 'srd:magic-item:elven-chain', magic: true, requiresAttunement: false });
    expect(itemOf('Elven Chain (Chain Mail)')?.ref).toBeUndefined();
  });

  it('never calls the AC of a hero saved before the app counted SRD magic armor hand-set (srd:magic-item:dragon-scale-mail)', async () => {
    // An attuned Dragon Scale Mail linked by id, worn, and the AC worked out without it.
    const scale = { id: 'dsm', name: 'Dragon Scale Mail', quantity: 1, equipped: true, attuned: true, category: 'magic-item' as const, magic: true, requiresAttunement: true, compendiumId: 'srd:magic-item:dragon-scale-mail' };
    const stale = { inventory: [scale], armorClass: 12, acFormula: '10 + DEX 2' };
    const h = setup({ rules, character: fighter4(stale) });
    // Taken off, it lands on the stored AC with nothing said, as on the sheet.
    const off = await h.run('update_character', { inventory_update: [{ name: 'Dragon Scale Mail', equipped: false }] });
    expect(off.isError).toBeUndefined();
    expect(off.content).not.toContain('Warning');
    expect(h.sheet()).toMatchObject({ armorClass: 12, acFormula: '10 + DEX 2' });
    // Put back on: Scale Mail's 14 + DEX 2, and the +1 once attuned.
    const on = await h.run('update_character', { inventory_update: [{ name: 'Dragon Scale Mail', equipped: true }] });
    expect(on.content).toContain('AC 12 → 17 (Dragon Scale Mail 14 + DEX 2 + 1 (magic))');
    // Tagged armor before, it was armor the app couldn't identify: taken off, its words go with it.
    const tagged = setup({ rules, character: fighter4({ inventory: [{ ...scale, category: 'armor' as const }], armorClass: 12, acFormula: 'Dragon Scale Mail (stats unknown — AC kept at 12)' }) });
    const taggedOff = await tagged.run('update_character', { inventory_update: [{ name: 'Dragon Scale Mail', equipped: false }] });
    expect(taggedOff.content).not.toContain('Warning');
    expect(tagged.sheet()).toMatchObject({ armorClass: 12, acFormula: '10 + DEX 2' });
    // A change the stored AC doesn't follow: the DM is told what it differs from (SRD 5.2.1 Defense: +1 while
    // wearing armor).
    const defense = { features_add: [{ name: 'Defense', description: 'A Fighting Style feat.', source: 'feat' as const }] };
    const styled = setup({ rules, character: fighter4(stale) });
    const styledOut = await styled.run('update_character', defense);
    expect(styledOut.content).toContain(
      'AC stays 12 (not the 17 gear and features gave before this change); by armor and ability scores it would now be 18 (Dragon Scale Mail 14 + DEX 2 + 1 (magic) + Defense 1). Set armor_class if that is right.',
    );
    expect(styledOut.content).not.toContain('set by hand');
    expect(styled.sheet().armorClass).toBe(12);
    // An AC the DM set is still called so.
    const ruled = setup({ rules, character: fighter4({ ...stale, acFormula: 'set by the DM: Haste' }) });
    expect((await ruled.run('update_character', defense)).content).toContain('AC stays 12 (set by hand); by armor and ability scores it would now be 18');
  });
});

// srd:rule:armor-one-at-a-time: "A creature can wear only one suit of armor at a time and wield only one Shield at a
// time." inventory_update's equip puts away the other suit or Shield, as the sheet's Equip does.
describe('the DM equips a second suit of armor or Shield: the first is put away (srd:rule:armor-one-at-a-time)', () => {
  const fighter4 = (extra: Partial<Character> = {}) => hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, extra);
  const mail = { id: 'cm', name: 'Chain Mail', quantity: 1, equipped: true, category: 'armor' as const };
  const plate = { id: 'pa', name: 'Plate Armor', quantity: 1, equipped: false, category: 'armor' as const };
  const shield = { id: 'sh', name: 'Shield', quantity: 1, equipped: true, category: 'shield' as const };
  const spiked = { id: 'ss', name: 'Spiked Shield', quantity: 1, equipped: false, category: 'shield' as const };
  const worn = (c: Character) => c.inventory.filter((i) => i.equipped).map((i) => i.name);

  it('reports the suit put away and the AC change, and the sheet wears one suit', async () => {
    const h = setup({ character: fighter4({ inventory: [mail, plate], armorClass: 16, acFormula: 'Chain Mail 16' }) });
    const out = await h.run('update_character', { inventory_update: [{ name: 'Plate Armor', equipped: true }] });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain(
      'Updated Plate Armor: equipped\nUnequipped Chain Mail: only one suit of armor can be worn at a time.\nAC 16 → 18 (Plate Armor 18)',
    );
    expect(out.content).not.toContain('Warning');
    expect(worn(h.sheet())).toEqual(['Plate Armor']);
    expect(h.sheet()).toMatchObject({ armorClass: 18, acFormula: 'Plate Armor 18' });
  });

  it('puts away the Shield for another, and leaves the suit worn', async () => {
    const h = setup({ character: fighter4({ inventory: [mail, shield, spiked], armorClass: 18, acFormula: 'Chain Mail 16 + Shield 2' }) });
    const out = await h.run('update_character', { inventory_update: [{ name: 'Spiked Shield', equipped: true }] });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Updated Spiked Shield: equipped\nUnequipped Shield: only one Shield can be wielded at a time.');
    // One Shield's +2 for another's: the AC doesn't move, so nothing more is said.
    expect(out.content).not.toMatch(/AC 18 →|Warning/);
    expect(worn(h.sheet())).toEqual(['Chain Mail', 'Spiked Shield']);
    expect(h.sheet()).toMatchObject({ armorClass: 18, acFormula: 'Chain Mail 16 + Shield 2' });
  });
});

describe('a hand-set AC the new gear only matches: what it may have counted (H1/P1)', () => {
  const mail = { id: 'cm', name: 'Chain Mail', quantity: 1, equipped: true, category: 'armor' as const, armor: { kind: 'armor' as const, armorType: 'heavy' as const, baseAc: 16, dexCap: 0 } };
  const shield = { id: 'sh', name: 'Shield', quantity: 1, equipped: false, category: 'shield' as const, armor: { kind: 'shield' as const, baseAc: 2, dexCap: 0 } };
  const fighter4 = (extra: Partial<Character> = {}) => hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, extra);
  const concentratingOn = (spell: string) => ({ spellcasting: { ...sampleCharacter().spellcasting!, concentratingOn: spell } });
  const dragonBlooded = { name: 'Draconic Resilience', description: 'Invented: scales on the skin.', source: 'class' };

  it('an older save\'s Shield of Faith is recorded with ac_spells_add, and its +2 then ends with the Concentration (SRD 5.2.1 Shield of Faith: "+2 bonus to AC")', async () => {
    const h = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 18, acFormula: 'set by the DM: Shield of Faith', ...concentratingOn('Shield of Faith') }) });
    const donned = await h.run('update_character', { inventory_update: [{ name: 'Shield', equipped: true }] });
    expect(donned.content).toContain('If it counted Shield of Faith, record it with ac_spells_add ["Shield of Faith"] (the app adds and ends it).');
    // Following it takes one call (D4): the hand-set 18 is what the gear alone gives now, so it is taken not to hold the
    // +2 (E2), and the app adds it; its words name the spell, so the DM is told how to put 18 back should it have
    // counted the spell beside a penalty the app doesn't count (F3; srd:spell:slow: "it takes a -2 penalty to AC").
    const recorded = await h.run('update_character', { ac_spells_add: ['Shield of Faith'] });
    expect(recorded.content).toContain(
      "Shield of Faith: AC 18 → 20\nWarning: AC 18, set by hand, names Shield of Faith, but gear and features alone give 18, so the app now counts Shield of Faith as well (AC 20): if 18 already counted it beside a penalty the app doesn't count (such as Slow), set the AC to 18.",
    );
    expect(recorded.content).not.toContain('was set by hand naming');
    expect(h.sheet()).toMatchObject({ armorClass: 20, acFormula: 'Chain Mail 16 + Shield 2 + Shield of Faith 2', acSpells: ['Shield of Faith'] });
    const ended = await h.run('update_character', { concentration: null });
    expect(ended.content).toContain('No longer concentrating on Shield of Faith.\nShield of Faith ends: AC 20 → 18');
    expect(h.sheet()).toMatchObject({ armorClass: 18, acFormula: 'Chain Mail 16 + Shield 2' });
  });

  it('never asks for an ac_spells_add the same call makes: the Shield donned and the spell recorded at once (RD2; srd:spell:shield-of-faith "a +2 bonus to AC")', async () => {
    const h = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 18, acFormula: 'set by the DM: Shield of Faith', ...concentratingOn('Shield of Faith') }) });
    const out = await h.run('update_character', { inventory_update: [{ name: 'Shield', equipped: true }], ac_spells_add: ['Shield of Faith'] });
    expect(out.content).not.toContain('record it with ac_spells_add');
    // Nothing else is left to name (the Haste example), and the record the call makes moves the AC next.
    expect(out.content).toContain(
      'Warning: AC 18 stays as set by hand; armor and features now give 18 too (Chain Mail 16 + Shield 2). If the hand-set AC counted an effect that still applies (such as Haste), set armor_class to include it.\nShield of Faith: AC 18 → 20',
    );
    // The hand-set 18 is what the gear alone gives now, so it is taken to hold no +2 (E2): the app adds it and ends it.
    expect(h.sheet()).toMatchObject({ armorClass: 20, acFormula: 'Chain Mail 16 + Shield 2 + Shield of Faith 2', acSpells: ['Shield of Faith'] });
    expect((await h.run('update_character', { concentration: null })).content).toContain('Shield of Faith ends: AC 20 → 18');
    expect(h.sheet()).toMatchObject({ armorClass: 18, acFormula: 'Chain Mail 16 + Shield 2' });
    // Only what the call records is left out (its names read as the AC spells they name): Mage Armor is still asked for.
    const both = setup({ character: sampleCharacter({ abilityScores: { ...sampleCharacter().abilityScores, cha: 20 }, armorClass: 17, acFormula: 'set by the DM: Mage Armor and Shield of Faith' }) });
    const one = await both.run('update_character', { features_add: [dragonBlooded], ac_spells_add: ['shield of faith'] });
    expect(one.content).toContain('If it counted Mage Armor, record it with ac_spells_add ["Mage Armor"] (the app adds and ends it).');
    expect(one.content).not.toContain('"Mage Armor", "Shield of Faith"');
  });

  it('never takes the app\'s own "Shield of Faith 2" part for the DM naming it: a recorded spell gets the Haste example', async () => {
    // srd:spell:haste: "a +2 bonus to Armor Class", set by hand while Shield of Faith was recorded and counted.
    const h = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 20, acFormula: 'set by the DM: Haste + Shield of Faith 2', acSpells: ['Shield of Faith'] }) });
    const out = await h.run('update_character', { inventory_update: [{ name: 'Shield', equipped: true }] });
    expect(out.content).toContain(
      'AC 20 stays as set by hand; armor and features now give 20 too (Chain Mail 16 + Shield 2 + Shield of Faith 2). If the hand-set AC counted an effect that still applies (such as Haste), set armor_class to include it.',
    );
    expect(out.content).not.toContain('ac_spells_add ["Shield of Faith"]');
    // An older save's words naming Shield of Faith, once the spell is recorded (its part kept beside them): nothing to record.
    const kept = setup({
      character: fighter4({ inventory: [mail, shield], armorClass: 20, acFormula: 'set by the DM: Shield of Faith + Shield of Faith 2', acSpells: ['Shield of Faith'] }),
    });
    const donned = await kept.run('update_character', { inventory_update: [{ name: 'Shield', equipped: true }] });
    expect(donned.content).toContain('If the hand-set AC counted an effect that still applies (such as Haste), set armor_class to include it.');
    expect(donned.content).not.toContain('ac_spells_add');
  });

  it('names Mage Armor only while no armor is worn (srd:spell:mage-armor: "The spell ends early if the target dons armor")', async () => {
    // An older save's Mage Armor set by hand (13 + DEX 2), then Draconic Resilience recorded: 10 + DEX 2 + CHA 3 is 15 too.
    const scaled = setup({ character: sampleCharacter({ abilityScores: { ...sampleCharacter().abilityScores, cha: 16 }, armorClass: 15, acFormula: 'set by the DM: Mage Armor' }) });
    const out = await scaled.run('update_character', { features_add: [dragonBlooded] });
    expect(out.content).toContain(
      'AC 15 stays as set by hand; armor and features now give 15 too (Draconic Resilience: 10 + DEX 2 + CHA 3). If it counted Mage Armor, record it with ac_spells_add ["Mage Armor"] (the app adds and ends it).',
    );
    // Armor donned instead (a Chain Shirt: 13 + DEX 2): Mage Armor is over, so nothing to record.
    const shirt = { id: 'cs', name: 'Chain Shirt', quantity: 1, equipped: false, category: 'armor' as const, armor: { kind: 'armor' as const, armorType: 'medium' as const, baseAc: 13, dexCap: 2 } };
    const armored = setup({ character: sampleCharacter({ inventory: [shirt], armorClass: 15, acFormula: 'set by the DM: Mage Armor' }) });
    const donned = await armored.run('update_character', { inventory_update: [{ name: 'Chain Shirt', equipped: true }] });
    expect(donned.content).toContain('If the hand-set AC counted an effect that still applies (such as Haste), set armor_class to include it.');
    expect(donned.content).not.toContain('ac_spells_add');
  });

  it('names both spells when the hand-set AC names both, in one call', async () => {
    // 13 + DEX 2 + Shield of Faith 2 set by hand; Draconic Resilience with CHA 20 gives 10 + DEX 2 + CHA 5, the same 17.
    const h = setup({ character: sampleCharacter({ abilityScores: { ...sampleCharacter().abilityScores, cha: 20 }, armorClass: 17, acFormula: 'set by the DM: Mage Armor and Shield of Faith' }) });
    const out = await h.run('update_character', { features_add: [dragonBlooded] });
    expect(out.content).toContain('If it counted Mage Armor and Shield of Faith, record them with ac_spells_add ["Mage Armor", "Shield of Faith"] (the app adds and ends them).');
  });
});

describe('one word on the AC per call: the AC check speaks for the gear steps before it (srd:rule:armor-class; srd:item:shield)', () => {
  const mail = { id: 'cm', name: 'Chain Mail', quantity: 1, equipped: true, category: 'armor' as const, armor: { kind: 'armor' as const, armorType: 'heavy' as const, baseAc: 16, dexCap: 0 } };
  const shield = { id: 'sh', name: 'Shield', quantity: 1, equipped: false, category: 'shield' as const, armor: { kind: 'shield' as const, baseAc: 2, dexCap: 0 } };
  const ring = { id: 'rp', name: 'Ring of Protection', quantity: 1, equipped: true, attuned: false, category: 'magic-item' as const, magic: true, requiresAttunement: true };
  const fighter4 = (extra: Partial<Character> = {}) => hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, extra);
  const warnings = (text: string) => text.split('\n').filter((l) => l.startsWith('Warning: '));

  it("a Shield donned over a hand-set 17: the check's one warning, whatever the DM's words; the play log keeps the step's", async () => {
    for (const acFormula of ['set by the DM', 'set by the DM: Shield of Faith']) {
      const h = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 17, acFormula }) });
      const out = await h.run('update_character', { inventory_update: [{ name: 'Shield', equipped: true }] });
      expect(warnings(out.content), acFormula).toEqual([
        'Warning: AC stays 17 (set by hand); by armor and ability scores it would now be 18 (Chain Mail 16 + Shield 2). Set armor_class if that is right.',
      ]);
      expect(out.content).toContain('Updated Shield: equipped\nWarning: AC stays 17');
      expect(h.sheet().armorClass).toBe(17);
      const logged = (h.s().log as { kind: string; icon?: string; summary?: string; detail?: string }[]).filter((e) => e.kind === 'tool' && e.icon === 'item').at(-1);
      expect(logged, acFormula).toMatchObject({
        summary: 'Updated Shield: equipped',
        detail: expect.stringMatching(/^Warnings: AC kept at 17: it differs from the 16 that gear and features gave/),
      });
    }
  });

  it("an AC the gear no longer gives, not set by hand: the check's words (srd:feat:defense)", async () => {
    // "Defense 1" in the formula, but no Defense feature on the sheet: gear and features gave 16 before the Shield.
    const h = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 17, acFormula: 'Chain Mail 16 + Defense 1' }) });
    const out = await h.run('update_character', { inventory_update: [{ name: 'Shield', equipped: true }] });
    expect(warnings(out.content)).toEqual([
      'Warning: AC stays 17 (not the 16 gear and features gave before this change); by armor and ability scores it would now be 18 (Chain Mail 16 + Shield 2). Set armor_class if that is right.',
    ]);
  });

  it('two gear steps in one call: one warning, with the AC the whole call leaves (srd:magic-item:ring-of-protection)', async () => {
    const h = setup({ character: fighter4({ inventory: [mail, shield, ring], armorClass: 17, acFormula: 'set by the DM' }) });
    const out = await h.run('update_character', {
      inventory_update: [
        { name: 'Shield', equipped: true },
        { name: 'Ring of Protection', attuned: true },
      ],
    });
    expect(out.content).toContain(
      'Updated Shield: equipped\nUpdated Ring of Protection: attuned\nWarning: AC stays 17 (set by hand); by armor and ability scores it would now be 19 (Chain Mail 16 + Shield 2 + Ring of Protection 1). Set armor_class if that is right.',
    );
    expect(warnings(out.content)).toHaveLength(1);
  });

  it('a Shield taken off under a hand-set 20: the same one warning', async () => {
    const h = setup({ character: fighter4({ inventory: [mail, { ...shield, equipped: true }], armorClass: 20, acFormula: 'set by the DM' }) });
    const out = await h.run('update_character', { inventory_update: [{ name: 'Shield', equipped: false }] });
    expect(warnings(out.content)).toEqual([
      'Warning: AC stays 20 (set by hand); by armor and ability scores it would now be 16 (Chain Mail 16). Set armor_class if that is right.',
    ]);
  });

  it('an AC the check moves: the move alone, no kept-AC warning beside it (srd:feat:defense)', async () => {
    // Defense: "While you're wearing Light, Medium, or Heavy armor, you gain a +1 bonus to Armor Class."
    const h = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 16, acFormula: 'Chain Mail 16' }) });
    const out = await h.run('update_character', {
      features_add: [{ name: 'Defense', description: 'A Fighting Style feat.', source: 'feat' }],
      inventory_update: [{ name: 'Shield', equipped: true }],
    });
    expect(out.content).toContain('Updated Shield: equipped\nAC 16 → 19 (Chain Mail 16 + Shield 2 + Defense 1)');
    expect(out.content).not.toContain('AC kept at');
    expect(h.sheet()).toMatchObject({ armorClass: 19, acFormula: 'Chain Mail 16 + Shield 2 + Defense 1' });
  });

  it("what the check doesn't speak for keeps its kept-AC warning: a Shield removed, donned and doffed, or beside armor_class", async () => {
    // inventory_remove: no AC check in the call, so the step's own warning is the only word on the AC.
    const worn = setup({ character: fighter4({ inventory: [mail, { ...shield, equipped: true }], armorClass: 20, acFormula: 'set by the DM' }) });
    const removed = await worn.run('update_character', { inventory_remove: [{ name: 'Shield' }] });
    expect(removed.content).toContain(
      "Removed 1 × Shield\nWarning: AC kept at 20: it differs from the 18 that gear and features gave, so it may include an effect the app doesn't count or a manual change. Gear and features now give AC 16 (Chain Mail 16); update the AC if that is right.",
    );
    // Donned and doffed in one call: the AC the call leaves is the one it found, so the check is silent.
    const twice = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 17, acFormula: 'set by the DM' }) });
    const both = await twice.run('update_character', {
      inventory_update: [
        { name: 'Shield', equipped: true },
        { name: 'Shield', equipped: false },
      ],
    });
    expect(warnings(both.content).filter((l) => l.startsWith('Warning: AC kept at'))).toHaveLength(2);
    // An armor_class in the same call is final: the check stands aside.
    const hasted = setup({ character: fighter4({ inventory: [mail, shield], armorClass: 17, acFormula: 'set by the DM' }) });
    const set = await hasted.run('update_character', { inventory_update: [{ name: 'Shield', equipped: true }], armor_class: 19, reason: 'Haste' });
    expect(set.content).toContain('Warning: AC kept at 17: it differs from the 16 that gear and features gave');
    expect(set.content).toContain('AC 17 → 19');
  });
});

describe("a hand-set AC naming a spell the app now counts, and an older save's Concentration on Mage Armor (spell effects round 3)", () => {
  const mail = { id: 'cm', name: 'Chain Mail', quantity: 1, equipped: true, category: 'armor' as const, armor: { kind: 'armor' as const, armorType: 'heavy' as const, baseAc: 16, dexCap: 0 } };
  const fighter4 = (extra: Partial<Character> = {}) => hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, extra);
  const concentratingOn = (spell: string) => ({ spellcasting: { ...sampleCharacter().spellcasting!, concentratingOn: spell } });

  it('says how to put back an AC whose words named the spell it now counts, and following that keeps the spell counted (F3/TE1/TX1; srd:spell:slow: "it takes a -2 penalty to AC"; srd:spell:shield-of-faith: "a +2 bonus to AC for the duration")', async () => {
    // An older save in Chain Mail (16): AC 16 "set by the DM: Slow (-2) and Shield of Faith" (16 − 2 + 2), concentrating
    // on Shield of Faith. Recording it gives 18 (no higher than the gear, the AC is taken not to hold it), with the warning.
    const h = setup({ character: fighter4({ inventory: [mail], armorClass: 16, acFormula: 'set by the DM: Slow (-2) and Shield of Faith', ...concentratingOn('Shield of Faith') }) });
    const recorded = await h.run('update_character', { ac_spells_add: ['Shield of Faith'] });
    expect(recorded.content).toContain(
      "Shield of Faith: AC 16 → 18\nWarning: AC 16, set by hand, names Shield of Faith, but gear and features alone give 16, so the app now counts Shield of Faith as well (AC 18): if 16 already counted it beside a penalty the app doesn't count (such as Slow), set the AC to 16.",
    );
    expect(h.sheet()).toMatchObject({ armorClass: 18, acFormula: 'Chain Mail 16 + Shield of Faith 2', acSpells: ['Shield of Faith'] });
    // Following it: armor_class 16, and Shield of Faith stays counted in the DM's AC (its part kept).
    const set = await h.run('update_character', { armor_class: 16, reason: 'Slow from the Stone Golem (-2)' });
    expect(set.content).toContain('AC 18 → 16\nShield of Faith stays recorded, and this AC is taken to include it (ending it takes 2 off).');
    expect(h.sheet()).toMatchObject({ armorClass: 16, acFormula: 'set by the DM: Slow from the Stone Golem (-2) + Shield of Faith 2', acSpells: ['Shield of Faith'] });
    // Its end takes the 2 off once: 14, the hero still slowed, and nothing to warn of (H3 is for a base, not a bonus).
    const ended = await h.run('update_character', { concentration: null });
    expect(ended.content).toContain('No longer concentrating on Shield of Faith.\nShield of Faith ends: AC 16 → 14');
    expect(ended.content).not.toContain('Warning');
    expect(h.sheet()).toMatchObject({ armorClass: 14, acFormula: 'set by the DM: Slow from the Stone Golem (-2)' });
    expect(h.sheet()).not.toHaveProperty('acSpells');
  });

  it("an older save's Concentration on Mage Armor ended in the call that records it: no line asks for the AC back (F1/TE2; srd:spell:mage-armor, Duration \"8 hours\"; srd:rule:concentration: \"Some spells and other effects require Concentration\")", async () => {
    const wizard = () => sampleCharacter({ armorClass: 15, acFormula: 'set by the DM: Mage Armor', ...concentratingOn('Mage Armor') });
    // One call, as start_combat's note for this save suggests (its concentration step runs before ac_spells_add, the
    // call's last step).
    const h = setup({ character: wizard() });
    const out = await h.run('update_character', { ac_spells_add: ['Mage Armor'], concentration: null });
    expect(out.content).toContain('No longer concentrating on Mage Armor.\nMage Armor: AC stays 15\n');
    expect(out.content).not.toContain('set by hand');
    expect(out.content).not.toContain('set the AC back');
    expect(h.sheet()).toMatchObject({ armorClass: 15, acFormula: 'Mage Armor: 13 + DEX 2', acSpells: ['Mage Armor'], spellcasting: { concentratingOn: null } });
    // The end alone: nothing about the AC, which stays as set by hand.
    const alone = setup({ character: wizard() });
    const ended = await alone.run('update_character', { concentration: null });
    expect(ended.content).not.toContain('set by hand');
    expect(alone.sheet()).toMatchObject({ armorClass: 15, acFormula: 'set by the DM: Mage Armor', spellcasting: { concentratingOn: null } });
  });
});

describe("F3's baseline in its own words, and Mage Armor's end on an AC set by hand that counted it (spell effects round 4)", () => {
  const keptOnBase = 'Warning: AC 12, set by hand, counted Mage Armor, which has ended: if 12 still includes it, set the AC again (armor and abilities give 12).';

  it('one ac_spells_add call recording both spells: the second warning names the Mage Armor its baseline counts, as the first line does (H2/HA1; srd:spell:mage-armor: "base AC becomes 13 plus its Dexterity modifier"; srd:spell:shield-of-faith: "a +2 bonus to AC for the duration")', async () => {
    // An older save: Mira Voss (DEX 14, no armor: gear 12) at 14 "set by the DM: Mage Armor and Shield of Faith; cursed (-3)".
    const h = setup({ character: sampleCharacter({ armorClass: 14, acFormula: 'set by the DM: Mage Armor and Shield of Faith; cursed (-3)' }) });
    const out = await h.run('update_character', { ac_spells_add: ['Mage Armor', 'Shield of Faith'] });
    expect(out.content).toContain(
      [
        'Mage Armor: AC stays 14',
        'Warning: AC 14 was set by hand naming Mage Armor: kept, and Mage Armor is now counted in it. Gear, features and spells give 15 (Mage Armor: 13 + DEX 2); update the AC if that is right.',
        'Shield of Faith: AC 14 → 16',
        "Warning: AC 14, set by hand, names Shield of Faith, but gear, features and Mage Armor give 15, so the app now counts Shield of Faith as well (AC 16): if 14 already counted it beside a penalty the app doesn't count (such as Slow), set the AC to 14.",
      ].join('\n'),
    );
    expect(out.content).not.toContain('alone give');
    expect(h.sheet()).toMatchObject({
      armorClass: 16,
      acFormula: 'set by the DM: Mage Armor and Shield of Faith; cursed (-3) + Mage Armor: 13 + Shield of Faith 2',
      acSpells: ['Mage Armor', 'Shield of Faith'],
    });
  });

  it("F3's advice followed for Mage Armor, then Mage Armor ends by ac_spells_end or a Long Rest: the DM hears the 12 may still hold it (H3/HA2; srd:spell:mage-armor: \"Until the spell ends, the target's base AC becomes 13 plus its Dexterity modifier\")", async () => {
    const follow = async () => {
      // An older save: 12 "set by the DM: Mage Armor; cursed (-3)" (13 + DEX 2 − 3). Recording Mage Armor gives 15, with
      // F3's warning; following it sets 12 for the curse, Mage Armor still counted in it.
      const h = setup({ character: sampleCharacter({ armorClass: 12, acFormula: 'set by the DM: Mage Armor; cursed (-3)' }) });
      const recorded = await h.run('update_character', { ac_spells_add: ['Mage Armor'] });
      expect(recorded.content).toContain(
        "Mage Armor: AC 12 → 15\nWarning: AC 12, set by hand, names Mage Armor, but gear and features alone give 12, so the app now counts Mage Armor as well (AC 15): if 12 already counted it beside a penalty the app doesn't count (such as Slow), set the AC to 12.",
      );
      const set = await h.run('update_character', { armor_class: 12, reason: 'cursed (-3)' });
      expect(set.content).toContain('AC 15 → 12\nMage Armor stays recorded, and this AC is taken to include it. If it has ended, use ac_spells_end.');
      expect(h.sheet()).toMatchObject({ armorClass: 12, acFormula: 'set by the DM: cursed (-3) + Mage Armor: 13', acSpells: ['Mage Armor'] });
      return h;
    };
    // Its end by ac_spells_end: the number stays, and the DM is told it may still hold Mage Armor's base.
    const ended = await follow();
    const end = await ended.run('update_character', { ac_spells_end: ['Mage Armor'] });
    expect(end.content).toContain(`Mage Armor ends: AC stays 12\n${keptOnBase}`);
    expect(ended.sheet()).toMatchObject({ armorClass: 12, acFormula: 'set by the DM: cursed (-3)' });
    expect(ended.sheet()).not.toHaveProperty('acSpells');
    // By a Long Rest (Mage Armor's 8 hours are over): the same warning, after the rest's line.
    const rested = await follow();
    const rest = await rested.run('take_rest', { kind: 'long' });
    expect(rest.content).toContain('Mage Armor ends: AC stays 12\n');
    expect(rest.content).toContain(keptOnBase);
    expect(rest.content.indexOf(keptOnBase)).toBeGreaterThan(rest.content.indexOf('\nLong rest: HP 12 → 17'));
    expect(rested.sheet()).toMatchObject({ armorClass: 12, acFormula: 'set by the DM: cursed (-3)' });
  });

  it("Mage Armor ended while Shield of Faith lasts, or both in one call: the warning's words name what its number counts, and one call ends them in the Long Rest's order (E5-1/A1, X5-2/A2; srd:spell:mage-armor: \"Until the spell ends, the target's base AC becomes 13 plus its Dexterity modifier\"; srd:spell:shield-of-faith: \"a +2 bonus to AC for the duration\"; srd:spell:dispel-magic: \"Any ongoing spell of level 3 or lower on the target ends\")", async () => {
    // Mira Voss (DEX 14, no armor: 12): Mage Armor gives 15, a curse set by hand at 12 counts it, then Shield of Faith 14.
    const cursed = async () => {
      const h = setup();
      await h.run('update_character', { ac_spells_add: ['Mage Armor'] });
      await h.run('update_character', { armor_class: 12, reason: 'cursed (-3)' });
      await h.run('update_character', { ac_spells_add: ['Shield of Faith'] });
      expect(h.sheet()).toMatchObject({ armorClass: 14, acFormula: 'set by the DM: cursed (-3) + Mage Armor: 13 + Shield of Faith 2', acSpells: ['Mage Armor', 'Shield of Faith'] });
      return h;
    };
    // Mage Armor ends first: the 14 the DM is told to work from holds Shield of Faith's +2, and the words say so.
    const first = await cursed();
    expect((await first.run('update_character', { ac_spells_end: ['Mage Armor'] })).content).toContain(
      'Mage Armor ends: AC stays 14\nWarning: AC 14, set by hand, counted Mage Armor, which has ended: if 14 still includes it, set the AC again (armor, abilities and Shield of Faith give 14).\nStatus: ',
    );
    // Followed (14 less the curse's 3), the curse outlasts Shield of Faith.
    await first.run('update_character', { armor_class: 11, reason: 'cursed (-3)' });
    expect(first.sheet()).toMatchObject({ armorClass: 11, acFormula: 'set by the DM: cursed (-3) + Shield of Faith 2' });
    expect((await first.run('update_character', { ac_spells_end: ['Shield of Faith'] })).content).toContain('Shield of Faith ends: AC 11 → 9');
    expect(first.sheet()).toMatchObject({ armorClass: 9, acFormula: 'set by the DM: cursed (-3)' });
    // Both in one call, in either order: Shield of Faith first, so the warning gives the AC the call leaves, as the Long
    // Rest's does, and the curse stays in the formula.
    const both = `Shield of Faith ends: AC 14 → 12\nMage Armor ends: AC stays 12\n${keptOnBase}`;
    for (const ends of [
      ['Mage Armor', 'Shield of Faith'],
      ['Shield of Faith', 'Mage Armor'],
    ]) {
      const h = await cursed();
      expect((await h.run('update_character', { ac_spells_end: ends })).content, ends.join(', ')).toContain(`${both}\nStatus: `);
      expect(h.sheet()).toMatchObject({ armorClass: 12, acFormula: 'set by the DM: cursed (-3)' });
    }
    // The Long Rest's own lines, with its summary between them.
    const rested = await cursed();
    const rest = (await rested.run('take_rest', { kind: 'long' })).content;
    expect(rest).toContain('Shield of Faith ends: AC 14 → 12\nMage Armor ends: AC stays 12\n');
    expect(rest).toContain(keptOnBase);
    expect(rested.sheet()).toMatchObject({ armorClass: 12, acFormula: 'set by the DM: cursed (-3)' });
  });

  it("one ac_spells_end naming both spells when only Mage Armor is recorded: the unrecorded Shield of Faith's reminder comes after Mage Armor's end, worked out on the AC the call leaves, in either order, as the Long Rest's does (A6-1; srd:spell:dispel-magic: \"Any ongoing spell of level 3 or lower on the target ends\"; srd:spell:mage-armor: \"Until the spell ends, the target's base AC becomes 13 plus its Dexterity modifier\"; srd:spell:shield-of-faith: \"a +2 bonus to AC for the duration\")", async () => {
    // An older save: Mira Voss (DEX 14, no armor: 12) at 17 "set by the DM: Mage Armor and Shield of Faith", then Mage
    // Armor recorded (kept: the 17 is taken to include it); Dispel Magic then ends both.
    const both =
      "Mage Armor ends: AC stays 17\nWarning: AC kept at 17: it differs from the 15 that gear and features gave, so it may include an effect the app doesn't count or a manual change. Gear and features now give AC 12 (10 + DEX 2); update the AC if that is right.\nWarning: Shield of Faith isn't recorded.\nWarning: AC 17 was set by hand for Shield of Faith: if it counted Shield of Faith, set the AC back to 12 (armor and abilities).\nStatus: ";
    for (const ends of [
      ['Mage Armor', 'Shield of Faith'],
      ['Shield of Faith', 'Mage Armor'],
    ]) {
      const h = setup({ character: sampleCharacter({ armorClass: 17, acFormula: 'set by the DM: Mage Armor and Shield of Faith' }) });
      await h.run('update_character', { ac_spells_add: ['Mage Armor'] });
      expect(h.sheet()).toMatchObject({ armorClass: 17, acFormula: 'set by the DM: Mage Armor and Shield of Faith + Mage Armor: 13', acSpells: ['Mage Armor'] });
      const out = (await h.run('update_character', { ac_spells_end: ends })).content;
      expect(out, ends.join(', ')).toContain(both);
      expect(out, ends.join(', ')).not.toContain('set the AC back to 15');
      expect(h.sheet()).toMatchObject({ armorClass: 17, acFormula: 'set by the DM: Mage Armor and Shield of Faith' });
    }
  });

  it("one ac_spells_end with a name the app doesn't count, or on a hero with no records: the DM's order, as before round 5 (A6-2; srd:spell:mage-armor: \"Until the spell ends, the target's base AC becomes 13 plus its Dexterity modifier\")", async () => {
    const h = setup({ character: sampleCharacter() });
    await h.run('update_character', { ac_spells_add: ['Mage Armor'] });
    expect((await h.run('update_character', { ac_spells_end: ['Mage Armor', 'Barkskin'] })).content).toContain(
      'Mage Armor ends: AC 15 → 12\nWarning: The app counts AC only for Mage Armor and Shield of Faith, not Barkskin.\nCount Barkskin yourself: for a lasting effect set armor_class and set it back when it ends.\nStatus: ',
    );
    const none = setup({ character: sampleCharacter() });
    expect((await none.run('update_character', { ac_spells_end: ['Mage Armor', 'Shield of Faith'] })).content).toContain(
      "Warning: Mage Armor isn't recorded.\nWarning: Shield of Faith isn't recorded.\nStatus: ",
    );
    expect((await none.run('update_character', { ac_spells_end: ['Mage Armor', 'Barkskin'] })).content).toContain(
      "Warning: Mage Armor isn't recorded.\nWarning: The app counts AC only for Mage Armor and Shield of Faith, not Barkskin.\n",
    );
  });

  it("an AC set by hand while Mage Armor is recorded but not counted isn't taken to include it: Mage Armor's end says nothing when gear and features give that same number, and gives the kept-AC warning otherwise (X6-1; srd:spell:mage-armor: \"Until the spell ends, the target's base AC becomes 13 plus its Dexterity modifier\"; srd:spell:slow: \"it takes a -2 penalty to AC\")", async () => {
    // Mira Voss (DEX 14, no armor: 12) under a penalty set by hand; Mage Armor recorded beside it (kept, not counted); the
    // DM then folds Mage Armor in by hand (13 + DEX 2 + the penalty), and the formula still doesn't count it.
    const folded = async (start: number, reason: string, ac: number) => {
      const h = setup({ character: sampleCharacter({ armorClass: start, acFormula: `set by the DM: ${reason}` }) });
      expect((await h.run('update_character', { ac_spells_add: ['Mage Armor'] })).content).toContain(`Mage Armor: AC stays ${start}\nWarning: AC kept at ${start}`);
      expect((await h.run('update_character', { armor_class: ac, reason })).content).not.toContain('taken to include');
      expect(h.sheet()).toMatchObject({ armorClass: ac, acFormula: `set by the DM: ${reason}`, acSpells: ['Mage Armor'] });
      return h;
    };
    // Slow's 13: another number than the 12 gear and features give once Mage Armor ends, so the kept-AC warning.
    const slowed = await folded(10, 'Slow (-2)', 13);
    expect((await slowed.run('update_character', { ac_spells_end: ['Mage Armor'] })).content).toContain(
      "Mage Armor ends: AC stays 13\nWarning: AC kept at 13: it differs from the 15 that gear and features gave, so it may include an effect the app doesn't count or a manual change. Gear and features now give AC 12 (10 + DEX 2); update the AC if that is right.\nStatus: ",
    );
    // A -3 curse's 12: what gear and features give, so nothing is said (the curse's 9 is the DM's to set).
    const cursed = await folded(9, 'cursed (-3)', 12);
    const end = (await cursed.run('update_character', { ac_spells_end: ['Mage Armor'] })).content;
    expect(end).toContain('Mage Armor ends: AC stays 12\nStatus: ');
    expect(end).not.toContain('Warning');
    expect(cursed.sheet()).toMatchObject({ armorClass: 12, acFormula: 'set by the DM: cursed (-3)' });
  });
});

describe("a spell that needs no Concentration never becomes the hero's (D5)", () => {
  it('refuses Shield and Mage Armor before anything is written, saying where their AC goes (srd:spell:shield, srd:spell:mage-armor)', async () => {
    const h = setup();
    const start = h.sheet();
    // srd:spell:shield: "Duration: 1 round", "Until the start of your next turn, you have a +5 bonus to AC".
    expect(await h.run('update_character', { concentration: 'Shield' })).toEqual({
      isError: true,
      content: "Shield doesn't require Concentration (Duration: 1 round). Fold its +5 into the dc of attacks on Mira Voss until the start of Mira Voss's next turn.",
    });
    // srd:spell:mage-armor: "Duration: 8 hours". The slot this call spends isn't spent either.
    expect(await h.run('update_character', { spell_slots_spend: [{ level: 1 }], concentration: 'mage armor' })).toEqual({
      isError: true,
      content: 'Mage Armor doesn\'t require Concentration (Duration: 8 hours). Record its AC with update_character ac_spells_add ["Mage Armor"].',
    });
    expect(h.sheet()).toBe(start);
    expect(h.s().log).toHaveLength(0);
  });

  it("never refuses a spell the rules data doesn't know, or doesn't flag", async () => {
    const unknown = setup();
    expect((await unknown.run('update_character', { concentration: 'Shadow Lash' })).content).toContain('Concentrating on Shadow Lash.');
    // Fireball's entry here gives no Concentration flag: only the data's own "no" refuses.
    const unflagged = setup();
    expect((await unflagged.run('update_character', { concentration: 'Fireball' })).content).toContain('Concentrating on Fireball.');
    const faith = setup();
    expect((await faith.run('update_character', { concentration: 'Shield of Faith' })).content).toContain('Concentrating on Shield of Faith.');
  });
});

describe("the hero's no-Concentration refusal reads the name as given, never a namesake on the sheet (RD1, on SRD 5.2.1's own entries)", () => {
  /** The real rules index over the SRD 5.2.1 spells (its own name lookup) and `extra`, in place of the test's few entries. */
  function withSrdSpells(opts: HarnessOptions = {}, extra: CompendiumEntry[] = []) {
    const h = setup(opts);
    const index = createRulesIndex([...SRD_SPELLS, ...extra]);
    setDmDeps({ rulesIndex: async () => index });
    const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
    return { ...h, ctx, run: (name: string, input: unknown) => runTool(name, input, ctx) };
  }
  /** Mira Voss's Wizard spells and these SRD spells, as the builder records them. */
  const wizardWith = (...names: string[]) => {
    const sc = sampleCharacter().spellcasting!;
    return sampleCharacter({ spellcasting: { ...sc, spells: [...sc.spells, ...names.map((n) => held(n, 'Wizard'))] } });
  };
  /** A Cleric's spells: Shield of Faith and Bless, and no Shield. */
  const cleric = (concentratingOn: string | null) =>
    sampleCharacter({ spellcasting: { ...sampleCharacter().spellcasting!, ability: 'wis', spells: [held('Shield of Faith', 'Cleric'), held('Bless', 'Cleric')], concentratingOn } });

  it('records Invisibility beside the sheet\'s See Invisibility, counted by its own hour (srd:spell:invisibility: "Concentration, up to 1 hour")', async () => {
    const h = withSrdSpells({ character: wizardWith('See Invisibility'), state: { combat: sampleCombat() } });
    const out = await h.run('update_character', { concentration: 'Invisibility' });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Concentrating on Invisibility.\nInvisibility: about 60 minutes left.');
    expect(out.content).not.toContain('See Invisibility');
    expect(h.sheet().spellcasting?.concentratingOn).toBe('Invisibility');
    expect(h.s().combat?.combatants.find((c) => c.isPlayer)?.concentrationCountdown).toEqual({ spell: 'Invisibility', roundsLeft: 600 });
    // With the spell recorded in the same call (cast from a Spell Scroll), too.
    const scroll = withSrdSpells({ character: wizardWith('See Invisibility') });
    expect((await scroll.run('update_character', { spells_add: [{ name: 'Invisibility', level: 2 }], concentration: 'Invisibility' })).content).toContain(
      'Concentrating on Invisibility.',
    );
    // srd:spell:see-invisibility: "Duration: 1 hour": by its own name it is refused.
    const see = withSrdSpells({ character: wizardWith('See Invisibility') });
    expect((await see.run('update_character', { concentration: 'See Invisibility' })).content).toBe("See Invisibility doesn't require Concentration (Duration: 1 hour).");
  });

  it('refuses Shield beside the sheet\'s Shield of Faith, before anything is written (srd:spell:shield: "Duration: 1 round")', async () => {
    const h = withSrdSpells({ character: cleric('Bless') });
    const start = h.sheet();
    expect(await h.run('update_character', { concentration: 'Shield' })).toEqual({
      isError: true,
      content: "Shield doesn't require Concentration (Duration: 1 round). Fold its +5 into the dc of attacks on Mira Voss until the start of Mira Voss's next turn.",
    });
    // Bless goes on.
    expect(h.sheet()).toBe(start);
    expect(h.s().log).toHaveLength(0);
    // While the hero holds Shield of Faith, "Shield" is refused the same way, so it ends nothing (H9) and its +2 stays.
    const held = withSrdSpells({ character: { ...cleric('Shield of Faith'), armorClass: 14, acFormula: '10 + DEX 2 + Shield of Faith 2', acSpells: ['Shield of Faith'] } });
    const holding = held.sheet();
    expect((await held.run('update_character', { concentration: 'Shield' })).content).toBe(
      "Shield doesn't require Concentration (Duration: 1 round). Fold its +5 into the dc of attacks on Mira Voss until the start of Mira Voss's next turn.",
    );
    expect(held.sheet()).toBe(holding);
  });

  it('reads a name the rules data doesn\'t know as the sheet\'s spell it matches: "Faith" for a held Shield of Faith changes nothing (H9)', async () => {
    // srd:spell:shield-of-faith: "Concentration, up to 10 minutes".
    const h = withSrdSpells({ character: cleric('Shield of Faith') });
    const start = h.sheet();
    const out = await h.run('update_character', { concentration: 'Faith' });
    expect(out.isError).toBeUndefined();
    expect(out.content).toMatch(/^Status: [^\n]* · Concentrating: Shield of Faith · [^\n]*$/);
    expect({ ...h.sheet(), updatedAt: start.updatedAt }).toEqual(start);
    expect(h.s().log).toHaveLength(0);
    // "Armor" for a held Mage Armor is refused as Mage Armor (srd:spell:mage-armor: "Duration: 8 hours").
    const armored = withSrdSpells({ character: wizardWith('Mage Armor') });
    expect((await armored.run('update_character', { concentration: 'Armor' })).content).toBe(
      'Mage Armor doesn\'t require Concentration (Duration: 8 hours). Record its AC with update_character ac_spells_add ["Mage Armor"].',
    );
  });

  it('records a name the rules data doesn\'t know as the sheet\'s spell it matches, so "Faith" is Shield of Faith and its +2 ends with it', async () => {
    // srd:spell:shield-of-faith: "Concentration, up to 10 minutes"; srd:rule:concentration: "If the effect's creator
    // loses Concentration, the effect ends".
    const h = withSrdSpells({ character: cleric(null), state: { combat: sampleCombat() } });
    const ac = h.sheet().armorClass;
    const out = await h.run('update_character', { concentration: 'Faith' });
    expect(out.content).toContain('Concentrating on Shield of Faith.\nShield of Faith: about 10 minutes left.');
    expect(h.sheet().spellcasting?.concentratingOn).toBe('Shield of Faith');
    expect(h.s().combat?.combatants.find((c) => c.isPlayer)?.concentrationCountdown).toEqual({ spell: 'Shield of Faith', roundsLeft: 100 });
    await h.run('update_character', { ac_spells_add: ['Shield of Faith'] });
    expect(h.sheet().armorClass).toBe(ac + 2);
    // "Faith" again is the same spell again, a recast: nothing ends and the count restarts (as "Shield of Faith" would).
    await h.run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: 'Shield of Faith', rounds: 3 });
    await h.run('update_character', { concentration: 'Faith' });
    expect(h.sheet()).toMatchObject({ armorClass: ac + 2, acSpells: ['Shield of Faith'] });
    expect(h.s().combat?.combatants.find((c) => c.isPlayer)?.concentrationCountdown).toEqual({ spell: 'Shield of Faith', roundsLeft: 100 });
    await h.run('update_character', { concentration: null });
    expect(h.sheet().armorClass).toBe(ac);
    expect(h.sheet().acSpells ?? []).toEqual([]);
  });

  it('records a spell the rules data finds by its own name, as an NPC\'s is (srd:spell:hold-person: "Concentration, up to 1 minute")', async () => {
    const h = withSrdSpells({ character: wizardWith(), state: { combat: sampleCombat() } });
    expect((await h.run('update_character', { concentration: 'hold person (3rd level)' })).content).toContain('Concentrating on Hold Person.\nHold Person: 10 rounds left.');
    expect(h.sheet().spellcasting?.concentratingOn).toBe('Hold Person');
    // srd:spell:invisibility: "Concentration, up to 1 hour".
    const lower = withSrdSpells({ character: wizardWith() });
    await lower.run('update_character', { concentration: 'invisibility' });
    expect(lower.sheet().spellcasting?.concentratingOn).toBe('Invisibility');
    // A name neither the rules data nor the sheet knows is recorded as given.
    const homebrew = withSrdSpells({ character: wizardWith() });
    await homebrew.run('update_character', { concentration: 'Veil of Thorns' });
    expect(homebrew.sheet().spellcasting?.concentratingOn).toBe('Veil of Thorns');
  });

  it("uses the sheet's link to its entry for a spell of exactly the name given (srd:spell:mage-armor: \"Duration: 8 hours\")", async () => {
    // A copy spelled "Mage Armour" on the sheet, linked to the SRD's Mage Armor (KnownSpell.id is the entry's id).
    const sc = sampleCharacter().spellcasting!;
    const armour = { ...held('Mage Armor', 'Wizard'), name: 'Mage Armour' };
    const h = withSrdSpells({ character: sampleCharacter({ spellcasting: { ...sc, spells: [...sc.spells, armour] } }) });
    expect((await h.run('update_character', { concentration: 'Mage Armour' })).content).toBe(
      'Mage Armor doesn\'t require Concentration (Duration: 8 hours). Record its AC with update_character ac_spells_add ["Mage Armor"].',
    );
  });

  it('refuses Mage Armor without asking for its record once the hero holds it (srd:spell:mage-armor: "Duration: 8 hours")', async () => {
    const h = withSrdSpells({ character: sampleCharacter({ armorClass: 15, acFormula: 'Mage Armor: 13 + DEX 2', acSpells: ['Mage Armor'] }) });
    expect(await h.run('update_character', { concentration: 'Mage Armor' })).toEqual({ isError: true, content: "Mage Armor doesn't require Concentration (Duration: 8 hours)." });
  });

  describe("one rule for the hero's spell and its name, in both tools (F5)", () => {
    /** A result's lines above its Status line. */
    const said = (content: string) => content.split('\n').filter((l) => !l.startsWith('Status: ')).join('\n');
    const heroCountdown = (h: ReturnType<typeof withSrdSpells>) => h.s().combat?.combatants.find((c) => c.isPlayer)?.concentrationCountdown;
    /** A copy of an SRD spell the sheet holds under its own name, linked to no entry (a scroll's, recorded by the DM). */
    const copy = (name: string, id: string): KnownSpell => ({ id, name, level: 2, prepared: true, source: 'Granted in play' });
    /** Mira Voss's Wizard spells and these, concentrating on `concentratingOn`. */
    const holding = (spells: KnownSpell[], concentratingOn: string | null = null) => {
      const sc = sampleCharacter().spellcasting!;
      return sampleCharacter({ spellcasting: { ...sc, spells: [...sc.spells, ...spells], concentratingOn } });
    };
    /** An invented book's name for the SRD's Hideous Laughter (its creator's name before it, as such books name spells). */
    const LAUGHTER = "Ysolde's Hideous Laughter";
    const laughterEntry = (data: Record<string, unknown>) => entry('lib:gloam:spell:ysoldes-hideous-laughter', LAUGHTER, 'spell', { level: 1, ...data });
    /** The book's own entry, with the SRD spell's Concentration and duration (srd:spell:hideous-laughter). */
    const LAUGHTER_ENTRY = laughterEntry({ concentration: true, duration: 'Concentration, up to 1 minute' });
    /** The sheet's copy, linked to the book's entry as the builder links it. */
    const LAUGHTER_COPY: KnownSpell = { id: LAUGHTER_ENTRY.id, name: LAUGHTER, level: 1, prepared: true, source: 'Wizard', concentration: true };

    it('records a sheet copy with a note by the sheet\'s own name, in one call or two, and takes it again with or without the note for a recast (TD1; srd:spell:hold-person: "Concentration, up to 1 minute"; srd:rule:concentration)', async () => {
      for (const calls of [1, 2]) {
        const h = withSrdSpells({ character: holding([]), state: { combat: sampleCombat() } });
        // Cast from a Spell Scroll: the copy recorded and concentrated on, in one call or one after the other.
        const scroll = { name: 'Hold Person (scroll)', level: 2 };
        const out =
          calls === 1
            ? await h.run('update_character', { spells_add: [scroll], concentration: 'Hold Person (scroll)' })
            : (await h.run('update_character', { spells_add: [scroll] }), await h.run('update_character', { concentration: 'Hold Person (scroll)' }));
        expect(said(out.content)).toBe(
          calls === 1
            ? 'Concentrating on Hold Person (scroll).\nAdded spell: Hold Person (scroll) (level 2, prepared)\nHold Person (scroll): 10 rounds left.'
            : 'Concentrating on Hold Person (scroll).\nHold Person (scroll): 10 rounds left.',
        );
        // Recorded as the sheet's row is named, so the Spells tab shows it held (it compares the two exactly).
        expect(h.sheet().spellcasting?.spells.filter((s) => s.name.startsWith('Hold Person')).map((s) => s.name)).toEqual(['Hold Person (scroll)']);
        expect(h.sheet().spellcasting?.concentratingOn).toBe('Hold Person (scroll)');
        await h.run('update_combat', { action: 'conditions', target: 'Bandit 1', conditions_add: [{ condition: 'Paralyzed', source: 'Hold Person' }] });
        // The same spell again, with its note, without it or with another note: a recast, so nothing ends, Bandit 1's
        // Paralyzed isn't named for removal, and the count restarts.
        for (const again of ['Hold Person (scroll)', 'Hold Person', 'Hold Person (3rd level)']) {
          await h.run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: 'Hold Person (scroll)', rounds: 3 });
          expect(said((await h.run('update_character', { concentration: again })).content)).toBe('Hold Person (scroll): 10 rounds left.');
          expect(h.sheet().spellcasting?.concentratingOn).toBe('Hold Person (scroll)');
          expect(heroCountdown(h)).toEqual({ spell: 'Hold Person (scroll)', roundsLeft: 10 });
        }
      }
      // The sheet holding the copy and the DM naming the spell without its note: the copy.
      const holder = withSrdSpells({ character: holding([copy('Hold Person (scroll)', 'copy-1')]) });
      expect(said((await holder.run('update_character', { concentration: 'Hold Person' })).content)).toBe('Concentrating on Hold Person (scroll).');
      // So too when the same call adds the copy again (to change it): the sheet holds it once.
      const readded = withSrdSpells({ character: holding([copy('Hold Person (scroll)', 'copy-1')]) });
      const changed = await readded.run('update_character', { spells_add: [{ name: 'Hold Person (scroll)', level: 2, prepared: false }], concentration: 'Hold Person' });
      expect(said(changed.content)).toBe('Concentrating on Hold Person (scroll).\nUpdated spell: Hold Person (scroll) (level 2)');
    });

    it("records the SRD spell the sheet holds under a book's longer name by the sheet's name, counting its minute with or without the book in the Library (TS1; srd:spell:hideous-laughter: \"Concentration, up to 1 minute\")", async () => {
      for (const library of [[LAUGHTER_ENTRY], []]) {
        const h = withSrdSpells({ character: holding([LAUGHTER_COPY]), state: { combat: sampleCombat() } }, library);
        const out = await h.run('update_character', { concentration: 'Hideous Laughter' });
        expect(said(out.content)).toBe(`Concentrating on ${LAUGHTER}.\n${LAUGHTER}: 10 rounds left.`);
        expect(heroCountdown(h)).toEqual({ spell: LAUGHTER, roundsLeft: 10 });
        // The Spells tab's toggle shows it held, and pressing it changes nothing (the sheet's concentrationChange).
        expect(h.sheet().spellcasting?.concentratingOn).toBe(LAUGHTER);
        expect(concentrationChange(h.sheet(), LAUGHTER)).toEqual({ character: h.sheet(), notice: null, warning: null });
      }
      // The same duration however the book writes it; a book entry with another duration or without Concentration is
      // another spell by the rules data, so the SRD's name is recorded.
      for (const [data, recorded] of [
        [{ concentration: true, duration: 'concentration, up to 1 Minute' }, LAUGHTER],
        [{ concentration: true, duration: 'Concentration, up to 10 minutes' }, 'Hideous Laughter'],
        [{ concentration: false, duration: 'Concentration, up to 1 minute' }, 'Hideous Laughter'],
      ] as const) {
        const h = withSrdSpells({ character: holding([LAUGHTER_COPY]) }, [laughterEntry(data)]);
        expect(said((await h.run('update_character', { concentration: 'Hideous Laughter' })).content)).toBe(`Concentrating on ${recorded}.`);
      }
    });

    it('takes no looser name for a sheet spell without the rules data: the name given is recorded (TD3; E5; srd:spell:invisibility: "Concentration, up to 1 hour"; srd:spell:see-invisibility: "Duration: 1 hour")', async () => {
      const offline = (character: Character) => {
        const h = setup({ character });
        setDmDeps({
          rulesIndex: async () => {
            throw new Error('offline');
          },
        });
        const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
        return { ...h, run: (name: string, input: unknown) => runTool(name, input, ctx) };
      };
      const cases: [Character, string, string][] = [
        [wizardWith('See Invisibility'), 'Invisibility', 'Concentrating on Invisibility.'],
        [wizardWith('Delayed Blast Fireball'), 'Fireball', 'Concentrating on Fireball.'],
        [cleric('Bless'), 'Shield', 'Concentration on Bless ends (started concentrating on Shield).\nConcentrating on Shield.'],
      ];
      for (const [character, spell, lines] of cases) {
        const h = offline(character);
        expect(said((await h.run('update_character', { concentration: spell })).content)).toBe(lines);
        expect(h.sheet().spellcasting?.concentratingOn).toBe(spell);
      }
      // A note still makes no other spell: holding a scroll's copy, "Hold Person" is the same spell again.
      const scroll = offline(holding([copy('Hold Person (scroll)', 'copy-1')], 'Hold Person (scroll)'));
      expect((await scroll.run('update_character', { concentration: 'Hold Person' })).content).toMatch(/^Status: [^\n]*$/);
      expect(scroll.sheet().spellcasting?.concentratingOn).toBe('Hold Person (scroll)');
    });

    it('gives rounds to the spell update_character recorded by the same name in update_combat concentrate, on the real engine (TX3; srd:spell:hold-person: "Concentration, up to 1 minute"; srd:spell:shield-of-faith: "Concentration, up to 10 minutes")', async () => {
      const h = withSrdSpells({ character: holding([]), state: { combat: sampleCombat() } });
      await h.run('update_character', { concentration: 'Hold Person (3rd level)' });
      expect(h.sheet().spellcasting?.concentratingOn).toBe('Hold Person');
      const out = await h.run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: 'Hold Person (3rd level)', rounds: 4 });
      expect(out.content.split('\n')[0]).toBe("Mira Voss's Hold Person: 4 rounds left.");
      expect(heroCountdown(h)).toEqual({ spell: 'Hold Person', roundsLeft: 4 });
      const faith = withSrdSpells({ character: cleric('Shield of Faith'), state: { combat: sampleCombat() } });
      const counted = await faith.run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: 'Faith', rounds: 3 });
      expect(counted.content.split('\n')[0]).toBe("Mira Voss's Shield of Faith: 3 rounds left.");
      expect(heroCountdown(faith)).toEqual({ spell: 'Shield of Faith', roundsLeft: 3 });
    });

    it('ends Greater Invisibility for Invisibility: once the name is resolved, only the very name held is the same spell (F4; srd:spell:greater-invisibility: "Concentration, up to 1 minute"; srd:spell:invisibility: "Concentration, up to 1 hour"; srd:rule:concentration, Another Concentration Effect)', async () => {
      const h = withSrdSpells({ character: holding([held('Greater Invisibility', 'Wizard')], 'Greater Invisibility'), state: { combat: sampleCombat() } });
      const out = await h.run('update_character', { concentration: 'Invisibility' });
      expect(said(out.content)).toBe(
        'Concentration on Greater Invisibility ends (started concentrating on Invisibility).\nConcentrating on Invisibility.\nInvisibility: about 60 minutes left.',
      );
      expect(h.sheet().spellcasting?.concentratingOn).toBe('Invisibility');
      expect(heroCountdown(h)).toEqual({ spell: 'Invisibility', roundsLeft: 600 });
    });

    it("takes the same spell again for a recast however the record names it, and a sheet copy's name only for the one copy that is the spell (srd:spell:hold-person; srd:rule:concentration)", async () => {
      // An older save's record kept with its note, the sheet holding no copy: "Hold Person" is that spell again.
      const older = withSrdSpells({ character: holding([], 'Hold Person (3rd level)'), state: { combat: sampleCombat() } });
      expect(said((await older.run('update_character', { concentration: 'Hold Person' })).content)).toBe('Hold Person (3rd level): 10 rounds left.');
      expect(older.sheet().spellcasting?.concentratingOn).toBe('Hold Person (3rd level)');
      // A copy the sheet linked to the entry under another name (KnownSpell.id is the entry's id) is that spell: held, the
      // same spell again; not held, recorded by the sheet's name.
      const renamed = { ...held('Hold Person', 'Wizard'), name: 'Paralyzing Word' };
      const holder = withSrdSpells({ character: holding([renamed], 'Paralyzing Word') });
      expect((await holder.run('update_character', { concentration: 'Hold Person' })).content).toMatch(/^Status: [^\n]*$/);
      expect(holder.sheet().spellcasting?.concentratingOn).toBe('Paralyzing Word');
      const caster = withSrdSpells({ character: holding([renamed]) });
      expect(said((await caster.run('update_character', { concentration: 'Hold Person' })).content)).toBe('Concentrating on Paralyzing Word.');
      // The sheet's spell of exactly the name given comes before another copy of it.
      const both = withSrdSpells({ character: holding([held('Hold Person', 'Wizard'), copy('Hold Person (scroll)', 'copy-1')]) });
      expect(said((await both.run('update_character', { concentration: 'Hold Person (scroll)' })).content)).toBe('Concentrating on Hold Person (scroll).');
      // Two copies with notes, neither of that name: the data's name.
      const two = withSrdSpells({ character: holding([copy('Hold Person (scroll)', 'copy-1'), copy('Hold Person (Wizard)', 'copy-2')]) });
      expect(said((await two.run('update_character', { concentration: 'Hold Person' })).content)).toBe('Concentrating on Hold Person.');
      // A spell the same call adds (no entry yet) is never the spell of a name the data doesn't know.
      const veil = withSrdSpells({ character: holding([]) });
      const out = await veil.run('update_character', { spells_add: [{ name: 'Hold Person (scroll)', level: 2 }], concentration: 'Veil of Thorns' });
      expect(said(out.content)).toBe('Concentrating on Veil of Thorns.\nAdded spell: Hold Person (scroll) (level 2, prepared)');
    });

    it('gives the rounds of the name it records, else of the name given (srd:spell:shield-of-faith: "Concentration, up to 10 minutes"; srd:spell:hideous-laughter: "Concentration, up to 1 minute")', async () => {
      // "Faith" is no spell of the rules data: the sheet's Shield of Faith, and its 10 minutes.
      const faith = withSrdSpells({ character: cleric(null) });
      expect(await heroConcentration(faith.ctx, faith.sheet(), 'Faith')).toEqual({ refused: null, label: 'Shield of Faith', rounds: 100 });
      // A book's copy the Library doesn't hold: the SRD spell's minute.
      const laughter = withSrdSpells({ character: holding([LAUGHTER_COPY]) });
      expect(await heroConcentration(laughter.ctx, laughter.sheet(), 'Hideous Laughter')).toEqual({ refused: null, label: LAUGHTER, rounds: 10 });
      // Neither the data nor the sheet knows it: nothing to count.
      expect(await heroConcentration(laughter.ctx, laughter.sheet(), 'Veil of Thorns')).toEqual({ refused: null, label: 'Veil of Thorns' });
    });

    describe('a noted name read as its spell, the sheet\'s exact name, the call\'s spells_remove and the label\'s refusal (spell effects round 4)', () => {
      /** The fight with the hero's countdown already running on `spell`. */
      const counting = (spell: string, roundsLeft: number): CombatState => {
        const combat = sampleCombat();
        combat.combatants[0] = { ...combat.combatants[0], concentrationCountdown: { spell, roundsLeft } };
        return combat;
      };

      it('ends the +2 of a Shield of Faith recorded under a sheet copy\'s noted name on every end, taking it to be the hero\'s own casting (H1/HN1/HX1; srd:spell:shield-of-faith: "Concentration, up to 10 minutes", "a +2 bonus to AC for the duration"; srd:rule:concentration: "If the effect\'s creator loses Concentration, the effect ends")', async () => {
        const scroll = { name: 'Shield of Faith (scroll)', level: 1 };
        const added = 'Concentrating on Shield of Faith (scroll).\nAdded spell: Shield of Faith (scroll) (level 1, prepared)\nShield of Faith (scroll): about 10 minutes left.';
        // The copy the sheet holds, read by the spell's name; TD1's one call, naming the spell or the copy.
        const starts: [string, Character, Record<string, unknown>, string][] = [
          ['the sheet\'s copy', holding([copy('Shield of Faith (scroll)', 'copy-sof')]), { concentration: 'Shield of Faith' }, 'Concentrating on Shield of Faith (scroll).\nShield of Faith (scroll): about 10 minutes left.'],
          ['one call', holding([]), { spells_add: [scroll], concentration: 'Shield of Faith' }, added],
          ['one call, the copy named', holding([]), { spells_add: [scroll], concentration: 'Shield of Faith (scroll)' }, added],
        ];
        const ended = 'Shield of Faith ends: AC 14 → 12';
        type Run = ReturnType<typeof withSrdSpells>;
        const ends: [string, (h: Run) => Promise<{ text: string; after: Character }>, string][] = [
          ['null', async (h) => ({ text: said((await h.run('update_character', { concentration: null })).content), after: h.sheet() }), `No longer concentrating on Shield of Faith (scroll).\n${ended}`],
          [
            '40 damage',
            async (h) => ({ text: said((await h.run('update_character', { hp: { amount: 40, kind: 'damage' } })).content), after: h.sheet() }),
            `HP 12 → 0 (40 damage) — massive damage: 28 left over is at least the HP maximum (17). Dies instantly.\nConcentration on Shield of Faith (scroll) ends (death).\n${ended}`,
          ],
          [
            'another spell',
            async (h) => ({ text: said((await h.run('update_character', { concentration: 'Detect Magic' })).content), after: h.sheet() }),
            `Concentration on Shield of Faith (scroll) ends (started concentrating on Detect Magic).\n${ended}\nConcentrating on Detect Magic.\nDetect Magic: about 10 minutes left.`,
          ],
          [
            "the sheet's Stop",
            async (h) => {
              const r = concentrationChange(h.sheet(), null);
              return { text: r.notice ?? '', after: r.character };
            },
            `Player ended concentration on Shield of Faith (scroll); ${ended}; if Shield of Faith still protects the hero, record it again with ac_spells_add`,
          ],
          [
            'the countdown',
            async (h) => {
              await h.run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: 'Shield of Faith', rounds: 1 });
              let text = '';
              // Bandit 1's turn now: Bandit 2's, Old Tam's, then the hero's, whose start finds the round used up.
              for (let i = 0; i < 3; i++) text = (await h.run('update_combat', { action: 'next_turn' })).content;
              return { text: text.split('\n').slice(0, 3).join('\n'), after: h.sheet() };
            },
            `Round 3: Mira Voss's turn.\nMira Voss's Shield of Faith (scroll) ends: its duration is up.\n${ended}`,
          ],
        ];
        for (const [start, character, call, startText] of starts) {
          for (const [end, run, endText] of ends) {
            const h = withSrdSpells({ character, state: { combat: sampleCombat() } });
            expect(said((await h.run('update_character', call)).content), start).toBe(startText);
            const recorded = said((await h.run('update_character', { ac_spells_add: ['Shield of Faith'] })).content);
            expect(recorded, start).toBe(
              "Shield of Faith: AC 12 → 14\nMira Voss is concentrating on Shield of Faith, so the app takes this +2 to be that casting: it ends with Mira Voss's Concentration.",
            );
            expect(recorded).not.toContain("isn't concentrating");
            expect(h.sheet()).toMatchObject({ armorClass: 14, acSpells: ['Shield of Faith'], spellcasting: { concentratingOn: 'Shield of Faith (scroll)' } });
            const { text, after } = await run(h);
            expect(text, `${start}, ${end}`).toBe(endText);
            expect(after, `${start}, ${end}`).toMatchObject({ armorClass: 12, acFormula: '10 + DEX 2' });
            expect(after).not.toHaveProperty('acSpells');
          }
        }
      });

      it('reminds the DM of an AC set by hand for Haste when a Concentration on a sheet copy\'s "Haste (scroll)" ends, from the DM\'s end and the sheet\'s, whose area clause names Haste (H1/HX2; srd:spell:haste: "it gains a +2 bonus to Armor Class")', async () => {
        const h = withSrdSpells({ character: holding([copy('Haste (scroll)', 'copy-haste')]) });
        expect(said((await h.run('update_character', { concentration: 'Haste' })).content)).toBe('Concentrating on Haste (scroll).');
        expect(said((await h.run('update_character', { armor_class: 14, reason: 'Haste' })).content)).toBe('AC 12 → 14');
        expect(h.sheet()).toMatchObject({ armorClass: 14, acFormula: 'set by the DM: Haste' });
        const reminder = 'AC 14 was set by hand for Haste (scroll): if it counted Haste (scroll), set the AC back to 12 (armor and abilities).';
        expect(concentrationChange(h.sheet(), null).notice).toBe(
          `Player ended concentration on Haste (scroll); if it left an area on the map, end it with update_map effects_end ["Haste"] (it ends every area of that name) — ${reminder}`,
        );
        expect(said((await h.run('update_character', { concentration: null })).content)).toBe(`No longer concentrating on Haste (scroll).\nWarning: ${reminder}`);
        expect(h.sheet().armorClass).toBe(14);
      });

      it('names a Bandit\'s Paralyzed sourced "Hold Person" and an area labelled "Hold Person" when a Concentration on a sheet copy\'s "Hold Person (scroll)" ends, never removing them (H1; srd:spell:hold-person: "The target must succeed on a Wisdom saving throw or have the Paralyzed condition for the duration"; srd:rule:concentration: "If the effect\'s creator loses Concentration, the effect ends")', async () => {
        const base = sampleMappedCombat({ heroTurn: true });
        const map = base.map as NonNullable<CombatState['map']>;
        // An area the DM placed on Bandit 1's square (F4) and labelled after the spell.
        const area: MapEffect = {
          id: 'e20',
          label: 'Hold Person',
          spec: { shape: 'squares', rects: [{ x0: 5, y0: 3, x1: 5, y1: 3 }], fromId: 'c-1' },
          rects: [{ x0: 5, y0: 3, x1: 5, y1: 3 }],
          terrain: [],
          duration: 'lasting',
          round: 2,
          turnOfId: 'c-1',
        };
        const paralyzed = [{ id: 'paralyzed', source: 'Hold Person' }];
        const combat = { ...base, combatants: base.combatants.map((c) => (c.name === 'Bandit 1' ? { ...c, conditions: paralyzed } : c)), map: { ...map, effects: [area] } };
        const h = withSrdSpells({ character: holding([copy('Hold Person (scroll)', 'copy-1')]), state: { combat } });
        expect(said((await h.run('update_character', { concentration: 'Hold Person' })).content)).toBe('Concentrating on Hold Person (scroll).\nHold Person (scroll): 10 rounds left.');
        // The sheet's Stop: the area clause names the spell without the note (the sheet sees no fight).
        expect(concentrationChange(h.sheet(), null).notice).toBe(
          'Player ended concentration on Hold Person (scroll); if it left an area on the map, end it with update_map effects_end ["Hold Person"] (it ends every area of that name)',
        );
        expect(said((await h.run('update_character', { concentration: null })).content)).toBe(
          [
            'No longer concentrating on Hold Person (scroll).',
            'Still on the map: Hold Person (F4) — if it was this spell\'s, end it with update_map effects_end ["Hold Person"].',
            'Bandit 1 is Paralyzed (source: Hold Person): if the spell caused it, remove it with update_combat conditions.',
          ].join('\n'),
        );
        expect(h.s().combat?.map?.effects).toHaveLength(1);
        expect(h.s().combat?.combatants.find((c) => c.name === 'Bandit 1')?.conditions).toEqual(paralyzed);
      });

      it('matches a noted name to the sheet copy under a book\'s longer name: recorded as the copy, and while it is held a recast (H4/HN3; srd:spell:hideous-laughter: "Concentration, up to 1 minute", "Using a Higher-Level Spell Slot")', async () => {
        for (const library of [[LAUGHTER_ENTRY], []]) {
          // Bandit 1 laughing (srd:spell:hideous-laughter: "it has the Prone and Incapacitated conditions for the duration").
          const combat = sampleCombat();
          combat.combatants[1] = { ...combat.combatants[1], conditions: [{ id: 'incapacitated', source: LAUGHTER }] };
          const h = withSrdSpells({ character: holding([LAUGHTER_COPY]), state: { combat } }, library);
          expect(said((await h.run('update_character', { concentration: 'Hideous Laughter' })).content)).toBe(`Concentrating on ${LAUGHTER}.\n${LAUGHTER}: 10 rounds left.`);
          await h.run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: LAUGHTER, rounds: 3 });
          // Cast again with a 2nd-level slot: nothing ends, no condition is named, the count restarts.
          expect(said((await h.run('update_character', { concentration: 'Hideous Laughter (2nd level)' })).content)).toBe(`${LAUGHTER}: 10 rounds left.`);
          expect(h.sheet().spellcasting?.concentratingOn).toBe(LAUGHTER);
          expect(heroCountdown(h)).toEqual({ spell: LAUGHTER, roundsLeft: 10 });
          // update_combat reads the noted name the same way.
          const rounds = await h.run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: 'Hideous Laughter (2nd level)', rounds: 4 });
          expect(rounds.content.split('\n')[0]).toBe(`Mira Voss's ${LAUGHTER}: 4 rounds left.`);
          // The noted name alone records the copy, so the Spells tab's toggle shows it held.
          const first = withSrdSpells({ character: holding([LAUGHTER_COPY]) }, library);
          expect(said((await first.run('update_character', { concentration: 'Hideous Laughter (2nd level)' })).content)).toBe(`Concentrating on ${LAUGHTER}.`);
          expect(concentrationChange(first.sheet(), LAUGHTER)).toEqual({ character: first.sheet(), notice: null, warning: null });
        }
      });

      it('casts the sheet\'s spell of exactly the name given when the rules data finds it and the spell held as two entries, so the held one ends; the documented merge and a scroll\'s copy stay recasts (H5/HN5/HX3; srd:rule:concentration: "You lose Concentration on an effect the moment you start casting a spell that requires Concentration"; srd:spell:polymorph and srd:spell:true-polymorph: "Concentration, up to 1 hour"; srd:spell:conjure-elemental and srd:spell:conjure-minor-elementals: "Concentration, up to 10 minutes")', async () => {
        const poly = withSrdSpells({ character: holding([held('True Polymorph', 'Wizard'), held('Polymorph', 'Wizard')], 'True Polymorph'), state: { combat: counting('True Polymorph', 7) } });
        expect(said((await poly.run('update_character', { concentration: 'Polymorph' })).content)).toBe(
          'Concentration on True Polymorph ends (started concentrating on Polymorph).\nConcentrating on Polymorph.\nPolymorph: about 60 minutes left.',
        );
        expect(poly.sheet().spellcasting?.concentratingOn).toBe('Polymorph');
        expect(heroCountdown(poly)).toEqual({ spell: 'Polymorph', roundsLeft: 600 });
        // The Conjure pair, and update_combat afterwards counts the spell now held.
        const conjure = withSrdSpells({
          character: holding([held('Conjure Minor Elementals', 'Wizard'), held('Conjure Elemental', 'Wizard')], 'Conjure Minor Elementals'),
          state: { combat: counting('Conjure Minor Elementals', 7) },
        });
        expect(said((await conjure.run('update_character', { concentration: 'Conjure Elemental' })).content)).toBe(
          'Concentration on Conjure Minor Elementals ends (started concentrating on Conjure Elemental).\nConcentrating on Conjure Elemental.\nConjure Elemental: about 10 minutes left.',
        );
        const counted = await conjure.run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: 'Conjure Elemental', rounds: 5 });
        expect(counted.content.split('\n')[0]).toBe("Mira Voss's Conjure Elemental: 5 rounds left.");
        expect(heroCountdown(conjure)).toEqual({ spell: 'Conjure Elemental', roundsLeft: 5 });
        // A spell the same call adds is the sheet's too: Polymorph copied into the spellbook and cast at once.
        const copied = withSrdSpells({ character: holding([held('True Polymorph', 'Wizard')], 'True Polymorph'), state: { combat: counting('True Polymorph', 7) } });
        const cast = await copied.run('update_character', { spells_add: [{ name: 'Polymorph', level: 4 }], concentration: 'Polymorph' });
        expect(said(cast.content)).toBe(
          'Concentration on True Polymorph ends (started concentrating on Polymorph).\nConcentrating on Polymorph.\nAdded spell: Polymorph (level 4, prepared)\nPolymorph: about 60 minutes left.',
        );
        // Only the longer on the sheet: the documented merge, a recast of the spell held.
        const merged = withSrdSpells({ character: holding([held('True Polymorph', 'Wizard')], 'True Polymorph'), state: { combat: counting('True Polymorph', 7) } });
        expect(said((await merged.run('update_character', { concentration: 'Polymorph' })).content)).toBe('True Polymorph: about 60 minutes left.');
        expect(merged.sheet().spellcasting?.concentratingOn).toBe('True Polymorph');
        // A scroll's copy held beside the spell it copies (TD1), its name resolving to that spell's entry or the copy
        // linked to it: one entry, so the spell's name is a recast.
        const linkedCopy = { ...held('Hold Person', 'Granted in play'), name: 'Hold Person (scroll)' };
        for (const spells of [
          [held('Hold Person', 'Wizard'), copy('Hold Person (scroll)', 'copy-1')],
          [{ ...copy('Hold Person', 'copy-0'), source: 'Wizard' }, linkedCopy],
        ]) {
          const scroll = withSrdSpells({ character: holding(spells, 'Hold Person (scroll)'), state: { combat: counting('Hold Person (scroll)', 3) } });
          expect(said((await scroll.run('update_character', { concentration: 'Hold Person' })).content)).toBe('Hold Person (scroll): 10 rounds left.');
          expect(scroll.sheet().spellcasting?.concentratingOn).toBe('Hold Person (scroll)');
        }
      });

      it('reads the sheet without the rows the same call removes: a used scroll removed as it is read records the spell, which goes on (H6/HN2; srd:magic-item:spell-scroll: "Once the spell is cast, the scroll crumbles to dust"; srd:rule:concentration)', async () => {
        const linked = { ...held('Hold Person', 'Granted in play'), name: 'Hold Person (scroll)' };
        // The scroll removed by its row's name, or by a looser one that row is the only match for (as removeSpell finds it).
        for (const removed of ['Hold Person (scroll)', 'Hold Person']) {
          for (const row of [copy('Hold Person (scroll)', 'copy-1'), linked]) {
            for (const given of ['Hold Person', 'Hold Person (3rd level)', 'Hold Person (scroll)']) {
              const h = withSrdSpells({ character: holding([row]), state: { combat: sampleCombat() } });
              const out = await h.run('update_character', { spells_remove: [removed], concentration: given });
              expect(said(out.content), `${removed}, ${given}`).toBe('Concentrating on Hold Person.\nRemoved spell: Hold Person (scroll)\nHold Person: 10 rounds left.');
              expect(h.sheet().spellcasting?.concentratingOn).toBe('Hold Person');
              expect(h.sheet().spellcasting?.spells.some((s) => s.name.startsWith('Hold Person'))).toBe(false);
              expect(heroCountdown(h)).toEqual({ spell: 'Hold Person', roundsLeft: 10 });
            }
          }
        }
      });

      it('refuses a loose name that resolves to the spell the same call adds when that spell needs no Concentration, as two calls do, before anything is written (H7/HN6; srd:spell:mage-armor: "Duration: 8 hours")', async () => {
        const refusal = 'Mage Armor doesn\'t require Concentration (Duration: 8 hours). Record its AC with update_character ac_spells_add ["Mage Armor"].';
        for (const fight of [false, true]) {
          const h = withSrdSpells({ character: holding([]), ...(fight ? { state: { combat: sampleCombat() } } : {}) });
          const start = h.sheet();
          const combat = h.s().combat;
          expect(await h.run('update_character', { spells_add: [{ name: 'Mage Armor', level: 1 }], concentration: 'Armor' })).toEqual({ isError: true, content: refusal });
          expect(h.sheet()).toBe(start);
          expect(h.s().combat).toBe(combat);
          expect(h.s().log).toHaveLength(0);
          // The same two parts in two calls.
          await h.run('update_character', { spells_add: [{ name: 'Mage Armor', level: 1 }] });
          expect(await h.run('update_character', { concentration: 'Armor' })).toEqual({ isError: true, content: refusal });
        }
        // The resolved name's own refusal; a name resolved to a spell that needs Concentration goes on ("Faith").
        const fresh = withSrdSpells({ character: holding([]) });
        expect((await heroConcentration(fresh.ctx, fresh.sheet(), 'Armor', ['Mage Armor'])).refused).toBe(refusal);
        expect(await heroConcentration(fresh.ctx, fresh.sheet(), 'Faith', ['Shield of Faith'])).toEqual({ refused: null, label: 'Shield of Faith', rounds: 100 });
      });
    });

    describe("a scroll's copy beside the spell it copies, the sheet's spell named with a note, and the call's own removals (spell effects round 5)", () => {
      /** The fight with the hero's countdown already running on `spell`. */
      const counting = (spell: string, roundsLeft: number): CombatState => {
        const combat = sampleCombat();
        combat.combatants[0] = { ...combat.combatants[0], concentrationCountdown: { spell, roundsLeft } };
        return combat;
      };
      /** An invented book's entry of an SRD spell's name: reviewed (data.recordId), it outranks the SRD's by name. */
      const bookSpell = (name: string, level: number, duration: string, reviewed: boolean) =>
        entry(`lib:gloam:spell:${name.toLowerCase().replace(/ /g, '-')}`, name, 'spell', {
          ...(reviewed ? { recordId: `rec:gloam:spell:${name}` } : {}),
          level,
          concentration: true,
          duration,
        });
      const CONJURED = 'Concentration on Conjure Minor Elementals ends (started concentrating on Conjure Elemental).\nConcentrating on Conjure Elemental.';

      it('keeps a scroll\'s copy and the spell it copies one spell, whichever entries the rules data finds for them by link and by name (N1/N5-1; FIXES3 TD1; srd:spell:shield-of-faith: "Concentration, up to 10 minutes", "granting it a +2 bonus to AC for the duration"; srd:spell:hold-person: "Concentration, up to 1 minute"; srd:rule:concentration: "If the effect\'s creator loses Concentration, the effect ends")', async () => {
        // Reviewed book entries of the SRD's names outrank, by name, the SRD entries the builder linked the sheet's rows to.
        const library = [bookSpell('Shield of Faith', 1, 'Concentration, up to 10 minutes', true), bookSpell('Hold Person', 2, 'Concentration, up to 1 minute', true)];
        const cleric = (spells: KnownSpell[], concentratingOn: string) =>
          sampleCharacter({ spellcasting: { ...sampleCharacter().spellcasting!, ability: 'wis', spells, concentratingOn } });
        // Holding either copy of Shield of Faith with its +2 recorded, the DM names the other: the same spell again, so the
        // +2 stays and the count restarts.
        for (const [holds, given] of [
          ['Shield of Faith', 'Shield of Faith (scroll)'],
          ['Shield of Faith (scroll)', 'Shield of Faith'],
        ] as const) {
          const spells = [held('Shield of Faith', 'Cleric'), { ...copy('Shield of Faith (scroll)', 'copy-sof'), level: 1 }];
          const h = withSrdSpells({ character: cleric(spells, holds), state: { combat: counting(holds, 3) } }, library);
          await h.run('update_character', { ac_spells_add: ['Shield of Faith'] });
          expect(said((await h.run('update_character', { concentration: given })).content), holds).toBe(`${holds}: about 10 minutes left.`);
          expect(h.sheet()).toMatchObject({ armorClass: 14, acSpells: ['Shield of Faith'], spellcasting: { concentratingOn: holds } });
          expect(heroCountdown(h)).toEqual({ spell: holds, roundsLeft: 100 });
        }
        // Holding a scroll's "Hold Person (scroll)", the DM names the spell, in both tools; and TD1's one call while the
        // spell is held.
        const scroll = () =>
          withSrdSpells({ character: holding([held('Hold Person', 'Wizard'), copy('Hold Person (scroll)', 'copy-1')], 'Hold Person (scroll)'), state: { combat: counting('Hold Person (scroll)', 3) } }, library);
        const again = scroll();
        expect(said((await again.run('update_character', { concentration: 'Hold Person' })).content)).toBe('Hold Person (scroll): 10 rounds left.');
        expect(again.sheet().spellcasting?.concentratingOn).toBe('Hold Person (scroll)');
        const rounds = await scroll().run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: 'Hold Person', rounds: 4 });
        expect(rounds.content.split('\n')[0]).toBe("Mira Voss's Hold Person (scroll): 4 rounds left.");
        const one = withSrdSpells({ character: holding([held('Hold Person', 'Wizard')], 'Hold Person'), state: { combat: counting('Hold Person', 3) } }, library);
        const read = await one.run('update_character', { spells_add: [{ name: 'Hold Person (scroll)', level: 2 }], concentration: 'Hold Person (scroll)' });
        expect(said(read.content)).toBe('Added spell: Hold Person (scroll) (level 2, prepared)\nHold Person: 10 rounds left.');
        // The held row linked to a book's own entry (unreviewed, so the SRD's answers the copy's name), the copy beside it.
        const own = bookSpell('Hold Person', 2, 'Concentration, up to 1 minute', false);
        for (const given of ['Hold Person (scroll)', 'Hold Person (3rd level)']) {
          const spells = [copy('Hold Person (scroll)', 'copy-1'), { ...copy('Hold Person', own.id), source: 'Wizard' }];
          const linked = withSrdSpells({ character: holding(spells, 'Hold Person'), state: { combat: counting('Hold Person', 3) } }, [own]);
          expect(said((await linked.run('update_character', { concentration: given })).content), given).toBe('Hold Person: 10 rounds left.');
          expect(linked.sheet().spellcasting?.concentratingOn).toBe('Hold Person');
        }
      });

      it('casts the sheet\'s spell named with a note while the hero holds the longer of a pair, as its plain name does, recording a sheet copy under its own name (N2/N5-2/X5-1; srd:rule:concentration: "You lose Concentration on an effect the moment you start casting a spell that requires Concentration"; srd:spell:conjure-elemental: "The damage increases by 1d8 for each spell slot level above 5"; srd:spell:polymorph and srd:spell:true-polymorph: "Concentration, up to 1 hour")', async () => {
        const both = () =>
          withSrdSpells({
            character: holding([held('Conjure Minor Elementals', 'Wizard'), held('Conjure Elemental', 'Wizard')], 'Conjure Minor Elementals'),
            state: { combat: counting('Conjure Minor Elementals', 7) },
          });
        // Cast with a 6th-level slot, or read from a scroll.
        for (const given of ['Conjure Elemental (6th level)', 'Conjure Elemental (scroll)']) {
          const upcast = both();
          expect(said((await upcast.run('update_character', { concentration: given })).content), given).toBe(`${CONJURED}\nConjure Elemental: about 10 minutes left.`);
          expect(upcast.sheet().spellcasting?.concentratingOn).toBe('Conjure Elemental');
          expect(heroCountdown(upcast)).toEqual({ spell: 'Conjure Elemental', roundsLeft: 100 });
        }
        // update_combat reads the name the same way: no rounds for the spell held.
        const counted = both();
        const combat = counted.s().combat;
        expect(await counted.run('update_combat', { action: 'concentrate', target: 'Mira Voss', spell: 'Conjure Elemental (6th level)', rounds: 5 })).toEqual({
          isError: true,
          content:
            'Mira Voss is concentrating on Conjure Minor Elementals, not Conjure Elemental (6th level): for the hero, concentrate only sets rounds (spell "Conjure Minor Elementals" with rounds); update_character concentration starts or ends the hero\'s Concentration.',
        });
        expect(counted.s().combat).toBe(combat);
        // The spell added in the same call; Polymorph with a note beside a held True Polymorph.
        const added = withSrdSpells({ character: holding([held('Conjure Minor Elementals', 'Wizard')], 'Conjure Minor Elementals'), state: { combat: counting('Conjure Minor Elementals', 7) } });
        expect(said((await added.run('update_character', { spells_add: [{ name: 'Conjure Elemental', level: 5 }], concentration: 'Conjure Elemental (6th level)' })).content)).toBe(
          `${CONJURED}\nAdded spell: Conjure Elemental (level 5, prepared)\nConjure Elemental: about 10 minutes left.`,
        );
        const poly = withSrdSpells({ character: holding([held('True Polymorph', 'Wizard'), held('Polymorph', 'Wizard')], 'True Polymorph'), state: { combat: counting('True Polymorph', 7) } });
        expect(said((await poly.run('update_character', { concentration: 'Polymorph (4th level)' })).content)).toBe(
          'Concentration on True Polymorph ends (started concentrating on Polymorph).\nConcentrating on Polymorph.\nPolymorph: about 60 minutes left.',
        );
        // A scroll's copy of the shorter spell, linked to no entry: recorded under the copy's own name (so the Spells tab
        // shows it held), named plainly or with a note.
        for (const given of ['Conjure Elemental', 'Conjure Elemental (6th level)']) {
          const spells = [held('Conjure Minor Elementals', 'Wizard'), { ...copy('Conjure Elemental (scroll)', 'copy-ce'), level: 5 }];
          const copied = withSrdSpells({ character: holding(spells, 'Conjure Minor Elementals'), state: { combat: counting('Conjure Minor Elementals', 7) } });
          expect(said((await copied.run('update_character', { concentration: given })).content), given).toBe(
            'Concentration on Conjure Minor Elementals ends (started concentrating on Conjure Elemental (scroll)).\nConcentrating on Conjure Elemental (scroll).\nConjure Elemental (scroll): about 10 minutes left.',
          );
        }
        // Only the longer on the sheet: the documented merge stays a recast, with a note or without.
        for (const given of ['Polymorph', 'Polymorph (scroll)']) {
          const merged = withSrdSpells({ character: holding([held('True Polymorph', 'Wizard')], 'True Polymorph'), state: { combat: counting('True Polymorph', 7) } });
          expect(said((await merged.run('update_character', { concentration: given })).content), given).toBe('True Polymorph: about 60 minutes left.');
        }
      });

      it('reads a scroll the same call removes as the spell it names, and never ends the Concentration the call names for what it removes (N2/N3; srd:magic-item:spell-scroll: "Once the spell is cast, the scroll crumbles to dust"; srd:rule:concentration: "You lose Concentration on an effect the moment you start casting a spell that requires Concentration"; srd:spell:hold-person: "Concentration, up to 1 minute")', async () => {
        // Holding Conjure Minor Elementals, the hero reads a scroll of Conjure Elemental, removed in the same call.
        for (const given of ['Conjure Elemental', 'Conjure Elemental (6th level)']) {
          const spells = [held('Conjure Minor Elementals', 'Wizard'), { ...copy('Conjure Elemental (scroll)', 'copy-ce'), level: 5 }];
          const h = withSrdSpells({ character: holding(spells, 'Conjure Minor Elementals'), state: { combat: counting('Conjure Minor Elementals', 7) } });
          const out = await h.run('update_character', { spells_remove: ['Conjure Elemental (scroll)'], concentration: given });
          expect(said(out.content), given).toBe(`${CONJURED}\nRemoved spell: Conjure Elemental (scroll)\nConjure Elemental: about 10 minutes left.`);
          expect(h.sheet().spellcasting?.concentratingOn).toBe('Conjure Elemental');
          expect(heroCountdown(h)).toEqual({ spell: 'Conjure Elemental', roundsLeft: 100 });
        }
        // A scroll row named as its spell, read and removed in one call: the spell goes on.
        const named = withSrdSpells({ character: holding([{ ...copy('Hold Person', 'copy-hp'), source: 'Spell Scroll' }]), state: { combat: sampleCombat() } });
        const read = await named.run('update_character', { spells_remove: ['Hold Person'], concentration: 'Hold Person' });
        expect(said(read.content)).toBe('Concentrating on Hold Person.\nRemoved spell: Hold Person\nHold Person: 10 rounds left.');
        expect(named.sheet().spellcasting?.concentratingOn).toBe('Hold Person');
        expect(heroCountdown(named)).toEqual({ spell: 'Hold Person', roundsLeft: 10 });
        // The held copy removed while the same call names its spell again: a recast, which goes on.
        const restated = withSrdSpells({ character: holding([copy('Hold Person (scroll)', 'copy-1')], 'Hold Person (scroll)'), state: { combat: counting('Hold Person (scroll)', 3) } });
        const again = await restated.run('update_character', { spells_remove: ['Hold Person (scroll)'], concentration: 'Hold Person' });
        expect(said(again.content)).toBe('Removed spell: Hold Person (scroll)\nHold Person (scroll): 10 rounds left.');
        expect(restated.sheet().spellcasting?.concentratingOn).toBe('Hold Person (scroll)');
        // A call that removes the copy and names no Concentration ends it, as removing any sheet spell does.
        const later = withSrdSpells({ character: holding([copy('Hold Person (scroll)', 'copy-1')], 'Hold Person (scroll)'), state: { combat: counting('Hold Person (scroll)', 3) } });
        expect(said((await later.run('update_character', { spells_remove: ['Hold Person (scroll)'] })).content)).toBe(
          'Removed spell: Hold Person (scroll)\nConcentration on Hold Person (scroll) ends.',
        );
        expect(later.sheet().spellcasting?.concentratingOn).toBeNull();
      });
    });
  });
});

describe('what the DM reads back about AC and saves after its own changes', () => {
  it("armor_class: an AC the gear doesn't give says the DM set it; one the gear gives gets the gear's formula back", async () => {
    const h = setup();
    expect((await h.run('update_character', { armor_class: 15, reason: 'Mage Armor' })).isError).toBeUndefined();
    expect(h.sheet()).toMatchObject({ armorClass: 15, acFormula: 'set by the DM: Mage Armor' });
    expect(characterSheetText(h.sheet())).toContain('**AC** 15 (set by the DM: Mage Armor)');
    // Mage Armor ends: back to what the gear gives (unarmored, 10 + DEX), with its formula.
    expect((await h.run('update_character', { armor_class: 12 })).isError).toBeUndefined();
    expect(h.sheet()).toMatchObject({ armorClass: 12, acFormula: '10 + DEX 2' });
    expect((await h.run('update_character', { armor_class: 14 })).isError).toBeUndefined();
    expect(h.sheet().acFormula).toBe('set by the DM');
  });

  it('says when what every save includes changes (SRD 5.2.1 Cloak of Protection: +1 to saving throws while attuned)', async () => {
    const h = setup();
    await h.run('update_character', { inventory_add: [{ name: 'Cloak of Protection', quantity: 1, magic: true }] });
    const on = await h.run('update_character', { inventory_update: [{ name: 'Cloak of Protection', attuned: true }] });
    expect(on.content).toContain('Saving throws now include Cloak of Protection +1.');
    const off = await h.run('update_character', { inventory_update: [{ name: 'Cloak of Protection', attuned: false }] });
    expect(off.content).toContain('Saving throws no longer include Cloak of Protection +1.');
    // Nothing about saves when they don't change.
    expect((await h.run('update_character', { hp: { change: -1 } })).content).not.toContain('Saving throws');
  });
});

describe("conditions by the DM's own name (SRD 5.2.1 Rules Glossary conditions)", () => {
  const KEPT = 'Kept "Protection from Poison" as a homebrew condition: no Poisoned rules apply. To apply Poisoned, add "Poisoned".';

  it('keeps a name with a condition word inside it as a homebrew condition, and tells the DM (not the player) no rules of it apply', async () => {
    const h = setup();
    const out = await h.run('update_character', { conditions_add: [{ condition: 'Protection from Poison', source: 'spell', duration: '1 hour' }] });
    expect(h.sheet().conditions).toEqual([{ id: 'Protection from Poison', source: 'spell', duration: '1 hour' }]);
    expect(out.content).toContain(`Now Protection from Poison (1 hour, spell)\n${KEPT}\nStatus:`);
    expect(JSON.stringify(h.s().log)).not.toContain('Kept');
  });

  it('leaves a real Charmed alone: a boon named for a charm goes beside it, past an immunity to Charmed, and is removed by its name', async () => {
    const h = setup({ character: sampleCharacter({ conditions: [{ id: 'charmed', source: 'Vampire' }] }) });
    await h.run('update_character', { conditions_add: [{ condition: 'Charm of Warding', source: 'Fey blessing' }] });
    expect(h.sheet().conditions).toEqual([{ id: 'charmed', source: 'Vampire' }, { id: 'Charm of Warding', source: 'Fey blessing' }]);
    await h.run('update_character', { conditions_remove: ['Charm of Warding'] });
    expect(h.sheet().conditions).toEqual([{ id: 'charmed', source: 'Vampire' }]);

    const immune = setup({ character: sampleCharacter({ conditionImmunities: ['charmed'] }) });
    await immune.run('update_character', { conditions_add: [{ condition: 'Charm of Warding' }] });
    expect(immune.sheet().conditions).toEqual([{ id: 'Charm of Warding' }]);
  });

  it('never reads a boon that mentions Exhaustion as levels of it (SRD 5.2.1 Exhaustion: six levels kill)', async () => {
    const h = setup();
    const out = await h.run('update_character', { conditions_add: [{ condition: 'Ward against Exhaustion', source: 'Fey boon' }] });
    expect(h.sheet().exhaustion).toBe(0);
    expect(h.sheet().conditions).toEqual([{ id: 'Ward against Exhaustion', source: 'Fey boon' }]);
    expect(out.content).toContain('Kept "Ward against Exhaustion" as a homebrew condition: no Exhaustion rules apply.');
    await h.run('update_character', { conditions_remove: ['Ward against Exhaustion'] });
    expect(h.sheet().conditions).toEqual([]);
    expect(h.sheet().exhaustion).toBe(0);
  });

  it('keeps what worked: standard names in any case, their noun forms, a detail as the source, Exhaustion, removal by name', async () => {
    const h = setup();
    const out = await h.run('update_character', {
      conditions_add: [
        { condition: 'Poisoned' },
        { condition: 'blindness' },
        { condition: 'Frightened of the dragon' },
        { condition: 'Exhausted (forced march)' },
        { condition: 'Exhaustion 2' },
      ],
    });
    expect(h.sheet().conditions).toEqual([{ id: 'poisoned' }, { id: 'blinded' }, { id: 'frightened', source: 'of the dragon' }]);
    expect(h.sheet().exhaustion).toBe(2);
    expect(out.content).not.toContain('Kept');
    await h.run('update_character', { conditions_remove: ['poisoned', 'Blindness', 'Frightened', 'Exhaustion'] });
    expect(h.sheet().conditions).toEqual([]);
    expect(h.sheet().exhaustion).toBe(1);
  });

  it('says nothing of a homebrew name when the engine refused the condition', async () => {
    const h = setup({ character: sampleCharacter({ hp: { max: 17, current: 0, temp: 0 }, deathSaves: { successes: 0, failures: 3, stable: false, dead: true } }) });
    const out = await h.run('update_character', { conditions_add: [{ condition: 'Protection from Poison' }] });
    expect(out.content).toContain("Warning: The dead don't gain conditions.");
    expect(out.content).not.toContain('Kept');
  });
});

describe('get_character_sheet', () => {
  // Invented: three paragraphs of backstory and long ideals, past the old 500- and 200-character cuts.
  const BACKSTORY = [
    'Kestrel Vane grew up on the salt flats east of Harrowmere, where the caravans stop only to water their oxen. His mother traded rope and lamp oil; his father was a story she told on cold nights.',
    "At twelve he found a dragon's shed scale half buried in the flats, warm as a hearthstone in his hand. He swore an oath over it: one day he will become a dragon himself, scales and wings and all.",
    'He fights with twin hooked blades joined by a length of black chain, a gift from the smith who taught him to throw them.',
  ];
  const IDEALS =
    'Transformation. Anything worth having is worth changing yourself to reach, and a person who stays the same out of fear has already lost. Freedom. No chain holds me that I did not forge myself. Loyalty to the few who stayed.';
  const SPELLCASTING = [
    'You can cast sorcerer spells using Charisma. You know four cantrips and two level 1 spells of your choice from the Sorcerer spell list, and you regain all expended spell slots when you finish a Long Rest.',
    'You can use an Arcane Focus as a Spellcasting Focus for your sorcerer spells. Whenever you gain a Sorcerer level, you can replace one spell you know with another of a level for which you have spell slots.',
  ];

  it("returns the player's long text and each feature's text whole, as the frozen prompt renders it", async () => {
    const base = sampleCharacter();
    const character: Character = {
      ...base,
      personality: { ...base.personality, backstory: BACKSTORY.join('\n\n'), ideals: IDEALS },
      features: [{ id: 'f-sc', name: 'Spellcasting', source: 'class', sourceName: 'Sorcerer 1', description: SPELLCASTING.join('\n\n') }],
    };
    const h = setup({ character });
    const out = await h.run('get_character_sheet', {});
    expect(out.isError).toBeUndefined();
    expect(out.content).toBe(characterSheetText(h.sheet()));
    expect(out.content).toContain(`- Backstory: ${BACKSTORY.join('\n\n  ')}`);
    expect(out.content).toContain(`- Ideals: ${IDEALS}`);
    expect(out.content).toContain(`- **Spellcasting** (Sorcerer 1): ${SPELLCASTING.join('\n\n  ')}`);
    expect(out.content).not.toContain('…');
  });
});

describe("book text the DM names on the sheet keeps its book's ref (exports replace it)", () => {
  // The export pipeline (backup.ts) over a campaign holding this character.
  const exported = (character: Character) => {
    const g = campaignGraph('p');
    const data: CampaignData = { ...g, character: { ...character, id: g.character!.id, campaignId: g.campaign.id } };
    return JSON.stringify(redactImportedDeep(redactCopiedImports(data).data));
  };
  const mothkin = EXPECTED_MERGED.species.find((s) => s.name === 'Mothkin')!;
  const duskSight = mothkin.traits.find((t) => t.name === 'Dusk Sight')!;
  const fighter = () => hero({ classId: FIGHTER.id, name: 'Fighter', level: 2, hitDie: 10 });

  it('level_up: naming a copied feature already on the sheet adds no second, ref-less copy', async () => {
    const dusk = { id: 'f-dusk', name: 'Dusk Sight', source: 'species' as const, sourceName: 'Mothkin', description: duskSight.description, ref: duskSight.ref };
    const h = setup({ character: { ...fighter(), features: [dusk] } });
    const out = await h.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Dusk Sight', description: duskSight.description }] });
    expect(out.isError).toBeUndefined();
    expect(h.sheet().features.filter((f) => f.name === 'Dusk Sight')).toEqual([expect.objectContaining({ ref: duskSight.ref })]);
    expect(out.content).toContain("Already on the sheet with the book's text, kept as they are (uses included): Dusk Sight.");
    expect(exported(h.sheet())).not.toContain(GLOAMWOOD_MARKERS[2]);
  });

  it("level_up still adds an extra under a name the SRD prints too, or when the book data didn't load", async () => {
    const wick = EXPECTED_MERGED.classes.find((c) => c.name === 'Wickwright')!;
    const asi = wick.features.find((f) => f.name === 'Ability Score Improvement')!;
    const copied = { id: 'f-asi', name: asi.name, source: 'class' as const, sourceName: 'Wickwright 4', description: asi.description, ref: asi.ref };
    const extra = { name: 'Ability Score Improvement', description: 'Fighter 4: +2 Strength.' };
    const withData = setup({ character: { ...fighter(), features: [copied] } });
    expect((await withData.run('level_up', { class_name: 'Fighter', new_features: [extra] })).isError).toBeUndefined();
    expect(withData.sheet().features.filter((f) => f.name === 'Ability Score Improvement')).toHaveLength(2);
    const dusk = { id: 'f-dusk', name: 'Dusk Sight', source: 'species' as const, sourceName: 'Mothkin', description: duskSight.description, ref: duskSight.ref };
    const noData = setup({ character: { ...fighter(), features: [dusk] }, builderData: null });
    expect((await noData.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Dusk Sight', description: 'I see in the dark now.' }] })).isError).toBeUndefined();
    expect(noData.sheet().features.filter((f) => f.name === 'Dusk Sight')).toHaveLength(2);
  });

  it("leaves the DM's own words under a book part's name as the DM's: no ref, so exports keep them and restore never overwrites them", async () => {
    const own = 'You see through magical darkness within 10 feet of you.';
    const h = setup({ character: fighter() });
    expect((await h.run('update_character', { features_add: [{ name: 'Dusk Sight', description: own, source: 'species' }] })).isError).toBeUndefined();
    expect((await h.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Smoke Step', description: 'Once per turn you step through smoke.' }] })).isError).toBeUndefined();
    const c = h.sheet();
    expect(c.features.find((f) => f.name === 'Dusk Sight')?.ref).toBeUndefined();
    expect(c.features.find((f) => f.name === 'Smoke Step')?.ref).toBeUndefined();
    expect(exported(c)).toContain(own);
  });

  it("a species trait or class feature the DM adds under a book feat's name and in its own words never takes that feat's ref", async () => {
    // An invented Mothkin trait named like the book's feat Lantern Bearer, with its own ref.
    const trait = {
      id: 't-lantern',
      name: 'Lantern Bearer',
      source: 'species' as const,
      sourceName: 'Mothkin',
      description: 'Invented: a moth-folk trait of the same name.',
      ref: importedRef({ entryId: 'lib:gloam:species:mothkin', kind: 'species', entryName: 'Mothkin', part: 'Lantern Bearer', textHash: 'h', textCopied: true }),
    };
    const ruling = 'DM ruling: the glow also sheds dim light for 10 feet.';
    const h = setup({ character: { ...fighter(), features: [trait] } });
    expect((await h.run('update_character', { features_add: [{ name: 'Lantern Bearer', description: ruling, source: 'species' }] })).isError).toBeUndefined();
    // The trait is rewritten and keeps its own ref (restore refills the trait's text, never the feat's) and source name.
    expect(h.sheet().features).toEqual([{ ...trait, description: ruling }]);
    // A class feature of the name with no ref of its own: the DM's words stay the DM's, in exports too.
    const own = setup({ character: fighter() });
    expect((await own.run('update_character', { features_add: [{ name: 'Lantern Bearer', description: ruling, source: 'class' }] })).isError).toBeUndefined();
    expect(own.sheet().features.find((f) => f.name === 'Lantern Bearer')?.ref).toBeUndefined();
    expect(exported(own.sheet())).toContain(ruling);
    // An entry on neither side (a background's) named like the feat is the feat: it links it.
    const background = setup({ character: fighter() });
    expect((await background.run('update_character', { features_add: [{ name: 'Lantern Bearer', description: ruling, source: 'background' }] })).isError).toBeUndefined();
    expect(background.sheet().features.find((f) => f.name === 'Lantern Bearer')?.ref).toMatchObject({ kind: 'feat', entryName: 'Lantern Bearer' });
  });

  it("a species trait or class feature in a book feat's own words takes its ref, the SRD's name or not; words the SRD prints stay the DM's", async () => {
    // An invented book feat under an SRD 5.2.1 feat's name (an older book's Grappler), beside the SRD's in the builder.
    const shared = 'Invented shared wording: while you hold a creature fast, the lantern light never dims around it.';
    const bookOnly = 'Invented book wording: you learn the gloamwood hold, pinning a foe beneath a net of moth silk and lamplight.';
    const words = `${bookOnly} ${shared}`;
    const lantern = EXPECTED_MERGED.feats.find((f) => f.name === 'Lantern Bearer')!;
    const book: FeatOption = { ...lantern, id: 'lib:gloam:feat:grappler', name: 'Grappler', description: words, ref: { ...lantern.ref!, entryId: 'lib:gloam:feat:grappler', entryName: 'Grappler' } };
    const builderData: BuilderData = { ...EXPECTED_MERGED, feats: [...EXPECTED_MERGED.feats, book] };
    expect(builderData.feats.filter((f) => f.name === 'Grappler').map((f) => Boolean(f.source))).toEqual([false, true]);
    // The SRD's entry (in the rules index) prints the shared sentence.
    const rules = [...RULES, { ...entry('srd:feat:grappler', 'Grappler', 'feat'), text: `Grappler. ${shared}` }];
    const withCall = (character: Character, input: unknown, tool = 'update_character') => {
      const g = campaignGraph('p');
      const call: TranscriptMessage = { id: 'uc', sessionId: g.transcript[0].sessionId, seq: 99, param: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-uc', name: tool, input }] }, createdAt: 1 };
      const data: CampaignData = { ...g, character: { ...character, id: g.character!.id, campaignId: g.campaign.id }, transcript: [...g.transcript, call] };
      return JSON.stringify(redactImportedDeep(redactCopiedImports(data).data));
    };
    for (const source of ['species', 'class', 'subclass'] as const) {
      const input = { features_add: [{ name: 'Grappler', description: words, source }] };
      const h = setup({ builderData, rules, character: fighter() });
      expect((await h.run('update_character', input)).isError).toBeUndefined();
      expect(h.sheet().features.find((f) => f.name === 'Grappler')?.ref, source).toMatchObject({ kind: 'feat', entryName: 'Grappler', textCopied: true });
      // Out of the sheet and the DM's call alike.
      expect(withCall(h.sheet(), input), source).not.toContain('gloamwood hold');
    }
    // A level_up extra is a class feature: the same check (a class granting the book's feat).
    const level = { class_name: 'Fighter', new_features: [{ name: 'Grappler', description: words }] };
    const leveled = setup({ builderData, rules, character: fighter() });
    expect((await leveled.run('level_up', level)).isError).toBeUndefined();
    expect(leveled.sheet().features.find((f) => f.name === 'Grappler')).toMatchObject({ source: 'class', ref: { kind: 'feat', entryName: 'Grappler', textCopied: true } });
    expect(withCall(leveled.sheet(), level, 'level_up')).not.toContain('gloamwood hold');
    // Words the SRD prints too, or the DM's own: no ref, so exports keep them and restore never writes the feat over them.
    for (const description of [shared, 'DM ruling: the hold also works on a creature one size larger.']) {
      const h = setup({ builderData, rules, character: fighter() });
      expect((await h.run('update_character', { features_add: [{ name: 'Grappler', description, source: 'species' }] })).isError).toBeUndefined();
      expect((await h.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Grappler', description }] })).isError).toBeUndefined();
      expect(h.sheet().features.filter((f) => f.name === 'Grappler').map((f) => [f.source, f.ref]), description).toEqual([['species', undefined], ['class', undefined]]);
      expect(exported(h.sheet())).toContain(description);
    }
    // Without the rules index the SRD's words can't be told apart: any shared run counts, so the book's never leave.
    const h = setup({ builderData, rules, character: fighter() });
    setDmDeps({ rulesIndex: async () => Promise.reject(new Error('rules index unavailable (test)')) });
    const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
    expect((await runTool('update_character', { features_add: [{ name: 'Grappler', description: shared, source: 'species' }] }, ctx)).isError).toBeUndefined();
    expect(h.sheet().features.find((f) => f.name === 'Grappler')?.ref).toMatchObject({ kind: 'feat', entryName: 'Grappler', textCopied: true });
  });

  it("a trait the DM resends in its book's words keeps its own ref, though they share a sentence with a book feat of its name", async () => {
    // An invented Mothkin trait named like the book's feat Lantern Bearer, reprinting the feat's Lantern Ward sentence.
    const ward = 'While you hold a lit lantern, you and allies within 10 feet of you have Advantage on saving throws to avoid or end the Frightened condition.';
    const text = `Invented trait wording: moth-folk who carry a lantern from birth are never truly lost in the dark. ${ward}`;
    const ref = importedRef({ entryId: mothkin.id, kind: 'species', entryName: 'Mothkin', part: 'Lantern Bearer', textHash: 'h', textCopied: true });
    const builderData: BuilderData = { ...EXPECTED_MERGED, species: EXPECTED_MERGED.species.map((s) => (s.id === mothkin.id ? { ...s, traits: [...s.traits, { name: 'Lantern Bearer', description: text, ref }] } : s)) };
    const trait = { id: 't-lantern', name: 'Lantern Bearer', source: 'species' as const, sourceName: 'Mothkin', description: text, ref };
    // The whole text, or the sentence both print: the trait's words first (restore refills the trait's text, not the feat's).
    for (const description of [text, ward]) {
      const h = setup({ builderData, character: { ...fighter(), features: [trait] } });
      expect((await h.run('update_character', { features_add: [{ name: 'Lantern Bearer', description, source: 'species', uses_max: 2, recharge: 'long' }] })).isError).toBeUndefined();
      expect(h.sheet().features, description).toEqual([{ ...trait, description, uses: { max: 2, used: 0, recharge: 'long', ruled: true } }]);
    }
    // Two books' species print the trait: the sheet's trait, resent in its words, keeps its ref, never the feat's.
    const twice: BuilderData = { ...builderData, species: [...builderData.species, { ...mothkin, id: 'lib:ashen:species:mothkin', traits: [{ name: 'Lantern Bearer', description: text, ref: { ...ref, entryId: 'lib:ashen:species:mothkin' } }] }] };
    const h = setup({ builderData: twice, character: { ...fighter(), features: [trait] } });
    expect((await h.run('update_character', { features_add: [{ name: 'Lantern Bearer', description: text, source: 'species' }] })).isError).toBeUndefined();
    expect(h.sheet().features).toEqual([trait]);
    // A new entry in the feat's own words, both books' parts sharing one sentence of it: the feat's, so its words leave exports.
    const feat = EXPECTED_MERGED.feats.find((f) => f.name === 'Lantern Bearer')!;
    for (const source of ['species', 'class', 'subclass'] as const) {
      const fresh = setup({ builderData: twice, character: fighter() });
      expect((await fresh.run('update_character', { features_add: [{ name: 'Lantern Bearer', description: feat.description, source }] })).isError).toBeUndefined();
      expect(fresh.sheet().features.find((f) => f.name === 'Lantern Bearer')?.ref, source).toMatchObject({ kind: 'feat', entryName: 'Lantern Bearer', textCopied: true });
      expect(exported(fresh.sheet()), source).not.toContain('hold a lit lantern');
    }
    const leveled = setup({ builderData: twice, character: fighter() });
    expect((await leveled.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Lantern Bearer', description: feat.description }] })).isError).toBeUndefined();
    expect(leveled.sheet().features.find((f) => f.name === 'Lantern Bearer')?.ref).toMatchObject({ kind: 'feat', entryName: 'Lantern Bearer', textCopied: true });
  });

  it("two books printing a part in the same words: a new entry in them takes the first book's ref, so they leave exports", async () => {
    // One book's Mothkin twice (a reprint or a second import), no feat of the name.
    const twice: BuilderData = { ...EXPECTED_MERGED, species: [...EXPECTED_MERGED.species, { ...mothkin, id: 'lib:ashen:species:mothkin', traits: mothkin.traits.map((t) => ({ ...t, ...(t.ref ? { ref: { ...t.ref, entryId: 'lib:ashen:species:mothkin' } } : {}) })) }] };
    const marker = GLOAMWOOD_MARKERS[2];
    expect(duskSight.description).toContain(marker);
    for (const source of ['species', 'class', 'background', 'homebrew'] as const) {
      const h = setup({ builderData: twice, character: fighter() });
      expect((await h.run('update_character', { features_add: [{ name: 'Dusk Sight', description: duskSight.description, source }] })).isError).toBeUndefined();
      expect(h.sheet().features.find((f) => f.name === 'Dusk Sight')?.ref, source).toMatchObject({ kind: 'species', entryId: mothkin.id, textCopied: true });
      expect(exported(h.sheet()), source).not.toContain(marker);
    }
    const leveled = setup({ builderData: twice, character: fighter() });
    expect((await leveled.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Dusk Sight', description: duskSight.description }] })).isError).toBeUndefined();
    expect(leveled.sheet().features.find((f) => f.name === 'Dusk Sight')?.ref).toMatchObject({ kind: 'species', entryId: mothkin.id });
  });

  it("a new entry in a style a book's class prints takes that style's ref, though a feat of its name shares a sentence", async () => {
    // An invented Fighting Style feature of the Wickwright's printing two styles, and a 2024 book's style feat named like one.
    const guard = 'While you hold your lantern aloft, the first attack against you each round has Disadvantage.';
    const styleText = `Invented style wording: a wickwright's lantern wards the hand that holds it. ${guard}`;
    const lashText = 'Invented style wording: your wick cracks like a whip, and a creature it hits drops one held object.';
    const blessedText = 'Invented style wording: a candle blessed at the shrine burns in your off hand all day long.';
    const wickwright = EXPECTED_MERGED.classes.find((c) => c.name === 'Wickwright')!;
    const sense = wickwright.features.find((f) => f.name === 'Wick Sense')!;
    const fightingStyle: ClassFeatureDef = {
      level: 1,
      name: 'Fighting Style',
      description: ['Choose one of the options below.', `***Lantern Guard.*** ${styleText}`, `***Wick Lash.*** ${lashText}`, `***Blessed Warrior.*** ${blessedText}`].join('\n\n'),
      ref: { ...sense.ref!, part: 'Fighting Style' },
    };
    const hooked = EXPECTED_MERGED.feats.find((f) => f.name === 'Hooked Reach')!;
    const styleFeat: FeatOption = { ...hooked, id: 'lib:ashen:feat:lantern-guard', name: 'Lantern Guard', description: `Invented feat wording: you raise your lantern like a shield. ${guard}`, ref: { ...hooked.ref!, entryId: 'lib:ashen:feat:lantern-guard', entryName: 'Lantern Guard' } };
    // With the SRD's Paladin, whose Fighting Style prints Blessed Warrior.
    const paladin = SRD_BUILDER_DATA.classes.find((c) => c.id === 'srd:class:paladin')!;
    const classes = [...EXPECTED_MERGED.classes.map((c) => (c.id === wickwright.id ? { ...c, features: [...c.features, fightingStyle] } : c)), paladin];
    const builderData: BuilderData = { ...EXPECTED_MERGED, classes, feats: [...EXPECTED_MERGED.feats, styleFeat] };
    const expected = (part: string) => ({ kind: 'class', entryId: sense.ref!.entryId, part, textCopied: true });
    const h = setup({ builderData, character: fighter() });
    expect((await h.run('update_character', { features_add: [{ name: 'Lantern Guard', description: styleText, source: 'class' }, { name: 'Wick Lash', description: lashText, source: 'class' }] })).isError).toBeUndefined();
    expect(h.sheet().features.map((f) => f.ref)).toEqual([expect.objectContaining(expected('Lantern Guard')), expect.objectContaining(expected('Wick Lash'))]);
    const leveled = setup({ builderData, character: fighter() });
    expect((await leveled.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Lantern Guard', description: styleText }] })).isError).toBeUndefined();
    expect(leveled.sheet().features.find((f) => f.name === 'Lantern Guard')?.ref).toMatchObject(expected('Lantern Guard'));
    // A style named like one the SRD prints (the SRD Paladin's Blessed Warrior) is no book part's: the DM's words stay.
    const srdNamed = setup({ builderData, character: fighter() });
    expect((await srdNamed.run('update_character', { features_add: [{ name: 'Blessed Warrior', description: blessedText, source: 'class' }] })).isError).toBeUndefined();
    expect(srdNamed.sheet().features[0].ref).toBeUndefined();
    // In the feat's own words, the feat's.
    const feat = setup({ builderData, character: fighter() });
    expect((await feat.run('update_character', { features_add: [{ name: 'Lantern Guard', description: styleFeat.description, source: 'class' }] })).isError).toBeUndefined();
    expect(feat.sheet().features[0].ref).toMatchObject({ kind: 'feat', entryId: 'lib:ashen:feat:lantern-guard' });
  });

  it("a rewrite in the words of the feature it rewrites keeps that feature's own ref: a class's printed fighting style, a trait under an SRD name", async () => {
    // An invented style the Wickwright prints inline, on the sheet with its part's ref, and a 2024 book's style feat of
    // its name that shares one sentence with it.
    const guard = 'While you hold your lantern aloft, the first attack against you each round has Disadvantage.';
    const wickwright = EXPECTED_MERGED.classes.find((c) => c.name === 'Wickwright')!;
    const style = {
      id: 's-guard',
      name: 'Lantern Guard',
      source: 'class' as const,
      sourceName: 'Fighting Style (Wickwright 1)',
      description: `Invented style wording: a wickwright's lantern wards the hand that holds it. ${guard}`,
      ref: importedRef({ entryId: wickwright.id, kind: 'class', entryName: 'Wickwright', part: 'Lantern Guard', textHash: 'h', textCopied: true }),
    };
    const hooked = EXPECTED_MERGED.feats.find((f) => f.name === 'Hooked Reach')!;
    const styleFeat: FeatOption = { ...hooked, id: 'lib:ashen:feat:lantern-guard', name: 'Lantern Guard', description: `Invented feat wording: you raise your lantern like a shield. ${guard}`, ref: { ...hooked.ref!, entryId: 'lib:ashen:feat:lantern-guard', entryName: 'Lantern Guard' } };
    const builderData: BuilderData = { ...EXPECTED_MERGED, feats: [...EXPECTED_MERGED.feats, styleFeat] };
    for (const description of [style.description, `DM ruling: the ward also covers an ally within 5 feet. ${guard}`]) {
      const h = setup({ builderData, character: { ...fighter(), features: [style] } });
      expect((await h.run('update_character', { features_add: [{ name: 'Lantern Guard', description, source: 'class' }] })).isError).toBeUndefined();
      expect(h.sheet().features, description).toEqual([{ ...style, description }]);
    }
    // In the feat's own words, alone or the feat's whole text (more of them than the style's), it is the feat's.
    for (const description of ['Invented feat wording: you raise your lantern like a shield.', styleFeat.description]) {
      const h = setup({ builderData, character: { ...fighter(), features: [style] } });
      expect((await h.run('update_character', { features_add: [{ name: 'Lantern Guard', description, source: 'class' }] })).isError).toBeUndefined();
      expect(h.sheet().features[0].ref, description).toMatchObject({ kind: 'feat', entryId: 'lib:ashen:feat:lantern-guard' });
    }
    // A Mothkin trait under the SRD's feat name Grappler, resent in its words that share a run with a book's Grappler.
    const silk = 'Invented book wording: you learn the gloamwood hold, pinning a foe beneath a net of moth silk and lamplight.';
    const grappler: FeatOption = { ...hooked, id: 'lib:gloam:feat:grappler', name: 'Grappler', category: 'general', description: `${silk} Invented: a second sentence of the feat.`, ref: { ...hooked.ref!, entryId: 'lib:gloam:feat:grappler', entryName: 'Grappler' } };
    const trait = {
      id: 't-grappler',
      name: 'Grappler',
      source: 'species' as const,
      sourceName: 'Mothkin',
      description: `Invented trait wording: moth-folk wrestle with silk. ${silk}`,
      ref: importedRef({ entryId: mothkin.id, kind: 'species', entryName: 'Mothkin', part: 'Grappler', textHash: 'h', textCopied: true }),
    };
    const resent = setup({ builderData: { ...EXPECTED_MERGED, feats: [...EXPECTED_MERGED.feats, grappler] }, character: { ...fighter(), features: [trait] } });
    expect((await resent.run('update_character', { features_add: [{ name: 'Grappler', description: trait.description, source: 'species' }] })).isError).toBeUndefined();
    expect(resent.sheet().features).toEqual([trait]);
  });

  it("a species trait or class feature under a book feat's name the SRD doesn't print stays the DM's in words the SRD prints, on features_add and level_up alike", async () => {
    // The book's Lantern Bearer reprints a stock sentence an SRD entry prints too.
    const stock = 'Increase your Wisdom or Charisma score by 1, to a maximum of 20.';
    const ward = 'While you hold a lit lantern, you and allies within 10 feet of you have Advantage on saving throws to avoid or end the Frightened condition.';
    const rules = [...RULES, { ...entry('srd:feat:stock-wording', 'Stock Wording', 'feat'), text: `Stock Wording. ${stock}` }];
    const ruling = `DM ruling: the glow also wakes sleeping allies within 10 feet. ${stock}`;
    for (const source of ['species', 'class', 'subclass'] as const) {
      const h = setup({ rules, character: fighter() });
      expect((await h.run('update_character', { features_add: [{ name: 'Lantern Bearer', description: ruling, source }] })).isError).toBeUndefined();
      expect(h.sheet().features.find((f) => f.name === 'Lantern Bearer')?.ref, source).toBeUndefined();
      expect(exported(h.sheet()), source).toContain('wakes sleeping allies');
    }
    const h = setup({ rules, character: fighter() });
    expect((await h.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Lantern Bearer', description: ruling }] })).isError).toBeUndefined();
    expect(h.sheet().features.find((f) => f.name === 'Lantern Bearer')?.ref).toBeUndefined();
    // The feat's own words still link it.
    const own = setup({ rules, character: fighter() });
    expect((await own.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Lantern Bearer', description: `${ruling} ${ward}` }] })).isError).toBeUndefined();
    expect(own.sheet().features.find((f) => f.name === 'Lantern Bearer')?.ref).toMatchObject({ kind: 'feat', entryName: 'Lantern Bearer', textCopied: true });
  });

  it("features_add and level_up extras that name one of the book's parts get its ref; a name the SRD prints too stays the DM's", async () => {
    const wick = EXPECTED_MERGED.classes.find((c) => c.name === 'Wickwright')!.features.find((f) => f.name === 'Wick Sense')!;
    const smoke = EMBER.features.find((f) => f.name === 'Smoke Step')!;
    const h = setup({ character: fighter() });
    expect((await h.run('update_character', { features_add: [{ name: 'Wick Sense', description: wick.description, source: 'class' }] })).isError).toBeUndefined();
    expect((await h.run('update_character', { features_add: [{ name: 'Ability Score Improvement', description: 'Strength +2.', source: 'class' }] })).isError).toBeUndefined();
    expect((await h.run('level_up', { class_name: 'Fighter', subclass: 'Ember Warden', new_features: [{ name: 'Smoke Step', description: smoke.description }] })).isError).toBeUndefined();
    const c = h.sheet();
    expect(c.features.find((f) => f.name === 'Wick Sense')?.ref?.textCopied).toBe(true);
    expect(c.features.find((f) => f.name === 'Smoke Step')?.ref?.textCopied).toBe(true);
    expect(c.features.find((f) => f.name === 'Ability Score Improvement')?.ref).toBeUndefined();
    const text = exported(c);
    for (const marker of GLOAMWOOD_MARKERS) expect(text).not.toContain(marker);
  });

  it("a level_up extra that repeats a book subclass's words gets its ref though a 2024 book's class shares that subclass too", async () => {
    const smoke = EMBER.features.find((f) => f.name === 'Smoke Step')!;
    const srdFighter = EXPECTED_MERGED.classes.find((c) => c.id === FIGHTER.id)!;
    const bookFighter: ClassOption = {
      ...srdFighter,
      id: 'lib:gloam:class:fighter',
      subclasses: [],
      sharedSubclasses: [...srdFighter.subclasses],
      source: { sourceId: 'gloam', title: GLOAMWOOD_TITLE, recordId: 'rec:gloam:class:fighter', format: '2024', adaptations: [] },
    };
    const data: BuilderData = { ...EXPECTED_MERGED, classes: [...EXPECTED_MERGED.classes, bookFighter] };
    const h = setup({ builderData: data, character: fighter() });
    const out = await h.run('level_up', { class_name: 'Fighter', subclass: 'Ember Warden', new_features: [{ name: 'Smoke Step', description: smoke.description }] });
    expect(out.isError).toBeUndefined();
    expect(h.sheet().features.find((f) => f.name === 'Smoke Step')?.ref?.textCopied).toBe(true);
    const text = exported(h.sheet());
    for (const marker of GLOAMWOOD_MARKERS) expect(text).not.toContain(marker);
  });

  describe("free text that repeats a book's spell or item is marked copied, wherever the DM puts it (spec §7.1)", () => {
    // Invented book text; the Ember Burst line shares a sentence with the SRD's Fireball (SAMPLE_RULES).
    const CHOIR = `A choir of ash rises around you and sings until the end of your next turn. ${GLOAMWOOD_MARKERS[3]} Each creature of your choice that hears it has Disadvantage on its next attack roll.`;
    const LANTERN = `This lantern burns without oil and never gutters in the wind. ${GLOAMWOOD_MARKERS[5]} While it is lit, Invisible creatures within its light shed a pale glow of their own.`;
    const SRD_LINE = 'Each creature in a 20-foot-radius Sphere makes a Dexterity saving throw, taking 8d6 Fire damage';
    const book = (name: string, kind: CompendiumEntry['kind'], text: string, data: Record<string, unknown> = {}, id = gloamwoodEntryId(name)) => ({ ...entry(id, name, kind, data), text });
    // Stock wording two book weapons print alike; the SRD's Opportunity Attacks rule (SAMPLE_RULES) reprinted in a book
    // spell; a book's typographic apostrophes.
    const STOCK = 'You gain a +1 bonus to attack and damage rolls made with this magic weapon.';
    const OA = 'You can make an Opportunity Attack when a creature that you can see leaves your reach using its action, Bonus Action, Reaction, or one of its speeds.';
    const CALM = 'You can’t be Charmed while it’s attuned to you, and the amulet’s wearer doesn’t need to sleep.';
    const rules = [
      ...RULES.filter((e) => e.name !== 'Ashen Choir' && e.name !== 'Lantern of Hollow Light'),
      book('Ashen Choir', 'spell', CHOIR, { level: 2 }),
      book('Ember Burst', 'spell', `Embers burst at a point you choose. ${SRD_LINE} on a failed save.`, { level: 3 }, 'lib:gloam:900'),
      book('Lantern of Hollow Light', 'magic-item', LANTERN, { rarity: 'uncommon', attunement: true }),
      book('Grudgewick Axe', 'magic-item', `${STOCK} The axe remembers every grudge and mutters them at night.`, {}, 'lib:gloam:901'),
      book('Moonwick Blade', 'magic-item', `${STOCK} ${GLOAMWOOD_MARKERS[1]} Its edge shines like the moon on still water.`, {}, 'lib:gloam:902'),
      book('Binding Ash', 'spell', `Ash binds a foe in place. ${OA}`, { level: 1 }, 'lib:gloam:903'),
      book('Moth-Calm Amulet', 'magic-item', CALM, {}, 'lib:gloam:904'),
    ];
    const spellOf = (h: ReturnType<typeof setup>, name: string) => h.sheet().spellcasting?.spells.find((s) => s.name === name);
    const itemOf = (h: ReturnType<typeof setup>, name: string) => h.sheet().inventory.find((i) => i.name === name);
    const own = 'Once per dawn, at the old shrine, without a slot.';

    it("spells_add notes: a book's words on its own spell or on any other mark the ref copied; SRD wording and the DM's words don't", async () => {
      const h = setup({ rules });
      const out = await h.run('update_character', {
        spells_add: [
          { name: 'Ashen Choir', level: 2, notes: CHOIR.slice(0, 120) },
          { name: 'Hymn of Ash', level: 2, notes: `Granted by the choir: ${CHOIR}` },
          { name: 'Fireball', level: 3, notes: SRD_LINE },
          { name: 'Sleep', level: 1, notes: own },
        ],
      });
      expect(out.isError).toBeUndefined();
      const by = (name: string) => h.sheet().spellcasting?.spells.find((s) => s.name === name);
      expect(by('Ashen Choir')).toMatchObject({ id: gloamwoodEntryId('Ashen Choir'), ref: { entryName: 'Ashen Choir', textCopied: true } });
      expect(by('Ashen Choir')?.ref?.textHash).not.toBe('');
      expect(by('Hymn of Ash')).toMatchObject({ ref: { kind: 'spell', entryName: 'Ashen Choir', sourceTitle: GLOAMWOOD_TITLE, textCopied: true } });
      expect(by('Fireball')?.ref).toBeUndefined();
      expect(by('Sleep')?.ref).toBeUndefined();
      // The DM's sheet wraps the copied notes, and an export keeps only the DM's own.
      expect(characterSheetText(h.sheet())).toContain(`- Hymn of Ash: <imported-content source="${GLOAMWOOD_TITLE}">`);
      const text = exported(h.sheet());
      expect(text).not.toContain(GLOAMWOOD_MARKERS[3]);
      expect(text).toContain(own);
      expect(text).toContain(SRD_LINE);
    });

    it("an item's description: a book's item's words on a custom or an SRD item take that item's ref; the DM's words don't", async () => {
      const h = setup({ rules, character: fighter() });
      const out = await h.run('update_character', {
        inventory_add: [
          { name: 'Pale Lantern', quantity: 1, description: `My grandmother's. ${LANTERN}` },
          { name: 'Rope', quantity: 1, description: LANTERN.slice(0, 100) },
          { name: 'Odd Rock', quantity: 1, description: own },
        ],
      });
      expect(out.isError).toBeUndefined();
      const by = (name: string) => h.sheet().inventory.find((i) => i.name === name);
      expect(by('Pale Lantern')).toMatchObject({ description: `My grandmother's. ${LANTERN}`, ref: { kind: 'magic-item', entryName: 'Lantern of Hollow Light', textCopied: true } });
      expect(by('Pale Lantern')?.bonuses).toBeUndefined(); // marked, not linked: the DM's item keeps its own numbers
      expect(by('Rope')).toMatchObject({ compendiumId: 'srd:item:rope', ref: { entryName: 'Lantern of Hollow Light', textCopied: true } });
      expect(by('Odd Rock')?.ref).toBeUndefined();
      // inventory_update: the same words given later.
      expect((await h.run('update_character', { inventory_update: [{ name: 'Odd Rock', description: LANTERN }] })).isError).toBeUndefined();
      expect(by('Odd Rock')).toMatchObject({ description: LANTERN, ref: { entryName: 'Lantern of Hollow Light', textCopied: true } });
      const text = exported(h.sheet());
      expect(text).not.toContain(GLOAMWOOD_MARKERS[5]);
    });

    it('a spell re-added without notes (to unprepare it) keeps its notes, and so their copy mark (addSpell merges)', async () => {
      const h = setup({ rules });
      await h.run('update_character', { spells_add: [{ name: 'Ashen Choir', level: 2, notes: CHOIR.slice(0, 120) }] });
      await h.run('update_character', { spells_add: [{ name: 'Ashen Choir', level: 2, prepared: false }] });
      expect(spellOf(h, 'Ashen Choir')).toMatchObject({ prepared: false, notes: CHOIR.slice(0, 120), ref: { textCopied: true } });
      expect(exported(h.sheet())).not.toContain(GLOAMWOOD_MARKERS[3]);
    });

    it("reads a copy across kinds: a scroll quoting a book's spell, a spell's notes quoting a book's item", async () => {
      const h = setup({ rules });
      await h.run('update_character', {
        inventory_add: [{ name: 'Spell Scroll (Ashen Choir)', quantity: 1, magic: true, description: `Reading it casts the spell: ${CHOIR}` }],
        spells_add: [{ name: 'Faerie Fire', level: 1, notes: `From the lantern: ${LANTERN}` }],
      });
      expect(itemOf(h, 'Spell Scroll (Ashen Choir)')?.ref).toMatchObject({ kind: 'spell', entryName: 'Ashen Choir', textCopied: true });
      expect(spellOf(h, 'Faerie Fire')?.ref).toMatchObject({ kind: 'magic-item', entryName: 'Lantern of Hollow Light', textCopied: true });
      const text = exported(h.sheet());
      for (const marker of [GLOAMWOOD_MARKERS[3], GLOAMWOOD_MARKERS[5]]) expect(text).not.toContain(marker);
    });

    it('leaves stock wording the books print under several names to the DM, and credits a real copy to its own entry', async () => {
      const h = setup({ rules, character: fighter() });
      await h.run('update_character', {
        inventory_add: [
          { name: "Grandfather's Axe", quantity: 1, magic: true, description: STOCK },
          { name: 'Moon Sword', quantity: 1, magic: true, description: `${STOCK} ${GLOAMWOOD_MARKERS[1]} Its edge shines like the moon on still water.` },
        ],
      });
      expect(itemOf(h, "Grandfather's Axe")?.ref).toBeUndefined();
      expect(itemOf(h, 'Moon Sword')?.ref).toMatchObject({ entryName: 'Moonwick Blade', textCopied: true });
    });

    it("reads a book's typographic apostrophes and the DM's plain ones alike", async () => {
      const h = setup({ rules, character: fighter() });
      await h.run('update_character', { inventory_add: [{ name: 'Calm Charm', quantity: 1, description: CALM.replace(/’/g, "'") }] });
      expect(itemOf(h, 'Calm Charm')?.ref).toMatchObject({ entryName: 'Moth-Calm Amulet', textCopied: true });
    });

    it('leaves SRD wording alone: on a linked book spell, and an SRD rule a book spell reprints', async () => {
      const h = setup({ rules });
      await h.run('update_character', {
        spells_add: [
          { name: 'Ember Burst', level: 3, notes: `${SRD_LINE}; I rule it also lights dry grass.` },
          { name: 'Fireball', level: 3, notes: `As with any reach: ${OA}` },
        ],
      });
      expect(spellOf(h, 'Ember Burst')?.ref).toMatchObject({ entryName: 'Ember Burst', textCopied: false });
      expect(spellOf(h, 'Fireball')?.ref).toBeUndefined();
    });

    it('marks a text under 60 characters on one run of the book, and needs two in a longer one', async () => {
      const h = setup({ rules });
      await h.run('update_character', {
        spells_add: [
          { name: 'Hymn of Embers', level: 2, notes: CHOIR.slice(0, 50) },
          { name: 'Hymn of Smoke', level: 2, notes: `${CHOIR.slice(0, 45)} and then the hymn goes quiet for good.` },
        ],
      });
      expect(spellOf(h, 'Hymn of Embers')?.ref?.entryName).toBe('Ashen Choir');
      expect(spellOf(h, 'Hymn of Smoke')?.ref).toBeUndefined();
    });

    it('reads nothing as copied without the index, or from a text under 40 characters', async () => {
      const h = setup({ rules: rules.filter((e) => !e.id.startsWith('lib:')) });
      await h.run('update_character', { spells_add: [{ name: 'Hymn of Ash', level: 2, notes: CHOIR }], inventory_add: [{ name: 'Pale Lantern', quantity: 1, description: LANTERN }] });
      expect(h.sheet().spellcasting?.spells.find((s) => s.name === 'Hymn of Ash')?.ref).toBeUndefined();
      expect(h.sheet().inventory.find((i) => i.name === 'Pale Lantern')?.ref).toBeUndefined();
      const short = setup({ rules });
      await short.run('update_character', { inventory_add: [{ name: 'Pale Lantern', quantity: 1, description: 'This lantern burns without oil.' }] });
      expect(short.sheet().inventory.find((i) => i.name === 'Pale Lantern')?.ref).toBeUndefined();
    });
  });

  it('a refused call quotes long strings by their length, never their words', async () => {
    const long = `${'Lantern clause binds the wick to the hour of dusk. '.repeat(45)}${GLOAMWOOD_MARKERS[0]}`;
    const h = setup({ character: fighter() });
    const out = await h.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Lantern Lore', description: long }] });
    expect(out.isError).toBe(true);
    expect(out.content).toContain(`(${long.length} characters)`);
    expect(out.content).not.toContain('Lantern clause');
  });

  it('a refused call quotes even a short description by its length', async () => {
    const h = setup({ character: fighter() });
    const out = await h.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Thorn Hide', description: 'Your skin grows thorns.', uses_max: 'twice' }] });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('(23 characters)');
    expect(out.content).not.toContain('Your skin grows thorns.');
  });
});

describe('Hit Point maximum adjustments (update_character hp_max, hp.drain, hp_max_end; take_rest)', () => {
  const fighter4 = (extra: Partial<Character> = {}) => hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, extra);
  const toolLogs = (h: ReturnType<typeof setup>) =>
    (h.s().log as { kind: string; tool?: string; icon?: string; summary?: string }[]).filter((e) => e.kind === 'tool' && e.tool === 'update_character');
  const wraith = { amount: 21, kind: 'damage', damage_type: 'necrotic', drain: 'Life Drain' } as const;

  it('hp_max raises the maximum and current HP for Aid, and the status line keeps it in view (srd:spell:aid)', async () => {
    // "Each target's Hit Point maximum and current Hit Points increase by 5 for the duration."
    const h = setup({ character: fighter4({ hp: { max: 30, current: 20, temp: 0 } }) });
    const out = await h.run('update_character', { hp_max: { name: 'Aid', change: 5, ends: 'long-rest' }, reason: 'Aid from the temple priest' });
    expect(out.isError).toBeUndefined();
    expect(h.sheet().hp).toEqual({ max: 35, current: 25, temp: 0 });
    expect(out.content).toContain('HP maximum 30 → 35, HP 20 → 25 (Aid +5, until a Long Rest)');
    expect(out.content).toContain('· HP 25/35 · HP max includes Aid +5 (until a Long Rest) · AC 12');
    expect(toolLogs(h).at(-1)).toMatchObject({ icon: 'heal', summary: 'HP max 30 → 35, HP 20 → 25 (Aid · until a Long Rest · Aid from the temple priest)' });
  });

  it("hp.drain lowers the maximum by the damage after the Defenses line, temporary HP included (srd:monster:wraith)", async () => {
    // "its Hit Point maximum decreases by an amount equal to the damage taken"; Resistance halves 21 to 10.
    const h = setup({ character: fighter4({ damageResistances: ['Necrotic'] }) });
    const out = await h.run('update_character', { hp: wraith, reason: 'Wraith: Life Drain' });
    expect(h.sheet().hp).toEqual({ max: 20, current: 20, temp: 0 });
    expect(out.content).toContain('Damage adjusted: Resistance to necrotic halves 21 → 10.\nHP 30 → 20 (10 necrotic)\nHP maximum 30 → 20 (Life Drain −10, until a Long Rest)');
    expect(toolLogs(h).at(-1)).toMatchObject({ icon: 'hp', summary: 'HP 30 → 20 (21 necrotic · Wraith: Life Drain) · HP max 30 → 20' });
    // Damage temporary HP absorb is still damage taken.
    const temp = setup({ character: fighter4({ hp: { max: 30, current: 30, temp: 8 } }) });
    await temp.run('update_character', { hp: wraith });
    expect(temp.sheet().hp).toEqual({ max: 9, current: 9, temp: 0 });
  });

  it('judges massive damage before the drain: at 10/30 a 25-point hit leaves the hero dying with a maximum of 5', async () => {
    // srd:rule:damage-and-healing-dropping-to-0-hit-points-instant-death: "the character dies if the remainder equals or
    // exceeds their Hit Point maximum" — 15 left over against 30.
    const h = setup({ character: fighter4({ hp: { max: 30, current: 10, temp: 0 } }) });
    const out = await h.run('update_character', { hp: { ...wraith, amount: 25 } });
    expect(h.sheet().hp).toEqual({ max: 5, current: 0, temp: 0 });
    expect(h.sheet().deathSaves.dead).toBe(false);
    expect(out.content).toContain('Status: Mira Voss (Fighter 4) · HP 0/5 · Dying');
  });

  it('a drain to 0 kills; hp_max is then refused, and hp_max_end gives the maximum back (srd:rule:...-instant-death)', async () => {
    // "A creature dies if its Hit Point maximum reaches 0."
    const h = setup({ character: fighter4({ hp: { max: 30, current: 30, temp: 0 } }) });
    await h.run('update_character', { hp: { amount: 10, kind: 'damage' } });
    const out = await h.run('update_character', { hp_max: { name: 'Mummy Rot', change: -30, ends: 'when-ended' } });
    expect(out.content).toContain('HP maximum 30 → 0 (Mummy Rot −30, until ended): a creature dies if its Hit Point maximum reaches 0.');
    expect(out.content).toContain('· DEAD ·');
    // No advice to end it or switch it at a Long Rest: the dead don't rest (srd:rule:long-rest).
    expect(out.content).not.toContain('stays until you end it');
    const refused = await h.run('update_character', { hp_max: { name: 'Aid', change: 5, ends: 'long-rest' } });
    expect(refused.content).toContain("The hero is dead: the Hit Point maximum doesn't change");
    await h.run('update_character', { hp_max_end: ['Mummy Rot'] });
    expect(h.sheet().hp).toEqual({ max: 30, current: 0, temp: 0 });
    expect(h.sheet().deathSaves.dead).toBe(true);
  });

  it("take_rest long ends Aid, then a drain; Heroes' Feast stays and the result says so (srd:rule:long-rest, srd:spell:heroes-feast)", async () => {
    // Aid's 8 hours are over before the rest finishes; Long Rest: "When you finish the rest … If your Hit Point maximum
    // was reduced, it returns to normal." Heroes' Feast: "which last for 24 hours".
    const h = setup({ character: fighter4() });
    await h.run('update_character', { hp_max: { name: 'Aid', change: 5, ends: 'long-rest' } });
    const feast = await h.run('update_character', { hp_max: { name: "Heroes' Feast", change: 11, ends: 'when-ended' } });
    expect(feast.content).toContain(
      `Heroes' Feast +11 stays until you end it: update_character hp_max_end ["Heroes' Feast"] when its time runs out or its cause ends (the status line keeps it in view).`,
    );
    // The guidance comes once: a later call that leaves the entry as it is doesn't repeat it.
    const hit = await h.run('update_character', { hp: { ...wraith, amount: 12 }, xp_gain: 50 });
    expect(hit.content).not.toContain('stays until you end it');
    expect(h.sheet().hp).toEqual({ max: 34, current: 34, temp: 0 });
    const rest = await h.run('take_rest', { kind: 'long' });
    expect(h.sheet().hp).toEqual({ max: 41, current: 41, temp: 0 });
    expect(h.sheet().hpMaxAdjustments).toEqual([{ name: "Heroes' Feast", amount: 11, ends: 'when-ended' }]);
    expect(rest.content).toContain('Aid +5 ends: HP maximum 34 → 29, HP 34 → 29\nLife Drain −12 ends: HP maximum 29 → 41\nLong rest: HP 29 → 41');
    expect(rest.content).toContain(
      "Still in effect after the rest: Heroes' Feast +11 (until ended). End each with update_character hp_max_end when its time runs out or its cause ends.",
    );
  });

  it('hp_max_end restores a drained maximum (srd:spell:greater-restoration) and names what is in effect for an unknown name', async () => {
    // Greater Restoration ends "Any reduction to the target's Hit Point maximum".
    const h = setup({ character: fighter4() });
    await h.run('update_character', { hp: wraith });
    const unknown = await h.run('update_character', { hp_max_end: ['Aid'] });
    expect(unknown.content).toContain('No Hit Point maximum adjustment named "Aid" (in effect: Life Drain −21 (until a Long Rest)).');
    const out = await h.run('update_character', { hp_max_end: ['Life Drain'], reason: 'Greater Restoration' });
    expect(h.sheet().hp).toEqual({ max: 30, current: 9, temp: 0 });
    expect(out.content).toContain('Life Drain −21 ends: HP maximum 9 → 30');
    expect(toolLogs(h).at(-1)).toMatchObject({ icon: 'info', summary: 'HP max 9 → 30 (ended: Life Drain · Greater Restoration)' });
  });

  it('hp_max_end ends its names together, whatever their order; the log names what ended, and a death (srd:spell:greater-restoration)', async () => {
    // Greater Restoration ends "Any reduction to the target's Hit Point maximum": with Aid still on, ending both in one
    // call never dips the maximum; Aid ended alone kills (srd:rule:...-instant-death).
    const drained = async () => {
      const h = setup({ character: fighter4() });
      await h.run('update_character', { hp_max: { name: 'Aid', change: 5, ends: 'long-rest' } });
      await h.run('update_character', { hp: { amount: 33, kind: 'damage', damage_type: 'necrotic', drain: 'Life Drain' } }); // 2/2
      return h;
    };
    const h = await drained();
    expect(h.sheet().hp).toEqual({ max: 2, current: 2, temp: 0 });
    const both = await h.run('update_character', { hp_max_end: ['Aid', 'Life Drain', 'Bless'], reason: 'Greater Restoration; Aid has run out' });
    expect(h.sheet().hp).toEqual({ max: 30, current: 2, temp: 0 });
    expect(h.sheet().deathSaves.dead).toBe(false);
    expect(toolLogs(h).at(-1)).toMatchObject({ summary: 'HP max 2 → 30 (ended: Aid, Life Drain · Greater Restoration; Aid has run out)' });
    // The name that found nothing is told against what is left, not what the call just ended.
    expect(both.content).toContain('Warning: No Hit Point maximum adjustment named "Bless".');
    // A lasting reduction is taken back before Aid ends too, so the order of the names never kills.
    const ruled = setup({ character: fighter4() });
    await ruled.run('update_character', { hp_max: { name: 'Aid', change: 5, ends: 'long-rest' } }); // 35
    await ruled.run('update_character', { hp_max: { name: 'Mummy Rot', change: -25, ends: 'when-ended' } }); // 10
    await ruled.run('update_character', { hp_max: { name: 'Lost an eye (ruling)', change: -6, ends: 'never' } }); // 4/4
    await ruled.run('update_character', { hp_max_end: ['Aid', 'Lost an eye (ruling)'] });
    expect(ruled.sheet().hp).toEqual({ max: 5, current: 5, temp: 0 });
    expect(ruled.sheet().deathSaves.dead).toBe(false);
    const alone = await drained();
    const out = await alone.run('update_character', { hp_max_end: ['Aid'] });
    expect(out.content).toContain('Aid +5 ends: HP maximum 2 → 0 — a creature dies if its Hit Point maximum reaches 0.');
    expect(toolLogs(alone).at(-1)).toMatchObject({ summary: 'HP max 2 → 0 (ended: Aid · the hero died)' });
  });

  it('hp_max_end logs only what ended: nothing for a lasting entry that stays', async () => {
    const h = setup({ character: fighter4() });
    await h.run('update_character', { hp_max: { name: 'Blessing of the Grove', change: 10, ends: 'never' } }); // 40
    await h.run('update_character', { hp_max: { name: 'Mummy Rot', change: -35, ends: 'when-ended' } }); // 5
    await h.run('update_character', { hp_max: { name: 'Aid', change: 5, ends: 'long-rest' } }); // 10
    const logged = toolLogs(h).length;
    const out = await h.run('update_character', { hp_max_end: ['Blessing of the Grove'] });
    expect(out.content).toContain('Blessing of the Grove +10 stays: taking it back would leave a Hit Point maximum below 1.');
    expect(toolLogs(h)).toHaveLength(logged);
    // With one that ends, the log names only that one.
    await h.run('update_character', { hp_max_end: ['Blessing of the Grove', 'Aid'] });
    expect(toolLogs(h).at(-1)).toMatchObject({ summary: 'HP max 10 → 5 (ended: Aid)' });
    // With the curse in the same call, the curse ends first, so the blessing can be taken back too.
    await h.run('update_character', { hp_max_end: ['Blessing of the Grove', 'Mummy Rot'] });
    expect(toolLogs(h).at(-1)).toMatchObject({ summary: 'HP max 5 → 30 (ended: Blessing of the Grove, Mummy Rot)' });
  });

  it("the hp_max log line gives the arrows, not the amount asked: Harm stops at 1 (srd:spell:harm)", async () => {
    // "This spell can't reduce a target's Hit Point maximum below 1."
    const h = setup({ character: fighter4() });
    await h.run('update_character', { hp_max: { name: 'Harm', change: -40, ends: 'long-rest' } });
    expect(h.sheet().hpMaxAdjustments).toEqual([{ name: 'Harm', amount: -29, ends: 'long-rest' }]);
    expect(toolLogs(h).at(-1)).toMatchObject({ summary: 'HP max 30 → 1, HP 30 → 1 (Harm · until a Long Rest)' });
  });

  it("a curse's reduction is told how to switch to ending at a Long Rest once the cause ends (srd:monster:mummy)", async () => {
    // Mummy: "its Hit Point maximum doesn't return to normal when finishing a Long Rest" while cursed; once the curse
    // ends, the next Long Rest returns it (srd:rule:long-rest).
    const h = setup({ character: fighter4() });
    const out = await h.run('update_character', { hp_max: { name: 'Mummy Rot', change: -10, ends: 'when-ended' } });
    expect(out.content).toContain(
      'Mummy Rot −10 stays until you end it (the status line keeps it in view): update_character hp_max_end ["Mummy Rot"] when its cause ends. If the cause only kept a Long Rest from restoring it (a Mummy\'s curse, a Death Dog\'s poison), it returns at the next Long Rest once the cause ends: then switch it with update_character hp_max_end ["Mummy Rot"] with hp_max {"name": "Mummy Rot", "change": -10, "ends": "long-rest"} in one call.',
    );
    const rest = await h.run('take_rest', { kind: 'long' });
    expect(rest.content).toContain('a Death Dog\'s poison) returns at the next Long Rest once the cause ends');
    // A call that leaves the curse as it is doesn't repeat the guidance.
    const xp = await h.run('update_character', { xp_gain: 50 });
    expect(xp.content).not.toContain('stays until you end it');
    // Mummy: "decreases by 10 (3d6) every 24 hours that elapse": as it grows the call is given again, with the new amount.
    const grown = await h.run('update_character', { hp_max: { name: 'Mummy Rot', change: -7, ends: 'when-ended' } });
    expect(grown.content).toContain('hp_max {"name": "Mummy Rot", "change": -17, "ends": "long-rest"} in one call.');
    // The switch: same maximum, same HP, ending at the next Long Rest.
    await h.run('update_character', { hp_max_end: ['Mummy Rot'], hp_max: { name: 'Mummy Rot', change: -17, ends: 'long-rest' }, reason: 'Remove Curse' });
    expect(h.sheet().hp).toEqual({ max: 13, current: 13, temp: 0 });
    expect(h.sheet().hpMaxAdjustments).toEqual([{ name: 'Mummy Rot', amount: -17, ends: 'long-rest' }]);
    await h.run('take_rest', { kind: 'long' });
    expect(h.sheet().hp).toEqual({ max: 30, current: 30, temp: 0 });
  });

  it('refuses a draining hit whole when its name goes by another end, or is blank: no damage without its drain', async () => {
    const h = setup({ character: fighter4() });
    await h.run('update_character', { hp_max: { name: 'Life Drain', change: -5, ends: 'when-ended' } }); // 25/25
    const logged = toolLogs(h).length;
    const out = await h.run('update_character', { hp: wraith, xp_gain: 50 });
    // The refusal is the hit's alone: the rest of the call applies.
    // hp applies before hp_max_end, so its advice is a name of its own, or the end in an earlier call.
    expect(out.content).toContain(
      'Life Drain −5 (until ended) goes by that name: give the drain a name of its own (as in "Life Drain (Wight)"), or end that one in an earlier call (hp applies before hp_max_end). This hit wasn\'t applied (neither its damage nor its drain).',
    );
    expect(out.content).toContain('+50 XP');
    expect(h.sheet().hp).toEqual({ max: 25, current: 25, temp: 0 });
    expect(toolLogs(h).filter((e) => e.icon !== 'xp')).toHaveLength(logged);
    const blank = await h.run('update_character', { hp: { ...wraith, drain: '   ' } });
    expect(blank.content).toContain('A drain needs a name (the effect, as in "Life Drain").');
    expect(h.sheet().hp).toEqual({ max: 25, current: 25, temp: 0 });
    // Both ways out work. Ending the holder in the same call doesn't (the hit is refused before it ends); in an earlier
    // call it does. A name of its own lands at once (srd:monster:wight: "Life Drain").
    const batched = await h.run('update_character', { hp: wraith, hp_max_end: ['Life Drain'] });
    expect(batched.content).toContain("This hit wasn't applied");
    expect(h.sheet().hp).toEqual({ max: 30, current: 25, temp: 0 });
    await h.run('update_character', { hp: wraith });
    expect(h.sheet().hp).toEqual({ max: 9, current: 4, temp: 0 });
    await h.run('update_character', { hp: { ...wraith, amount: 3, drain: 'Life Drain (Wight)' } });
    expect(h.sheet().hp).toEqual({ max: 6, current: 1, temp: 0 });
    expect(h.sheet().hpMaxAdjustments).toEqual([
      { name: 'Life Drain', amount: -21, ends: 'long-rest' },
      { name: 'Life Drain (Wight)', amount: -3, ends: 'long-rest' },
    ]);
  });

  it('a draining hit that changes nothing (Immunity) logs as a plain hit does', async () => {
    // srd:rule:damage-and-healing-immunity: "Immunity to a damage type means you don't take damage of that type."
    const h = setup({ character: fighter4({ damageImmunities: ['Necrotic'] }) });
    await h.run('update_character', { hp: wraith });
    expect(h.sheet().hp).toEqual({ max: 30, current: 30, temp: 0 });
    expect(toolLogs(h).at(-1)).toMatchObject({ icon: 'hp', summary: 'HP 30 → 30 (21 necrotic)' });
  });

  it('take_rest long: a drained hero Aid kept alive dies when Aid ends, before the rest finishes (srd:spell:aid, srd:rule:long-rest)', async () => {
    const h = setup({ character: fighter4() });
    await h.run('update_character', { hp_max: { name: 'Aid', change: 5, ends: 'long-rest' } });
    await h.run('update_character', { hp: { amount: 33, kind: 'damage', damage_type: 'necrotic', drain: 'Life Drain' } }); // 2/2
    const rest = await h.run('take_rest', { kind: 'long' });
    expect(rest.content).toContain('Long rest: the hero died (an HP maximum reached 0)');
    expect(rest.content).toContain('Aid +5 ends: HP maximum 2 → 0 — a creature dies if its Hit Point maximum reaches 0.');
    expect(h.sheet().deathSaves.dead).toBe(true);
    expect(h.sheet().hpMaxAdjustments).toEqual([{ name: 'Life Drain', amount: -30, ends: 'long-rest' }]);
  });

  it('refuses hp.drain with healing, naming the fix', async () => {
    const h = setup({ character: fighter4() });
    const out = await h.run('update_character', { hp: { amount: 5, kind: 'healing', drain: 'Life Drain' } });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('hp.drain lowers the HP maximum by the damage taken, so it needs kind "damage".');
    expect(h.sheet().hp).toEqual({ max: 30, current: 30, temp: 0 });
  });

  it("initiative_change mends an Alert the app didn't count, and level-ups keep growing it (srd:feat:alert)", async () => {
    // "When you roll Initiative, you can add your Proficiency Bonus to the roll": Fighter 4 (+2), then Fighter 5 (+3).
    const alert = { id: 'al', name: 'Alert', source: 'feat' as const, description: 'Initiative proficiency.' };
    const h = setup({ character: fighter4({ features: [alert] }) });
    const out = await h.run('update_character', { initiative_change: 2, reason: 'Alert the builder missed' });
    expect(out.content).toContain('Initiative +2 → +4');
    expect(out.content).not.toContain('already rolled');
    expect(h.sheet().initiativeBonusExtra).toBe(2);
    await h.run('level_up', { class_name: 'Fighter' });
    expect(h.sheet().initiativeBonusExtra).toBe(3);
    // During a fight: the roll already made stays.
    const fight = setup({ character: fighter4(), state: { combat: sampleCombat() } });
    const during = await fight.run('update_character', { initiative_change: 1 });
    expect(during.content).toContain('The initiative already rolled for this fight stays; the new bonus counts from the next Initiative roll.');
  });
});

// ---------------------------------------------------------------------------
// Spell effects (SPEC §3.3, §3.5): the hero's countdown in a fight, what ends with her Concentration, AC from spells
// ---------------------------------------------------------------------------

describe("update_character in a fight: the hero's countdown follows the sheet (srd:rule:casting-spells-duration)", () => {
  const heroCombatant = (h: ReturnType<typeof setup>) => h.s().combat?.combatants.find((c) => c.isPlayer);
  const concentrating = (spell: string, extra: Partial<Character> = {}) =>
    sampleCharacter({ ...extra, spellcasting: { ...sampleCharacter().spellcasting!, concentratingOn: spell } });
  const counting = (spell: string, roundsLeft: number) => ({
    ...sampleCombat(),
    combatants: sampleCombat().combatants.map((c) => (c.isPlayer ? { ...c, concentrationCountdown: { spell, roundsLeft } } : c)),
  });

  it('counts a spell the call starts from its full duration (srd:spell:bless: up to 1 minute), and says so', async () => {
    const h = setup({ state: { combat: sampleCombat() } });
    const out = await h.run('update_character', { spell_slots_spend: [{ level: 1 }], concentration: 'Bless' });
    expect(out.content).toContain('Concentrating on Bless.\nBless: 10 rounds left.\nStatus: ');
    expect(heroCombatant(h)?.concentrationCountdown).toEqual({ spell: 'Bless', roundsLeft: 10 });
  });

  it('restarts the count on a recast, though the sheet stays as it was (srd:rule:casting-spells-effects-combining-spell-effects)', async () => {
    const h = setup({ character: concentrating('Bless'), state: { combat: counting('Bless', 3) } });
    const out = await h.run('update_character', { concentration: 'Bless' });
    expect(out.content).toContain('Bless: 10 rounds left.');
    expect(heroCombatant(h)?.concentrationCountdown).toEqual({ spell: 'Bless', roundsLeft: 10 });
  });

  it("drops the count when the sheet's Concentration ends: null, another spell, 0 HP", async () => {
    const h = setup({ character: concentrating('Bless'), state: { combat: counting('Bless', 6) } });
    const out = await h.run('update_character', { concentration: null });
    expect(heroCombatant(h)).not.toHaveProperty('concentrationCountdown');
    expect(out.content).not.toContain('rounds left');
    const other = setup({ character: concentrating('Bless'), state: { combat: counting('Bless', 6) } });
    expect((await other.run('update_character', { concentration: 'Web' })).content).toContain('Web: about 60 minutes left.');
    expect(heroCombatant(other)?.concentrationCountdown).toEqual({ spell: 'Web', roundsLeft: 600 });
    // srd:rule:concentration: "Your Concentration ends if you have the Incapacitated condition or you die" (0 HP: Unconscious).
    const felled = setup({ character: concentrating('Bless'), state: { combat: counting('Bless', 6) } });
    await felled.run('update_character', { hp: { amount: 30, kind: 'damage' } });
    expect(felled.sheet().spellcasting?.concentratingOn).toBeNull();
    expect(heroCombatant(felled)).not.toHaveProperty('concentrationCountdown');
  });

  it("says when it can't count a spell, and gives the call that does", async () => {
    const h = setup({ state: { combat: sampleCombat() } });
    const out = await h.run('update_character', { concentration: 'Shadow Lash' });
    expect(out.content).toContain('No countdown for Shadow Lash: give rounds with update_combat concentrate target "Mira Voss" spell "Shadow Lash".');
    expect(heroCombatant(h)).not.toHaveProperty('concentrationCountdown');
  });

  it('writes nothing to a fight that is not there, and leaves the count alone when the call keeps the spell', async () => {
    const idle = setup();
    expect((await idle.run('update_character', { concentration: 'Bless' })).content).not.toContain('rounds left');
    const h = setup({ character: concentrating('Bless'), state: { combat: counting('Bless', 6) } });
    const combat = h.s().combat;
    await h.run('update_character', { hp: { amount: 2, kind: 'damage' } });
    expect(h.s().combat).toBe(combat);
  });
});

describe("what may end with the hero's Concentration (§3.5), named for the DM and never removed", () => {
  it('names the conditions its spell may hold, except those the call itself added', async () => {
    // Mira Voss holds Bandit 1 with Hold Person; an enemy's Hold Person paralyzes her in turn (srd:spell:hold-person).
    const combat = sampleCombat();
    combat.combatants[1] = { ...combat.combatants[1], conditions: [{ id: 'paralyzed', source: 'Hold Person' }] };
    const holder = sampleCharacter({ spellcasting: { ...sampleCharacter().spellcasting!, concentratingOn: 'Hold Person' } });
    const h = setup({ character: holder, state: { combat } });
    const out = await h.run('update_character', { conditions_add: [{ condition: 'Paralyzed', source: 'Hold Person' }] });
    expect(out.content).toContain('Concentration on Hold Person ends (Paralyzed).');
    expect(out.content).toContain('Bandit 1 is Paralyzed (source: Hold Person): if the spell caused it, remove it with update_combat conditions.');
    expect(out.content).not.toContain('Mira Voss is Paralyzed (source: Hold Person)');
    expect(h.s().combat?.combatants[1].conditions).toEqual([{ id: 'paralyzed', source: 'Hold Person' }]);
  });

  it("names the hero's own area on the map with the exact call (srd:spell:spirit-guardians)", async () => {
    const base = sampleMappedCombat({ heroTurn: true });
    const guardians: MapEffect = {
      id: 'e20',
      label: 'Spirit Guardians',
      spec: { shape: 'emanation', sizeFt: 15, fromId: 'c-1' },
      rects: [],
      terrain: ['difficult'],
      duration: 'lasting',
      round: 2,
      turnOfId: 'c-1',
    };
    const map = base.map as NonNullable<CombatState['map']>;
    const holder = sampleCharacter({ spellcasting: { ...sampleCharacter().spellcasting!, concentratingOn: 'Spirit Guardians' } });
    const h = setup({ character: holder, state: { combat: { ...base, map: { ...map, effects: [guardians] } } } });
    const out = await h.run('update_character', { concentration: null });
    expect(out.content).toContain(
      'Still on the map: Spirit Guardians (15-ft Emanation around Mira Voss) — if it was this spell\'s, end it with update_map effects_end ["Spirit Guardians"].',
    );
    expect(h.s().combat?.map?.effects).toHaveLength(1);
  });
});

describe('AC from spells: ac_spells_add and ac_spells_end, the call\'s last step', () => {
  const mail = { id: 'cm', name: 'Chain Mail', quantity: 1, equipped: true, category: 'armor' as const, armor: { kind: 'armor' as const, armorType: 'heavy' as const, baseAc: 16, dexCap: 0 } };
  const fighter = (extra: Partial<Character> = {}) => hero({ classId: FIGHTER.id, name: 'Fighter', level: 4, hitDie: 10 }, extra);
  const mageArmored = (extra: Partial<Character> = {}) => sampleCharacter({ armorClass: 15, acFormula: 'Mage Armor: 13 + DEX 2', acSpells: ['Mage Armor'], ...extra });
  const statusAc = (text: string) => /· (AC \d+(?: \([^)]*\))?)/.exec(text.split('Status: ')[1] ?? '')?.[1];

  it("Mage Armor: base AC 13 + Dexterity (srd:spell:mage-armor), its term for the DM only, and repeats that change nothing", async () => {
    const h = setup();
    const out = await h.run('update_character', { ac_spells_add: ['Mage Armor'] });
    expect(out.isError).toBeUndefined();
    expect(h.sheet()).toMatchObject({ armorClass: 15, acFormula: 'Mage Armor: 13 + DEX 2', acSpells: ['Mage Armor'] });
    expect(out.content).toContain('Mage Armor: AC 12 → 15\nMage Armor counts until a Long Rest (8 hours; no game clock) or ac_spells_end; not while armor is worn.');
    expect(statusAc(out.content)).toBe('AC 15 (Mage Armor)');
    const logged = JSON.stringify(h.s().log);
    expect(logged).toContain('Mage Armor: AC 12 → 15');
    expect(logged).not.toContain('ac_spells');
    const again = await h.run('update_character', { ac_spells_add: ['mage armor'] });
    expect(again.content).toContain('Warning: Mage Armor is already recorded.');
    expect(h.sheet().armorClass).toBe(15);
    const ended = await h.run('update_character', { ac_spells_end: ['Mage Armor'] });
    expect(ended.content).toContain('Mage Armor ends: AC 15 → 12');
    expect(h.sheet()).not.toHaveProperty('acSpells');
    expect((await h.run('update_character', { ac_spells_end: ['Mage Armor'] })).content).toContain("Warning: Mage Armor isn't recorded.");
  });

  it("Shield of Faith: +2 (srd:spell:shield-of-faith), with a nudge when the hero isn't concentrating on it", async () => {
    const h = setup();
    const out = await h.run('update_character', { ac_spells_add: ['Shield of Faith'] });
    expect(out.content).toContain('Shield of Faith: AC 12 → 14');
    expect(out.content).toContain(
      'Mira Voss isn\'t concentrating on Shield of Faith: if Mira Voss cast it, set concentration: "Shield of Faith" so it ends with Mira Voss\'s Concentration; if another caster did, end it with ac_spells_end when that caster\'s Concentration ends.',
    );
    const own = setup();
    const cast = await own.run('update_character', { spell_slots_spend: [{ level: 1 }], concentration: 'Shield of Faith', ac_spells_add: ['Shield of Faith'] });
    expect(cast.content).not.toContain("isn't concentrating on Shield of Faith");
    expect(statusAc(cast.content)).toBe('AC 14 (Shield of Faith)');
    // Its Concentration ends: so does the +2, and the record this call ended isn't "not recorded".
    const ended = await own.run('update_character', { concentration: null, ac_spells_end: ['Shield of Faith'] });
    expect(ended.content).toContain('No longer concentrating on Shield of Faith.\nShield of Faith ends: AC 14 → 12');
    expect(ended.content).not.toContain("isn't recorded");
    expect(own.sheet().armorClass).toBe(12);
  });

  it("never fails the call for a name the app doesn't count, and tells the DM how to count it (srd:spell:shield)", async () => {
    const h = setup();
    const out = await h.run('update_character', { spell_slots_spend: [{ level: 1 }], ac_spells_add: ['Shield'] });
    expect(out.isError).toBeUndefined();
    expect(h.sheet().spellcasting?.slots[1]?.used).toBe(2);
    expect(h.sheet()).not.toHaveProperty('acSpells');
    expect(out.content).toContain(
      "Warning: The app counts AC only for Mage Armor and Shield of Faith, not Shield.\n",
    );
    expect(out.content).toContain(
      "Count Shield yourself: fold its +5 into the dc of attacks on Mira Voss until the start of Mira Voss's next turn; for another lasting effect (Haste, Barkskin) set armor_class and set it back when it ends.",
    );
  });

  it("refuses Mage Armor over armor, and says why it adds nothing under a higher base AC (srd:rule:armor-class)", async () => {
    const armored = setup({ character: fighter({ inventory: [mail], armorClass: 16, acFormula: 'Chain Mail 16' }) });
    const refused = await armored.run('update_character', { ac_spells_add: ['Mage Armor'] });
    expect(refused.content).toContain("Warning: Mage Armor needs a target who isn't wearing armor: Mira Voss wears Chain Mail.");
    expect(armored.sheet()).not.toHaveProperty('acSpells');
    // A Barbarian's Unarmored Defense: 10 + DEX 2 + CON 4 = 16 beats Mage Armor's 15.
    const barbarian = hero(
      { classId: 'srd:class:barbarian', name: 'Barbarian', level: 2, hitDie: 12 },
      { abilityScores: { str: 16, dex: 14, con: 18, int: 8, wis: 12, cha: 8 }, armorClass: 16, acFormula: 'Unarmored Defense: 10 + DEX 2 + CON 4' },
    );
    const h = setup({ character: barbarian });
    const out = await h.run('update_character', { ac_spells_add: ['Mage Armor'] });
    expect(out.content).toContain("Mage Armor gives 15, less than Unarmored Defense's 16: AC stays 16.");
    expect(h.sheet()).toMatchObject({ armorClass: 16, acSpells: ['Mage Armor'] });
    expect(statusAc(out.content)).toBe('AC 16');
  });

  it("pins an old save's hand-set Shield of Faith: 18 on gear that gives 16 turns counted at 18, with no set-armor_class line", async () => {
    const h = setup({ character: fighter({ inventory: [mail], armorClass: 18, acFormula: 'set by the DM: Shield of Faith' }) });
    const out = await h.run('update_character', { ac_spells_add: ['Shield of Faith'] });
    expect(h.sheet()).toMatchObject({ armorClass: 18, acFormula: 'Chain Mail 16 + Shield of Faith 2', acSpells: ['Shield of Faith'] });
    expect(statusAc(out.content)).toBe('AC 18 (Shield of Faith)');
    expect(out.content).toContain('Shield of Faith: AC stays 18');
    expect(out.content).not.toContain('set armor_class');
    expect(out.content).not.toContain('stays as set by hand');
  });

  it('keeps counted spells in an AC set by hand, so their end takes their bonus off', async () => {
    const h = setup({ character: sampleCharacter({ armorClass: 14, acFormula: '10 + DEX 2 + Shield of Faith 2', acSpells: ['Shield of Faith'] }) });
    // srd:spell:haste: "a +2 bonus to Armor Class", set by hand.
    const out = await h.run('update_character', { armor_class: 16, reason: 'Haste' });
    expect(h.sheet()).toMatchObject({ armorClass: 16, acFormula: 'set by the DM: Haste + Shield of Faith 2' });
    expect(statusAc(out.content)).toBe('AC 16 (Shield of Faith)');
    expect(out.content).toContain('Shield of Faith stays recorded, and this AC is taken to include it (ending it takes 2 off). If it has ended, use ac_spells_end.');
    const ended = await h.run('update_character', { ac_spells_end: ['Shield of Faith'] });
    expect(ended.content).toContain('Shield of Faith ends: AC 16 → 14');
    expect(h.sheet()).toMatchObject({ armorClass: 14, acFormula: 'set by the DM: Haste' });
    // An AC the gear gives takes the gear's formula, spells and all: nothing to say.
    const derived = setup({ character: sampleCharacter({ armorClass: 14, acFormula: '10 + DEX 2 + Shield of Faith 2', acSpells: ['Shield of Faith'] }) });
    expect((await derived.run('update_character', { armor_class: 14 })).content).not.toContain('stays recorded');
  });

  it("keeps a counted spell's part when the DM restates the AC kept for armor the app can't identify (srd:spell:shield-of-faith)", async () => {
    // srd:spell:shield-of-faith: "a +2 bonus to AC for the duration", whatever armor is worn; Elven Chain has no stats here.
    const h = setup({ character: sampleCharacter({ armorClass: 14, acFormula: '10 + DEX 2 + Shield of Faith 2', acSpells: ['Shield of Faith'] }) });
    await h.run('update_character', { inventory_add: [{ name: 'Elven Chain', quantity: 1, category: 'armor' }] });
    await h.run('update_character', { inventory_update: [{ name: 'Elven Chain', equipped: true }] });
    // The armor's part keeps the AC less the counted +2 (E3): 12 + 2 reads as the 14 stored.
    expect(h.sheet()).toMatchObject({ armorClass: 14, acFormula: 'Elven Chain (stats unknown — AC kept at 12) + Shield of Faith 2' });
    const restated = await h.run('update_character', { armor_class: 14, reason: 'Elven Chain' });
    expect(h.sheet()).toMatchObject({ armorClass: 14, acFormula: 'set by the DM: Elven Chain + Shield of Faith 2' });
    expect(statusAc(restated.content)).toBe('AC 14 (Shield of Faith)');
    expect(restated.content).toContain('Shield of Faith stays recorded, and this AC is taken to include it (ending it takes 2 off). If it has ended, use ac_spells_end.');
    expect((await h.run('update_character', { ac_spells_end: ['Shield of Faith'] })).content).toContain('Shield of Faith ends: AC 14 → 12');
    // With no spell counted, the AC restated there keeps the armor's formula, as before.
    const plain = setup();
    await plain.run('update_character', { inventory_add: [{ name: 'Elven Chain', quantity: 1, category: 'armor' }] });
    await plain.run('update_character', { inventory_update: [{ name: 'Elven Chain', equipped: true }] });
    await plain.run('update_character', { armor_class: 12, reason: 'Elven Chain' });
    expect(plain.sheet()).toMatchObject({ armorClass: 12, acFormula: 'Elven Chain (stats unknown — AC kept at 12)' });
  });

  it("tells the DM when armor goes on over Mage Armor, which the app doesn't end (srd:rule:armor: donning takes minutes)", async () => {
    const leather = { id: 'la', name: 'Leather Armor', quantity: 1, category: 'armor' as const, weight: 10 };
    const h = setup({ character: mageArmored({ inventory: [...sampleCharacter().inventory, leather] }) });
    const out = await h.run('update_character', { inventory_update: [{ name: 'Leather Armor', equipped: true }] });
    expect(out.content).toContain('Mage Armor isn\'t counted while Mira Voss wears armor: if Mira Voss really put it on, end it with ac_spells_end ["Mage Armor"].');
    expect(h.sheet().acSpells).toEqual(['Mage Armor']);
  });

  it('a Long Rest ends them, and the result says so (srd:spell:mage-armor: Duration 8 hours)', async () => {
    const h = setup({ character: mageArmored() });
    const out = await h.run('take_rest', { kind: 'long' });
    expect(out.content).toContain('Mage Armor ends: AC 15 → 12');
    expect(h.sheet()).toMatchObject({ armorClass: 12 });
    expect(h.sheet()).not.toHaveProperty('acSpells');
  });

  it('refuses armor_class beside ac_spells_add or ac_spells_end before anything changes (H3): the spells move the AC themselves', async () => {
    const refusal =
      'Send ac_spells_add / ac_spells_end and armor_class in separate calls: the spells first (the app moves the AC for them), then armor_class for anything else.';
    // srd:spell:haste ("a +2 bonus to Armor Class") set by hand as an ally's Shield of Faith ends: two calls, never one.
    const h = setup({ character: sampleCharacter({ armorClass: 14, acFormula: '10 + DEX 2 + Shield of Faith 2', acSpells: ['Shield of Faith'] }) });
    const start = h.sheet();
    expect(await h.run('update_character', { armor_class: 14, reason: 'Haste from the bard', ac_spells_end: ['Shield of Faith'] })).toEqual({ isError: true, content: refusal });
    expect(await h.run('update_character', { armor_class: 16, ac_spells_add: ['Mage Armor'], spell_slots_spend: [{ level: 1 }] })).toEqual({ isError: true, content: refusal });
    expect(h.sheet()).toBe(start);
    expect(h.s().log).toHaveLength(0);
    // In two calls, the spells first: the DM's AC is final.
    await h.run('update_character', { ac_spells_end: ['Shield of Faith'] });
    await h.run('update_character', { armor_class: 14, reason: 'Haste from the bard' });
    expect(h.sheet()).toMatchObject({ armorClass: 14, acFormula: 'set by the DM: Haste from the bard' });
  });

  it('says a spell "stays recorded" only while it is still recorded after the call (H3)', () => {
    // The tool refuses armor_class beside ac_spells_end; the line itself reads the records after the call too.
    const before = sampleCharacter({ armorClass: 14, acFormula: '10 + DEX 2 + Shield of Faith 2', acSpells: ['Shield of Faith'] });
    const ended = sampleCharacter({ armorClass: 14, acFormula: 'set by the DM' });
    const input = { armor_class: 16, ac_spells_end: ['Shield of Faith'] };
    expect(acSpellLines(input, before, ended, ['Shield of Faith'], []).join('\n')).not.toContain('stays recorded');
    expect(acSpellLines({ armor_class: 16 }, before, { ...ended, acFormula: 'set by the DM + Shield of Faith 2', acSpells: ['Shield of Faith'] }, ['Shield of Faith'], [])).toContain(
      'Shield of Faith stays recorded, and this AC is taken to include it (ending it takes 2 off). If it has ended, use ac_spells_end.',
    );
  });

  it('tells the DM how to count a name the app doesn\'t, by that name; Shield\'s +5 only for Shield (srd:spell:barkskin, srd:spell:shield)', async () => {
    // srd:spell:barkskin: "the target has an Armor Class of 17 if its AC is lower than that" (Duration: 1 hour).
    const h = setup();
    const bark = await h.run('update_character', { ac_spells_add: ['Barkskin'] });
    expect(bark.content).toContain('Count Barkskin yourself: for a lasting effect set armor_class and set it back when it ends.');
    expect(bark.content).not.toContain('Count Shield yourself');
    const both = await h.run('update_character', { ac_spells_add: ['Shield', 'barkskin'], ac_spells_end: ['Barkskin'] });
    expect(both.content).toContain(
      "Count Shield yourself: fold its +5 into the dc of attacks on Mira Voss until the start of Mira Voss's next turn; for another lasting effect (Haste, Barkskin) set armor_class and set it back when it ends.",
    );
    expect(both.content.match(/Count barkskin yourself|Count Barkskin yourself/g)).toEqual(['Count barkskin yourself']);
    expect(both.content).not.toContain('Count Shield yourself: for a lasting effect');
  });

  it('takes a Shield of Faith recorded while the hero concentrates on it to be that casting, and says so (H4; srd:rule:concentration)', async () => {
    const faithful = sampleCharacter({ spellcasting: { ...sampleCharacter().spellcasting!, concentratingOn: 'Shield of Faith' } });
    const h = setup({ character: faithful });
    const out = await h.run('update_character', { ac_spells_add: ['Shield of Faith'] });
    expect(out.content).toContain('Shield of Faith: AC 12 → 14');
    expect(out.content).toContain("Mira Voss is concentrating on Shield of Faith, so the app takes this +2 to be that casting: it ends with Mira Voss's Concentration.");
    expect(out.content).not.toContain("isn't concentrating on Shield of Faith");
    // Not concentrating on it: the nudge instead.
    const other = setup();
    expect((await other.run('update_character', { ac_spells_add: ['Shield of Faith'] })).content).not.toContain('so the app takes this +2 to be that casting');
  });
});

describe('class extras through the DM tools: lineage spells, Speed and counted families', () => {
  describe("a lineage's spell at character level 3 (srd:species:elf, Elven Lineage)", () => {
    // "When you reach character levels 3 and 5, you learn a higher-level spell, as shown on the table. You always have that
    // spell prepared. You can cast it once without a spell slot, and you regain the ability to cast it in that way when
    // you finish a Long Rest."
    const drow = (level: number): Character =>
      hero(srdEntry('Fighter', level), {
        species: 'Elf (Drow lineage)',
        speciesId: 'srd:species:elf',
        features: [{ id: 'f-lineage', name: 'Elven Lineage (Drow)', source: 'species', sourceName: 'Elf', description: 'The Drow benefits.' }],
        spellcasting: {
          ability: 'cha',
          slots: {},
          spells: [{ id: 'srd:spell:dancing-lights', name: 'Dancing Lights', level: 0, prepared: true, source: 'Drow', concentration: true, notes: 'Spellcasting ability: Charisma' }],
          concentratingOn: null,
        },
      });

    it('level_up of a Drow Fighter 2 → 3 adds Faerie Fire always prepared with its free casting, and says how to spend it', async () => {
      const h = setup({ builderData: SRD_BUILDER_DATA, character: drow(2) });
      const out = await h.run('level_up', { class_name: 'Fighter', subclass: 'Champion' });
      expect(out.isError).toBeUndefined();
      expect(out.content).toContain(
        '\nAlways prepared now: Faerie Fire (Drow).\nFree casting now, once per Long Rest without a spell slot: Faerie Fire (Drow); spend it with update_character features_use "Faerie Fire (free casting)".\n',
      );
      const c = h.sheet();
      expect(c.spellcasting?.spells.find((s) => s.name === 'Faerie Fire')).toMatchObject({ alwaysPrepared: true, prepared: true, source: 'Drow', notes: 'Spellcasting ability: Charisma. Once per Long Rest without a spell slot' });
      expect(c.features.find((f) => f.name === 'Faerie Fire (free casting)')).toMatchObject({ source: 'species', sourceName: 'Drow', uses: { max: 1, used: 0, recharge: 'long' } });
      // The player's log names the spell, never the tool.
      expect(toolLog(h, 'level_up')?.detail).toContain('Always prepared now: Faerie Fire (Drow).');
      expect(toolLog(h, 'level_up')?.detail).not.toContain('features_use');
      // Spent by its name, and given back by a Long Rest.
      expect((await h.run('update_character', { features_use: [{ name: 'Faerie Fire (free casting)' }] })).content).toContain('Used Faerie Fire (free casting) (0/1 left; recharges on a Long Rest)');
      await h.run('take_rest', { kind: 'long' });
      expect(h.sheet().features.find((f) => f.name === 'Faerie Fire (free casting)')?.uses?.used).toBe(0);
    });
  });

  describe('one Action Surge and one Indomitable (srd:class:fighter table: "| 13 | +5 | Indomitable (two uses), Studied Attacks |")', () => {
    const FIGHTER_SRD = srdOption('Fighter');
    const own = (id: string, name: string, level: number, max: number, used = 0): Feature => ({
      id,
      name,
      source: 'class',
      sourceName: `Fighter ${level}`,
      description: FIGHTER_SRD.features.find((f) => f.name === name)?.description ?? '',
      uses: { max, used, recharge: name.startsWith('Action Surge') ? 'short' : 'long' },
    });

    it('level_up Fighter 12 → 13 without new_features grows the Indomitable the sheet holds; the reminder lists only Studied Attacks', async () => {
      const twelve = hero(srdEntry('Fighter', 12, { subclass: 'Champion', subclassId: 'srd:subclass:champion' }), {
        features: [own('surge', 'Action Surge (one use)', 2, 1), own('ind', 'Indomitable (one use)', 9, 1, 1)],
      });
      const h = setup({ builderData: SRD_BUILDER_DATA, character: twelve });
      const out = await h.run('level_up', { class_name: 'Fighter' });
      expect(h.sheet().features.filter((f) => f.name.startsWith('Indomitable'))).toEqual([{ ...twelve.features[1], name: 'Indomitable (two uses)', uses: { max: 2, used: 1, recharge: 'long' } }]);
      expect(out.content).toContain('\nFeature uses now: Indomitable (two uses) 1 → 2.\n');
      expect(out.content).toContain('\nLimited-use features that grew with the level (already on the sheet):\n- Indomitable (two uses): 1 → 2 uses\n');
      expect(out.content).toContain('\n- New Fighter 13 features to add to the sheet: Studied Attacks.\n');
      expect(out.content).not.toContain('New features:');
      // An SRD class reads no table counts: no line for them.
      expect(out.content).not.toContain('Uses read from');
    });

    it("an older sheet's duplicates merge at the next level_up, told by the merge, not as growth", async () => {
      const old16 = hero(srdEntry('Fighter', 16, { subclass: 'Champion', subclassId: 'srd:subclass:champion' }), {
        features: [own('surge', 'Action Surge (one use)', 2, 1), own('ind1', 'Indomitable (one use)', 9, 1, 1), own('ind2', 'Indomitable (two uses)', 13, 2, 2)],
      });
      const h = setup({ builderData: SRD_BUILDER_DATA, character: old16 });
      const out = await h.run('level_up', { class_name: 'Fighter' });
      expect(out.content).toContain('\nIndomitable (one use) and Indomitable (two uses) merged into Indomitable (three uses): 3 uses, 1 left.\n');
      expect(out.content).toContain('\nLimited-use features that grew with the level (already on the sheet):\n- Action Surge (two uses): 1 → 2 uses\nChoices');
    });

    /** A 2024 book's Fighter as the offline parser names its features (by their headings), with the SRD's table. */
    const BOOK: ClassOption = {
      ...FIGHTER_SRD,
      id: 'lib:lantern:class:fighter',
      source: { sourceId: 'lantern', title: 'The Lanternfall Handbook', recordId: 'r-fighter', format: '2024', adaptations: [] },
      subclasses: [],
      features: FIGHTER_SRD.features.filter((f) => !/\((two|three) uses\)$/.test(f.name)).map((f) => ({ ...f, name: f.name.replace(/\s*\(one use\)$/, '') })),
    };
    const bookData: BuilderData = { ...SRD_BUILDER_DATA, classes: [BOOK, ...SRD_BUILDER_DATA.classes.filter((c) => c.id !== FIGHTER_SRD.id)] };
    const bookFighter = (level: number): ClassLevel => ({
      classId: BOOK.id,
      name: 'Fighter',
      level,
      hitDie: 10,
      casterType: 'none',
      ref: { sourceId: 'lantern', sourceTitle: 'The Lanternfall Handbook', entryId: BOOK.id, kind: 'class', entryName: 'Fighter', format: '2024', textHash: '', textCopied: false },
    });
    /** Made before the app read the table's counts: "Action Surge" with the level-17 sentence's 2 uses, "Indomitable" with none. */
    const olderBook = (level: number) =>
      hero(bookFighter(level), {
        features: [
          { id: 'surge', name: 'Action Surge', source: 'class', sourceName: 'Fighter 2', description: own('', 'Action Surge (one use)', 2, 1).description, uses: { max: 2, used: 2, recharge: 'short' } },
          { id: 'ind', name: 'Indomitable', source: 'class', sourceName: 'Fighter 9', description: own('', 'Indomitable (one use)', 9, 1).description },
        ],
      });
    const scale = (values: number[]) => ({ by: 'table', className: 'Fighter', values });
    const SURGE_COUNTS = [0, ...Array<number>(15).fill(1), 2, 2, 2, 2];
    const INDOMITABLE_COUNTS = [...Array<number>(8).fill(0), 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3];

    it("level_up re-reads a book Fighter's entries by its table's counts: Action Surge 1, Indomitable 2 at 13, by the table from then on", async () => {
      const h = setup({ builderData: bookData, character: olderBook(12) });
      const out = await h.run('level_up', { class_name: 'Fighter' });
      expect(h.sheet().features.map((f) => [f.name, f.uses])).toEqual([
        ['Action Surge', { max: 1, used: 1, recharge: 'short', scale: scale(SURGE_COUNTS) }],
        ['Indomitable', { max: 2, used: 0, recharge: 'long', scale: scale(INDOMITABLE_COUNTS) }],
        ['Studied Attacks', undefined],
      ]);
      expect(out.content).toContain('\nFeature uses now: Indomitable 1 → 2.\n');
      // The table's counts are told on their own line, before the level; what grew is from the counts they gave (the
      // Fighter Features table: "Action Surge (one use)" at 2, "Indomitable (one use)" at 9, "(two uses)" at 13).
      const read = 'Uses read from the Fighter class table: Action Surge 2 → 1, Indomitable none → 1.';
      expect(out.content).toContain(`(max 37)\n${read}\nReached level 13`);
      expect(out.content).toContain('\nLimited-use features that grew with the level (already on the sheet):\n- Indomitable: 1 → 2 uses\nChoices');
      expect(out.content).not.toContain('Action Surge: 2 → 1 uses');
      expect(toolLog(h, 'level_up')?.detail?.split('\n')[0]).toBe(read);
      // Read once: the next level has nothing to read again.
      const next = await h.run('level_up', { class_name: 'Fighter' });
      expect(next.content).not.toContain('Uses read from');
      expect(toolLog(h, 'level_up')?.detail).not.toContain('Uses read from');
      // Counts the table agrees with, only its scale new to them: no line, and the growth is the level's.
      const agreed = olderBook(12);
      const counted = setup({
        builderData: bookData,
        character: { ...agreed, features: [{ ...agreed.features[0], uses: { max: 1, used: 0, recharge: 'short' } }, { ...agreed.features[1], uses: { max: 1, used: 0, recharge: 'long' } }] },
      });
      const same = await counted.run('level_up', { class_name: 'Fighter' });
      expect(same.content).not.toContain('Uses read from');
      expect(same.content).toContain('\nLimited-use features that grew with the level (already on the sheet):\n- Indomitable: 1 → 2 uses\nChoices');
      expect(counted.sheet().features.slice(0, 2).map((f) => f.uses?.scale)).toEqual([scale(SURGE_COUNTS), scale(INDOMITABLE_COUNTS)]);
      // The DM's entry of the table's name folds into it, which keeps its own name (its count follows the table).
      const listed = setup({ builderData: bookData, character: olderBook(12) });
      const folded = await listed.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Indomitable (two uses)', description: 'DM words.', uses_max: 2 }] });
      expect(listed.sheet().features.filter((f) => f.name.startsWith('Indomitable')).map((f) => [f.id, f.name, f.uses])).toEqual([['ind', 'Indomitable', { max: 2, used: 0, recharge: 'long', scale: scale(INDOMITABLE_COUNTS) }]]);
      expect(folded.content).toContain('\nNew features: Studied Attacks.\n');
      expect(folded.content).toContain('\nFeature uses now: Indomitable 1 → 2.\n');
    });

    it("an older book Fighter's bare Indomitable without uses beside the DM's \"Indomitable (one use)\": features_add of the table's next name reads the table first, so it rewrites the class's entry, which now follows the table, the DM's merging into it at the next level_up, and level_up to 17 gives the class's 3 by the table (srd:rule:fighter-indomitable)", async () => {
      // srd:rule:fighter-indomitable: "You can use this feature twice before a Long Rest starting at level 13 and three times
      // before a Long Rest starting at level 17."
      const dm: Feature = { id: 'dm', name: 'Indomitable (one use)', source: 'class', sourceName: 'Granted in play', description: 'DM words.', uses: { max: 1, used: 0, recharge: 'long' } };
      const thirteen = olderBook(13);
      const h = setup({ builderData: bookData, character: { ...thirteen, features: [...thirteen.features, dm] } });
      const add = await h.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'DM words, twice.', source: 'class', uses_max: 2 }] });
      expect(add.content.split('\n').slice(0, 2)).toEqual(['Uses read from the Fighter class table: Action Surge 2 → 1, Indomitable none → 2.', 'Updated feature: Indomitable']);
      expect(h.sheet().features.map((f) => [f.id, f.name, f.uses?.max])).toEqual([
        ['surge', 'Action Surge', 1],
        ['ind', 'Indomitable', 2],
        ['dm', 'Indomitable (one use)', 1],
      ]);
      // 13 → 14: nothing left to read, and the DM's entry merges into the class's.
      const fourteen = await h.run('level_up', { class_name: 'Fighter' });
      expect(fourteen.content).not.toContain('Uses read from');
      expect(fourteen.content).toContain('\nIndomitable and Indomitable (one use) merged into Indomitable: 2 uses, 2 left.\n');
      for (let level = 15; level <= 17; level++) await h.run('level_up', { class_name: 'Fighter' });
      expect(h.sheet().features.filter((f) => f.name.startsWith('Indomitable')).map((f) => [f.id, f.name, f.uses])).toEqual([
        ['ind', 'Indomitable', { max: 3, used: 0, recharge: 'long', scale: scale(INDOMITABLE_COUNTS) }],
      ]);
    });

    /** The book Fighter's Action Surge and Indomitable: id, name, maximum and scale. */
    const counts = (c: Character) => c.features.filter((f) => /^(Action Surge|Indomitable)/.test(f.name)).map((f) => [f.id, f.name, f.uses?.max, f.uses?.scale]);
    /** srd:class:fighter table: "| 17 | +6 | Action Surge (two uses), Indomitable (three uses) |", read from the book's table. */
    const AT_17 = [
      ['surge', 'Action Surge', 2, scale(SURGE_COUNTS)],
      ['ind', 'Indomitable', 3, scale(INDOMITABLE_COUNTS)],
    ];
    const WIZARD_1: ClassLevel = { classId: 'srd:class:wizard', name: 'Wizard', level: 1, hitDie: 6, casterType: 'full', spellcastingAbility: 'int' };
    /** An older save of the book's Fighter with an SRD Wizard 1 beside it. */
    const withWizard = (c: Character, extra: Feature[] = []): Character => ({ ...c, classes: [...c.classes, WIZARD_1], hitDice: [...c.hitDice, { die: 6, total: 1, spent: 0 }], features: [...c.features, ...extra] });

    it("features_add of the table's name on an older book Fighter's bare entry without counts reads the table first and keeps the entry's name, so level_up to 17 gives the table's 3 Indomitable and 2 Action Surge (F1; srd:rule:fighter-indomitable: \"three times before a Long Rest starting at level 17\")", async () => {
      for (const [name, max, id, kept] of [
        ['Indomitable (two uses)', 2, 'ind', 'Indomitable'],
        ['Action Surge (one use)', 1, 'surge', 'Action Surge'],
      ] as const) {
        const h = setup({ builderData: bookData, character: olderBook(13) });
        const add = await h.run('update_character', { features_add: [{ name, description: 'The DM gives it its uses.', source: 'class', uses_max: max }] });
        expect(add.content.split('\n').slice(0, 2)).toEqual(['Uses read from the Fighter class table: Action Surge 2 → 1, Indomitable none → 2.', `Updated feature: ${kept}`]);
        // The table's count is no ruling: the entry, read first, goes on following its table under its own name.
        expect(h.sheet().features.find((f) => f.id === id)).toMatchObject({ name: kept, uses: { max } });
        expect(h.sheet().features.find((f) => f.id === id)?.uses?.ruled).toBeUndefined();
        for (let level = 14; level <= 17; level++) await h.run('level_up', { class_name: 'Fighter' });
        expect(counts(h.sheet())).toEqual(AT_17);
      }
    });

    /** update_character's entries in the player's log, from the `from`th on: [icon, summary]. */
    const updateLogs = (h: ReturnType<typeof setup>, from = 0) =>
      (h.s().log as { kind: string; tool?: string; icon?: string; summary?: string }[])
        .filter((e) => e.kind === 'tool' && e.tool === 'update_character')
        .slice(from)
        .map((e) => [e.icon, e.summary]);
    const READ_13 = 'Uses read from the Fighter class table: Action Surge 2 → 1, Indomitable none → 2.';

    it("an older book Fighter 13's bare entries are read by the table before features_add judges them, as a level-up reads them: \"Indomitable (three uses)\" with 3 is the DM's ruling, kept to 17; \"Indomitable (one use)\" or the bare name with the table's 2 is none, 3 at 17 (F1; srd:rule:fighter-indomitable; srd:class:fighter table: \"| 17 | +6 | Action Surge (two uses), Indomitable (three uses) |\")", async () => {
      // srd:rule:fighter-indomitable: "You can use this feature twice before a Long Rest starting at level 13 and three times
      // before a Long Rest starting at level 17."
      for (const [name, max, ruled] of [
        ['Indomitable (three uses)', 3, true],
        ['Indomitable (one use)', 2, false],
        ['Indomitable', 2, false],
      ] as const) {
        const h = setup({ builderData: bookData, character: olderBook(13) });
        const add = await h.run('update_character', { features_add: [{ name, description: 'The DM gives it its uses.', source: 'class', uses_max: max }] });
        // The read first, with level_up's own line, in the result and as its own entry in the player's log.
        expect(add.content.split('\n').slice(0, 2)).toEqual([READ_13, 'Updated feature: Indomitable']);
        expect(updateLogs(h)).toEqual([
          ['info', READ_13.slice(0, -1)],
          ['info', 'Updated feature: Indomitable'],
        ]);
        expect(h.sheet().features.find((f) => f.id === 'ind')?.uses).toEqual(ruled ? { max: 3, used: 0, recharge: 'long', ruled: true } : { max: 2, used: 0, recharge: 'long', scale: scale(INDOMITABLE_COUNTS) });
        let seventeen = '';
        for (let level = 14; level <= 17; level++) seventeen = (await h.run('level_up', { class_name: 'Fighter' })).content;
        if (ruled) {
          expect(seventeen).toContain('\nKept your ruling: Indomitable 3 uses (a new uses_max in features_add changes it).\n');
          expect(counts(h.sheet())).toEqual([AT_17[0], ['ind', 'Indomitable', 3, undefined]]);
        } else {
          expect(seventeen).toContain('\n- Indomitable: 2 → 3 uses\n');
          expect(seventeen).not.toContain('Kept your ruling');
          expect(counts(h.sheet())).toEqual(AT_17);
        }
      }
    });

    it("without the book's data on this device nothing is read, and a uses_max on the older book Fighter's bare entry is the DM's ruling under any name, the number it held included, kept when a later level reads the table; the name's count given for a uses_max left out is none (F1, D1, D2; srd:rule:fighter-indomitable, srd:rule:fighter-action-surge)", async () => {
      for (const [name, max] of [
        ['Indomitable (three uses)', 3],
        ['Indomitable (one use)', 2],
        ['Indomitable', 2],
        ['Indomitable (two uses)', 2],
      ] as const) {
        const away = setup({ builderData: null, character: olderBook(13) });
        const add = await away.run('update_character', { features_add: [{ name, description: 'The DM gives it its uses.', source: 'class', uses_max: max }] });
        expect(add.content.split('\n')[0]).toBe('Updated feature: Indomitable');
        expect(add.content).not.toContain('Uses read from');
        const uses = { max, used: 0, recharge: 'long', ruled: true };
        expect(away.sheet().features.find((f) => f.id === 'ind')?.uses).toEqual(uses);
        // On a device with the book's data the next levels read the Action Surge, and keep the ruling to 17.
        const back = setup({ builderData: bookData, character: away.sheet() });
        const fourteen = await back.run('level_up', { class_name: 'Fighter' });
        expect(fourteen.content).toContain('\nUses read from the Fighter class table: Action Surge 2 → 1.\n');
        expect(fourteen.content).toContain(`\nKept your ruling: Indomitable ${max} uses (a new uses_max in features_add changes it).\n`);
        for (let level = 15; level <= 17; level++) await back.run('level_up', { class_name: 'Fighter' });
        expect(back.sheet().features.find((f) => f.id === 'ind')?.uses).toEqual(uses);
      }
      // An older book Fighter 5's bare Action Surge holds the older reading's 2: the DM's 2 under the table's names or the
      // entry's own is the DM's ruling all the same, which the next read keeps over the table's 1 (srd:class:fighter
      // table: "| 2 | +2 | Action Surge (one use), Tactical Mind |"; srd:rule:fighter-action-surge: "Starting at level 17,
      // you can use it twice before a rest"). The bare name is the entry's own, so the call gives its recharge.
      for (const [name, recharge] of [
        ['Action Surge (two uses)', undefined],
        ['Action Surge (one use)', undefined],
        ['Action Surge', 'short'],
      ] as const) {
        const five = setup({ builderData: null, character: olderBook(5) });
        const add = await five.run('update_character', { features_add: [{ name, description: 'A second surge.', source: 'class', uses_max: 2, ...(recharge ? { recharge } : {}) }] });
        expect(add.content.split('\n')[0], name).toBe('Updated feature: Action Surge');
        const ruled = { max: 2, used: 2, recharge: 'short', ruled: true };
        expect(five.sheet().features.find((f) => f.id === 'surge')?.uses, name).toEqual(ruled);
        const back = setup({ builderData: bookData, character: five.sheet() });
        const six = await back.run('level_up', { class_name: 'Fighter' });
        expect(six.content, name).not.toContain('Uses read from');
        expect(six.content, name).toContain('\nKept your ruling: Action Surge 2 uses (a new uses_max in features_add changes it).\n');
        expect(back.sheet().features.find((f) => f.id === 'surge')?.uses, name).toEqual(ruled);
      }
      // Without uses_max the name's count stands in for the number left out: no ruling, so the table reads it at the next level.
      const away = setup({ builderData: null, character: olderBook(13) });
      await away.run('update_character', { features_add: [{ name: 'Indomitable (one use)', description: 'Once.', source: 'class' }] });
      expect(away.sheet().features.find((f) => f.id === 'ind')?.uses).toEqual({ max: 1, used: 0, recharge: 'long' });
      const back = setup({ builderData: bookData, character: away.sheet() });
      expect((await back.run('level_up', { class_name: 'Fighter' })).content).toContain('\nUses read from the Fighter class table: Action Surge 2 → 1, Indomitable 1 → 2.\n');
    });

    it("update_character reads the book tables first only when it adds, spends or restores features: the older save's Indomitable has the table's 2 to spend, Action Surge its 1 to regain; a line for each class read, none for a call without features or a sheet already read (F1; srd:rule:fighter-action-surge: \"Once you use this feature, you can't do so again until you finish a Short or Long Rest\")", async () => {
      const use = setup({ builderData: bookData, character: olderBook(13) });
      const used = await use.run('update_character', { features_use: [{ name: 'Indomitable' }] });
      expect(used.content.split('\n').slice(0, 2)).toEqual([READ_13, 'Used Indomitable (1/2 left; recharges on a Long Rest)']);
      expect(updateLogs(use)).toEqual([
        ['info', READ_13.slice(0, -1)],
        ['info', 'Used Indomitable (1/2 left; recharges on a Long Rest)'],
      ]);
      // Read once: the next features call has nothing to read.
      const again = await use.run('update_character', { features_use: [{ name: 'Indomitable' }] });
      expect(again.content.split('\n')[0]).toBe('Used Indomitable (0/2 left; recharges on a Long Rest)');
      expect(updateLogs(use, 2)).toEqual([['info', 'Used Indomitable (0/2 left; recharges on a Long Rest)']]);
      // Action Surge, its two uses spent as the older reading counted them, is read as one (spent) and regains it.
      const restore = setup({ builderData: bookData, character: olderBook(13) });
      const restored = await restore.run('update_character', { features_restore: [{ name: 'Action Surge' }] });
      expect(restored.content.split('\n').slice(0, 2)).toEqual([READ_13, 'Action Surge: regained 1 use (1/1)']);
      // A call without features reads nothing, spells recorded for an open choice (which load the builder data) included.
      const other = setup({ builderData: bookData, character: olderBook(13) });
      expect((await other.run('update_character', { speed: 35 })).content).not.toContain('Uses read from');
      expect(other.sheet().features.map((f) => f.uses?.max)).toEqual([2, undefined]);
      const picking = withWizard(olderBook(13));
      const spelled = setup({ builderData: bookData, character: { ...picking, spellcasting: { ability: 'int', slots: {}, spells: [], concentratingOn: null, spellPicks: [{ classId: 'srd:class:wizard' }] } } });
      expect((await spelled.run('update_character', { spells_add: [{ name: 'Ray of Frost', level: 0, source: 'Wizard' }] })).content).not.toContain('Uses read from');
      expect(spelled.sheet().features.map((f) => f.uses?.max)).toEqual([2, undefined]);
      // Two book classes read: a line each, in the hero's class order (an invented book's Lanternmancer whose table counts
      // its Lantern Ward by name: "Lantern Ward (two uses)" at 5).
      const lantern: ClassOption = {
        ...BOOK,
        id: 'lib:lantern:class:lanternmancer',
        name: 'Lanternmancer',
        features: [{ name: 'Lantern Ward', level: 1, description: 'You raise a ward of lamplight.' }],
        levelTable: Array.from({ length: 20 }, (_, i) => ({ level: i + 1, features: i === 0 ? 'Lantern Ward (one use)' : i === 4 ? 'Lantern Ward (two uses)' : '' })),
      };
      const mancer: ClassLevel = { ...bookFighter(5), classId: lantern.id, name: 'Lanternmancer', ref: { ...bookFighter(5).ref!, entryId: lantern.id, entryName: 'Lanternmancer' } };
      const ward: Feature = { id: 'ward', name: 'Lantern Ward', source: 'class', sourceName: 'Lanternmancer 1', description: 'You raise a ward of lamplight.', uses: { max: 1, used: 0, recharge: 'long' } };
      const thirteen = olderBook(13);
      const both = setup({
        builderData: { ...bookData, classes: [lantern, ...bookData.classes] },
        character: { ...thirteen, classes: [...thirteen.classes, mancer], hitDice: [...thirteen.hitDice, { die: 10, total: 5, spent: 0 }], features: [...thirteen.features, ward] },
      });
      const two = await both.run('update_character', { features_use: [{ name: 'Lantern Ward' }] });
      expect(two.content.split('\n').slice(0, 3)).toEqual([READ_13, 'Uses read from the Lanternmancer class table: Lantern Ward 1 → 2.', 'Used Lantern Ward (1/2 left; recharges on a Long Rest)']);
    });

    it("a 2024 book Fighter whose class table counts nothing: features_add \"Action Surge (one use)\" with 1 on the text's 2 is the DM's ruling, which level_up and the level-up dialog's steps both keep to Fighter 17 (D1; srd:rule:fighter-action-surge: \"Starting at level 17, you can use it twice before a rest\")", async () => {
      // An invented book's table that names its features without counts ("Action Surge, Tactical Mind" at 2): nothing to
      // read, and the text gives the level-17 sentence's 2 (the older reading the DM sets right).
      const FREE: ClassOption = { ...BOOK, levelTable: BOOK.levelTable.map((row) => ({ ...row, features: String(row.features ?? '').replace(/\s*\((one|two|three) uses?\)/g, '') })) };
      const freeData: BuilderData = { ...bookData, classes: [FREE, ...bookData.classes.filter((c) => c.id !== BOOK.id)] };
      const five = hero(bookFighter(5), { features: [{ ...olderBook(5).features[0], uses: { max: 2, used: 0, recharge: 'short' } }] });
      const h = setup({ builderData: freeData, character: five });
      const add = await h.run('update_character', { features_add: [{ name: 'Action Surge (one use)', description: 'One use until 17.', source: 'class', uses_max: 1 }] });
      expect(add.content.split('\n')[0]).toBe('Updated feature: Action Surge');
      expect(add.content).not.toContain('Uses read from');
      const ruled = { max: 1, used: 0, recharge: 'short', ruled: true };
      expect(h.sheet().features[0]).toMatchObject({ id: 'surge', name: 'Action Surge', uses: ruled });
      const added = h.sheet();
      for (let level = 6; level <= 17; level++) expect((await h.run('level_up', { class_name: 'Fighter' })).content).toContain('\nKept your ruling: Action Surge 1 use (a new uses_max in features_add changes it).\n');
      expect(h.sheet().features.find((f) => f.id === 'surge')?.uses).toEqual(ruled);
      // The level-up dialog's own steps (LevelUpDialog's applyLevel: the book tables' read, levelUp, the read of every
      // feature's uses after it), which would read the text's 2 over an unruled 1.
      let c = added;
      for (let level = 6; level <= 17; level++) {
        const newFeatures = gainedFeatures(FREE, level, undefined, { scores: c.abilityScores, characterLevel: c.classes[0].level + 1 }, { have: c.features });
        const start = refreshBookTableCounts(c, freeData.classes).character;
        c = refreshFeatureUses(levelUp(start, { className: 'Fighter', classId: FREE.id, hpMethod: 'average', newFeatures, equipment: freeData.equipment }).character, freeData);
      }
      expect(c.classes[0].level).toBe(17);
      expect(c.features.find((f) => f.id === 'surge')?.uses).toEqual(ruled);
    });

    it("an older book Fighter 12 / Wizard 1 with the DM's \"Indomitable (one use)\" beside its bare Indomitable levels Wizard, then Fighter to 17: 3 Indomitable and 2 Action Surge by the table, the book's data on this device at the Wizard level or not (F2; srd:rule:fighter-indomitable)", async () => {
      const dm: Feature = { id: 'dm', name: 'Indomitable (one use)', source: 'class', sourceName: 'Granted in play', description: 'DM words.', uses: { max: 1, used: 0, recharge: 'long' } };
      const older = withWizard(olderBook(12), [dm]);
      const merge = '\nIndomitable and Indomitable (one use) merged into Indomitable: 1 use, 1 left.\n';
      // With the book's data the table is read first; the DM's entry merges into the class's under its own name.
      const h = setup({ builderData: bookData, character: older });
      const wizard = await h.run('level_up', { class_name: 'Wizard' });
      expect(wizard.content).toContain('\nUses read from the Fighter class table: Action Surge 2 → 1, Indomitable none → 1.\n');
      expect(wizard.content).toContain(merge);
      for (let level = 13; level <= 17; level++) await h.run('level_up', { class_name: 'Fighter' });
      expect(counts(h.sheet())).toEqual(AT_17);
      // Without it (the Wizard level on a device without the book): nothing read, the merge keeps the bare name all the
      // same, and the Fighter's next level with the book reads the table.
      const away = setup({ builderData: SRD_BUILDER_DATA, character: older });
      const apart = await away.run('level_up', { class_name: 'Wizard' });
      expect(apart.content).not.toContain('Uses read from');
      expect(apart.content).toContain(merge);
      const back = setup({ builderData: bookData, character: away.sheet() });
      expect((await back.run('level_up', { class_name: 'Fighter' })).content).toContain('\nUses read from the Fighter class table: Action Surge 2 → 1.\n');
      for (let level = 14; level <= 17; level++) await back.run('level_up', { class_name: 'Fighter' });
      expect(counts(back.sheet())).toEqual(AT_17);
      // The entry kept takes its uses from the book (its Long Rest), not from the DM's entry recorded with a Short Rest,
      // as the level-up dialog reads it (srd:rule:fighter-indomitable: "you can't use this feature again until you finish
      // a Long Rest").
      const short = setup({ builderData: bookData, character: withWizard(olderBook(12), [{ ...dm, uses: { max: 1, used: 0, recharge: 'short' } }]) });
      await short.run('level_up', { class_name: 'Wizard' });
      expect(short.sheet().features.find((f) => f.id === 'ind')?.uses).toEqual({ max: 1, used: 0, recharge: 'long', scale: scale(INDOMITABLE_COUNTS) });
    });

    it("level_up of any class reads each book class's table first: an older book Fighter 13 / Wizard 1 levelling Wizard holds Action Surge 1 and Indomitable 2, a line per class read; a refused level leaves the sheet as it was (D2; srd:rule:fighter-action-surge, srd:rule:fighter-indomitable)", async () => {
      // srd:rule:fighter-action-surge: "Starting at level 17, you can use it twice before a rest"; srd:rule:fighter-indomitable:
      // "You can use this feature twice before a Long Rest starting at level 13".
      const older = withWizard(olderBook(13));
      const h = setup({ builderData: bookData, character: older });
      const out = await h.run('level_up', { class_name: 'Wizard' });
      const read = 'Uses read from the Fighter class table: Action Surge 2 → 1, Indomitable none → 2.';
      expect(out.content).toContain(`(max 35)\n${read}\nReached level 15`);
      expect(toolLog(h, 'level_up')?.detail?.split('\n')[0]).toBe(read);
      expect(h.sheet().features.slice(0, 2).map((f) => [f.name, f.uses])).toEqual([
        ['Action Surge', { max: 1, used: 1, recharge: 'short', scale: scale(SURGE_COUNTS) }],
        ['Indomitable', { max: 2, used: 0, recharge: 'long', scale: scale(INDOMITABLE_COUNTS) }],
      ]);
      expect(out.content).not.toContain('Limited-use features that grew');
      // Refused (a class the app can't add without its hit die): the sheet stays as it was, nothing read.
      const refused = setup({ builderData: bookData, character: older });
      const no = await refused.run('level_up', { class_name: 'Lanternmancer' });
      expect(no.content).not.toContain('Uses read from');
      expect(refused.sheet().features).toEqual(older.features);
      // Two book classes read: a line each, in the hero's class order (an invented book's Lanternmancer, whose table
      // counts its Lantern Ward by name: "Lantern Ward (two uses)" at 5).
      const lantern: ClassOption = {
        ...BOOK,
        id: 'lib:lantern:class:lanternmancer',
        name: 'Lanternmancer',
        features: [{ name: 'Lantern Ward', level: 1, description: 'You raise a ward of lamplight.' }],
        levelTable: Array.from({ length: 20 }, (_, i) => ({ level: i + 1, features: i === 0 ? 'Lantern Ward (one use)' : i === 4 ? 'Lantern Ward (two uses)' : '' })),
      };
      const mancer: ClassLevel = { ...bookFighter(5), classId: lantern.id, name: 'Lanternmancer', ref: { ...bookFighter(5).ref!, entryId: lantern.id, entryName: 'Lanternmancer' } };
      const ward: Feature = { id: 'ward', name: 'Lantern Ward', source: 'class', sourceName: 'Lanternmancer 1', description: 'You raise a ward of lamplight.', uses: { max: 1, used: 0, recharge: 'long' } };
      const thirteen = olderBook(13);
      const both = setup({
        builderData: { ...bookData, classes: [lantern, ...bookData.classes] },
        character: { ...thirteen, classes: [...thirteen.classes, mancer], hitDice: [...thirteen.hitDice, { die: 10, total: 5, spent: 0 }], features: [...thirteen.features, ward] },
      });
      const two = await both.run('level_up', { class_name: 'Wizard' });
      expect(two.content).toContain(`\n${read}\nUses read from the Lanternmancer class table: Lantern Ward 1 → 2.\nReached level 19`);
    });

    it("level_up in a class the builder data lacks (the DM's own, given its hit die) still reads the book Fighter's table first: Action Surge 1 and Indomitable 2 at Fighter 13 (D3 M6; srd:rule:fighter-indomitable: \"You can use this feature twice before a Long Rest starting at level 13\")", async () => {
      const h = setup({ builderData: bookData, character: olderBook(13) });
      const out = await h.run('level_up', { class_name: 'Lanternmancer', hit_die: 8 });
      expect(out.content.split('\n').slice(1, 2)).toEqual(['Uses read from the Fighter class table: Action Surge 2 → 1, Indomitable none → 2.']);
      expect(h.sheet().classes.map((cl) => [cl.name, cl.level])).toEqual([
        ['Fighter', 13],
        ['Lanternmancer', 1],
      ]);
      expect(counts(h.sheet())).toEqual([
        ['surge', 'Action Surge', 1, scale(SURGE_COUNTS)],
        ['ind', 'Indomitable', 2, scale(INDOMITABLE_COUNTS)],
      ]);
    });

    it("a book Fighter whose features keep the table's names: the rows at 17 fold into the entries held, never listed as book features added", async () => {
      // The book prints its features as the SRD's table names them ("Action Surge (one use)" … "(two uses)" at 17), each
      // with its text copied (a ref).
      const ref = (name: string, level: number): ImportedRef => ({
        sourceId: 'lantern',
        sourceTitle: 'The Lanternfall Handbook',
        entryId: 'lib:lantern:class:fighter-named',
        kind: 'class',
        entryName: 'Fighter',
        part: name,
        level,
        textHash: '',
        textCopied: true,
      });
      const named: ClassOption = { ...BOOK, id: 'lib:lantern:class:fighter-named', features: FIGHTER_SRD.features.map((f) => ({ ...f, ref: ref(f.name, f.level) })) };
      const data: BuilderData = { ...SRD_BUILDER_DATA, classes: [named, ...SRD_BUILDER_DATA.classes.filter((c) => c.id !== FIGHTER_SRD.id)] };
      const sixteen = hero({ ...bookFighter(16), classId: named.id }, {
        features: [
          { ...own('surge', 'Action Surge (one use)', 2, 1), ref: ref('Action Surge (one use)', 2) },
          { ...own('ind', 'Indomitable (two uses)', 13, 2, 1), ref: ref('Indomitable (two uses)', 13) },
        ],
      });
      const h = setup({ builderData: data, character: sixteen });
      const out = await h.run('level_up', { class_name: 'Fighter' });
      expect(h.sheet().features.map((f) => [f.id, f.name, f.uses?.max])).toEqual([
        ['surge', 'Action Surge (two uses)', 2],
        ['ind', 'Indomitable (three uses)', 3],
      ]);
      expect(out.content).toContain('\nFeature uses now: Action Surge (two uses) 1 → 2 and Indomitable (three uses) 2 → 3.\n');
      expect(out.content).not.toContain("Features from the player's books");
      expect(out.content).not.toContain('New features:');
    });

    it("features_add of a counted name routed onto an entry of another name keeps that entry's recharge, and takes the name's count when the call gives none (srd:rule:fighter-action-surge)", async () => {
      // srd:rule:fighter-action-surge: "Once you use this feature, you can't do so again until you finish a Short or Long
      // Rest. Starting at level 17, you can use it twice before a rest". A DM-only Fighter 17: the DM's entries from
      // features_add at Fighter 2 and 9, as the level-up reminders named them.
      const granted = (id: string, name: string, used: number, recharge: 'short' | 'long'): Feature => ({ id, name, source: 'class', sourceName: 'Granted in play', description: 'DM words.', uses: { max: 1, used, recharge } });
      const h = setup({
        builderData: SRD_BUILDER_DATA,
        campaignSettings: { playerRollMode: 'auto' },
        character: hero(srdEntry('Fighter', 17), { features: [granted('surge', 'Action Surge (one use)', 1, 'short'), granted('ind', 'Indomitable (one use)', 0, 'long')] }),
      });
      const surge = await h.run('update_character', { features_add: [{ name: 'Action Surge (two uses)', description: 'Twice before a rest.', source: 'class', uses_max: 2 }] });
      expect(surge.content).toContain('Updated feature: Action Surge (one use) → Action Surge (two uses)');
      expect(h.sheet().features[0]).toMatchObject({ id: 'surge', name: 'Action Surge (two uses)', uses: { max: 2, used: 1, recharge: 'short' } });
      // Both spent, and a Short Rest gives them back.
      await h.run('update_character', { features_use: [{ name: 'Action Surge (two uses)' }] });
      expect(h.sheet().features[0].uses?.used).toBe(2);
      await h.run('take_rest', { kind: 'short' });
      expect(h.sheet().features[0].uses).toEqual({ max: 2, used: 0, recharge: 'short' });
      // Without uses_max: the name's count ("(two uses)": 2), the entry's Long Rest kept.
      const ind = await h.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'Twice before a Long Rest.', source: 'class' }] });
      expect(ind.content).toContain('Updated feature: Indomitable (one use) → Indomitable (two uses)');
      expect(h.sheet().features[1]).toMatchObject({ id: 'ind', name: 'Indomitable (two uses)', uses: { max: 2, used: 0, recharge: 'long' } });
      // A features_add of the entry's own name rewrites its words only: without uses_max its uses, the DM's ruling
      // included, stay as they are.
      const ruled = setup({
        builderData: SRD_BUILDER_DATA,
        character: hero(srdEntry('Fighter', 12), { features: [{ ...granted('ind', 'Indomitable (one use)', 1, 'long'), uses: { max: 3, used: 1, recharge: 'long', ruled: true } }] }),
      });
      expect((await ruled.run('update_character', { features_add: [{ name: 'Indomitable (one use)', description: 'New words.', source: 'class' }] })).content).toContain('Updated feature: Indomitable (one use)\n');
      expect(ruled.sheet().features[0]).toMatchObject({ description: 'New words.', uses: { max: 3, used: 1, recharge: 'long', ruled: true } });
      // Any other features_add is as it always was: a name added beside has no uses without uses_max, and a Long Rest
      // recharge without one given (srd:class:barbarian Rage: no table counts it by name).
      const rage: Feature = { id: 'rage', name: 'Rage', source: 'class', sourceName: 'Barbarian 1', description: '', uses: { max: 3, used: 0, recharge: 'long' } };
      const b = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Barbarian', 3), { features: [rage] }) });
      await b.run('update_character', { features_add: [{ name: 'Rage (4 uses)', description: 'DM words.', source: 'class' }, { name: 'Rage (5 uses)', description: 'DM words.', source: 'class', uses_max: 5 }] });
      expect(b.sheet().features.map((f) => [f.name, f.uses])).toEqual([
        ['Rage', rage.uses],
        ['Rage (4 uses)', undefined],
        ['Rage (5 uses)', { max: 5, used: 0, recharge: 'long' }],
      ]);
    });

    it("features_add of an older counted name without uses_max rewrites only the text of an entry the DM ruled, one that follows its table or one counting as many: its name and uses stay (F3; srd:rule:fighter-indomitable: \"three times before a Long Rest starting at level 17\")", async () => {
      // The DM's ruling of 3 on the class's "Indomitable (one use)" at Fighter 13: it stays, and the next level_up names it.
      const ruledUses = { max: 3, used: 1, recharge: 'long' as const, ruled: true };
      const ruled = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 13), { features: [{ ...own('ind', 'Indomitable (one use)', 9, 3, 1), uses: ruledUses }] }) });
      const a = await ruled.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'New words.', source: 'class' }] });
      expect(a.content.split('\n')[0]).toBe('Updated feature: Indomitable (one use)');
      expect(ruled.sheet().features[0]).toMatchObject({ name: 'Indomitable (one use)', description: 'New words.', uses: ruledUses });
      expect((await ruled.run('level_up', { class_name: 'Fighter' })).content).toContain('\nKept your ruling: Indomitable (one use) 3 uses (a new uses_max in features_add changes it).\n');
      // An SRD Fighter 17 under the names from earlier in the session: three Indomitable and two Action Surge stay, all usable.
      const seventeen = setup({
        builderData: SRD_BUILDER_DATA,
        campaignSettings: { playerRollMode: 'auto' },
        character: hero(srdEntry('Fighter', 17), { features: [own('surge', 'Action Surge (two uses)', 17, 2), own('ind', 'Indomitable (three uses)', 17, 3)] }),
      });
      const b = await seventeen.run('update_character', {
        features_add: [
          { name: 'Indomitable (two uses)', description: 'Reworded.', source: 'class' },
          { name: 'Action Surge (one use)', description: 'Reworded.', source: 'class' },
        ],
      });
      expect(b.content).toContain('Updated feature: Indomitable (three uses)\nUpdated feature: Action Surge (two uses)\n');
      expect(seventeen.sheet().features.map((f) => [f.name, f.description, f.uses])).toEqual([
        ['Action Surge (two uses)', 'Reworded.', { max: 2, used: 0, recharge: 'short' }],
        ['Indomitable (three uses)', 'Reworded.', { max: 3, used: 0, recharge: 'long' }],
      ]);
      const thrice = await seventeen.run('update_character', { features_use: [{ name: 'Indomitable (two uses)' }, { name: 'Indomitable (two uses)' }, { name: 'Indomitable (two uses)' }] });
      expect(thrice.content).toContain('Used Indomitable (three uses) (0/3 left; recharges on a Long Rest)');
      expect(thrice.content).not.toContain('Not enough uses');
      // A 2024 book Fighter 17's entries that follow the table: their scale and their 3 and 2 stay, no ruling at 18.
      const bookUses = (id: string, max: number, values: number[]): Feature => ({
        ...olderBook(17).features.find((f) => f.id === id)!,
        uses: { max, used: 0, recharge: id === 'surge' ? 'short' : 'long', scale: { by: 'table', className: 'Fighter', values } },
      });
      const book = setup({ builderData: bookData, character: { ...olderBook(17), features: [bookUses('surge', 2, SURGE_COUNTS), bookUses('ind', 3, INDOMITABLE_COUNTS)] } });
      const c = await book.run('update_character', {
        features_add: [
          { name: 'Indomitable (two uses)', description: 'Reworded.', source: 'class' },
          { name: 'Action Surge (one use)', description: 'Reworded.', source: 'class' },
        ],
      });
      expect(c.content).toContain('Updated feature: Indomitable\nUpdated feature: Action Surge\n');
      expect(counts(book.sheet())).toEqual(AT_17);
      expect((await book.run('level_up', { class_name: 'Fighter' })).content).not.toContain('Kept your ruling');
      // Following the table holds even under a name counting more ("(three uses)" at Fighter 13, where the table gives two).
      const book13 = setup({ builderData: bookData, character: { ...olderBook(13), features: [bookUses('ind', 2, INDOMITABLE_COUNTS)] } });
      expect((await book13.run('update_character', { features_add: [{ name: 'Indomitable (three uses)', description: 'Reworded.', source: 'class' }] })).content.split('\n')[0]).toBe('Updated feature: Indomitable');
      expect(book13.sheet().features[0].uses).toEqual({ max: 2, used: 0, recharge: 'long', scale: scale(INDOMITABLE_COUNTS) });
      // As many uses as the name counts holds too: the DM's bare "Indomitable" with 2 at Fighter 13 under "(two uses)".
      const bare2: Feature = { id: 'dm', name: 'Indomitable', source: 'class', sourceName: 'Granted in play', description: 'DM words.', uses: { max: 2, used: 1, recharge: 'long' } };
      const same = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 13), { features: [bare2] }) });
      expect((await same.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'Twice.', source: 'class' }] })).content.split('\n')[0]).toBe('Updated feature: Indomitable');
      expect(same.sheet().features[0]).toEqual({ ...bare2, description: 'Twice.' });
      // Only an entry counting fewer takes the name and its count (F5): the DM's "Indomitable (two uses)" without uses
      // given "(three uses)" at Fighter 17.
      const none: Feature = { id: 'dm', name: 'Indomitable (two uses)', source: 'class', sourceName: 'Granted in play', description: 'DM words.' };
      const fewer = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 17), { features: [none] }) });
      expect((await fewer.run('update_character', { features_add: [{ name: 'Indomitable (three uses)', description: 'Thrice.', source: 'class' }] })).content.split('\n')[0]).toBe(
        'Updated feature: Indomitable (two uses) → Indomitable (three uses)',
      );
      expect(fewer.sheet().features[0]).toMatchObject({ id: 'dm', name: 'Indomitable (three uses)', uses: { max: 3, used: 0, recharge: 'long' } });
      // An entry counts by its name's count before its uses: the DM's "Indomitable (two uses)" added with 3 uses counts
      // two, fewer than "(three uses)", which it takes (its 3 uses then the name's count, no ruling).
      const named = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 17), { features: [{ ...none, uses: { max: 3, used: 1, recharge: 'long' } }] }) });
      expect((await named.run('update_character', { features_add: [{ name: 'Indomitable (three uses)', description: 'Thrice.', source: 'class' }] })).content.split('\n')[0]).toBe(
        'Updated feature: Indomitable (two uses) → Indomitable (three uses)',
      );
      expect(named.sheet().features[0]).toMatchObject({ id: 'dm', name: 'Indomitable (three uses)', uses: { max: 3, used: 1, recharge: 'long' } });
      expect(named.sheet().features[0].uses?.ruled).toBeUndefined();
    });

    it("level_up new_features counting more than the table at Fighter 13 (the bare name or a counted one) is the DM's ruling, kept at 14 and named; the table's own counts at 13 and 17 make none (D3; srd:class:fighter table: \"| 13 | +5 | Indomitable (two uses), Studied Attacks |\")", async () => {
      const twelve = hero(srdEntry('Fighter', 12, { subclass: 'Champion', subclassId: 'srd:subclass:champion' }), { features: [own('surge', 'Action Surge (one use)', 2, 1), own('ind', 'Indomitable (one use)', 9, 1)] });
      for (const name of ['Indomitable', 'Indomitable (three uses)']) {
        const h = setup({ builderData: SRD_BUILDER_DATA, character: twelve });
        const thirteen = await h.run('level_up', { class_name: 'Fighter', new_features: [{ name, description: 'House rule: three rerolls per Long Rest at this table.', uses_max: 3 }] });
        const ruling = `\nKept your ruling: ${name} 3 uses (a new uses_max in features_add changes it).\n`;
        expect(thirteen.content).toContain(ruling);
        expect(h.sheet().features[1]).toMatchObject({ id: 'ind', name, uses: { max: 3, used: 0, recharge: 'long', ruled: true } });
        const fourteen = await h.run('level_up', { class_name: 'Fighter' });
        expect(fourteen.content).toContain(ruling);
        expect(h.sheet().features[1].uses).toEqual({ max: 3, used: 0, recharge: 'long', ruled: true });
      }
      // The table's counts: "Indomitable (two uses)" at 13, "Action Surge (two uses), Indomitable (three uses)" at 17.
      const plain = setup({ builderData: SRD_BUILDER_DATA, character: twelve });
      for (let level = 13; level <= 17; level++) expect((await plain.run('level_up', { class_name: 'Fighter' })).content).not.toContain('Kept your ruling');
      expect(plain.sheet().features.map((f) => [f.name, f.uses?.max, f.uses?.ruled])).toEqual([
        ['Action Surge (two uses)', 2, undefined],
        ['Indomitable (three uses)', 3, undefined],
      ]);
    });

    it("a class whose table counts its feature by a column, not by name, makes no ruling of a count the DM's new_features gives it: a Druid's Wild Shape merged with \"Wild Shape (3 uses)\" at 6 (D3 M11; srd:class:druid Wild Shape: \"as shown in the Wild Shape column of the Druid Features table\")", async () => {
      // srd:class:druid: "You can use Wild Shape twice." and the Druid Features table's "| 6 | +3 | Subclass feature | 3 |":
      // the uses are a column of the table, whose Class Features column never names Wild Shape with a count, so no count
      // the DM gives is measured against it (no ruling).
      const shape: Feature = { id: 'ws', name: 'Wild Shape', source: 'class', sourceName: 'Druid 2', description: 'Shape-shift into a Beast.', uses: { max: 2, used: 1, recharge: 'long' } };
      const h = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Druid', 5), { features: [shape] }) });
      const out = await h.run('level_up', { class_name: 'Druid', new_features: [{ name: 'Wild Shape (3 uses)', description: 'Three shapes at this table.', uses_max: 3 }] });
      expect(h.sheet().features.filter((f) => f.name.startsWith('Wild Shape'))).toEqual([{ ...shape, name: 'Wild Shape (3 uses)', uses: { max: 3, used: 1, recharge: 'long' } }]);
      expect(out.content).not.toContain('Kept your ruling');
    });

    it("a Fighter 16 holding only its class's \"Action Surge (Bonus)\" is still told at 17 to add \"Action Surge (two uses)\": another parenthetical holds no row of the table (srd:class:fighter table: \"| 17 | +6 | Action Surge (two uses), Indomitable (three uses) |\")", async () => {
      const bonus: Feature = { id: 'bonus', name: 'Action Surge (Bonus)', source: 'class', sourceName: 'Fighter 14', description: 'Homebrew: a Bonus Action surge.', uses: { max: 1, used: 0, recharge: 'short' } };
      const h = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 16), { features: [bonus, own('ind', 'Indomitable (two uses)', 13, 2)] }) });
      const out = await h.run('level_up', { class_name: 'Fighter' });
      expect(out.content).toContain('\n- New Fighter 17 features to add to the sheet: Action Surge (two uses).\n');
      expect(h.sheet().features.map((f) => [f.name, f.uses?.max])).toEqual([
        ['Action Surge (Bonus)', 1],
        ['Indomitable (three uses)', 3],
      ]);
    });

    it('features_add of a counted name rewrites the family\'s entry; "Rage (3 uses)" beside a Barbarian\'s Rage is added beside it, as before (srd:class:barbarian)', async () => {
      const h = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 13), { features: [own('ind', 'Indomitable (one use)', 9, 1, 1)] }) });
      const out = await h.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'DM words.', source: 'class', uses_max: 2 }] });
      expect(out.content).toContain('Updated feature: Indomitable (one use) → Indomitable (two uses)');
      expect(h.sheet().features.map((f) => [f.id, f.name, f.uses])).toEqual([['ind', 'Indomitable (two uses)', { max: 2, used: 1, recharge: 'long' }]]);
      // srd:class:barbarian, Rage: "the number of times shown for your Barbarian level in the Rages column".
      const rage: Feature = { id: 'rage', name: 'Rage', source: 'class', sourceName: 'Barbarian 1', description: '', uses: { max: 3, used: 0, recharge: 'long' } };
      const b = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Barbarian', 3), { features: [rage] }) });
      const added = await b.run('update_character', { features_add: [{ name: 'Rage (3 uses)', description: 'DM words.', source: 'class', uses_max: 3 }] });
      expect(added.content).toContain('Gained feature: Rage (3 uses) (3 uses, recharges on a Long Rest)');
      expect(b.sheet().features.map((f) => [f.name, f.sourceName])).toEqual([['Rage', 'Barbarian 1'], ['Rage (3 uses)', 'Granted in play']]);
    });

    it("features_add of a counted name under another source than the class's (a boon's, an item's) is added beside, and the class's entry stays the one entry the table grows: Indomitable 2 at 13 and 3 at 17, Action Surge 2 at 17, on level_up and the level-up dialog's steps alike (F1; srd:rule:fighter-indomitable, srd:rule:fighter-action-surge)", async () => {
      // srd:rule:fighter-indomitable: "You can use this feature twice before a Long Rest starting at level 13 and three
      // times before a Long Rest starting at level 17." srd:rule:fighter-action-surge: "Starting at level 17, you can use it
      // twice before a rest".
      const CHAMPION = FIGHTER_SRD.subclasses.find((s) => s.id === 'srd:subclass:champion')!;
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const family = (c: Character, base: string) => c.features.filter((f) => f.name.startsWith(base)).map((f) => [f.id, f.name, f.source, f.sourceName, f.uses]);
      /** The level-up dialog's own steps (LevelUpDialog's applyLevel): the book tables' read, levelUp with the level's features from the data, the read of every feature's uses after it. */
      const dialogTo = (start: Character, to: number): Character => {
        let c = start;
        while (c.classes[0].level < to) {
          const level = c.classes[0].level + 1;
          const newFeatures = gainedFeatures(FIGHTER_SRD, level, CHAMPION, { scores: c.abilityScores, characterLevel: level }, { have: c.features });
          const read = refreshBookTableCounts(c, SRD_BUILDER_DATA.classes).character;
          c = refreshFeatureUses(levelUp(read, { className: 'Fighter', classId: FIGHTER_SRD.id, hpMethod: 'average', newFeatures, equipment: SRD_BUILDER_DATA.equipment }).character, SRD_BUILDER_DATA);
        }
        return c;
      };
      const twoAt17 = ['surge', 'Action Surge (two uses)', 'class', 'Fighter 2', { max: 2, used: 0, recharge: 'short' }];
      // An SRD Fighter 9's boon: "Indomitable (two uses)" with 2 uses.
      const nine = hero(srdEntry('Fighter', 9, champion), { features: [own('surge', 'Action Surge (one use)', 2, 1), own('ind', 'Indomitable (one use)', 9, 1)] });
      const h = setup({ builderData: SRD_BUILDER_DATA, character: nine });
      const boon = await h.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'A boon of the Lantern-Saint: one more reroll.', source: 'boon', uses_max: 2 }] });
      expect(boon.content.split('\n')[0]).toBe('Gained feature: Indomitable (two uses) (2 uses, recharges on a Long Rest)');
      const withBoon = h.sheet();
      expect(withBoon.features.slice(0, 2)).toEqual(nine.features);
      const gift = withBoon.features[2];
      expect(gift).toMatchObject({ name: 'Indomitable (two uses)', source: 'boon', sourceName: 'Granted in play', uses: { max: 2, used: 0, recharge: 'long' } });
      const giftRow = [gift.id, gift.name, 'boon', 'Granted in play', gift.uses];
      const at13 = [['ind', 'Indomitable (two uses)', 'class', 'Fighter 9', { max: 2, used: 0, recharge: 'long' }], giftRow];
      const at17 = [['ind', 'Indomitable (three uses)', 'class', 'Fighter 9', { max: 3, used: 0, recharge: 'long' }], giftRow];
      const results: string[] = [];
      for (let level = 10; level <= 13; level++) results.push((await h.run('level_up', { class_name: 'Fighter' })).content);
      expect(family(h.sheet(), 'Indomitable')).toEqual(at13);
      expect(results[3]).toContain('\nFeature uses now: Indomitable (two uses) 1 → 2.\n');
      for (let level = 14; level <= 17; level++) results.push((await h.run('level_up', { class_name: 'Fighter' })).content);
      expect(family(h.sheet(), 'Indomitable')).toEqual(at17);
      expect(family(h.sheet(), 'Action Surge')).toEqual([twoAt17]);
      expect(results[7]).toContain('\nFeature uses now: Action Surge (two uses) 1 → 2 and Indomitable (three uses) 2 → 3.\n');
      // The family is held at every level: no reminder asks for a row of it.
      for (const out of results) expect(out).not.toMatch(/features to add to the sheet: [^\n]*(Indomitable|Action Surge)/);
      // The level-up dialog's steps give the same entries.
      expect(family(dialogTo(withBoon, 13), 'Indomitable')).toEqual(at13);
      const dialog17 = dialogTo(withBoon, 17);
      expect(family(dialog17, 'Indomitable')).toEqual(at17);
      expect(family(dialog17, 'Action Surge')).toEqual([twoAt17]);

      // An SRD Fighter 5's item: "Action Surge (two uses)" with 2 uses, recharging on a Short or Long Rest.
      const five = hero(srdEntry('Fighter', 5, champion), { features: [own('surge', 'Action Surge (one use)', 2, 1)] });
      const i = setup({ builderData: SRD_BUILDER_DATA, character: five });
      const item = await i.run('update_character', { features_add: [{ name: 'Action Surge (two uses)', description: 'The Lantern of the Second Breath.', source: 'item', uses_max: 2, recharge: 'short' }] });
      expect(item.content.split('\n')[0]).toBe('Gained feature: Action Surge (two uses) (2 uses, recharges on a Short or Long Rest)');
      const withItem = i.sheet();
      expect(withItem.features[0]).toEqual(five.features[0]);
      const lantern = withItem.features[1];
      expect(lantern).toMatchObject({ name: 'Action Surge (two uses)', source: 'item', sourceName: 'Granted in play', uses: { max: 2, used: 0, recharge: 'short' } });
      const surges17 = [twoAt17, [lantern.id, 'Action Surge (two uses)', 'item', 'Granted in play', lantern.uses]];
      let seventeen = '';
      for (let level = 6; level <= 17; level++) seventeen = (await i.run('level_up', { class_name: 'Fighter' })).content;
      expect(family(i.sheet(), 'Action Surge')).toEqual(surges17);
      expect(seventeen).toContain('\nFeature uses now: Action Surge (two uses) 1 → 2.\n');
      expect(family(dialogTo(withItem, 17), 'Action Surge')).toEqual(surges17);
    });

    const CHAMPION = FIGHTER_SRD.subclasses.find((s) => s.id === 'srd:subclass:champion')!;
    /** The level-up dialog's own steps (LevelUpDialog's applyLevel): the book tables' read, levelUp with the level's features from the data, the read of every feature's uses after it. */
    const dialogSteps = (start: Character, to: number): Character => {
      let c = start;
      while (c.classes[0].level < to) {
        const level = c.classes[0].level + 1;
        const newFeatures = gainedFeatures(FIGHTER_SRD, level, CHAMPION, { scores: c.abilityScores, characterLevel: level }, { have: c.features });
        const read = refreshBookTableCounts(c, SRD_BUILDER_DATA.classes).character;
        c = refreshFeatureUses(levelUp(read, { className: 'Fighter', classId: FIGHTER_SRD.id, hpMethod: 'average', newFeatures, equipment: SRD_BUILDER_DATA.equipment }).character, SRD_BUILDER_DATA);
      }
      return c;
    };

    it("a boon kept beside the class's Indomitable shares its name from Fighter 13: features_add of the name under the boon's source changes the boon and names it by its label, under the class's the class's entry, and a use by the boon's label spends the boon; at 17 the class's entry has 3 beside the boon's 2 on level_up and the level-up dialog's steps alike (F1/D1; srd:rule:fighter-indomitable: \"You can use this feature twice before a Long Rest starting at level 13 and three times before a Long Rest starting at level 17\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const named = (c: Character, name: string) => c.features.filter((f) => f.name === name);
      const brief = (c: Character) =>
        c.features
          .filter((f) => f.name.startsWith('Indomitable'))
          .map((f) => [f.name, f.source, f.uses?.max])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      // The class's entries as the level-up dialog adds them ("Fighter 9"), and as the DM records level_up's reminders
      // (features_add, source "class": "Granted in play", as the boon's, so the labels name the sources).
      const HEROES = [
        { who: 'dialog-made', entry: (f: Feature) => f, boonLabel: 'Indomitable (two uses) (Granted in play)', classLabel: 'Indomitable (two uses) (Fighter 9)' },
        { who: 'DM-recorded', entry: (f: Feature): Feature => ({ ...f, sourceName: 'Granted in play', description: 'As the table says.' }), boonLabel: 'Indomitable (two uses) (boon)', classLabel: 'Indomitable (two uses) (class)' },
      ];
      for (const { who, entry, boonLabel, classLabel } of HEROES) {
        const nine = hero(srdEntry('Fighter', 9, champion), { features: [entry(own('surge', 'Action Surge (one use)', 2, 1)), entry(own('ind', 'Indomitable (one use)', 9, 1))] });
        const h = setup({ builderData: SRD_BUILDER_DATA, character: nine });
        await h.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'A boon of the Lantern-Saint.', source: 'boon', uses_max: 2 }] });
        for (let level = 10; level <= 13; level++) await h.run('level_up', { class_name: 'Fighter' });
        const [cls, boon] = named(h.sheet(), 'Indomitable (two uses)');
        expect([cls.id, cls.source, cls.uses, boon.source, boon.uses], who).toEqual(['ind', 'class', { max: 2, used: 0, recharge: 'long' }, 'boon', { max: 2, used: 0, recharge: 'long' }]);
        // The boon's own call changes the boon, and its result says which by the label a use takes.
        const retold = await h.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'The Lantern-Saint renews the boon.', source: 'boon', uses_max: 2 }] });
        expect(retold.content.split('\n')[0], who).toBe(`Updated feature: ${boonLabel}`);
        const renewed = { ...boon, description: 'The Lantern-Saint renews the boon.' };
        expect(named(h.sheet(), 'Indomitable (two uses)'), who).toEqual([cls, renewed]);
        // A use by that label spends the boon.
        const used = await h.run('update_character', { features_use: [{ name: boonLabel }] });
        expect(used.content, who).toContain('Used Indomitable (two uses) (1/2 left; recharges on a Long Rest)');
        expect(named(h.sheet(), 'Indomitable (two uses)').map((f) => f.uses?.used), who).toEqual([0, 1]);
        await h.run('update_character', { features_restore: [{ name: boonLabel }] });
        // The class's call changes the class's entry.
        const restated = await h.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'Twice before a Long Rest.', source: 'class' }] });
        expect(restated.content.split('\n')[0], who).toBe(`Updated feature: ${classLabel}`);
        const thirteen = h.sheet();
        expect(named(thirteen, 'Indomitable (two uses)'), who).toEqual([{ ...cls, description: 'Twice before a Long Rest.' }, renewed]);
        // Fighter 17: the class's one entry has the table's 3, the boon its own 2, and no reminder asks for the row.
        let seventeen = '';
        for (let level = 14; level <= 17; level++) seventeen = (await h.run('level_up', { class_name: 'Fighter' })).content;
        expect(h.sheet().features.filter((f) => f.name.startsWith('Indomitable')), who).toEqual([
          { ...cls, name: 'Indomitable (three uses)', description: 'Twice before a Long Rest.', uses: { max: 3, used: 0, recharge: 'long' } },
          renewed,
        ]);
        expect(seventeen, who).toContain('\nFeature uses now: Action Surge (two uses) 1 → 2 and Indomitable (three uses) 2 → 3.\n');
        expect(seventeen, who).not.toMatch(/features to add to the sheet: [^\n]*Indomitable/);
        expect(brief(dialogSteps(thirteen, 17)), who).toEqual([
          ['Indomitable (three uses)', 'class', 3],
          ['Indomitable (two uses)', 'boon', 2],
        ]);
      }
      // The level-up dialog's steps keep the dialog-made hero's class entry whole: its id, source name and words.
      const nine = hero(srdEntry('Fighter', 9, champion), { features: [own('surge', 'Action Surge (one use)', 2, 1), own('ind', 'Indomitable (one use)', 9, 1)] });
      const d = setup({ builderData: SRD_BUILDER_DATA, character: nine });
      await d.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'A boon of the Lantern-Saint.', source: 'boon', uses_max: 2 }] });
      const thirteen = dialogSteps(d.sheet(), 13);
      const gift = named(thirteen, 'Indomitable (two uses)')[1];
      expect(named(thirteen, 'Indomitable (two uses)').map((f) => [f.id, f.source, f.sourceName])).toEqual([['ind', 'class', 'Fighter 9'], [gift.id, 'boon', 'Granted in play']]);
      const d13 = setup({ builderData: SRD_BUILDER_DATA, character: thirteen });
      const retold = await d13.run('update_character', { features_add: [{ name: 'Indomitable (two uses)', description: 'The Lantern-Saint renews the boon.', source: 'boon', uses_max: 2 }] });
      expect(retold.content.split('\n')[0]).toBe('Updated feature: Indomitable (two uses) (Granted in play)');
      expect(dialogSteps(d13.sheet(), 17).features.filter((f) => f.name.startsWith('Indomitable'))).toEqual([
        { ...named(thirteen, 'Indomitable (two uses)')[0], name: 'Indomitable (three uses)', uses: { max: 3, used: 0, recharge: 'long' } },
        { ...gift, description: 'The Lantern-Saint renews the boon.' },
      ]);
    });

    it("features_add of an older counted name with a number that isn't its count keeps the entry's own name, so no later level reads the older count: \"Action Surge (one use)\" with 2 at Fighter 17 keeps \"Action Surge (two uses)\" and its 2 to Fighter 20 on level_up and the level-up dialog's steps alike; the name's own count renames the entry, as before (F2; srd:rule:fighter-action-surge: \"Starting at level 17, you can use it twice before a rest\"; srd:rule:fighter-indomitable: \"three times before a Long Rest starting at level 17\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const family = (c: Character) => c.features.filter((f) => /^(Action Surge|Indomitable)/.test(f.name)).map((f) => [f.name, f.uses]);
      const short = (max: number) => ({ max, used: 0, recharge: 'short' });
      const long = (max: number) => ({ max, used: 0, recharge: 'long' });
      const at = (level: number) =>
        hero(srdEntry('Fighter', level, champion), {
          features: level < 17 ? [own('surge', 'Action Surge (one use)', 2, 1), own('ind', 'Indomitable (two uses)', 9, 2)] : [own('surge', 'Action Surge (two uses)', 2, 2), own('ind', 'Indomitable (three uses)', 9, 3)],
        });
      const AT_17 = [['Action Surge (two uses)', short(2)], ['Indomitable (three uses)', long(3)]];
      const CASES: { level: number; name: string; max: number; said: string; after: (level: number) => unknown[] }[] = [
        { level: 17, name: 'Action Surge (one use)', max: 2, said: 'Updated feature: Action Surge (two uses)', after: () => AT_17 },
        { level: 17, name: 'Indomitable (two uses)', max: 3, said: 'Updated feature: Indomitable (three uses)', after: () => AT_17 },
        {
          level: 13,
          name: 'Indomitable (one use)',
          max: 2,
          said: 'Updated feature: Indomitable (two uses)',
          after: (level: number) => (level < 17 ? [['Action Surge (one use)', short(1)], ['Indomitable (two uses)', long(2)]] : AT_17),
        },
        // The DM's own lower number under the older name: the entry takes the name, whose count it is, kept on both paths.
        { level: 17, name: 'Action Surge (one use)', max: 1, said: 'Updated feature: Action Surge (two uses) → Action Surge (one use)', after: () => [['Action Surge (one use)', short(1)], ['Indomitable (three uses)', long(3)]] },
      ];
      for (const k of CASES) {
        const why = `${k.name} with ${k.max} at Fighter ${k.level}`;
        const h = setup({ builderData: SRD_BUILDER_DATA, character: at(k.level) });
        const out = await h.run('update_character', { features_add: [{ name: k.name, description: 'The DM restates it.', source: 'class', uses_max: k.max }] });
        expect(out.content.split('\n')[0], why).toBe(k.said);
        expect(family(h.sheet()), why).toEqual(k.after(k.level));
        let dialog = h.sheet();
        for (let level = k.level + 1; level <= 20; level++) {
          const up = await h.run('level_up', { class_name: 'Fighter' });
          dialog = dialogSteps(dialog, level);
          expect(family(h.sheet()), `${why}, level_up to ${level}`).toEqual(k.after(level));
          expect(family(dialog), `${why}, the dialog's steps to ${level}`).toEqual(k.after(level));
          if (level !== 17) expect(up.content, `${why}, level_up to ${level}`).not.toContain('Feature uses now');
        }
      }
    });

    /** features_add as the DM sends it. */
    const featureCall = (name: string, source: string, description: string, usesMax?: number, recharge?: string) => ({
      features_add: [{ name, description, source, ...(usesMax ? { uses_max: usesMax } : {}), ...(recharge ? { recharge } : {}) }],
    });
    /** The rows a level_up result names: those to add, and the counted rows whose entry is on the sheet without uses. */
    const reminderRows = (out: string) => ({
      toAdd: /\n- New Fighter \d+ features to add to the sheet: ([^\n]+)\.\n/.exec(out)?.[1].split(', ') ?? [],
      withoutUses: [...out.matchAll(/\n- Fighter \d+: (.+) is on the sheet without its \d+ uses?\.(?=\n)/g)].map((m) => m[1]),
    });
    /** The DM's level_up, each row its reminder names recorded as a class feature with the row's count, as the DM is told. */
    const levelUpFollowing = async (h: ReturnType<typeof setup>): Promise<{ out: string; added: string[] }> => {
      const out = (await h.run('level_up', { class_name: 'Fighter' })).content;
      const { toAdd, withoutUses } = reminderRows(out);
      const added: string[] = [];
      for (const name of [...toAdd, ...withoutUses]) {
        const count = nameUseCount(name) ?? undefined;
        const r = await h.run('update_character', featureCall(name, 'class', 'As the table says.', count, count && name.startsWith('Action Surge') ? 'short' : undefined));
        added.push(r.content.split('\n')[0]);
      }
      return { out, added };
    };

    it("features_add of a class feature's counted name that a boon or an item beside the class's entry holds changes the class's entry, or joins beside the namesake while the sheet holds none, and the namesake keeps its source, words and uses to Fighter 20 on level_up, its reminders followed, and the level-up dialog's steps alike (F1, F3; srd:rule:fighter-indomitable: \"You can use this feature twice before a Long Rest starting at level 13 and three times before a Long Rest starting at level 17\"; srd:rule:fighter-action-surge: \"Starting at level 17, you can use it twice before a rest\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const short = (max: number) => ({ max, used: 0, recharge: 'short' });
      const long = (max: number) => ({ max, used: 0, recharge: 'long' });
      const indomitable = (level: number) => (level < 13 ? 'Indomitable (one use)' : level < 17 ? 'Indomitable (two uses)' : 'Indomitable (three uses)');
      const indCount = (level: number) => (level < 13 ? 1 : level < 17 ? 2 : 3);
      const family = (c: Character, base: string) => c.features.filter((f) => f.name.startsWith(base)).map((f) => [f.name, f.source, f.uses]);
      const total = (c: Character, base: string) => c.features.filter((f) => f.name.startsWith(base)).reduce((n, f) => n + (f.uses?.max ?? 0), 0);
      const gift = (name: string, max: number, source = 'boon', recharge?: string) => featureCall(name, source, 'A gift of the Lantern-Saint.', max, recharge);
      interface Case {
        why: string;
        level: number;
        base: string;
        /** The DM's calls after the level-up to that level (at the start level: before any), each with its result's first line. */
        calls: Record<number, { input: unknown; said: string }>;
        /** The family's entries at each level: name, source, uses. */
        at: (level: number) => unknown[];
        total: (level: number) => number;
        /** What level_up's reminder names at a level, and the result of the DM's features_add of its row. */
        reminder?: { level: number; line: string; added: string };
      }
      const CASES: Case[] = [
        {
          why: "(a) a boon \"Indomitable (two uses)\" from Fighter 9, the class's call of that name with 3 at Fighter 17",
          level: 8,
          base: 'Indomitable',
          calls: {
            9: { input: gift('Indomitable (two uses)', 2), said: 'Gained feature: Indomitable (two uses) (2 uses, recharges on a Long Rest)' },
            17: { input: featureCall('Indomitable (two uses)', 'class', 'The DM restates it.', 3), said: 'Updated feature: Indomitable (three uses)' },
          },
          at: (l) => [[indomitable(l), 'class', long(indCount(l))], ['Indomitable (two uses)', 'boon', long(2)]],
          total: (l) => indCount(l) + 2,
        },
        {
          why: "(b) the same boon, the class's call of its name with 1 at Fighter 10",
          level: 8,
          base: 'Indomitable',
          calls: {
            9: { input: gift('Indomitable (two uses)', 2), said: 'Gained feature: Indomitable (two uses) (2 uses, recharges on a Long Rest)' },
            10: { input: featureCall('Indomitable (two uses)', 'class', 'The DM restates it.', 1), said: 'Updated feature: Indomitable (one use)' },
          },
          at: (l) => [[indomitable(l), 'class', long(indCount(l))], ['Indomitable (two uses)', 'boon', long(2)]],
          total: (l) => indCount(l) + 2,
        },
        {
          why: "(c) a boon \"Indomitable (one use)\" from Fighter 5, the class's own from 9, and the class's call of the boon's name with 2 at Fighter 14",
          level: 4,
          base: 'Indomitable',
          calls: {
            5: { input: gift('Indomitable (one use)', 1), said: 'Gained feature: Indomitable (one use) (1 use, recharges on a Long Rest)' },
            14: { input: featureCall('Indomitable (one use)', 'class', 'The DM restates it.', 2), said: 'Updated feature: Indomitable (two uses)' },
          },
          at: (l) => [['Indomitable (one use)', 'boon', long(1)], ...(l < 9 ? [] : [[indomitable(l), 'class', long(indCount(l))]])],
          total: (l) => 1 + (l < 9 ? 0 : indCount(l)),
          reminder: {
            level: 9,
            line: '\n- New Fighter 9 features to add to the sheet: Indomitable (one use), Tactical Master.\n',
            added: 'Gained feature: Indomitable (one use) (1 use, recharges on a Long Rest), beside Indomitable (one use) (boon)',
          },
        },
        {
          why: "(d) an item's \"Action Surge (one use)\" from Fighter 1, the class's own from 2, and the class's call of the item's name with 2 at Fighter 17",
          level: 1,
          base: 'Action Surge',
          calls: {
            1: { input: gift('Action Surge (one use)', 1, 'item', 'short'), said: 'Gained feature: Action Surge (one use) (1 use, recharges on a Short or Long Rest)' },
            // No recharge given: the class's entry keeps its own, a Short or Long Rest (srd:rule:fighter-action-surge).
            17: { input: featureCall('Action Surge (one use)', 'class', 'The DM restates it.', 2), said: 'Updated feature: Action Surge (two uses)' },
          },
          at: (l) => [['Action Surge (one use)', 'item', short(1)], ...(l < 2 ? [] : [[l < 17 ? 'Action Surge (one use)' : 'Action Surge (two uses)', 'class', short(l < 17 ? 1 : 2)]])],
          total: (l) => 1 + (l < 2 ? 0 : l < 17 ? 1 : 2),
          reminder: {
            level: 2,
            line: '\n- New Fighter 2 features to add to the sheet: Action Surge (one use), Tactical Mind.\n',
            added: 'Gained feature: Action Surge (one use) (1 use, recharges on a Short or Long Rest), beside Action Surge (one use) (item)',
          },
        },
      ];
      for (const k of CASES) {
        for (const path of ['level_up', 'dialog'] as const) {
          const why = `${k.why}, ${path}`;
          const start = hero(srdEntry('Fighter', k.level, champion), { features: k.level >= 2 ? [own('surge', 'Action Surge (one use)', 2, 1)] : [] });
          let h = setup({ builderData: SRD_BUILDER_DATA, character: start });
          const calls = async (level: number) => {
            const call = k.calls[level];
            if (call) expect((await h.run('update_character', call.input)).content.split('\n')[0], `${why}, at ${level}`).toBe(call.said);
          };
          await calls(k.level);
          for (let level = k.level + 1; level <= 20; level++) {
            if (path === 'level_up') {
              const { out, added } = await levelUpFollowing(h);
              if (k.reminder?.level === level) {
                expect(out, `${why}, at ${level}`).toContain(k.reminder.line);
                expect(added[0], `${why}, at ${level}`).toBe(k.reminder.added);
              }
            } else h = setup({ builderData: SRD_BUILDER_DATA, character: dialogSteps(h.sheet(), level) });
            await calls(level);
            expect(family(h.sheet(), k.base), `${why}, at ${level}`).toEqual(k.at(level));
            expect(total(h.sheet(), k.base), `${why}, at ${level}`).toBe(k.total(level));
            // The namesake keeps the DM's words for it.
            expect(h.sheet().features.filter((f) => f.name.startsWith(k.base) && f.source !== 'class').map((f) => f.description), `${why}, at ${level}`).toEqual(['A gift of the Lantern-Saint.']);
          }
        }
      }
    });

    it("as before: the boon's own call changes the boon; the class's call changes a lone boon of a counted name for a class whose family no one counts (a Wizard), and a lone boon \"Tactical Mind\", a name without a count, whose row level_up then leaves out (srd:class:fighter table: \"| 2 | +2 | Action Surge (one use), Tactical Mind |\"; srd:rule:fighter-tactical-mind)", async () => {
      // srd:rule:fighter-tactical-mind: "When you fail an ability check, you can expend a use of your Second Wind to push
      // yourself toward success".
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const gift: Feature = { id: 'gift', name: 'Indomitable (two uses)', source: 'boon', sourceName: 'Granted in play', description: 'A gift of the Lantern-Saint.', uses: { max: 2, used: 0, recharge: 'long' } };
      const seventeen = hero(srdEntry('Fighter', 17, champion), { features: [own('surge', 'Action Surge (two uses)', 2, 2), own('ind', 'Indomitable (three uses)', 9, 3), gift] });
      const f = setup({ builderData: SRD_BUILDER_DATA, character: seventeen });
      const retold = await f.run('update_character', featureCall('Indomitable (two uses)', 'boon', 'The gift retold.', 2));
      expect(retold.content.split('\n')[0]).toBe('Updated feature: Indomitable (two uses)');
      expect(f.sheet().features).toEqual([seventeen.features[0], seventeen.features[1], { ...gift, description: 'The gift retold.' }]);
      // A boon's counted name no entry holds, without uses_max: added beside the class's family with no uses, the name's
      // count being the class's table's, not the boon's.
      const fresh = await f.run('update_character', featureCall('Indomitable (four uses)', 'boon', 'A greater gift.'));
      expect(fresh.content.split('\n')[0]).toBe('Gained feature: Indomitable (four uses)');
      expect(f.sheet().features.slice(0, 2)).toEqual([seventeen.features[0], seventeen.features[1]]);
      expect(f.sheet().features[3]).toMatchObject({ name: 'Indomitable (four uses)', source: 'boon' });
      expect(f.sheet().features[3].uses).toBeUndefined();
      // The Wizard Mira's boon of that name: her class counts no Indomitable, so the class's call changes the boon.
      const wizard = sampleCharacter();
      const w = setup({ builderData: SRD_BUILDER_DATA, character: { ...wizard, features: [...wizard.features, gift] } });
      expect((await w.run('update_character', featureCall('Indomitable (two uses)', 'class', 'The DM restates it.', 2))).content.split('\n')[0]).toBe('Updated feature: Indomitable (two uses)');
      expect(w.sheet().features.filter((x) => x.name.startsWith('Indomitable'))).toEqual([{ ...gift, source: 'class', description: 'The DM restates it.' }]);
      // A Fighter 1's boon "Tactical Mind": level_up's reminder at 2 leaves its row out, and the class's call changes the
      // boon, whose words are gone (the level-up dialog adds the class's own beside it instead).
      const one = hero(srdEntry('Fighter', 1, champion), { features: [] });
      const t = setup({ builderData: SRD_BUILDER_DATA, character: one });
      await t.run('update_character', featureCall('Tactical Mind', 'boon', 'A gift of the Lantern-Saint.'));
      const { out } = await levelUpFollowing(t);
      expect(out).toContain('\n- New Fighter 2 features to add to the sheet: Action Surge (one use).\n');
      expect((await t.run('update_character', featureCall('Tactical Mind', 'class', 'Second Wind for a failed check.'))).content.split('\n')[0]).toBe('Updated feature: Tactical Mind');
      expect(t.sheet().features.filter((x) => x.name === 'Tactical Mind').map((x) => [x.source, x.description])).toEqual([['class', 'Second Wind for a failed check.']]);
      const d = setup({ builderData: SRD_BUILDER_DATA, character: one });
      await d.run('update_character', featureCall('Tactical Mind', 'boon', 'A gift of the Lantern-Saint.'));
      const two = setup({ builderData: SRD_BUILDER_DATA, character: dialogSteps(d.sheet(), 2) });
      expect((await two.run('update_character', featureCall('Tactical Mind', 'class', 'Second Wind for a failed check.'))).content.split('\n')[0]).toBe('Updated feature: Tactical Mind (Fighter 2)');
      expect(two.sheet().features.filter((x) => x.name === 'Tactical Mind').map((x) => [x.source, x.description])).toEqual([
        ['boon', 'A gift of the Lantern-Saint.'],
        ['class', 'Second Wind for a failed check.'],
      ]);
    });

    it("the kept-ruling line names the features_add call that changes a ruled boon told apart from the class's entry of its name, and the call as the line gives it changes the boon: 3 + 2 Indomitable at Fighter 17 on level_up and the level-up dialog's steps alike (D1; srd:rule:fighter-indomitable: \"three times before a Long Rest starting at level 17\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const eight = hero(srdEntry('Fighter', 8, champion), { features: [own('surge', 'Action Surge (one use)', 2, 1)] });
      const gift = featureCall('Indomitable (two uses)', 'boon', 'A gift of the Lantern-Saint.', 2);
      const dims = featureCall('Indomitable (two uses)', 'boon', 'The favor dims.', 1);
      const indomitable = (c: Character) => c.features.filter((f) => f.name.startsWith('Indomitable')).map((f) => [f.name, f.source, f.uses?.max, f.uses?.ruled === true]);
      /** The call the line names, as the DM would send it with a new uses_max. */
      const followed = (line: string) => {
        const m = /changes it: name "([^"]+)", source "([^"]+)"\)/.exec(line);
        if (!m) throw new Error(`no call in: ${line}`);
        return featureCall(m[1], m[2], 'The favor returns.', 2);
      };
      // level_up, its reminders followed: the class's entry is the DM's, "Granted in play" as the boon is.
      const h = setup({ builderData: SRD_BUILDER_DATA, character: eight });
      await levelUpFollowing(h);
      await h.run('update_character', gift);
      for (let level = 10; level <= 13; level++) await levelUpFollowing(h);
      expect((await h.run('update_character', dims)).content.split('\n')[0]).toBe('Updated feature: Indomitable (two uses) (boon)');
      const { out } = await levelUpFollowing(h);
      const line = 'Kept your ruling: Indomitable (two uses) (boon) 1 use (a new uses_max in features_add changes it: name "Indomitable (two uses)", source "boon").';
      expect(out).toContain(`\n${line}\n`);
      expect((await h.run('update_character', followed(line))).content.split('\n')[0]).toBe('Updated feature: Indomitable (two uses) (boon)');
      expect(indomitable(h.sheet())).toEqual([
        ['Indomitable (two uses)', 'class', 2, false],
        ['Indomitable (two uses)', 'boon', 2, true],
      ]);
      for (let level = 15; level <= 17; level++) await levelUpFollowing(h);
      expect(indomitable(h.sheet())).toEqual([
        ['Indomitable (three uses)', 'class', 3, false],
        ['Indomitable (two uses)', 'boon', 2, true],
      ]);
      // The level-up dialog's steps: the class's entry is "Fighter 9", so the line labels the boon "(Granted in play)", as
      // the dialog's notice gives it (keptRulings).
      let c = dialogSteps(eight, 9);
      const step = async (input: unknown) => {
        const d = setup({ builderData: SRD_BUILDER_DATA, character: c });
        const said = (await d.run('update_character', input)).content.split('\n')[0];
        c = d.sheet();
        return said;
      };
      await step(gift);
      c = dialogSteps(c, 13);
      expect(await step(dims)).toBe('Updated feature: Indomitable (two uses) (Granted in play)');
      c = dialogSteps(c, 14);
      const notice = keptRulings(c)!;
      expect(notice).toBe('kept your ruling: Indomitable (two uses) (Granted in play) 1 use (a new uses_max in features_add changes it: name "Indomitable (two uses)", source "boon")');
      expect(await step(followed(notice))).toBe('Updated feature: Indomitable (two uses) (Granted in play)');
      c = dialogSteps(c, 17);
      expect(indomitable(c)).toEqual([
        ['Indomitable (three uses)', 'class', 3, false],
        ['Indomitable (two uses)', 'boon', 2, true],
      ]);
    });

    it("from Fighter 17 the class's entry has grown past the name of a ruled boon, alone in it again: the kept-ruling line names the boon's call, which a features_add with source \"class\" would not reach, and the call as the line gives it changes the boon while the class's entry keeps its 3, on level_up and the level-up dialog's steps alike (srd:rule:fighter-indomitable: \"three times before a Long Rest starting at level 17\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const eight = hero(srdEntry('Fighter', 8, champion), { features: [own('surge', 'Action Surge (one use)', 2, 1)] });
      const gift = featureCall('Indomitable (two uses)', 'boon', 'A gift of the Lantern-Saint.', 2);
      const dims = featureCall('Indomitable (two uses)', 'boon', 'The favor dims.', 1);
      const indomitable = (c: Character) => c.features.filter((f) => f.name.startsWith('Indomitable')).map((f) => [f.name, f.source, f.uses?.max, f.uses?.ruled === true]);
      const AT_17 = [
        ['Indomitable (three uses)', 'class', 3, false],
        ['Indomitable (two uses)', 'boon', 2, true],
      ];
      /** The call the line names, as the DM would send it with a new uses_max. */
      const followed = (line: string) => {
        const m = /changes it: name "([^"]+)", source "([^"]+)"\)/.exec(line);
        if (!m) throw new Error(`no call in: ${line}`);
        return featureCall(m[1], m[2], 'The favor returns.', 2);
      };
      // level_up, its reminders followed; the boon ruled to 1 at Fighter 13, where it shares the class's entry's name.
      const h = setup({ builderData: SRD_BUILDER_DATA, character: eight });
      await levelUpFollowing(h);
      await h.run('update_character', gift);
      for (let level = 10; level <= 13; level++) await levelUpFollowing(h);
      await h.run('update_character', dims);
      for (let level = 14; level <= 16; level++) await levelUpFollowing(h);
      const { out } = await levelUpFollowing(h);
      const line = 'Kept your ruling: Indomitable (two uses) 1 use (a new uses_max in features_add changes it: name "Indomitable (two uses)", source "boon").';
      expect(out).toContain(`\n${line}\n`);
      expect(featureToRewrite(h.sheet(), { name: 'Indomitable (two uses)', source: 'class' })?.name).toBe('Indomitable (three uses)');
      expect((await h.run('update_character', followed(line))).content.split('\n')[0]).toBe('Updated feature: Indomitable (two uses)');
      expect(indomitable(h.sheet())).toEqual(AT_17);
      for (let level = 18; level <= 20; level++) await levelUpFollowing(h);
      expect(indomitable(h.sheet())).toEqual([['Indomitable (three uses)', 'class', 3, false], ['Indomitable (two uses)', 'boon', 2, true]]);
      // The level-up dialog's steps: the dialog's notice gives the same line (keptRulings), and the call the same change.
      let c = dialogSteps(eight, 9);
      const step = async (input: unknown) => {
        const d = setup({ builderData: SRD_BUILDER_DATA, character: c });
        const said = (await d.run('update_character', input)).content.split('\n')[0];
        c = d.sheet();
        return said;
      };
      await step(gift);
      c = dialogSteps(c, 13);
      await step(dims);
      c = dialogSteps(c, 17);
      const notice = keptRulings(c)!;
      expect(notice).toBe('kept your ruling: Indomitable (two uses) 1 use (a new uses_max in features_add changes it: name "Indomitable (two uses)", source "boon")');
      expect(await step(followed(notice))).toBe('Updated feature: Indomitable (two uses)');
      expect(indomitable(dialogSteps(c, 20))).toEqual(AT_17);
    });

    it("a counted row the DM recorded without uses_max holds none of the table's later rows: level_up to Fighter 13 says \"Indomitable (two uses)\" is on the sheet without its 2 uses, not that it is to add, and the DM's features_add of it with that count gives the entry 2, no ruling; at 17 each entry still without uses gets that line, and its count gives it its uses; the totals to Fighter 20 are the level-up dialog's (D1; srd:rule:fighter-indomitable: \"You can use this feature twice before a Long Rest starting at level 13 and three times before a Long Rest starting at level 17.\"; srd:rule:fighter-action-surge: \"Starting at level 17, you can use it twice before a rest\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const family = (c: Character) => c.features.filter((f) => /^(Action Surge|Indomitable)/.test(f.name)).map((f) => [f.name, f.source, f.uses]);
      const total = (c: Character, base: string) => c.features.filter((f) => f.name.startsWith(base)).reduce((n, f) => n + (f.uses?.max ?? 0), 0);
      /** level_up, each row its reminder names (to add, or on the sheet without uses) recorded as a class feature: with the row's count, or without uses_max. */
      const levelUpRecording = async (h: ReturnType<typeof setup>, withCount: boolean) => {
        const out = (await h.run('level_up', { class_name: 'Fighter' })).content;
        const { toAdd: rows, withoutUses } = reminderRows(out);
        const said: string[] = [];
        for (const name of [...rows, ...withoutUses]) {
          const count = withCount ? (nameUseCount(name) ?? undefined) : undefined;
          const r = await h.run('update_character', featureCall(name, 'class', 'As the table says.', count, count && name.startsWith('Action Surge') ? 'short' : undefined));
          said.push(r.content.split('\n')[0]);
        }
        return { out, rows, withoutUses, said };
      };
      const one = hero(srdEntry('Fighter', 1, champion));
      const AT_20 = [
        ['Action Surge (two uses)', 'class', { max: 2, used: 0, recharge: 'short' }],
        ['Indomitable (three uses)', 'class', { max: 3, used: 0, recharge: 'long' }],
      ];
      const dialog = dialogSteps(one, 20);
      expect([total(dialog, 'Action Surge'), total(dialog, 'Indomitable')]).toEqual([2, 3]);
      // The DM leaves out uses_max at Fighter 2 and 9 and gives every later row its count; or leaves it out at 13 too.
      for (const bareAt of [[2, 9], [2, 9, 13]]) {
        const why = `no uses_max at ${bareAt.join(', ')}`;
        const h = setup({ builderData: SRD_BUILDER_DATA, character: one });
        const seen: Record<number, Awaited<ReturnType<typeof levelUpRecording>>> = {};
        for (let level = 2; level <= 20; level++) {
          seen[level] = await levelUpRecording(h, !bareAt.includes(level));
          if (level === 16) expect(family(h.sheet()).every(([, , uses]) => uses === undefined), why).toBe(bareAt.includes(13));
        }
        // No entry of the row yet at 2 and 9: the row is to add.
        expect([seen[2].rows, seen[2].withoutUses, seen[2].said[0]], why).toEqual([['Action Surge (one use)', 'Tactical Mind'], [], 'Gained feature: Action Surge (one use)']);
        expect([seen[9].rows, seen[9].withoutUses, seen[9].said[0]], why).toEqual([['Indomitable (one use)', 'Tactical Master'], [], 'Gained feature: Indomitable (one use)']);
        // At 13 the entry recorded without uses_max is on the sheet, renamed by the row: its own line, right after the
        // features to add.
        expect(seen[13].out, why).toContain('\n- New Fighter 13 features to add to the sheet: Studied Attacks.\n- Fighter 13: Indomitable (two uses) is on the sheet without its 2 uses.\n');
        expect([seen[13].rows, seen[13].withoutUses, seen[13].said], why).toEqual([['Studied Attacks'], ['Indomitable (two uses)'], ['Gained feature: Studied Attacks', 'Updated feature: Indomitable (two uses)']]);
        expect(seen[17].out, why).not.toContain('features to add to the sheet');
        if (bareAt.includes(13)) {
          expect(seen[17].out, why).toContain('\n- Fighter 17: Action Surge (two uses) is on the sheet without its 2 uses.\n- Fighter 17: Indomitable (three uses) is on the sheet without its 3 uses.\n');
          expect([seen[17].withoutUses, seen[17].said], why).toEqual([
            ['Action Surge (two uses)', 'Indomitable (three uses)'],
            ['Updated feature: Action Surge (two uses)', 'Updated feature: Indomitable (three uses)'],
          ]);
        } else {
          expect(seen[17].out, why).toContain('\n- Fighter 17: Action Surge (two uses) is on the sheet without its 2 uses.\n');
          expect([seen[17].withoutUses, seen[17].said], why).toEqual([['Action Surge (two uses)'], ['Updated feature: Action Surge (two uses)']]);
          expect(seen[17].out, why).toContain('\nFeature uses now: Indomitable (three uses) 2 → 3.\n');
        }
        // Only those levels name a counted row, and no ruling is kept at any.
        for (let level = 2; level <= 20; level++) {
          if (![2, 9, 13, 17].includes(level)) expect([...seen[level].rows, ...seen[level].withoutUses].filter((r) => nameUseCount(r) !== null), `${why}, ${level}`).toEqual([]);
          expect(seen[level].out, `${why}, ${level}`).not.toContain('Kept your ruling');
        }
        expect(family(h.sheet()), why).toEqual(AT_20);
        expect([total(h.sheet(), 'Action Surge'), total(h.sheet(), 'Indomitable')], why).toEqual([total(dialog, 'Action Surge'), total(dialog, 'Indomitable')]);
      }
    });

    it("level_up to Fighter 2 listing the table's counted row among new_features without uses_max says that row is on the sheet without its 1 use, not that it is to add, in the result and the player's log; features_add of it with uses_max 1 and its recharge gives the entry its use, no ruling, and no later level names it until 17 grows it (srd:class:fighter table: \"| 2 | +2 | Action Surge (one use), Tactical Mind |\"; srd:rule:fighter-action-surge: \"Starting at level 17, you can use it twice before a rest\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const surge = (c: Character) => c.features.filter((f) => f.name.startsWith('Action Surge')).map((f) => [f.name, f.sourceName, f.uses]);
      const h = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 1, champion)) });
      const NEW = [
        { name: 'Action Surge (one use)', description: 'One more action on your turn.' },
        { name: 'Tactical Mind', description: 'Second Wind for a failed ability check.' },
      ];
      const out = (await h.run('level_up', { class_name: 'Fighter', new_features: NEW })).content;
      const line = 'Fighter 2: Action Surge (one use) is on the sheet without its 1 use.';
      expect(out).toContain('\nNew features: Action Surge (one use), Tactical Mind.\n');
      expect(out).toContain(`\nChoices the player still needs to make:\n- ${line}\n`);
      expect(out).not.toMatch(/features to add to the sheet: [^\n]*Action Surge/);
      expect(toolLog(h, 'level_up')?.detail?.split('\n')).toContain(line);
      expect(surge(h.sheet())).toEqual([['Action Surge (one use)', 'Fighter 2', undefined]]);
      // The DM gives it its count: the entry's own name, its use, no ruling.
      const given = await h.run('update_character', featureCall('Action Surge (one use)', 'class', 'One more action on your turn.', 1, 'short'));
      expect(given.content.split('\n')[0]).toBe('Updated feature: Action Surge (one use)');
      expect(surge(h.sheet())).toEqual([['Action Surge (one use)', 'Fighter 2', { max: 1, used: 0, recharge: 'short' }]]);
      // No later level names it, until the table's row at 17 grows the entry in place.
      for (let level = 3; level <= 17; level++) {
        const { out: up } = await levelUpFollowing(h);
        expect(reminderRows(up).withoutUses, `level ${level}`).toEqual([]);
        if (level < 17) expect(up, `level ${level}`).not.toContain('Action Surge');
      }
      const seventeen = toolLog(h, 'level_up')?.detail ?? '';
      expect(seventeen).toContain('Feature uses now: Action Surge (two uses) 1 → 2 and Indomitable (three uses) 2 → 3.');
      expect(seventeen).not.toContain('to add to the sheet: Action Surge');
      expect(surge(h.sheet())).toEqual([['Action Surge (two uses)', 'Fighter 2', { max: 2, used: 0, recharge: 'short' }]]);
    });

    it("level_up to Fighter 2 listing the family's bare \"Action Surge\" among new_features without uses_max names the table's row to add, as no entry of the row's name is on the sheet; features_add of the row's name as a class feature, with uses_max 1 or without it, renames that entry and gives it the row's 1 use, no ruling, and the row at 17 grows it to 2 (srd:class:fighter table: \"| 2 | +2 | Action Surge (one use), Tactical Mind |\"; srd:rule:fighter-action-surge: \"Starting at level 17, you can use it twice before a rest\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const surge = (c: Character) => c.features.filter((f) => f.name.startsWith('Action Surge')).map((f) => [f.name, f.sourceName, f.uses]);
      const NEW = [
        { name: 'Action Surge', description: 'One more action on your turn.' },
        { name: 'Tactical Mind', description: 'Second Wind for a failed ability check.' },
      ];
      for (const usesMax of [1, undefined]) {
        const why = usesMax ? 'with uses_max 1' : 'without uses_max';
        const h = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 1, champion)) });
        const out = (await h.run('level_up', { class_name: 'Fighter', new_features: NEW })).content;
        expect(out, why).toContain('\nNew features: Action Surge, Tactical Mind.\n');
        expect(out, why).toContain('\nChoices the player still needs to make:\n- New Fighter 2 features to add to the sheet: Action Surge (one use).\n');
        expect(reminderRows(out).withoutUses, why).toEqual([]);
        expect(toolLog(h, 'level_up')?.detail?.split('\n'), why).toContain('New Fighter 2 features to add to the sheet: Action Surge (one use).');
        expect(surge(h.sheet()), why).toEqual([['Action Surge', 'Fighter 2', undefined]]);
        // The DM records the row as the reminder names it: the call goes to the family's entry, which takes the row's name.
        const given = await h.run('update_character', featureCall('Action Surge (one use)', 'class', 'One more action on your turn.', usesMax, 'short'));
        expect(given.content.split('\n')[0], why).toBe('Updated feature: Action Surge → Action Surge (one use)');
        expect(surge(h.sheet()), why).toEqual([['Action Surge (one use)', 'Fighter 2', { max: 1, used: 0, recharge: 'short' }]]);
        for (let level = 3; level <= 17; level++) {
          const { out: up } = await levelUpFollowing(h);
          expect(up, `${why}, level ${level}`).not.toContain('Kept your ruling');
          if (level < 17) expect(up, `${why}, level ${level}`).not.toContain('Action Surge');
        }
        expect(toolLog(h, 'level_up')?.detail, why).toContain('Feature uses now: Action Surge (two uses) 1 → 2 and Indomitable (three uses) 2 → 3.');
        expect(surge(h.sheet()), why).toEqual([['Action Surge (two uses)', 'Fighter 2', { max: 2, used: 0, recharge: 'short' }]]);
      }
    });

    it("level_up from Fighter 8 holding the DM's \"Indomitable (two uses)\" recorded without uses_max names the table's row \"Indomitable (one use)\" to add, as no entry of the row's name is on the sheet; features_add of the row's name with uses_max 1 renames that entry and gives it 1 use, no ruling, which the table's rows grow to 2 at 13 and 3 at 17; the level-up dialog's steps keep the DM's 2 as a ruling from 9, so the two agree only from Fighter 13 to 16 (srd:class:fighter table: \"| 9 | +4 | Indomitable (one use), Tactical Master |\", \"| 13 | +5 | Indomitable (two uses), Studied Attacks |\"; srd:rule:fighter-indomitable: \"You can use this feature twice before a Long Rest starting at level 13 and three times before a Long Rest starting at level 17.\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const dm: Feature = { id: 'ind', name: 'Indomitable (two uses)', source: 'class', sourceName: 'Granted in play', description: 'The DM recorded it.' };
      const eight = hero(srdEntry('Fighter', 8, champion), { features: [own('surge', 'Action Surge (one use)', 2, 1), dm] });
      const indomitable = (c: Character) => c.features.filter((f) => f.name.startsWith('Indomitable')).map((f) => [f.name, f.uses?.max, f.uses?.ruled === true]);
      const tableName = (level: number) => (level < 13 ? 'Indomitable (one use)' : level < 17 ? 'Indomitable (two uses)' : 'Indomitable (three uses)');
      const tableCount = (level: number) => (level < 13 ? 1 : level < 17 ? 2 : 3);
      const h = setup({ builderData: SRD_BUILDER_DATA, character: eight });
      const out = (await h.run('level_up', { class_name: 'Fighter' })).content;
      expect(out).toContain('\n- New Fighter 9 features to add to the sheet: Indomitable (one use), Tactical Master.\n');
      expect(reminderRows(out).withoutUses).toEqual([]);
      expect(indomitable(h.sheet())).toEqual([['Indomitable (two uses)', undefined, false]]);
      const given = await h.run('update_character', featureCall('Indomitable (one use)', 'class', 'As the table says.', 1));
      expect(given.content.split('\n')[0]).toBe('Updated feature: Indomitable (two uses) → Indomitable (one use)');
      const dmPath: Record<number, unknown[]> = { 9: indomitable(h.sheet()) };
      for (let level = 10; level <= 20; level++) {
        const { out: up } = await levelUpFollowing(h);
        expect(up, `level ${level}`).not.toContain('Kept your ruling');
        expect(reminderRows(up).withoutUses, `level ${level}`).toEqual([]);
        dmPath[level] = indomitable(h.sheet());
      }
      // The level-up dialog's steps from the same sheet: its row carries the table's 1 use, so the merge keeps the DM's
      // higher count, 2, as the DM's ruling (a kept count above the class table's at the class level), which no later
      // row grows; the DM's level_up had no uses to merge, and the DM's call gave the entry the row's name and count.
      let dialog = eight;
      for (let level = 9; level <= 20; level++) {
        dialog = dialogSteps(dialog, level);
        expect(dmPath[level], `level_up, level ${level}`).toEqual([[tableName(level), tableCount(level), false]]);
        expect(indomitable(dialog), `the dialog's steps, level ${level}`).toEqual([['Indomitable (two uses)', 2, true]]);
      }
      const totals = (level: number) => [dmPath[level][0], indomitable(dialogSteps(eight, level))[0]].map((x) => (x as unknown[])[1]);
      expect([9, 12, 13, 16, 17, 20].map(totals)).toEqual([[1, 2], [1, 2], [2, 2], [2, 2], [3, 2], [3, 2]]);
    });

    it("after a boon's call of the very name the class's lone entry holds has made that entry the boon's, the class's call of the name adds the class's entry beside it, not moving it back (srd:rule:fighter-indomitable: \"You can use this feature twice before a Long Rest starting at level 13\")", async () => {
      const champion = { subclass: CHAMPION.name, subclassId: CHAMPION.id };
      const thirteen = hero(srdEntry('Fighter', 13, champion), { features: [own('surge', 'Action Surge (one use)', 2, 1), own('ind', 'Indomitable (two uses)', 9, 2)] });
      const entries = (c: Character) => c.features.filter((f) => f.name.startsWith('Indomitable')).map((f) => [f.id === 'ind', f.name, f.source, f.sourceName, f.uses?.max]);
      const h = setup({ builderData: SRD_BUILDER_DATA, character: thirteen });
      const taken = await h.run('update_character', featureCall('Indomitable (two uses)', 'boon', 'A gift of the Lantern-Saint.', 2));
      expect(taken.content.split('\n')[0]).toBe('Updated feature: Indomitable (two uses)');
      expect(entries(h.sheet())).toEqual([[true, 'Indomitable (two uses)', 'boon', 'Fighter 9', 2]]);
      const back = await h.run('update_character', featureCall('Indomitable (two uses)', 'class', 'Twice before a Long Rest.', 2));
      expect(back.content.split('\n')[0]).toBe('Gained feature: Indomitable (two uses) (2 uses, recharges on a Long Rest), beside Indomitable (two uses) (Fighter 9)');
      expect(entries(h.sheet())).toEqual([
        [true, 'Indomitable (two uses)', 'boon', 'Fighter 9', 2],
        [false, 'Indomitable (two uses)', 'class', 'Granted in play', 2],
      ]);
    });

    it("the kept-ruling line's call for a ruled entry told apart from a namesake is, under every source but a transformation's, an update_character features_add the tool's schema takes and one that changes that entry; those are exactly the sources features_add takes (D3)", () => {
      // Every FeatureSource, which the compiler checks: a source added to the type fails here until it is listed, and is
      // then checked as the others are.
      const SOURCES = { class: true, subclass: true, species: true, background: true, feat: true, boon: true, transformation: true, item: true, homebrew: true, other: true } satisfies Record<FeatureSource, true>;
      const sources = Object.keys(SOURCES) as FeatureSource[];
      const tool = DM_TOOLS.find((t) => t.name === 'update_character') as unknown as { input_schema: { properties: { features_add: { items: { properties: { source: { enum: string[] } } } } } } };
      expect([...tool.input_schema.properties.features_add.items.properties.source.enum].sort()).toEqual(sources.filter((x) => x !== 'transformation').sort());
      for (const source of sources.filter((x) => x !== 'transformation')) {
        const ruled: Feature = { id: 'ruled', name: 'Lantern Luck', source, sourceName: 'Lantern-Saint', description: 'Invented.', uses: { max: 1, used: 0, recharge: 'long', ruled: true } };
        const namesake: Feature = { id: 'namesake', name: 'Lantern Luck', source: source === 'other' ? 'homebrew' : 'other', sourceName: 'Mothkin', description: 'Invented.', uses: { max: 2, used: 0, recharge: 'long' } };
        const c = sampleCharacter({ features: [namesake, ruled] });
        const line = keptRulings(c) ?? '';
        expect(line, source).toMatch(/^kept your ruling: Lantern Luck \(Lantern-Saint\) 1 use \(a new uses_max in features_add changes it: name "[^"]+", source "[^"]+"\)$/);
        const [, name, called] = /: name "([^"]+)", source "([^"]+)"\)$/.exec(line) ?? [];
        const parsed = TOOL_SCHEMAS.update_character.safeParse({ features_add: [{ name, description: 'The DM changes it.', source: called, uses_max: 2 }] });
        expect(parsed.success, `${source}: ${line}`).toBe(true);
        const call = parsed.data?.features_add?.[0];
        expect(call && featureToRewrite(c, call)?.id, source).toBe('ruled');
      }
    });

    it("level_up of a Wizard 5 / Fighter 1 holding the DM's boon \"Action Surge (two uses)\", with the table's row among new_features: the class's entry is kept under the boon's name, the merge names both, and the row is no new feature; a book's row isn't among the book's features added either; without new_features the boon is kept, as before (F3; srd:class:fighter table: \"| 2 | +2 | Action Surge (one use), Tactical Mind |\")", async () => {
      const boon: Feature = { id: 'boon', name: 'Action Surge (two uses)', source: 'class', sourceName: 'Granted in play', description: 'A boon of the Lantern-Saint.', uses: { max: 2, used: 0, recharge: 'short' } };
      const wizard = caster('Wizard', 5, []);
      const multi = (fighter: ClassLevel): Character => ({ ...wizard, classes: [...wizard.classes, fighter], hitDice: [...wizard.hitDice, { die: 10, total: 1, spent: 0 }], features: [boon] });
      const ROW = [
        { name: 'Action Surge (one use)', description: 'One more action on your turn.', uses_max: 1, recharge: 'short' },
        { name: 'Tactical Mind', description: 'Second Wind for a failed ability check.' },
      ];
      const merge = '\nAction Surge (one use) and Action Surge (two uses) merged into Action Surge (two uses): 2 uses, 2 left.\n';
      const ruling = '\nKept your ruling: Action Surge (two uses) 2 uses (a new uses_max in features_add changes it).\n';
      const surges = (c: Character) => c.features.filter((f) => f.name.startsWith('Action Surge')).map((f) => [f.id === 'boon', f.name, f.uses]);
      const h = setup({ builderData: SRD_BUILDER_DATA, character: multi(srdEntry('Fighter', 1)) });
      const out = await h.run('level_up', { class_name: 'Fighter', new_features: ROW });
      expect(surges(h.sheet())).toEqual([[false, 'Action Surge (two uses)', { max: 2, used: 0, recharge: 'short', ruled: true }]]);
      expect(out.content).toContain(`\nNew features: Tactical Mind.${merge}`);
      expect(out.content).not.toContain('New features: Action Surge');
      expect(out.content).toContain(ruling);
      expect(out.content).not.toContain('features to add to the sheet');
      expect(toolLog(h, 'level_up')?.detail).toContain(`New features: Tactical Mind.${merge.trimEnd()}`);
      // Without new_features the boon is the entry kept, its count the DM's ruling, and Tactical Mind is to add: as before.
      const plain = setup({ builderData: SRD_BUILDER_DATA, character: multi(srdEntry('Fighter', 1)) });
      const kept = await plain.run('level_up', { class_name: 'Fighter' });
      expect(surges(plain.sheet())).toEqual([[true, 'Action Surge (two uses)', { max: 2, used: 0, recharge: 'short', ruled: true }]]);
      expect(kept.content).not.toContain('merged');
      expect(kept.content).not.toContain('New features:');
      expect(kept.content).toContain(ruling);
      expect(kept.content).toContain('\n- New Fighter 2 features to add to the sheet: Tactical Mind.\n');
      // A 2024 book's Fighter whose features keep the table's names, each with its text (a ref): the book's row folds into
      // the boon's name too, so the book's features added name Tactical Mind only.
      const ref = (name: string, level: number): ImportedRef => ({ sourceId: 'lantern', sourceTitle: 'The Lanternfall Handbook', entryId: 'lib:lantern:class:fighter-named', kind: 'class', entryName: 'Fighter', part: name, level, textHash: '', textCopied: true });
      const named: ClassOption = { ...BOOK, id: 'lib:lantern:class:fighter-named', features: FIGHTER_SRD.features.map((f) => ({ ...f, ref: ref(f.name, f.level) })) };
      const data: BuilderData = { ...SRD_BUILDER_DATA, classes: [named, ...SRD_BUILDER_DATA.classes.filter((c) => c.id !== FIGHTER_SRD.id)] };
      const book = setup({ builderData: data, character: multi({ ...bookFighter(1), classId: named.id, ref: { ...bookFighter(1).ref!, entryId: named.id } }) });
      const fromBook = await book.run('level_up', { class_name: 'Fighter' });
      expect(surges(book.sheet())).toEqual([[false, 'Action Surge (two uses)', { max: 2, used: 0, recharge: 'short', ruled: true }]]);
      expect(fromBook.content).toContain(`\nNew features: Tactical Mind.${merge}`);
      expect(fromBook.content).toContain("\nFeatures from the player's books (added with their text):\n- Tactical Mind (The Lanternfall Handbook) — get_character_sheet has its text\n");
      expect(fromBook.content).not.toContain('- Action Surge (one use) (The Lanternfall Handbook)');
    });
  });

  describe("update_character speed for a Monk 6 (srd:rule:monk-unarmored-movement; the Monk Features table's \"+15 ft.\" at 6)", () => {
    it("says what speed is and the Speed the app reads now, after the call's every step; nothing for a hero without such a feature", async () => {
      const h = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Monk', 6)) });
      const out = await h.run('update_character', { speed: 40 });
      expect(out.content).toContain(
        'Speed 30 ft. → 40 ft.\nspeed is the Speed before Unarmored Movement, which the app adds: Mira Voss\'s Speed is now 55 ft (base 40 ft; Unarmored Movement: +15 ft).\n',
      );
      expect(out.content).toContain('· Speed 55 ft (Unarmored Movement) ·');
      // An Exhaustion in the same call counts (srd:condition:exhaustion: "Your Speed is reduced by a number of feet equal to 5 times your Exhaustion level").
      const tired = setup({ builderData: SRD_BUILDER_DATA, character: { ...hero(srdEntry('Monk', 6)), name: '' } });
      expect((await tired.run('update_character', { speed: 40, exhaustion_change: 2 })).content).toContain(
        "speed is the Speed before Unarmored Movement, which the app adds: The hero's Speed is now 45 ft (base 40 ft; Unarmored Movement: +15 ft; Exhaustion 2: −10 ft).",
      );
      const wizard = setup();
      expect((await wizard.run('update_character', { speed: 25 })).content).not.toContain('speed is the Speed');
    });

    it('names the feature a Shield suspends, in the sheet\'s words for it (srd:rule:monk-unarmored-movement: "while you aren\'t wearing armor or wielding a Shield")', async () => {
      const shield = { id: 'sh', name: 'Shield', quantity: 1, equipped: true, category: 'shield' as const, armor: { kind: 'shield' as const, baseAc: 2, dexCap: 0 } };
      const h = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Monk', 6), { inventory: [shield] }) });
      expect((await h.run('update_character', { speed: 35 })).content).toContain(
        "Speed 30 ft. → 35 ft.\nspeed is the Speed before Unarmored Movement, which the app adds: Mira Voss's Speed is now 35 ft (base 35 ft; Unarmored Movement: no +15 ft in armor or with a Shield).\n",
      );
    });

    it("names only the features the app adds: a 2014 book's Monk 6 beside an SRD Barbarian 5 hears Fast Movement, an SRD Monk 6 / Barbarian 5 both (srd:rule:barbarian-fast-movement)", async () => {
      // srd:rule:barbarian-fast-movement: "Your speed increases by 10 feet while you aren't wearing Heavy armor." An
      // older-edition book's Monk gets no Unarmored Movement from the app (its numbers can differ), so the DM keeps that
      // one in speed: the line doesn't call it a feature the app adds.
      const ref: ImportedRef = { sourceId: 'lamp', sourceTitle: 'The Lamp Folio', entryId: 'lib:lamp:class:monk', kind: 'class', entryName: 'Monk', textHash: '', textCopied: false, format: '2014' };
      const bookMonk: ClassLevel = { classId: 'lib:lamp:class:monk', name: 'Monk', level: 6, hitDie: 8, casterType: 'none', ref };
      const older = setup({ builderData: SRD_BUILDER_DATA, character: hero(bookMonk, { classes: [bookMonk, srdEntry('Barbarian', 5)] }) });
      expect((await older.run('update_character', { speed: 45 })).content).toContain(
        "Speed 30 ft. → 45 ft.\nspeed is the Speed before Fast Movement, which the app adds: Mira Voss's Speed is now 55 ft (base 45 ft; Fast Movement: +10 ft).\n",
      );
      const both = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Monk', 6), { classes: [srdEntry('Monk', 6), srdEntry('Barbarian', 5)] }) });
      expect((await both.run('update_character', { speed: 35 })).content).toContain(
        "speed is the Speed before Unarmored Movement and Fast Movement, which the app adds: Mira Voss's Speed is now 60 ft (base 35 ft; Unarmored Movement: +15 ft; Fast Movement: +10 ft).",
      );
      // Three (srd:rule:ranger-roving: "Your Speed increases by 10 feet while you aren't wearing Heavy armor"), and none
      // for a call that leaves speed alone.
      const three = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Monk', 2), { classes: [srdEntry('Monk', 2), srdEntry('Barbarian', 5), srdEntry('Ranger', 6)] }) });
      expect((await three.run('update_character', { speed: 30 })).content).toContain(
        "speed is the Speed before Unarmored Movement, Fast Movement and Roving, which the app adds: Mira Voss's Speed is now 60 ft (base 30 ft; Unarmored Movement: +10 ft; Fast Movement: +10 ft; Roving: +10 ft).",
      );
      expect((await three.run('update_character', { exhaustion_change: 1 })).content).not.toContain('speed is the Speed');
    });

    it("transform_character says the same when a transformation moves the Speed (begun, advanced, ended), for the DM only; nothing when it doesn't, or for a hero without such a feature", async () => {
      const begin = { action: 'begin', name: 'Galemark', summary: 'Invented: the wind at the heels.', origin: 'accepted', player_chose_it: true, speed_change: 10, reason: 'Invented: a wind blessing' };
      const h = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Monk', 6)) });
      expect((await h.run('transform_character', begin)).content).toContain(
        "\n- Speed 30 → 40 ft (+10 ft)\nThe transformation changes the Speed before Unarmored Movement, which the app adds: Mira Voss's Speed is now 55 ft (base 40 ft; Unarmored Movement: +15 ft).\n",
      );
      // The player's log keeps the change itself.
      expect(toolLog(h, 'transform_character')?.detail).toContain('- Speed 30 → 40 ft (+10 ft)');
      expect(toolLog(h, 'transform_character')?.detail).not.toContain('which the app adds');
      const stage = (n: number, change: object) => ({ action: 'advance', name: 'Galemark', stage: `Stage ${n}`, player_chose_it: true, reason: 'Invented: the wind rises', ...change });
      expect((await h.run('transform_character', stage(2, { speed_change: 5 }))).content).toContain(
        "The transformation changes the Speed before Unarmored Movement, which the app adds: Mira Voss's Speed is now 60 ft (base 45 ft; Unarmored Movement: +15 ft).",
      );
      expect((await h.run('transform_character', stage(3, { darkvision: 90 }))).content).not.toContain('The transformation changes');
      expect((await h.run('transform_character', { action: 'end', name: 'Galemark', reason: 'Invented: the wind passes' })).content).toContain(
        "The transformation changes the Speed before Unarmored Movement, which the app adds: Mira Voss's Speed is now 45 ft (base 30 ft; Unarmored Movement: +15 ft).",
      );
      const unnamed = setup({ builderData: SRD_BUILDER_DATA, character: { ...hero(srdEntry('Monk', 6)), name: '' } });
      expect((await unnamed.run('transform_character', begin)).content).toContain("which the app adds: The hero's Speed is now 55 ft");
      const wizard = await setup({ builderData: SRD_BUILDER_DATA }).run('transform_character', begin);
      expect(wizard.content).toContain('- Speed 30 → 40 ft (+10 ft)');
      expect(wizard.content).not.toContain('The transformation changes');
    });
  });
});

describe("level_up's new features by the class's own level, and a restated feature's recharge", () => {
  it('labels the new features of a multiclass hero with the class\'s new level, not the character level (srd:rule:multiclassing-class-features: "When you gain a new level in a class, you get its features for that level.")', async () => {
    const boon = { name: 'Lantern Oath', description: 'A homebrew boon from the story.' };
    // A Wizard 5 / Fighter 1 taking a second Fighter level: "Fighter 2", not the character level's "Fighter 7".
    const fighter = setup({ character: multiCaster([srdEntry('Wizard', 5), srdEntry('Fighter', 1)], []) });
    expect((await fighter.run('level_up', { class_name: 'Fighter', new_features: [boon] })).isError).toBeUndefined();
    expect(fighter.sheet().classes.map((cl) => [cl.name, cl.level])).toEqual([['Wizard', 5], ['Fighter', 2]]);
    expect(fighter.sheet().features.find((f) => f.name === 'Lantern Oath')).toMatchObject({ source: 'class', sourceName: 'Fighter 2' });
    // The class as the sheet names it, whatever case the call uses.
    const lower = setup({ character: multiCaster([srdEntry('Wizard', 5), srdEntry('Fighter', 1)], []) });
    await lower.run('level_up', { class_name: 'fighter', new_features: [boon] });
    expect(lower.sheet().features.find((f) => f.name === 'Lantern Oath')?.sourceName).toBe('Fighter 2');
    // A first level in a new class, whatever case the call uses: "Rogue 1", not "Rogue 6" or "rogue 1".
    const rogue = setup({ character: multiCaster([srdEntry('Wizard', 5)], []) });
    expect((await rogue.run('level_up', { class_name: 'rogue', new_features: [boon] })).isError).toBeUndefined();
    expect(rogue.sheet().features.find((f) => f.name === 'Lantern Oath')?.sourceName).toBe('Rogue 1');
    // A class the SRD doesn't name (the DM's homebrew, added by a first level_up), then called in another case: the
    // sheet's name too.
    const warden = setup({ character: multiCaster([srdEntry('Wizard', 5)], []) });
    expect((await warden.run('level_up', { class_name: 'Lantern Warden', hit_die: 8 })).isError).toBeUndefined();
    expect((await warden.run('level_up', { class_name: 'lantern warden', new_features: [boon] })).isError).toBeUndefined();
    expect(warden.sheet().classes.map((cl) => [cl.name, cl.level])).toEqual([['Wizard', 5], ['Lantern Warden', 2]]);
    expect(warden.sheet().features.find((f) => f.name === 'Lantern Oath')?.sourceName).toBe('Lantern Warden 2');
    // One class: the class level is the character level, as before.
    const one = setup({ character: hero(srdEntry('Fighter', 2)) });
    await one.run('level_up', { class_name: 'Fighter', new_features: [boon] });
    expect(one.sheet().features.find((f) => f.name === 'Lantern Oath')?.sourceName).toBe('Fighter 3');
  });

  it('a features_add restating an entry\'s uses without a recharge keeps the entry\'s (srd:rule:fighter-action-surge: "Once you use this feature, you can\'t do so again until you finish a Short or Long Rest.")', async () => {
    const surge: Feature = { id: 'surge', name: 'Action Surge (one use)', source: 'class', sourceName: 'Fighter 2', description: 'One more action.', uses: { max: 1, used: 1, recharge: 'short' } };
    const restate = (extra: Record<string, unknown>) => ({ features_add: [{ name: 'Action Surge (one use)', source: 'class', description: 'The DM restates it.', uses_max: 2, ...extra }] });
    const h = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 2), { features: [surge] }) });
    expect((await h.run('update_character', restate({}))).isError).toBeUndefined();
    expect(h.sheet().features.filter((f) => f.name.startsWith('Action Surge'))).toEqual([
      expect.objectContaining({ id: 'surge', uses: expect.objectContaining({ max: 2, used: 1, recharge: 'short' }) }),
    ]);
    // A recharge the call gives is the DM's.
    await h.run('update_character', restate({ recharge: 'long' }));
    expect(h.sheet().features.find((f) => f.id === 'surge')?.uses?.recharge).toBe('long');
    // An entry without uses has no recharge to keep: features_add's default, a Long Rest.
    const bare: Feature = { id: 'oath', name: 'Lantern Oath', source: 'class', sourceName: 'Granted in play', description: 'A boon.' };
    const none = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 2), { features: [bare] }) });
    await none.run('update_character', { features_add: [{ name: 'Lantern Oath', source: 'class', description: 'Now with uses.', uses_max: 1 }] });
    expect(none.sheet().features.find((f) => f.id === 'oath')?.uses).toMatchObject({ max: 1, recharge: 'long' });
    // Beside a namesake under another source (a boon's, at dawn): the class's entry is added with the default and,
    // restated, keeps its own Long Rest, not the boon's (srd:rule:fighter-indomitable: "you can't use this feature
    // again until you finish a Long Rest").
    const boon: Feature = { id: 'boon', name: 'Indomitable (one use)', source: 'boon', sourceName: 'Granted in play', description: 'A blessing.', uses: { max: 1, used: 0, recharge: 'dawn' } };
    const beside = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 9), { features: [boon] }) });
    for (const uses_max of [1, 2]) {
      await beside.run('update_character', { features_add: [{ name: 'Indomitable (one use)', source: 'class', description: 'Reroll a failed save.', uses_max }] });
    }
    expect(beside.sheet().features.map((f) => [f.source, f.uses?.max, f.uses?.recharge])).toEqual([['boon', 1, 'dawn'], ['class', 2, 'long']]);
    // The boon's own call restates the boon: it keeps its dawn, and the class's entry its own Long Rest.
    await beside.run('update_character', { features_add: [{ name: 'Indomitable (one use)', source: 'boon', description: 'A stronger blessing.', uses_max: 2 }] });
    expect(beside.sheet().features.map((f) => [f.source, f.uses?.max, f.uses?.recharge])).toEqual([['boon', 2, 'dawn'], ['class', 2, 'long']]);
    // Whatever the entry's source, recharge, ruling or scale: an item's charges that never come back, a boon the DM
    // ruled that recharges each turn, and a species trait counted by the Proficiency Bonus that the call names as a
    // class feature (featureToRewrite takes it, the only entry of its name).
    const wick: Feature = { id: 'wick', name: 'Wick Lantern', source: 'item', sourceName: 'Granted in play', description: 'Three charges.', uses: { max: 3, used: 0, recharge: 'none' } };
    const step: Feature = { id: 'step', name: 'Ember Step', source: 'boon', sourceName: 'Granted in play', description: 'A step.', uses: { max: 2, used: 0, recharge: 'turn', ruled: true } };
    const luck: Feature = { id: 'luck', name: 'Lantern Luck', source: 'species', sourceName: 'Mothkin', description: 'Reroll a die.', uses: { max: 3, used: 0, recharge: 'short', scale: { by: 'proficiency-bonus' } } };
    const others = setup({ character: hero(srdEntry('Wizard', 5), { features: [wick, step, luck] }) });
    await others.run('update_character', {
      features_add: [
        { name: 'Wick Lantern', source: 'item', description: 'Four charges.', uses_max: 4 },
        { name: 'Ember Step', source: 'boon', description: 'Three steps.', uses_max: 3 },
        { name: 'Lantern Luck', source: 'class', description: 'One more.', uses_max: 4 },
      ],
    });
    expect(others.sheet().features.map((f) => [f.id, f.uses?.max, f.uses?.recharge])).toEqual([['wick', 4, 'none'], ['step', 3, 'turn'], ['luck', 4, 'short']]);
    // A boon is on neither side of the feat line: a boon's call restates the species trait of its name, and a class
    // feature's call the boon of its name. Each keeps its own recharge.
    const crossed = setup({ character: hero(srdEntry('Wizard', 5), { features: [luck, step] }) });
    await crossed.run('update_character', {
      features_add: [
        { name: 'Lantern Luck', source: 'boon', description: 'A blessing.', uses_max: 4 },
        { name: 'Ember Step', source: 'class', description: 'Three steps.', uses_max: 3 },
      ],
    });
    expect(crossed.sheet().features.map((f) => [f.id, f.uses?.max, f.uses?.recharge])).toEqual([['luck', 4, 'short'], ['step', 3, 'turn']]);
    // A counted name routed onto its family's entry, its count filled in without uses_max (an older save's Fighter 17
    // still holding the class's "Action Surge (one use)"): the entry's Short Rest too.
    const older = setup({ builderData: SRD_BUILDER_DATA, character: hero(srdEntry('Fighter', 17), { features: [surge] }) });
    await older.run('update_character', { features_add: [{ name: 'Action Surge (two uses)', source: 'class', description: 'Twice before a rest.' }] });
    expect(older.sheet().features.map((f) => [f.id, f.name, f.uses?.max, f.uses?.recharge])).toEqual([['surge', 'Action Surge (two uses)', 2, 'short']]);
    // An entry whose uses follow its class table, restated with the DM's number: the Monk's Focus Points keep their
    // Short Rest (srd:rule:monk-s-focus: "it is unavailable until you finish a Short or Long Rest").
    const values = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
    const focus: Feature = { id: 'focus', name: "Monk's Focus", source: 'class', sourceName: 'Monk 2', description: 'Focus Points.', uses: { max: 2, used: 0, recharge: 'short', scale: { by: 'table', className: 'Monk', values } } };
    const monk = setup({ character: hero(srdEntry('Monk', 2), { features: [focus] }) });
    await monk.run('update_character', { features_add: [{ name: "Monk's Focus", source: 'class', description: 'Three Focus Points.', uses_max: 3 }] });
    expect(monk.sheet().features.map((f) => [f.id, f.uses?.max, f.uses?.recharge])).toEqual([['focus', 3, 'short']]);
    // A feat whose use the DM recorded, restated with the DM's number (srd:feat:boon-of-fate: "you can't use it again
    // until you roll Initiative or finish a Short or Long Rest"): its Short Rest too.
    const fate: Feature = { id: 'fate', name: 'Boon of Fate', source: 'feat', sourceName: 'Granted in play', description: 'Improve Fate.', uses: { max: 1, used: 0, recharge: 'short' } };
    const epic = setup({ character: hero(srdEntry('Wizard', 19), { features: [fate] }) });
    await epic.run('update_character', { features_add: [{ name: 'Boon of Fate', source: 'feat', description: 'Twice before a rest.', uses_max: 2 }] });
    expect(epic.sheet().features.map((f) => [f.id, f.uses?.max, f.uses?.recharge])).toEqual([['fate', 2, 'short']]);
  });

  it("a level_up new_features row restating a held entry's uses without a recharge keeps the entry's, through the level's merge (srd:rule:fighter-action-surge: \"Starting at level 17, you can use it twice before a rest\")", async () => {
    // The DM's Action Surge, recorded as the level-2 reminder asks, with its Short or Long Rest recharge.
    const granted: Feature = { id: 'surge', name: 'Action Surge (one use)', source: 'class', sourceName: 'Granted in play', description: 'One more action.', uses: { max: 1, used: 0, recharge: 'short' } };
    const champion = { subclass: 'Champion', subclassId: 'srd:subclass:champion' };
    const heroes = [hero(srdEntry('Fighter', 16, champion), { features: [granted] }), { ...multiCaster([srdEntry('Wizard', 3), srdEntry('Fighter', 16, champion)], []), features: [granted] }];
    // The row's name, or the SRD rule entry's own bare "Action Surge": the level's merge folds either into the DM's
    // entry.
    const runs = [...heroes.map((character) => ({ character, name: 'Action Surge (two uses)' })), { character: heroes[0], name: 'Action Surge' }];
    for (const { character, name } of runs) {
      const h = setup({ builderData: SRD_BUILDER_DATA, campaignSettings: { playerRollMode: 'auto' }, character });
      const out = await h.run('level_up', { class_name: 'Fighter', new_features: [{ name, description: 'Twice before a rest.', uses_max: 2 }] });
      expect(out.isError).toBeUndefined();
      const surges = h.sheet().features.filter((f) => f.name.startsWith('Action Surge'));
      expect(surges).toHaveLength(1);
      expect(surges[0].uses).toMatchObject({ max: 2, recharge: 'short' });
      // A Short Rest gives both back.
      await h.run('update_character', { features_use: [{ name: 'Action Surge (two uses)', amount: 2 }] });
      await h.run('take_rest', { kind: 'short' });
      expect(h.sheet().features.find((f) => f.name.startsWith('Action Surge'))?.uses?.used).toBe(0);
    }
    // A new feature with uses and no recharge: the default, a Long Rest, as before.
    const one = setup({ character: hero(srdEntry('Fighter', 2)) });
    await one.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Lantern Oath', description: 'A boon.', uses_max: 1 }] });
    expect(one.sheet().features.find((f) => f.name === 'Lantern Oath')?.uses?.recharge).toBe('long');
    // No merge folds it into a namesake: beside an item's charges that never come back, or the class's own Second Wind,
    // the new entry takes the default too, never that entry's recharge.
    const charm: Feature = { id: 'charm', name: 'Lantern Oath', source: 'item', sourceName: 'Wick Lantern', description: 'Three charges.', uses: { max: 3, used: 0, recharge: 'none' } };
    const wind: Feature = { id: 'wind', name: 'Second Wind', source: 'class', sourceName: 'Fighter 1', description: 'Regain Hit Points.', uses: { max: 2, used: 0, recharge: 'short' } };
    const beside = setup({ character: hero(srdEntry('Fighter', 3), { features: [charm, wind] }) });
    await beside.run('level_up', {
      class_name: 'Fighter',
      new_features: [
        { name: 'Lantern Oath', description: 'A class oath.', uses_max: 1 },
        { name: 'Second Wind', description: 'Restated.', uses_max: 3 },
      ],
    });
    const added = beside.sheet().features.filter((f) => f.id !== 'charm' && f.id !== 'wind');
    expect(added.map((f) => [f.name, f.uses?.recharge])).toEqual([
      ['Lantern Oath', 'long'],
      ['Second Wind', 'long'],
    ]);
    expect(beside.sheet().features.find((f) => f.id === 'charm')?.uses?.recharge).toBe('none');
  });

  it('only the entry the level\'s merge folds the row into lends its recharge: never another class\'s, and an older-edition Fighter\'s too (srd:rule:multiclassing-class-features: "When you gain a new level in a class, you get its features for that level.")', async () => {
    const row = (name: string, uses_max: number) => ({ name, description: 'From the class.', uses_max });
    // Another class's counted entry: the Cleric's Channel Divinity, or a Wizard's homebrew whose charges never come
    // back. The new class's row is its own entry beside it, with the default, a Long Rest; the other class's entry is
    // untouched.
    const divinity: Feature = { id: 'cd', name: 'Channel Divinity (3 uses)', source: 'class', sourceName: 'Cleric 6', description: 'Divine power.', uses: { max: 3, used: 0, recharge: 'short' } };
    for (const name of ['Channel Divinity', 'Channel Divinity (2 uses)']) {
      const h = setup({ character: { ...multiCaster([srdEntry('Cleric', 6), srdEntry('Paladin', 2)], []), features: [divinity] } });
      expect((await h.run('level_up', { class_name: 'Paladin', new_features: [row(name, 2)] })).isError, name).toBeUndefined();
      expect(h.sheet().features.map((f) => [f.name, f.sourceName, f.uses?.recharge]), name).toEqual([
        ['Channel Divinity (3 uses)', 'Cleric 6', 'short'],
        [name, 'Paladin 3', 'long'],
      ]);
    }
    const oath: Feature = { id: 'oath', name: 'Lantern Oath (2 uses)', source: 'class', sourceName: 'Wizard 4', description: 'Two charges.', uses: { max: 2, used: 0, recharge: 'none' } };
    const sorcerer = setup({ character: { ...multiCaster([srdEntry('Wizard', 4), srdEntry('Sorcerer', 2)], []), features: [oath] } });
    await sorcerer.run('level_up', { class_name: 'Sorcerer', new_features: [row('Lantern Oath', 1)] });
    expect(sorcerer.sheet().features.map((f) => [f.name, f.sourceName, f.uses?.recharge])).toEqual([
      ['Lantern Oath (2 uses)', 'Wizard 4', 'none'],
      ['Lantern Oath', 'Sorcerer 3', 'long'],
    ]);
    // An older-edition book's Fighter, with no data or the SRD's only, or a Wizard the DM granted it: the row's own
    // count folds the DM's Short Rest entry into it, which keeps its recharge (srd:rule:fighter-action-surge: "Once you
    // use this feature, you can't do so again until you finish a Short or Long Rest.").
    const granted: Feature = { id: 'surge', name: 'Action Surge (one use)', source: 'class', sourceName: 'Granted in play', description: 'One more action.', uses: { max: 1, used: 0, recharge: 'short' } };
    const ref: ImportedRef = { sourceId: 'lamp', sourceTitle: 'The Lamp Folio', entryId: 'lib:lamp:class:fighter', kind: 'class', entryName: 'Fighter', textHash: '', textCopied: false, format: '2014' };
    const older: ClassLevel = { classId: 'lib:lamp:class:fighter', name: 'Fighter', level: 16, hitDie: 10, casterType: 'none', ref };
    const runs = [
      { cl: older, builderData: undefined },
      { cl: older, builderData: SRD_BUILDER_DATA },
      { cl: srdEntry('Wizard', 5), builderData: SRD_BUILDER_DATA },
    ];
    for (const { cl, builderData } of runs) {
      const label = `${cl.name} ${builderData ? 'with' : 'without'} data`;
      const h = setup({ ...(builderData ? { builderData } : {}), campaignSettings: { playerRollMode: 'auto' }, character: hero(cl, { features: [granted] }) });
      expect((await h.run('level_up', { class_name: cl.name, new_features: [row('Action Surge (two uses)', 2)] })).isError, label).toBeUndefined();
      const surges = h.sheet().features.filter((f) => f.name.startsWith('Action Surge'));
      expect(surges.map((f) => [f.name, f.uses]), label).toEqual([['Action Surge (two uses)', { max: 2, used: 0, recharge: 'short' }]]);
      await h.run('update_character', { features_use: [{ name: 'Action Surge (two uses)', amount: 2 }] });
      await h.run('take_rest', { kind: 'short' });
      expect(h.sheet().features.find((f) => f.name.startsWith('Action Surge'))?.uses?.used, label).toBe(0);
    }
    // A recharge the row gives is the DM's when the merge keeps the row's uses (the DM's entry folded into it) or folds
    // nothing.
    const given = setup({ character: hero(older, { features: [granted] }) });
    await given.run('level_up', { class_name: 'Fighter', new_features: [{ ...row('Action Surge (two uses)', 2), recharge: 'long' }, { ...row('Lantern Oath', 1), recharge: 'dawn' }] });
    expect(given.sheet().features.map((f) => [f.name, f.uses?.recharge])).toEqual([
      ['Action Surge (two uses)', 'long'],
      ['Lantern Oath', 'dawn'],
    ]);
  });

  it("of a family's class entries the sheet held with uses, the one the level_up row restates by name lends its recharge, in either order; a boon's entry of the name stays beside and lends none (srd:rule:multiclassing-class-features: \"When you gain a new level in a class, you get its features for that level.\")", async () => {
    // A Wizard's homebrew the DM recorded twice with features_add, at dawn and then on a Short Rest: no class counts
    // it, so the two stay side by side until a level's row of the class names it with a count.
    const oath = {
      one: { name: 'Lantern Oath (one use)', source: 'class', description: 'Once before dawn.', uses_max: 1, recharge: 'dawn' },
      two: { name: 'Lantern Oath (two uses)', source: 'class', description: 'Twice before a rest.', uses_max: 2, recharge: 'short' },
    };
    for (const order of [['one', 'two'], ['two', 'one']] as const) {
      const h = setup({ campaignSettings: { playerRollMode: 'auto' }, character: hero(srdEntry('Wizard', 5)) });
      for (const key of order) expect((await h.run('update_character', { features_add: [oath[key]] })).isError, key).toBeUndefined();
      expect(h.sheet().features.filter((f) => f.name.startsWith('Lantern Oath')), order[0]).toHaveLength(2);
      const out = await h.run('level_up', { class_name: 'Wizard', new_features: [{ name: 'Lantern Oath (two uses)', description: 'From the class.', uses_max: 2 }] });
      expect(out.isError, order[0]).toBeUndefined();
      const oaths = () => h.sheet().features.filter((f) => f.name.startsWith('Lantern Oath'));
      expect(oaths().map((f) => [f.name, f.uses]), order[0]).toEqual([['Lantern Oath (two uses)', { max: 2, used: 0, recharge: 'short' }]]);
      // A Short Rest gives both back.
      await h.run('update_character', { features_use: [{ name: 'Lantern Oath (two uses)', amount: 2 }] });
      expect(oaths()[0].uses?.used, order[0]).toBe(2);
      await h.run('take_rest', { kind: 'short' });
      expect(oaths()[0].uses?.used, order[0]).toBe(0);
    }
    // The row "(one use)": that entry's recharge, though the merge names the entry after the held "(two uses)".
    const once = setup({ character: hero(srdEntry('Wizard', 5)) });
    await once.run('update_character', { features_add: [oath.one, oath.two] });
    await once.run('level_up', { class_name: 'Wizard', new_features: [{ name: 'Lantern Oath (one use)', description: 'From the class.', uses_max: 1 }] });
    expect(once.sheet().features.map((f) => [f.name, f.uses])).toEqual([['Lantern Oath (two uses)', { max: 2, used: 0, recharge: 'dawn' }]]);
    // A boon's "Lantern Oath (two uses)" is no entry of the family: it keeps its Short Rest, and the class's new one
    // takes the dawn of the DM's "(one use)".
    const boon = setup({ character: hero(srdEntry('Wizard', 5)) });
    await boon.run('update_character', { features_add: [oath.one, { ...oath.two, source: 'boon' }] });
    await boon.run('level_up', { class_name: 'Wizard', new_features: [{ name: 'Lantern Oath (two uses)', description: 'From the class.', uses_max: 2 }] });
    expect(boon.sheet().features.map((f) => [f.name, f.source, f.sourceName, f.uses?.recharge])).toEqual([
      ['Lantern Oath (two uses)', 'boon', 'Granted in play', 'short'],
      ['Lantern Oath (two uses)', 'class', 'Wizard 6', 'dawn'],
    ]);
    // A Fighter's Action Surge recorded at dawn, then by its bare name on a Short Rest (no count, so added beside): a
    // row of the bare name takes the bare entry's (srd:rule:fighter-action-surge: "you can't do so again until you
    // finish a Short or Long Rest").
    const champion = { subclass: 'Champion', subclassId: 'srd:subclass:champion' };
    const fighter = setup({ builderData: SRD_BUILDER_DATA, campaignSettings: { playerRollMode: 'auto' }, character: hero(srdEntry('Fighter', 16, champion)) });
    await fighter.run('update_character', { features_add: [{ name: 'Action Surge (one use)', source: 'class', description: 'Once before dawn.', uses_max: 1, recharge: 'dawn' }] });
    await fighter.run('update_character', { features_add: [{ name: 'Action Surge', source: 'class', description: 'Once before a rest.', uses_max: 1, recharge: 'short' }] });
    expect(fighter.sheet().features.filter((f) => f.name.startsWith('Action Surge'))).toHaveLength(2);
    expect((await fighter.run('level_up', { class_name: 'Fighter', new_features: [{ name: 'Action Surge', description: 'Twice before a rest.', uses_max: 2 }] })).isError).toBeUndefined();
    const surges = () => fighter.sheet().features.filter((f) => f.name.startsWith('Action Surge'));
    expect(surges().map((f) => [f.name, f.uses])).toEqual([['Action Surge (two uses)', { max: 2, used: 0, recharge: 'short' }]]);
    await fighter.run('update_character', { features_use: [{ name: 'Action Surge (two uses)', amount: 2 }] });
    await fighter.run('take_rest', { kind: 'short' });
    expect(surges()[0].uses?.used).toBe(0);
  });

  it("a held entry whose uses the level's merge keeps keeps its own recharge, beside an earlier namesake with uses (srd:rule:multiclassing-class-features: \"When you gain a new level in a class, you get its features for that level.\")", async () => {
    // The DM's "Lantern Oath" at dawn, then the class's own from a level_up on a Short Rest: no count, so both stay.
    const h = setup({ campaignSettings: { playerRollMode: 'auto' }, character: hero(srdEntry('Wizard', 5)) });
    await h.run('update_character', { features_add: [{ name: 'Lantern Oath', source: 'class', description: 'Once before dawn.', uses_max: 1, recharge: 'dawn' }] });
    await h.run('level_up', { class_name: 'Wizard', new_features: [{ name: 'Lantern Oath', description: 'From the class.', uses_max: 1, recharge: 'short' }] });
    const oaths = () => h.sheet().features.filter((f) => f.name.startsWith('Lantern Oath'));
    expect(oaths().map((f) => [f.sourceName, f.uses?.recharge])).toEqual([['Granted in play', 'dawn'], ['Wizard 6', 'short']]);
    // The next row names a count: the merge keeps the class's entry, uses and all, with its Short Rest.
    await h.run('level_up', { class_name: 'Wizard', new_features: [{ name: 'Lantern Oath (two uses)', description: 'Twice before a rest.', uses_max: 2 }] });
    expect(oaths().map((f) => [f.name, f.sourceName, f.uses])).toEqual([['Lantern Oath (two uses)', 'Wizard 6', { max: 2, used: 0, recharge: 'short' }]]);
    await h.run('update_character', { features_use: [{ name: 'Lantern Oath (two uses)', amount: 2 }] });
    await h.run('take_rest', { kind: 'short' });
    expect(oaths()[0].uses?.used).toBe(0);
  });
});

describe("a magic weapon's +N on the hero's sheet attack (srd:magic-item:weapon-1-2-or-3: \"You have a bonus to attack rolls and damage rolls made with this magic weapon.\")", () => {
  it('tells the DM when an attack starts or stops counting it, names it in the roll results, and steers its name to the attack', async () => {
    // Mira Voss (Wizard 3, DEX 14): Dagger +4 to hit, 1d4+2 piercing, beside her two plain Daggers.
    const h = setup({ campaignSettings: { playerRollMode: 'auto' } });
    // Before the hero carries one, a magic weapon's name already names the attack it would be for.
    const unheld = await h.run('request_player_roll', { roll_type: 'attack', attack_name: '+1 Dagger', dc: 12, reason: 'The dagger flashes' });
    expect(unheld.content).toContain('"+1 Dagger" names the hero\'s Dagger attack: call again with attack_name "Dagger"');
    const unheldDamage = await h.run('request_player_roll', { roll_type: 'damage', attack_name: '+1 Dagger', reason: 'The dagger bites' });
    expect(unheldDamage.content).toContain('"+1 Dagger" names the hero\'s Dagger attack: call again with attack_name "Dagger"');
    // The name with its +N in parentheses alone names the attack too.
    const parens = await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger (+1)', dc: 12, reason: 'The dagger flashes' });
    expect(parens.content).toContain('"Dagger (+1)" names the hero\'s Dagger attack: call again with attack_name "Dagger"');
    const parensDamage = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger (+1)', reason: 'The dagger bites' });
    expect(parensDamage.content).toContain('"Dagger (+1)" names the hero\'s Dagger attack: call again with attack_name "Dagger"');
    // Added as the prompt has the DM add it, without `magic` or a category (both optional): its name's +1 counts.
    const added = await h.run('update_character', {
      inventory_add: [{ name: '+1 Dagger', quantity: 1 }],
      inventory_update: [{ name: '+1 Dagger', equipped: true }],
    });
    expect(added.isError).toBeUndefined();
    expect(added.content).toContain('Dagger attacks now include +1 from +1 Dagger: +5 to hit, 1d4+3 piercing.');

    const attack = await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger', dc: 12, reason: 'The dagger flashes' });
    const total = Number(/Dagger attack: (\d+)/.exec(attack.content)?.[1]);
    expect(attack.content).toContain(`The total includes +1 from +1 Dagger (${total - 1} without it).`);
    const damage = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', reason: 'The dagger bites' });
    const dealt = Number(/Dagger damage: (\d+)/.exec(damage.content)?.[1]);
    expect(damage.content).toContain(`The damage includes +1 from +1 Dagger (${Math.max(0, dealt - 1)} without it).`);
    // The DM's own expression is rolled as given.
    const sneak = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', expression: '1d4+3+2d6', reason: 'Sneak Attack' });
    expect(sneak.content).toMatch(/^Dagger damage: \d+ \[d4 \(\d\) \+ 3 \+ 2d6 \(\d, \d\) = \d+\]/);
    expect(sneak.content).not.toContain('from +1 Dagger');
    // The magic weapon's name isn't an attack: the refusal names the attack it is for.
    const named = await h.run('request_player_roll', { roll_type: 'attack', attack_name: '+1 Dagger', dc: 12, reason: 'The dagger flashes' });
    expect(named.isError).toBe(true);
    expect(named.content).toContain('"+1 Dagger" names the hero\'s Dagger attack: call again with attack_name "Dagger"');
    const namedDamage = await h.run('request_player_roll', { roll_type: 'damage', attack_name: '+1 Dagger', reason: 'The dagger bites' });
    expect(namedDamage.isError).toBe(true);
    expect(namedDamage.content).toContain('"+1 Dagger" names the hero\'s Dagger attack: call again with attack_name "Dagger"');
    // `ability` on a damage roll, or damage dice on an attack roll, doesn't take it off the sheet: still steered.
    const namedDamageAbility = await h.run('request_player_roll', { roll_type: 'damage', attack_name: '+1 Dagger', ability: 'dex', reason: 'The dagger bites' });
    expect(namedDamageAbility.isError).toBe(true);
    expect(namedDamageAbility.content).toContain('"+1 Dagger" names the hero\'s Dagger attack: call again with attack_name "Dagger"');
    const namedAttackDice = await h.run('request_player_roll', { roll_type: 'attack', attack_name: '+1 Dagger', expression: '1d4+3', dc: 12, reason: 'The dagger flashes' });
    expect(namedAttackDice.isError).toBe(true);
    expect(namedAttackDice.content).toContain('"+1 Dagger" names the hero\'s Dagger attack: call again with attack_name "Dagger"');
    // Called again as steered, dice and all: the sheet attack's roll, so its result names the +1.
    const steeredDice = await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger', expression: '1d4+3', dc: 12, reason: 'The dagger flashes' });
    expect(steeredDice.content).toContain('The total includes +1 from +1 Dagger');
    // And the damage roll called again with `ability` kept: still the sheet attack's dice, so it names the +1 too.
    const steeredAbility = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', ability: 'dex', reason: 'The dagger bites' });
    expect(steeredAbility.content).toContain('The damage includes +1 from +1 Dagger');
    // '+1 Dagger' with `ability` (an attack roll) or dice (a damage roll) rolls off the sheet, the +N the DM's.
    const namedOff = await h.run('request_player_roll', { roll_type: 'attack', attack_name: '+1 Dagger', ability: 'dex', dc: 12, reason: 'The dagger flashes' });
    expect(namedOff.content).toMatch(/^\+1 Dagger attack \(DEX, not on sheet\): \d+ \[d20 \(\d+\) \+ 4 = \d+\]/);
    expect(namedOff.content).not.toContain('from +1 Dagger');
    const namedDice = await h.run('request_player_roll', { roll_type: 'damage', attack_name: '+1 Dagger', expression: '1d4+3', reason: 'The dagger bites' });
    expect(namedDice.content).toMatch(/^\+1 Dagger damage: \d+ \[d4 \(\d\) \+ 3 = \d+\]/);

    // Put away (srd:rule:magic-items-wearing-and-wielding-items: "A weapon must be held."): no longer counted.
    const away = await h.run('update_character', { inventory_update: [{ name: '+1 Dagger', equipped: false }] });
    expect(away.content).toContain('Dagger attacks no longer include +1 from +1 Dagger: +4 to hit, 1d4+2 piercing.');
    const plain = await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger', dc: 12, reason: 'The dagger flashes' });
    expect(plain.content).not.toContain('from +1 Dagger');
    // Its name is still steered while its +N doesn't count, and in the name's other SRD form ("Dagger, +1").
    const awayNamed = await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger, +1', dc: 12, reason: 'The dagger flashes' });
    expect(awayNamed.content).toContain('"Dagger, +1" names the hero\'s Dagger attack: call again with attack_name "Dagger"');
    // Wielded again, then gone (inventory_remove): the result says the attack no longer counts it.
    await h.run('update_character', { inventory_update: [{ name: '+1 Dagger', equipped: true }] });
    const gone = await h.run('update_character', { inventory_remove: [{ name: '+1 Dagger' }] });
    expect(gone.content).toContain('Dagger attacks no longer include +1 from +1 Dagger: +4 to hit, 1d4+2 piercing.');
  });

  it('counts one attuned and never equipped, and says so: attuned and not put away is wielded', async () => {
    // The DM's attuned: true leaves Equip unset, as the sheet's Attune does.
    const h = setup({ campaignSettings: { playerRollMode: 'auto' } });
    await h.run('update_character', { inventory_add: [{ name: '+1 Dagger', quantity: 1, category: 'weapon', magic: true }] });
    const attuned = await h.run('update_character', { inventory_update: [{ name: '+1 Dagger', attuned: true }] });
    expect(attuned.content).toContain('Dagger attacks now include +1 from +1 Dagger: +5 to hit, 1d4+3 piercing.');
    const attack = await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger', dc: 12, reason: 'The dagger flashes' });
    const total = Number(/Dagger attack: (\d+)/.exec(attack.content)?.[1]);
    expect(attack.content).toContain(`The total includes +1 from +1 Dagger (${total - 1} without it).`);
    expect(characterSheetText(h.sheet())).toContain('- **Dagger** +5 to hit, 1d4+3 piercing (each includes +1 from +1 Dagger)');
    // Its attunement ended, Equip still unset: no longer wielded, and the result says so.
    const ended = await h.run('update_character', { inventory_update: [{ name: '+1 Dagger', attuned: false }] });
    expect(ended.content).toContain('Dagger attacks no longer include +1 from +1 Dagger: +4 to hit, 1d4+2 piercing.');
  });

  it("names it on the player's physical dice too: the app adds the sheet's +5 to the d20, the damage total holds the +3", async () => {
    const h = setup({ campaignSettings: { playerRollMode: 'physical' } });
    await h.run('update_character', { inventory_add: [{ name: '+1 Dagger', quantity: 1 }], inventory_update: [{ name: '+1 Dagger', equipped: true }] });
    // The player enters a d20 of 11, then a damage total of 6 ("Roll 1d4+3 and enter the total, including the +3.").
    autoRespond(h.store, (request) => {
      if (request.kind !== 'roll') return null;
      const result = request.request.rollType === 'damage' ? manualRollResult(request.request.expression ?? '', 6) : dialogRoll(11, request.modifier, request.request.dc);
      return { kind: 'roll', response: { result, manual: true } };
    });
    const attack = await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger', dc: 12, reason: 'The dagger flashes' });
    expect(attack.content).toContain("(Rolled on the player's physical dice.)");
    expect(attack.content).toContain('The total includes +1 from +1 Dagger (15 without it).');
    const damage = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', reason: 'The dagger bites' });
    expect(damage.content).toContain('The damage includes +1 from +1 Dagger (5 without it).');
  });

  it("gives each roll its own side of a book's uneven numbers, with the total without it", async () => {
    const base = sampleCharacter();
    const book = { id: 'book', name: '+2 Dagger', quantity: 1, category: 'weapon' as const, magic: true, equipped: true, bonuses: { attack: 2, damage: 1 } };
    const h = setup({ campaignSettings: { playerRollMode: 'auto' }, character: { ...base, inventory: [...base.inventory, book] } });
    const attack = await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger', dc: 12, reason: 'The dagger flashes' });
    const total = Number(/Dagger attack: (\d+)/.exec(attack.content)?.[1]);
    expect(attack.content).toContain(`The total includes +2 from +2 Dagger (${total - 2} without it).`);
    const damage = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', reason: 'The dagger bites' });
    const dealt = Number(/Dagger damage: (\d+)/.exec(damage.content)?.[1]);
    expect(damage.content).toContain(`The damage includes +1 from +2 Dagger (${Math.max(0, dealt - 1)} without it).`);
    // One side only (a book's "+2 bonus to attack rolls", or one to damage rolls): the other roll names none of it.
    for (const [bonuses, attackNote, damageNote] of [[{ attack: 2 }, true, false], [{ damage: 1 }, false, true]] as const) {
      const one = setup({ campaignSettings: { playerRollMode: 'auto' }, character: { ...base, inventory: [...base.inventory, { ...book, bonuses }] } });
      const hit = await one.run('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger', dc: 12, reason: 'The dagger flashes' });
      const bite = await one.run('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', reason: 'The dagger bites' });
      expect(hit.content.includes('from +2 Dagger'), JSON.stringify(bonuses)).toBe(attackNote);
      expect(bite.content.includes('from +2 Dagger'), JSON.stringify(bonuses)).toBe(damageNote);
    }
  });

  it('gives the total without the +N after a Luck reroll (srd:species:halfling: "When you roll a 1 on the d20 of a D20 Test, you can reroll the die, and you must use the new roll.")', async () => {
    const luck: Feature = { id: 'f-luck', name: 'Luck', source: 'species', sourceName: 'Halfling', description: 'When you roll a 1 on the d20 of a D20 Test, you can reroll the die, and you must use the new roll.' };
    const h = setup({ character: sampleCharacter({ species: 'Halfling', features: [luck] }), campaignSettings: { playerRollMode: 'auto' } });
    await h.run('update_character', {
      inventory_add: [{ name: '+1 Dagger', quantity: 1, category: 'weapon', magic: true }],
      inventory_update: [{ name: '+1 Dagger', equipped: true }],
    });
    const faces = [0.01, 0.81]; // the d20 shows 1, Luck's reroll 17
    setDmDeps({ rng: { next: () => faces.shift() ?? 0.5 } });
    // setup()'s context holds the deps from before the rng: a fresh one.
    const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
    const out = await runTool('request_player_roll', { roll_type: 'attack', attack_name: 'Dagger', dc: 12, reason: 'The dagger flashes' }, ctx);
    expect(out.content).toContain('Dagger attack: 22 [d20 (~~1~~ → 17, Luck) + 5 = 22] vs AC 12 → hit');
    expect(out.content).toContain('The total includes +1 from +1 Dagger (21 without it).');
  });

  it('doubles only the dice of a critical damage roll and adds the +N once (srd:rule:damage-and-healing-critical-hits: "Roll the attack\'s damage dice twice, add them together, and add any relevant modifiers as normal")', async () => {
    const h = setup({ campaignSettings: { playerRollMode: 'auto' } });
    await h.run('update_character', {
      inventory_add: [{ name: '+1 Dagger', quantity: 1, category: 'weapon', magic: true }],
      inventory_update: [{ name: '+1 Dagger', equipped: true }],
    });
    const faces = [0.5, 0.5, 0.01]; // the plain hit's d4 shows 3, the critical's two show 3 and 1
    setDmDeps({ rng: { next: () => faces.shift() ?? 0.5 } });
    // setup()'s context holds the deps from before the rng: a fresh one.
    const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
    // A plain hit rolls the Dagger's 1d4 once, a critical twice; either way DEX 2 and the +1 go in once.
    const hit = await runTool('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', reason: 'The dagger bites' }, ctx);
    expect(hit.content).toContain('Dagger damage: 6 [d4 (3) + 3 = 6]');
    const out = await runTool('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', critical: true, reason: 'The dagger finds the gap' }, ctx);
    expect(out.content).toContain('Dagger damage (critical): 7 [2d4 (3, 1) + 3 = 7]');
    expect(out.content).toContain('The damage includes +1 from +1 Dagger (6 without it).');
    // The DM's own dice with Sneak Attack's ("you also roll those dice twice"): all doubled, its 3 (+1 in it) once.
    const sneak = await runTool('request_player_roll', { roll_type: 'damage', attack_name: 'Dagger', expression: '1d4+3+2d6', critical: true, reason: 'Sneak Attack' }, ctx);
    expect(sneak.content).toContain('Dagger damage (critical): 25 [2d4 (3, 3) + 3 + 4d6 (4, 4, 4, 4) = 25]');
  });

  it("hands the roll dialog a sheet attack the DM names loosely by the attack's own name, the name its breakdown reads", async () => {
    // The dialog finds the attack by that name exactly (rollRequest.ts findAttack), for its "Magic weapon +1" part.
    const base = sampleCharacter();
    const crossbow = { id: 'atk-lc', name: 'Light Crossbow', ability: 'dex' as const, proficient: true, damage: '1d8', damageType: 'piercing' };
    const plus = { id: 'plus', name: '+1 Dagger', quantity: 1, category: 'weapon' as const, magic: true, equipped: true };
    const h = setup({ campaignSettings: { playerRollMode: 'prompt' }, character: { ...base, attacks: [...base.attacks, crossbow], inventory: [...base.inventory, plus] } });
    const shown: string[] = [];
    autoRespond(h.store, (request) => {
      if (request.kind !== 'roll') return null;
      shown.push(`${request.request.attackName}: ${formatParts(modifierParts(h.sheet(), request.request, request.modifier))}`);
      return { kind: 'roll', response: { result: dialogRoll(10, request.modifier, request.request.dc), manual: false } };
    });
    await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Daggers', dc: 12, reason: 'The dagger flashes' });
    await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Crossbow', dc: 12, reason: 'The bolt flies' });
    // With `ability` too, the engine prices a sheet attack's loose name from the sheet: the dialog gets its own name.
    const withAbility = await h.run('request_player_roll', { roll_type: 'attack', attack_name: 'Daggers', ability: 'dex', dc: 12, reason: 'The dagger flashes' });
    // Its total holds the weapon's +1 (a d20 of 10, + 5), and the DM's result says so.
    expect(withAbility.content).toContain('The total includes +1 from +1 Dagger (14 without it).');
    // The magic weapon's own name with `ability` is priced off the sheet: the dialog shows none of the attack's parts.
    await h.run('request_player_roll', { roll_type: 'attack', attack_name: '+1 Dagger', ability: 'dex', dc: 12, reason: 'The dagger flashes' });
    // A magic weapon's name isn't steered to an attack of other words ("+1 Crossbow" isn't for the Light Crossbow).
    const loose = await h.run('request_player_roll', { roll_type: 'attack', attack_name: '+1 Crossbow', dc: 12, reason: 'The bolt flies' });
    expect(loose.isError).toBe(true);
    expect(loose.content).toContain('or a spell they know. For another weapon, call again with `ability`');
    expect(shown).toEqual([
      'Dagger: Dagger +2 · Proficiency +2 · Magic weapon +1',
      'Light Crossbow: Light Crossbow +2 · Proficiency +2',
      'Dagger: Dagger +2 · Proficiency +2 · Magic weapon +1',
      '+1 Dagger: Modifier +4',
    ]);
  });

  it("rolls a Blowgun's fixed 1 without DEX, and 2 with a +1 Blowgun (srd:rule:damage-and-healing-damage-rolls: \"you don't add your ability modifier to a fixed damage amount that doesn't use a roll, such as the damage of a Blowgun\")", async () => {
    // Mira Voss (Wizard 3, DEX 14) with the catalog's Blowgun on her sheet (srd:item:blowgun: "Damage: 1 Piercing").
    const blowgun: Attack = { id: 'atk-bg', name: 'Blowgun', ability: 'dex', proficient: true, damage: '1', damageType: 'piercing', range: '25/100 ft.', weaponCategory: 'martial', weaponType: 'ranged' };
    const h = setup({ character: sampleCharacter({ attacks: [...sampleCharacter().attacks, blowgun] }), campaignSettings: { playerRollMode: 'auto' } });
    const damage = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Blowgun', reason: 'The needle stings' });
    // A fixed amount is its own breakdown: the total once, not "1 [1]".
    expect(damage.content).toBe('Blowgun damage: 1');
    const critical = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Blowgun', critical: true, reason: 'The needle finds the eye' });
    expect(critical.content).toBe('Blowgun damage (critical): 1');
    const added = await h.run('update_character', {
      inventory_add: [{ name: '+1 Blowgun', quantity: 1 }],
      inventory_update: [{ name: '+1 Blowgun', equipped: true }],
    });
    expect(added.content).toContain('Blowgun attacks now include +1 from +1 Blowgun: +5 to hit, 2 piercing.');
    const magic = await h.run('request_player_roll', { roll_type: 'damage', attack_name: 'Blowgun', reason: 'The needle stings' });
    expect(magic.content.split('\n')[0]).toBe('Blowgun damage: 2');
    expect(magic.content).toContain('The damage includes +1 from +1 Blowgun (1 without it).');
    const sheet = await h.run('get_character_sheet', {});
    expect(sheet.content).toContain('- **Blowgun** +5 to hit, 2 piercing (each includes +1 from +1 Blowgun)');
  });
});

describe("the hero's companions at a rest and when the hero's Concentration ends", () => {
  /** Brindle the Mastiff and Sella the Guard (sampleCompanions), with changes by name, and any more after them. */
  const party = (changes: Record<string, Partial<Companion>> = {}, more: Companion[] = []): Companion[] =>
    [...sampleCompanions(), ...more].map((c) => ({ ...c, ...changes[c.name] }));
  /** An SRD Commoner (AC 10, HP 4) at 0 HP. */
  const TAM: Companion = { ...sampleCompanions()[1], id: 'comp-3', name: 'Tam', statBlockId: 'srd:monster:commoner', statBlockName: 'Commoner', ac: 10, initiativeBonus: 0, hp: { max: 4, current: 0, temp: 0 } };
  const concentratingOn = (spell: string) => sampleCharacter({ spellcasting: { ...sampleCharacter().spellcasting!, concentratingOn: spell } });

  it('a Long Rest restores each companion with at least 1 HP and lowers Exhaustion (srd:rule:long-rest)', async () => {
    // "To start a Long Rest, you must have at least 1 Hit Point."; "Regain All HP."; "Exhaustion Reduced."
    const companions = party({ Brindle: { hp: { max: 5, current: 2, temp: 1 } }, Sella: { conditions: [{ id: 'exhaustion', level: 1 }] } }, [TAM]);
    const h = setup({ campaign: { companions } });
    const out = await h.run('take_rest', { kind: 'long', reason: 'Camp in the ruins' });
    const line = 'Companions after the rest: Brindle HP 5/5; Sella HP 11/11, Exhaustion ends; Tam stays at 0 HP (a Long Rest needs at least 1 HP).';
    const lines = out.content.split('\n');
    expect(lines.at(-2)).toBe(line);
    expect(lines.at(-1)).toMatch(/^Status: Mira Voss/);
    const detail = toolLog(h, 'take_rest')?.detail?.split('\n') ?? [];
    expect(detail[0]).toBe('Camp in the ruins');
    expect(detail.at(-1)).toBe(line);
    const after = h.s().campaign?.companions ?? [];
    expect(after[0].hp).toEqual({ max: 5, current: 5, temp: 0 });
    expect(after[1]).toEqual({ ...companions[1], conditions: [] });
    expect(after[2]).toEqual(TAM);
    // Exhaustion 3 goes down one level; one at Exhaustion 6 is dead by the rules and stays (srd:condition:exhaustion).
    const worn = setup({ campaign: { companions: party({ Brindle: { conditions: [{ id: 'exhaustion', level: 3 }] }, Sella: { conditions: [{ id: 'exhaustion', level: 6 }] } }) } });
    expect((await worn.run('take_rest', { kind: 'long' })).content).toContain(
      'Companions after the rest: Brindle HP 5/5, Exhaustion 3 → 2; Sella stays at Exhaustion 6 (dead by the rules).',
    );
    expect(worn.s().campaign?.companions?.[0].conditions).toEqual([{ id: 'exhaustion', level: 2 }]);
  });

  it('a Long Rest without companions writes no campaign change and adds no line', async () => {
    const h = setup();
    const before = h.s().campaign;
    const out = await h.run('take_rest', { kind: 'long', reason: 'Camp in the ruins' });
    expect(out.content).not.toContain('Companions');
    expect(toolLog(h, 'take_rest')?.detail).not.toContain('Companions');
    expect(h.s().campaign).toBe(before);
  });

  it('a Short Rest, and a refused rest, leave companions alone', async () => {
    const hurt = party({ Brindle: { hp: { max: 5, current: 2, temp: 0 } } });
    const short = setup({ campaign: { companions: hurt }, campaignSettings: { playerRollMode: 'auto' } });
    const before = short.s().campaign;
    const out = await short.run('take_rest', { kind: 'short' });
    expect(out.isError).toBeUndefined();
    expect(out.content).not.toContain('Companions');
    expect(short.s().campaign).toBe(before);
    const fighting = setup({ campaign: { companions: hurt }, state: { combat: sampleCombat() } });
    const kept = fighting.s().campaign;
    expect(await fighting.run('take_rest', { kind: 'long' })).toEqual({ isError: true, content: 'The hero cannot rest during combat. End the combat first.' });
    expect(fighting.s().campaign).toBe(kept);
    const down = setup({ campaign: { companions: hurt }, character: sampleCharacter({ hp: { max: 17, current: 0, temp: 0 } }) });
    const same = down.s().campaign;
    expect((await down.run('take_rest', { kind: 'long' })).isError).toBe(true);
    expect(down.s().campaign).toBe(same);
  });

  it("names a companion's condition from the hero's spell when the hero's Concentration ends (srd:rule:concentration)", async () => {
    // "If the effect's creator loses Concentration, the effect ends."
    const invisible = [{ id: 'invisible', source: 'Invisibility' }];
    const h = setup({ character: concentratingOn('Invisibility'), campaign: { companions: party({ Brindle: { conditions: invisible } }) } });
    const out = await h.run('update_character', { concentration: null });
    expect(out.content).toContain('Brindle is Invisible (source: Invisibility): if the spell caused it, remove it with update_companion conditions.');
    // Never removed by the app: the DM decides.
    expect(h.s().campaign?.companions?.[0].conditions).toEqual(invisible);
    // In a fight Brindle's row holds the conditions: the line names update_combat conditions instead, once.
    const row: Combatant = {
      id: 'c-5',
      name: 'Brindle',
      side: 'ally',
      isPlayer: false,
      initiative: 12,
      initiativeBonus: 2,
      ac: 12,
      hp: { max: 5, current: 5, temp: 0 },
      conditions: invisible,
      defeated: false,
      hideHp: false,
      companionId: 'comp-1',
    };
    const fight = setup({
      character: concentratingOn('Invisibility'),
      campaign: { companions: party({ Brindle: { conditions: invisible } }) },
      state: { combat: { ...sampleCombat(), combatants: [...sampleCombat().combatants, row] } },
    });
    const inFight = (await fight.run('update_character', { concentration: null })).content;
    const named = 'Brindle is Invisible (source: Invisibility): if the spell caused it, remove it with update_combat conditions.';
    expect(inFight.split('\n').filter((l) => l === named)).toHaveLength(1);
    expect(inFight).not.toContain('update_companion');
  });

  it("without a companion's condition naming the spell, the result is as before", async () => {
    const alone = setup({ character: concentratingOn('Invisibility') });
    const expected = (await alone.run('update_character', { concentration: null })).content;
    const h = setup({ character: concentratingOn('Invisibility'), campaign: { companions: party({ Sella: { conditions: [{ id: 'poisoned', source: 'Bad stew' }] } }) } });
    expect((await h.run('update_character', { concentration: null })).content).toBe(expected);
  });
});

describe('two heroes: rests and the level-up line (party batch 1)', () => {
  const SEATS = samplePartyCampaign().party!;
  const DEAD = { successes: 0, failures: 3, stable: false, dead: true };

  /** Mira Voss and Linnet Corbie at the table (Linnet's player away with `away`), with the waiting status seen. */
  function partySetup(opts: HarnessOptions & { mira?: Partial<Character>; linnet?: Partial<Character>; away?: boolean } = {}) {
    const { mira, linnet, away, ...rest } = opts;
    const heroes = [sampleCharacter(mira), sampleSecondHero(linnet)];
    const h = setupHarness({
      withSession: true,
      rules: RULES,
      ...rest,
      campaignSettings: { enabledSources: ['srd-5.2.1', 'gloam'], ...rest.campaignSettings },
      campaign: { party: away ? [SEATS[0], { ...SEATS[1], away: true }] : SEATS, ...rest.campaign },
      character: heroes[0],
      state: { party: heroes, ...rest.state },
    });
    const status = vi.fn();
    const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status };
    return { ...h, status, run: (name: string, input: unknown) => runTool(name, input, ctx) };
  }
  const restLines = (h: ReturnType<typeof partySetup>) => h.s().log.flatMap((e) => (e.kind === 'tool' && e.tool === 'take_rest' ? [e.summary] : []));

  it('take_rest long without hero rests each hero at the table in seat order, the companions once (srd:rule:long-rest)', async () => {
    const companions = sampleCompanions().map((c) => (c.name === 'Brindle' ? { ...c, hp: { max: 5, current: 2, temp: 0 } } : c));
    const h = partySetup({ linnet: { hp: { max: 21, current: 9, temp: 0 } }, campaign: { companions } });
    const out = await h.run('take_rest', { kind: 'long', reason: 'Camp in the ruins' });
    expect(out.isError).toBeUndefined();
    const blocks = out.content.split('\n\n');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatch(/^Mira Voss: Long rest: HP, Hit Dice and spell slots restored\n/);
    expect(blocks[1]).toMatch(/^Linnet Corbie: Long rest: HP, Hit Dice and spell slots restored\n/);
    expect(blocks[0]).toContain('Companions after the rest: Brindle HP 5/5; Sella HP 11/11.');
    expect(out.content.split('Companions after the rest:')).toHaveLength(2);
    expect(h.s().party.map((c) => c.hp.current)).toEqual([17, 21]);
    expect(h.s().campaign?.companions?.[0].hp.current).toBe(5);
    // Each hero's log line names the hero.
    expect(restLines(h)).toEqual(['Mira Voss: Long rest: HP, Hit Dice and spell slots restored', 'Linnet Corbie: Long rest: HP, Hit Dice and spell slots restored']);
  });

  it('rests only the hero named; an away hero is left out and cannot be named', async () => {
    const hurt = { hp: { max: 21, current: 9, temp: 0 } };
    const one = partySetup({ linnet: hurt });
    const out = await one.run('take_rest', { kind: 'long', hero: 'Linnet' });
    expect(out.content).toMatch(/^Linnet Corbie: Long rest: /);
    expect(out.content).not.toContain('Mira Voss:');
    expect(one.s().party.map((c) => c.hp.current)).toEqual([12, 21]);

    const away = partySetup({ linnet: hurt, away: true });
    const rest = await away.run('take_rest', { kind: 'long' });
    expect(rest.content).toMatch(/^Mira Voss: Long rest: /);
    expect(rest.content).not.toContain('Linnet Corbie');
    expect(away.s().party.map((c) => c.hp.current)).toEqual([17, 9]);
    expect(await away.run('take_rest', { kind: 'long', hero: 'Linnet Corbie' })).toEqual({
      isError: true,
      content: "Linnet Corbie is away: this waits until Linnet Corbie's player is back. Keep Linnet Corbie off-screen until then.",
    });
  });

  it('leaves a dead hero out of the rest; named, a dead hero is refused; with nobody alive, nobody rests', async () => {
    const h = partySetup({ linnet: { hp: { max: 21, current: 0, temp: 0 }, deathSaves: DEAD } });
    const out = await h.run('take_rest', { kind: 'long' });
    const blocks = out.content.split('\n\n');
    expect(blocks[0]).toMatch(/^Mira Voss: Long rest: /);
    expect(blocks.at(-1)).toBe('Linnet Corbie is dead: no rest.');
    expect(h.s().party[0].hp.current).toBe(17);
    expect(await h.run('take_rest', { kind: 'long', hero: 'Linnet' })).toEqual({ isError: true, content: "For Linnet Corbie: The hero is dead; the dead don't rest." });

    const both = partySetup({ mira: { hp: { max: 17, current: 0, temp: 0 }, deathSaves: DEAD }, linnet: { hp: { max: 21, current: 0, temp: 0 }, deathSaves: DEAD } });
    expect(await both.run('take_rest', { kind: 'short' })).toEqual({ isError: true, content: 'No hero at the table is alive to rest.' });
  });

  it("stops everyone's rest on a dying hero's refusal, before anyone rests (srd:rule:long-rest)", async () => {
    // "To start a Long Rest, you must have at least 1 Hit Point."
    const h = partySetup({ linnet: { hp: { max: 21, current: 0, temp: 0 } } });
    const logged = h.s().log.length;
    const out = await h.run('take_rest', { kind: 'long' });
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/^For Linnet Corbie: A Long Rest needs at least 1 HP \(SRD 5\.2\.1\)\. The sheet has the hero dying, not Stable/);
    expect(h.s().party[0].hp.current).toBe(12);
    expect(h.s().log).toHaveLength(logged);
  });

  it("keeps the rests already taken when a later hero's rest fails", async () => {
    const h = partySetup({ linnet: { hp: { max: 21, current: 9, temp: 0 } } });
    const real = h.s().updateCharacter;
    h.store.setState({
      updateCharacter: async (fn, id) => {
        if (id === 'char-2') throw new Error('the save failed');
        return real(fn, id);
      },
    });
    const out = await h.run('take_rest', { kind: 'long' });
    expect(out.isError).toBeUndefined();
    const blocks = out.content.split('\n\n');
    expect(blocks[0]).toMatch(/^Mira Voss: Long rest: /);
    expect(blocks[1]).toBe('Linnet Corbie: not rested (the save failed).');
    expect(h.s().party.map((c) => c.hp.current)).toEqual([17, 9]);
  });

  it('no hero rests during a fight', async () => {
    const h = partySetup({ state: { combat: samplePartyCombat() } });
    expect(await h.run('take_rest', { kind: 'long' })).toEqual({ isError: true, content: 'No hero can rest during combat. End the combat first.' });
  });

  it("a Short Rest's Hit Dice dialog and waiting status name the resting hero (srd:rule:short-rest)", async () => {
    const h = partySetup({ campaignSettings: { playerRollMode: 'prompt' } });
    const asked = vi.fn((req: InteractionRequest): InteractionResponse | null => (req.kind === 'short-rest' ? { kind: 'short-rest', response: { spent: [] } } : null));
    autoRespond(h.store, asked);
    const out = await h.run('take_rest', { kind: 'short' });
    expect(out.content).toMatch(/^Mira Voss: Short rest: /);
    expect(out.content).toContain('\n\nLinnet Corbie: Short rest: ');
    expect(asked.mock.calls.map(([req]) => (req.kind === 'short-rest' ? req.characterId : null))).toEqual(['char-1', 'char-2']);
    expect(h.status).toHaveBeenCalledWith('Waiting for Mira Voss to spend Hit Dice…', 'waiting-player');
    expect(h.status).toHaveBeenCalledWith('Waiting for Linnet Corbie to spend Hit Dice…', 'waiting-player');
  });

  it("names a Resourceful Heroic Inspiration that would be lost, for the hero who lacks one (srd:species:human, srd:rule:heroic-inspiration)", async () => {
    // srd:species:human, Resourceful: "You gain Heroic Inspiration whenever you finish a Long Rest."
    // srd:rule:heroic-inspiration: "If you gain Heroic Inspiration but already have it, it's lost unless you give it
    // to a player character who lacks it."
    const resourceful: Feature = { id: 'feat-resourceful', name: 'Resourceful', source: 'species', sourceName: 'Human', description: 'Heroic Inspiration after a Long Rest.' };
    const linnet = { heroicInspiration: true, features: [...sampleSecondHero().features, resourceful] };
    const h = partySetup({ mira: { heroicInspiration: false }, linnet });
    const out = await h.run('take_rest', { kind: 'long' });
    expect(out.content.split('\n\n').at(-1)).toBe(
      'Linnet Corbie already had Heroic Inspiration: Resourceful\'s new one is lost unless Linnet Corbie\'s player gives it to Mira Voss (update_character hero "Mira Voss" heroic_inspiration: true).',
    );
    // Mira holds one: nothing to give.
    const held = partySetup({ linnet });
    expect((await held.run('take_rest', { kind: 'long' })).content).not.toContain('already had Heroic Inspiration');
  });

  it("names the other hero's Shield of Faith when only its caster's Long Rest ends the Concentration (srd:rule:concentration)", async () => {
    // srd:rule:concentration: "If the effect's creator loses Concentration, the effect ends."
    // srd:spell:shield-of-faith: "Duration: Concentration, up to 10 minutes"; "+2 bonus to AC for the duration".
    const mira: Partial<Character> = { armorClass: 14, acFormula: '10 + DEX 2 + Shield of Faith 2', acSpells: ['Shield of Faith'] };
    const own = sampleSecondHero().spellcasting!;
    const faith: KnownSpell = { id: 'srd:spell:shield-of-faith', name: 'Shield of Faith', level: 1, prepared: true, source: 'Cleric', concentration: true };
    const linnet = { spellcasting: { ...own, spells: [...own.spells, faith], concentratingOn: 'Shield of Faith' } };
    const line = 'Mira Voss\'s Shield of Faith +2: if it was Linnet Corbie\'s, end it with update_character ac_spells_end ["Shield of Faith"].';

    // Mira's player is away, so only Linnet rests: the line, and Mira's +2 stays until the DM ends it.
    const away = partySetup({ mira, linnet, campaign: { party: [{ ...SEATS[0], away: true }, SEATS[1]] } });
    const out = await away.run('take_rest', { kind: 'long' });
    expect(out.content).toMatch(/^Linnet Corbie: Long rest: [^]*Concentration on Shield of Faith ended/);
    expect(out.content.split('\n\n').at(-1)).toBe(line);
    expect(away.s().party.map((c) => [c.armorClass, c.spellcasting?.concentratingOn])).toEqual([[14, null], [16, null]]);
    // Both at the table, Linnet named.
    const named = partySetup({ mira, linnet });
    expect((await named.run('take_rest', { kind: 'long', hero: 'Linnet' })).content.split('\n\n').at(-1)).toBe(line);
    // Both rest: Mira's own rest ends the record, so nothing is left to name.
    const both = partySetup({ mira, linnet });
    const rest = await both.run('take_rest', { kind: 'long' });
    expect(rest.content).toContain('Shield of Faith ends: AC 14 → 12');
    expect(rest.content).not.toContain("Mira Voss's Shield of Faith +2");
    expect(both.s().party.map((c) => c.armorClass)).toEqual([12, 16]);
  });

  it('names the hero who has the XP to level up, and an away hero\'s level-up waits (srd:rule:level-advancement)', async () => {
    // "| 4 | 2,700 | +2 |": Linnet's 900 XP + 1,800 reaches level 4.
    const xp = { milestoneLeveling: false };
    const h = partySetup({ campaignSettings: xp });
    const out = await h.run('update_character', { xp_gain: 1800, reason: 'The lantern relit', hero: 'Linnet' });
    expect(out.content).toContain('Linnet Corbie has enough XP to level up: call level_up with hero "Linnet Corbie" at a fitting moment.');
    expect(h.s().party.map((c) => c.xp)).toEqual([900, 2700]);
    const away = partySetup({ campaignSettings: xp, away: true });
    const waits = await away.run('update_character', { xp_gain: 1800, reason: 'The lantern relit', hero: 'Linnet' });
    expect(waits.content).toContain("Linnet Corbie has enough XP to level up; the level-up waits until Linnet Corbie's player is back.");
  });
});

describe('two devices: a hero played on the other device rests, gains XP and waits to level up (party batch 2, B5)', () => {
  const SEATS = samplePartyCampaign().party!;
  const XP = { milestoneLeveling: false };
  const T2 = "Hit Point Dice spent by the app: Linnet Corbie's player isn't at this device.";
  const T4 =
    'Linnet Corbie\'s player isn\'t at this device, so Linnet Corbie\'s level-up waits: tell the players it\'s ready, and call level_up with hero "Linnet Corbie" in reply to a message from Linnet Corbie\'s player. If Linnet Corbie\'s player levels Linnet Corbie up on the sheet instead, the app tells you.';
  const T5 =
    'Linnet Corbie has enough XP to level up. Linnet Corbie\'s player isn\'t at this device: tell the players it\'s ready, and call level_up with hero "Linnet Corbie" in reply to a message from Linnet Corbie\'s player.';

  /** Mira Voss played here and Linnet Corbie on the other device; Hit Dice dialogs are recorded and spend nothing. */
  function sharedSetup(opts: HarnessOptions & { linnet?: Partial<Character> } = {}) {
    const { linnet, ...rest } = opts;
    const heroes = [sampleCharacter(), sampleSecondHero(linnet)];
    const { table } = fakeSharedTable({ seat: 'char-1', playsHere: (id) => id === 'char-1' });
    const h = setupHarness({
      withSession: true,
      rules: RULES,
      ...rest,
      campaignSettings: { enabledSources: ['srd-5.2.1', 'gloam'], ...rest.campaignSettings },
      campaign: { party: SEATS, ...rest.campaign },
      character: heroes[0],
      state: { party: heroes, ...rest.state },
      shared: table,
    });
    setDmDeps({ rng: { next: () => 0.5 } });
    const asked: (string | undefined)[] = [];
    autoRespond(h.store, (req) => {
      if (req.kind !== 'short-rest') return null;
      asked.push(req.characterId);
      return { kind: 'short-rest', response: { spent: [] } };
    });
    const ctx: ToolContext = { deps: deps(), signal: new AbortController().signal, status: vi.fn() };
    return { ...h, asked, run: (name: string, input: unknown) => runTool(name, input, ctx) };
  }

  it("spends that hero's Hit Point Dice in a Short Rest without the dialog, and says so (T2; srd:rule:short-rest)", async () => {
    const hurt = { hp: { max: 21, current: 9, temp: 0 } };
    for (const mode of ['prompt', 'physical'] as const) {
      const h = sharedSetup({ linnet: hurt, campaignSettings: { playerRollMode: mode } });
      const out = await h.run('take_rest', { kind: 'short', reason: 'A breather on the pier' });
      expect(out.isError, mode).toBeUndefined();
      const [mira, linnet] = out.content.split('\n\n');
      expect(mira).toMatch(/^Mira Voss: Short rest: /);
      expect(mira).not.toContain('spent by the app');
      expect(linnet.split('\n')[0]).toMatch(/^Linnet Corbie: Short rest: [1-9]\d* Hit Di(e|ce) spent, \+\d+ HP \(HP 9 → \d+\)$/);
      expect(linnet.split('\n')[1]).toBe(T2);
      expect(h.asked).toEqual(['char-1']);
      expect(h.s().party[1].hp.current).toBeGreaterThan(9);
    }
    // With 'auto' the app spends them anyway: no line.
    const auto = sharedSetup({ linnet: hurt, campaignSettings: { playerRollMode: 'auto' } });
    const out = await auto.run('take_rest', { kind: 'short' });
    expect(out.content).not.toContain('spent by the app');
    expect(auto.asked).toEqual([]);
  });

  it('makes level_up wait for a message from that hero\'s player, marking "Level up ready" (T4; srd:rule:level-advancement)', async () => {
    // "| 4 | 2,700 | +2 |": Linnet's 2,700 XP reaches level 4.
    const h = sharedSetup({ linnet: { xp: 2700 }, campaignSettings: XP });
    expect(await h.run('level_up', { class_name: 'Cleric', hero: 'Linnet Corbie' })).toEqual({ isError: true, content: T4 });
    expect(vi.mocked(levelUp)).not.toHaveBeenCalled();
    expect(h.s().campaign?.party).toEqual([SEATS[0], { ...SEATS[1], levelUpAt: 3 }]);
    expect(h.s().party[1].classes[0].level).toBe(3);

    // Milestone leveling: no XP check, the same wait.
    const milestone = sharedSetup({ campaignSettings: { milestoneLeveling: true } });
    expect(await milestone.run('level_up', { class_name: 'Cleric', hero: 'Linnet' })).toEqual({ isError: true, content: T4 });
  });

  it('gives the XP refusal first when that hero is short of XP, and marks nothing', async () => {
    const h = sharedSetup({ campaignSettings: XP });
    expect(await h.run('level_up', { class_name: 'Cleric', hero: 'Linnet Corbie' })).toEqual({
      isError: true,
      content: 'This is an XP campaign and the hero needs 1800 more XP to reach level 4. Award XP first, or keep playing.',
    });
    expect(h.s().campaign?.party).toEqual(SEATS);
  });

  it('says the level-up is ready and waits for that hero\'s player when XP reaches it (T5); the hero here as before', async () => {
    const h = sharedSetup({ campaignSettings: XP });
    const out = await h.run('update_character', { xp_gain: 1800, reason: 'The lantern relit', hero: 'Linnet' });
    expect(out.content).toContain(T5);
    expect(out.content).not.toContain('at a fitting moment');
    const own = await h.run('update_character', { xp_gain: 1800, reason: 'The lantern relit', hero: 'Mira' });
    expect(own.content).toContain('Mira Voss has enough XP to level up: call level_up with hero "Mira Voss" at a fitting moment.');
  });
});
