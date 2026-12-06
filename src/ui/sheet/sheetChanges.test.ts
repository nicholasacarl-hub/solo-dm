import { describe, expect, it } from 'vitest';
import compendiumRaw from '../../../public/srd/compendium.json?raw';
import { knownSpellFromEntry } from '@/data/options/levelUpChoices';
import { owedSpells } from '@/data/options/spellPicks';
import { nameKey } from '@/lib/id';
import { sampleCharacter, sampleMappedCombat } from '@/test/fixtures';
import { GLOAMWOOD_TITLE, SRD_BUILDER_DATA } from '@/test/structuredFixtures';
import { addAcSpell, editMap, SHEET_TEXT_MAX, setConcentration } from '@/engine';
import type { Character, ClassLevel, ClassOption, CompendiumEntry, EquipmentOption, InventoryItem, KnownSpell, MapEffect, SpellPicksOwed } from '@/types';
import {
  addConditionChange,
  concentrationChange,
  damageChange,
  deathSaveMarkChange,
  dmSheetLengthHint,
  endAcSpellChange,
  endHpMaxChange,
  exhaustionChange,
  hpMaxChange,
  itemAttuneChange,
  itemEquipChange,
  notesChange,
  personalityChange,
  preparedChange,
  removeItemChange,
  restSpellChange,
  skipSpellPicksChange,
  spellPicksChange,
  type SpellPicksChoice,
} from './sheetChanges';

// SRD 5.2.1 Magic Items: Ring of Protection — "+1 bonus to AC and saving throws" while attuned.
describe('sheet gear changes keep AC in step', () => {
  const withRing = () =>
    sampleCharacter({
      armorClass: 12,
      inventory: [{ id: 'ring', name: 'Ring of Protection', quantity: 1, magic: true, category: 'magic-item' }],
    });

  it('attuning a Ring of Protection raises AC and says so', () => {
    const r = itemAttuneChange(withRing(), 'ring', true);
    expect(r.character.armorClass).toBe(13);
    // The save bonus too: the DM's sheet from the start of the session doesn't have it.
    expect(r.notice).toBe('Player attuned to Ring of Protection (AC 12 → 13; saving throws now include Ring of Protection +1)');
  });

  it('ending attunement lowers it again, and says the save bonus is gone', () => {
    const attuned = itemAttuneChange(withRing(), 'ring', true).character;
    const r = itemAttuneChange(attuned, 'ring', false);
    expect(r.character.armorClass).toBe(12);
    expect(r.notice).toBe('Player ended attunement to Ring of Protection (AC 13 → 12; saving throws no longer include Ring of Protection +1)');
  });

  it('equipping non-armor gear leaves an unchanged AC alone', () => {
    const c = sampleCharacter();
    const r = itemEquipChange(c, 'item-spellbook', true, null);
    expect(r.character.armorClass).toBe(c.armorClass);
    expect(r.notice).not.toMatch(/AC/);
  });
});

describe("sheet gear changes tell the DM when an attack starts or stops counting a magic weapon's +N", () => {
  // srd:magic-item:weapon-1-2-or-3: "You have a bonus to attack rolls and damage rolls made with this magic weapon."
  // srd:rule:magic-items-wearing-and-wielding-items: "A weapon must be held." The app counts it while equipped.
  const withPlus = () => {
    const c = sampleCharacter();
    return { ...c, inventory: [...c.inventory, { id: 'plus', name: '+1 Dagger', quantity: 1, category: 'weapon' as const, magic: true }] };
  };

  it('equipping it, putting it away and removing it each say so, with the attack\'s numbers now', () => {
    const on = itemEquipChange(withPlus(), 'plus', true, null);
    expect(on.notice).toBe('Player equipped +1 Dagger (Dagger attacks now include +1 from +1 Dagger: +5 to hit, 1d4+3 piercing)');
    expect(itemEquipChange(on.character, 'plus', false, null).notice).toBe(
      'Player unequipped +1 Dagger (Dagger attacks no longer include +1 from +1 Dagger: +4 to hit, 1d4+2 piercing)',
    );
    expect(removeItemChange(on.character, 'plus').notice).toBe(
      'Player removed +1 Dagger from their inventory (Dagger attacks no longer include +1 from +1 Dagger: +4 to hit, 1d4+2 piercing)',
    );
    // Carried, not wielded: removing it changes no attack.
    expect(removeItemChange(withPlus(), 'plus').notice).toBe('Player removed +1 Dagger from their inventory');
  });
});

describe('sheet gear changes name the Speed they change, beside the AC', () => {
  const shield: InventoryItem = { id: 'shield', name: 'Shield', quantity: 1, category: 'shield' };
  const plate: InventoryItem = { id: 'plate', name: 'Plate Armor', quantity: 1, category: 'armor' };

  it("a Monk 6 taking up a Shield loses Unarmored Movement's +15 ft, and has it back when the Shield goes (srd:rule:monk-unarmored-movement)", () => {
    // "Your speed increases by 10 feet while you aren't wearing armor or wielding a Shield" (+15 ft at Monk 6), as
    // srd:rule:monk-unarmored-defense: "While you aren't wearing armor or wielding a Shield, your base Armor Class equals
    // 10 plus your Dexterity and Wisdom modifiers."
    const monk = sampleCharacter({
      classes: [{ classId: 'srd:class:monk', name: 'Monk', level: 6, hitDie: 8, casterType: 'none' }],
      spellcasting: undefined,
      armorClass: 13,
      acFormula: 'Unarmored Defense: 10 + DEX 2 + WIS 1',
      inventory: [shield],
    });
    const taken = itemEquipChange(monk, 'shield', true, null);
    expect(taken.notice).toBe('Player equipped Shield (AC 13 → 12; Speed 45 → 30 ft)');
    expect(itemEquipChange(taken.character, 'shield', false, null).notice).toBe('Player unequipped Shield (AC 12 → 13; Speed 30 → 45 ft)');
    expect(removeItemChange(taken.character, 'shield', null).notice).toBe('Player removed Shield from their inventory (AC 12 → 13; Speed 30 → 45 ft)');
  });

  it('heavy armor below its Strength costs any hero 10 ft, and the notice says so (srd:rule:armor)', () => {
    // Plate Armor's Strength 15: "If the table shows a Strength score in the Strength column for an armor type, that armor
    // reduces the wearer's speed by 10 feet unless the wearer has a Strength score equal to or higher than the listed
    // score." Mira Voss has 8.
    const r = itemEquipChange(sampleCharacter({ inventory: [plate], armorTraining: ['Heavy armor'] }), 'plate', true, null);
    expect(r.notice).toBe('Player equipped Plate Armor (AC 12 → 18; Speed 30 → 20 ft)');
    // A change that keeps the Speed is as before: the Shield on a Wizard.
    const wizard = itemEquipChange(sampleCharacter({ armorTraining: ['Shields'], inventory: [shield] }), 'shield', true, null);
    expect(wizard.notice).toBe('Player equipped Shield (AC 12 → 14)');
  });
});

// The AC an equip, attune or removal can't settle on its own: the DM, whose ruling it is, reads why at the end of the
// notice's one line (notices are parsed back line by line); the player, who can't set the AC, gets a plain toast.
describe('sheet gear changes pass on what syncArmorClass warns', () => {
  const shield: InventoryItem = { id: 'shield', name: 'Shield', quantity: 1, category: 'shield' };

  // SRD 5.2.1 Spells: Haste ("it gains a +2 bonus to Armor Class") isn't counted by the app, so the DM set the AC by
  // hand; Equipment: a Shield adds 2.
  it("keeps an AC set by hand (an effect the app doesn't count, such as Haste) when a Shield goes on, and says what gear now gives", () => {
    const c = sampleCharacter({ armorClass: 15, armorTraining: ['Shields'], inventory: [shield] });
    const r = itemEquipChange(c, 'shield', true, null);
    expect(r.character.armorClass).toBe(15);
    const kept =
      "AC kept at 15: it differs from the 12 that gear and features gave, so it may include an effect the app doesn't count or a manual change. Gear and features now give AC 14 (10 + DEX 2 + Shield 2); update the AC if that is right.";
    expect(r.notice).toBe(`Player equipped Shield — ${kept}`);
    expect(r.warning).toBe("Your AC stays 15: your gear alone can't settle it, so your DM will be told with your next message.");
  });

  // SRD 5.2.1 Magic Items: Cloak of Protection — +1 to AC and saving throws while attuned.
  it('keeps the saving-throw note in its parentheses and the warning after it when an attunement meets a hand-set AC', () => {
    const cloak: InventoryItem = { id: 'cloak', name: 'Cloak of Protection', quantity: 1, magic: true, category: 'magic-item' };
    const r = itemAttuneChange(sampleCharacter({ armorClass: 15, inventory: [cloak] }), 'cloak', true);
    expect(r.character.armorClass).toBe(15);
    expect(r.notice).toMatch(/^Player attuned to Cloak of Protection \(saving throws now include Cloak of Protection \+1\) — AC kept at 15: .*Gear and features now give AC 13 \(10 \+ DEX 2 \+ Cloak of Protection 1\); update the AC if that is right\.$/);
    expect(r.warning).toMatch(/^Your AC stays 15: /);
  });

  it('says so when the player puts on armor whose stats the app does not know', () => {
    const hauberk: InventoryItem = { id: 'hauberk', name: 'Saltglass Hauberk', quantity: 1, category: 'armor' };
    const c = sampleCharacter({ armorTraining: ['Light armor', 'Medium armor', 'Heavy armor', 'Shields'], inventory: [hauberk] });
    const r = itemEquipChange(c, 'hauberk', true, null);
    expect(r.character.armorClass).toBe(12);
    const unknown = "AC kept at 12: Saltglass Hauberk's armor stats are unknown, so set the AC by hand.";
    expect(r.notice).toBe(`Player equipped Saltglass Hauberk — ${unknown}`);
    expect(r.warning).toMatch(/^Your AC stays 12: /);
  });

  it('lowers the AC when the player removes the Shield they wear, and says so; other gear goes as before', () => {
    const c = sampleCharacter({ armorClass: 14, armorTraining: ['Shields'], inventory: [{ ...shield, equipped: true }, ...sampleCharacter().inventory] });
    const r = removeItemChange(c, 'shield');
    expect(r.character.armorClass).toBe(12);
    expect(r.character.acFormula).toBe('10 + DEX 2');
    expect(r.notice).toBe('Player removed Shield from their inventory (AC 14 → 12)');
    expect(r.warning).toBeUndefined();
    expect(removeItemChange(c, 'item-robe')).toMatchObject({ notice: 'Player removed Robe from their inventory', character: { armorClass: 14 } });
  });

  it('keeps a hand-set AC when the worn Shield is removed, and passes on the warning', () => {
    const c = sampleCharacter({ armorClass: 17, armorTraining: ['Shields'], inventory: [{ ...shield, equipped: true }] });
    const r = removeItemChange(c, 'shield');
    expect(r.character.armorClass).toBe(17);
    expect(r.notice).toMatch(/^Player removed Shield from their inventory — AC kept at 17: it differs from the 14 that gear and features gave, .* Gear and features now give AC 12 \(10 \+ DEX 2\); update the AC if that is right\.$/);
    expect(r.warning).toMatch(/^Your AC stays 17: /);
    expect(r.notice).not.toContain('\n');
  });
});

describe('personality edits tell the DM', () => {
  it('quotes a short edit whole', () => {
    expect(personalityChange(sampleCharacter(), 'ideals', 'Freedom.').notice).toBe('Player updated their ideals: “Freedom.”');
  });

  it('quotes the opening of a long edit and says get_character_sheet has the whole text, on one line', () => {
    const backstory = [
      'Kestrel Vane grew up on the salt flats east of Harrowmere, where the caravans stop only to water their oxen.',
      'He fights with twin hooked blades joined by a length of black chain.',
    ].join('\n\n');
    const r = personalityChange(sampleCharacter(), 'backstory', backstory);
    expect(r.character.personality.backstory).toBe(backstory);
    // Notices reach the DM as one "- " line each and are parsed back line by line.
    expect(r.notice).not.toContain('\n');
    expect(r.notice).toBe(
      'Player updated their backstory: “Kestrel Vane grew up on the salt flats east of Harrowmere,…” (its opening; get_character_sheet has the whole text)',
    );
  });
});

describe('notices quote whole characters, and notes edits read like personality edits', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it('never ends a quote on half an emoji', () => {
    const backstory = `${'x'.repeat(58)}🐉 and then the rest of a very long first paragraph.`;
    const notice = personalityChange(sampleCharacter(), 'backstory', backstory).notice ?? '';
    expect(notice).not.toMatch(lone);
    expect(notice).toContain(`“${'x'.repeat(58)}…”`);
  });

  it('quotes a notes edit, says where the whole text is, and says when the notes were cleared', () => {
    const c = sampleCharacter({ notes: 'Old notes.' });
    expect(notesChange(c, 'Ask Old Tam about the ferry.').notice).toBe('Player updated their notes on the sheet: “Ask Old Tam about the ferry.”');
    const long = notesChange(c, 'Session 4: the ferryman owes us a crossing; the lamplighter keeps a second ledger.').notice;
    expect(long).toMatch(/^Player updated their notes on the sheet: “.+…” \(its opening; get_character_sheet has the whole text\)$/);
    expect(notesChange(c, '  ').notice).toBe('Player cleared their notes on the sheet');
  });

  it('tells the player when a field is past what the DM sheet carries', () => {
    expect(dmSheetLengthHint(undefined)).toBeUndefined();
    expect(dmSheetLengthHint('A long backstory, but a real one.')).toBeUndefined();
    expect(dmSheetLengthHint('x'.repeat(SHEET_TEXT_MAX))).toBeUndefined();
    expect(dmSheetLengthHint('x'.repeat(SHEET_TEXT_MAX + 1))).toBe(
      "The DM's sheet carries the first 20,000 characters of this; past that it tells the DM the rest is left out.",
    );
  });
});

// The player's Hit Point maximum changes (HpMaxDialog, the chips' ×), on the real engine: one notice line each for the DM.
describe('Hit Point maximum changes from the sheet', () => {
  it('tells the DM about a raise, a reduction and a lasting change in the engine\'s words (srd:spell:aid, srd:monster:wraith)', () => {
    const aid = hpMaxChange(sampleCharacter(), { name: 'Aid', change: 5, ends: 'long-rest' });
    expect(aid.character.hp).toEqual({ max: 22, current: 17, temp: 0 });
    expect(aid.notice).toBe('Player changed their Hit Point maximum: HP maximum 17 → 22, HP 12 → 17 (Aid +5, until a Long Rest)');
    const drain = hpMaxChange(sampleCharacter(), { name: 'Life Drain', change: -10, ends: 'long-rest' });
    expect(drain.notice).toBe('Player changed their Hit Point maximum: HP maximum 17 → 7, HP 12 → 7 (Life Drain −10, until a Long Rest)');
    const lasting = hpMaxChange(sampleCharacter(), { name: 'Tough (missed at 1st level)', change: 6, ends: 'never' });
    expect(lasting.notice).toBe('Player changed their Hit Point maximum: HP maximum 17 → 23, HP 12 → 18 (Tough (missed at 1st level) +6, lasting)');
  });

  it('tells the DM about an end, and gives a refusal to the player alone', () => {
    const aided = hpMaxChange(sampleCharacter(), { name: 'Aid', change: 5, ends: 'long-rest' }).character;
    const ended = endHpMaxChange(aided, 'Aid', 'long-rest');
    expect(ended.character.hp).toEqual({ max: 17, current: 17, temp: 0 });
    expect(ended.notice).toBe('Player ended a Hit Point maximum adjustment: Aid +5 ends: HP maximum 22 → 17');
    const again = hpMaxChange(aided, { name: 'Aid', change: 5, ends: 'long-rest' });
    expect(again.character).toBe(aided);
    expect(again.notice).toBeNull();
    expect(again.warning).toContain("the same spell's effects don't combine");
    expect(endHpMaxChange(aided, 'Aid', 'when-ended')).toMatchObject({ character: aided, notice: null });
    // Nothing ended (a lasting entry that stays): no notice, only the reason.
    const boon = hpMaxChange(sampleCharacter(), { name: 'Boon', change: 10, ends: 'never' }).character; // 22/27
    const cursed = hpMaxChange(boon, { name: 'Mummy Rot', change: -25, ends: 'when-ended' }).character; // 2/2
    expect(endHpMaxChange(cursed, 'Boon')).toMatchObject({ character: cursed, notice: null, warning: 'Boon +10 stays: taking it back would leave a Hit Point maximum below 1.' });
  });

  it("won't clear a death mark while the maximum is 0 (srd:rule:...-instant-death: \"A creature dies if its Hit Point maximum reaches 0.\")", () => {
    const dead = hpMaxChange(sampleCharacter(), { name: 'Life Drain', change: -20, ends: 'long-rest' }).character;
    expect(dead.deathSaves.dead).toBe(true);
    const refused = deathSaveMarkChange(dead, 'failures', 2);
    expect(refused.character).toBe(dead);
    expect(refused.warning).toBe("Your hero's Hit Point maximum is 0: end what lowered it first (its × on the Hit Points bar).");
    const restored = endHpMaxChange(dead, 'Life Drain').character;
    expect(deathSaveMarkChange(restored, 'failures', 2).character.deathSaves.dead).toBe(false);
  });
});

/** Spells the app counts in the AC, recorded as the DM records them (the real engine's addAcSpell). */
const withAcSpells = (c: Character, ...names: string[]): Character => names.reduce((hero, name) => addAcSpell(hero, name).character, c);
const concentrating = (c: Character, spell: string): Character => setConcentration(c, spell).character;
/** Mira Voss (DEX 14, AC 12) concentrating on the Shield of Faith she cast on herself: AC 14 (srd:spell:shield-of-faith). */
const shieldOfFaith = () => withAcSpells(concentrating(sampleCharacter(), 'Shield of Faith'), 'Shield of Faith');
/** Concentration on a spell the DM set the AC by hand for (srd:spell:haste: "it gains a +2 bonus to Armor Class"). */
const hasted = () => concentrating(sampleCharacter({ armorClass: 14, acFormula: 'set by the DM: Haste' }), 'Haste');
/** Aid +5 (srd:spell:aid), then a Life Drain of 20: a Hit Point maximum of 2, which Aid's end takes to 0. */
const aidedAndDrained = (c: Character): Character =>
  hpMaxChange(hpMaxChange(c, { name: 'Aid', change: 5, ends: 'long-rest' }).character, { name: 'Life Drain', change: -20, ends: 'long-rest' }).character;

// The AC chips' × (Mage Armor, another caster's Shield of Faith), on the real engine.
describe('AC spells ended from the sheet', () => {
  // srd:spell:mage-armor: "the target's base AC becomes 13 plus its Dexterity modifier".
  it('ends Mage Armor: the AC goes back to what armor and abilities give, and the DM hears it', () => {
    const armored = withAcSpells(sampleCharacter(), 'Mage Armor');
    expect(armored).toMatchObject({ armorClass: 15, acFormula: 'Mage Armor: 13 + DEX 2', acSpells: ['Mage Armor'] });
    const r = endAcSpellChange(armored, 'Mage Armor');
    expect(r.character).toMatchObject({ armorClass: 12, acFormula: '10 + DEX 2' });
    expect(r.character).not.toHaveProperty('acSpells');
    expect(r.notice).toBe('Player ended Mage Armor (AC 15 → 12)');
    expect(r.warning).toBeUndefined();
  });

  // srd:spell:shield-of-faith: "A shimmering field surrounds a creature of your choice within range, granting it a +2
  // bonus to AC for the duration": another caster's, as the hero isn't concentrating on it.
  it("ends another caster's Shield of Faith, its +2 coming off", () => {
    const r = endAcSpellChange(withAcSpells(sampleCharacter(), 'Shield of Faith'), 'shield of faith');
    expect(r.character.armorClass).toBe(12);
    expect(r.notice).toBe('Player ended Shield of Faith (AC 14 → 12)');
  });

  // srd:rule:armor-class: "you choose which calculation to use; you can't use more than one".
  it('says the AC stays when the spell it ends was not counted (armor worn)', () => {
    const leather: InventoryItem = { id: 'leather', name: 'Leather Armor', quantity: 1, category: 'armor' };
    const mira = withAcSpells(sampleCharacter({ armorTraining: ['Light armor'], inventory: [leather] }), 'Mage Armor');
    const armored = itemEquipChange(mira, 'leather', true, null).character;
    expect(armored).toMatchObject({ armorClass: 13, acFormula: 'Leather Armor 11 + DEX 2', acSpells: ['Mage Armor'] });
    expect(endAcSpellChange(armored, 'Mage Armor')).toMatchObject({ notice: 'Player ended Mage Armor (AC stays 13)', character: { armorClass: 13 } });
  });

  it("keeps an AC set by hand the app can't settle alone: the engine's words go to the DM, a plain toast to the player", () => {
    // The DM's 17: Mage Armor's 15 and Haste's +2 (srd:spell:haste), which the app doesn't count.
    const c = sampleCharacter({ armorClass: 17, acFormula: 'set by the DM: Haste', acSpells: ['Mage Armor'] });
    const r = endAcSpellChange(c, 'Mage Armor');
    expect(r.character.armorClass).toBe(17);
    expect(r.character).not.toHaveProperty('acSpells');
    expect(r.notice).toBe(
      "Player ended Mage Armor (AC stays 17) — AC kept at 17: it differs from the 15 that gear and features gave, so it may include an effect the app doesn't count or a manual change. Gear and features now give AC 12 (10 + DEX 2); update the AC if that is right.",
    );
    expect(r.warning).toBe("Your AC stays 17: the app can't settle it on its own, so your DM will be told with your next message.");
  });

  it('changes nothing for a spell that is not recorded, or one the app does not count, and tells only the player', () => {
    const c = sampleCharacter();
    expect(endAcSpellChange(c, 'Mage Armor')).toEqual({ character: c, notice: null, warning: "Mage Armor isn't recorded." });
    expect(endAcSpellChange(c, 'Barkskin')).toEqual({ character: c, notice: null, warning: 'The app counts AC only for Mage Armor and Shield of Faith, not Barkskin.' });
  });
});

// The sheet's ways to end the hero's Concentration (the toggle or the chip's ×, damage to 0 HP, an Incapacitating
// condition, death by Exhaustion or by a Hit Point maximum of 0): the DM hears what ended with it.
// srd:rule:concentration: "If the effect's creator loses Concentration, the effect ends."
describe('Concentration ended from the sheet tells the DM what ended with it', () => {
  // srd:rule:concentration: "Your Concentration ends if you have the Incapacitated condition or you die";
  // srd:condition:paralyzed: "You have the Incapacitated condition".
  it("honours the engine's refusal: nothing changes, the DM hears nothing, and the player reads why", () => {
    const paralyzed = sampleCharacter({ conditions: [{ id: 'paralyzed' }] });
    expect(concentrationChange(paralyzed, 'Detect Magic')).toEqual({ character: paralyzed, notice: null, warning: "Can't concentrate while Paralyzed." });
    const dead = sampleCharacter({ deathSaves: { successes: 0, failures: 3, stable: false, dead: true } });
    expect(concentrationChange(dead, 'Detect Magic')).toMatchObject({ character: dead, notice: null, warning: "The dead can't concentrate." });
  });

  it('starts and ends a Concentration as before; the end adds one conditional clause for an area it may have left', () => {
    const started = concentrationChange(sampleCharacter(), 'Detect Magic');
    expect(started.notice).toBe('Player is now concentrating on Detect Magic');
    const webbed = concentrating(sampleCharacter(), 'Web');
    const ended = concentrationChange(webbed, null);
    expect(ended.character.spellcasting?.concentratingOn).toBeNull();
    expect(ended.notice).toBe(
      'Player ended concentration on Web; if it left an area on the map, end it with update_map effects_end ["Web"] (it ends every area of that name)',
    );
    expect(ended.warning).toBeFalsy();
    // The same spell under another spelling is no change at all.
    expect(concentrationChange(webbed, 'web')).toEqual({ character: webbed, notice: null, warning: null });
  });

  // srd:spell:shield-of-faith: "Duration: Concentration, up to 10 minutes".
  it('ends the Shield of Faith the hero concentrates on with its +2, and asks the DM to record it again if it still protects her', () => {
    const r = concentrationChange(shieldOfFaith(), null);
    expect(r.character).toMatchObject({ armorClass: 12, spellcasting: { concentratingOn: null } });
    expect(r.character).not.toHaveProperty('acSpells');
    expect(r.notice).toBe(
      'Player ended concentration on Shield of Faith; Shield of Faith ends: AC 14 → 12; if Shield of Faith still protects the hero, record it again with ac_spells_add',
    );
    expect(r.warning).toBeFalsy();
  });

  // srd:rule:concentration, Another Concentration Effect: "You lose Concentration on an effect the moment you start
  // casting a spell that requires Concentration".
  it('names what ended when another Concentration starts', () => {
    const r = concentrationChange(shieldOfFaith(), 'Detect Magic');
    expect(r.character).toMatchObject({ armorClass: 12, spellcasting: { concentratingOn: 'Detect Magic' } });
    expect(r.notice).toBe(
      'Player is now concentrating on Detect Magic (ending Shield of Faith); Shield of Faith ends: AC 14 → 12; if Shield of Faith still protects the hero, record it again with ac_spells_add',
    );
    const fromWeb = concentrationChange(concentrating(sampleCharacter(), 'Web'), 'Detect Magic');
    expect(fromWeb.notice).toBe(
      'Player is now concentrating on Detect Magic (ending Web); if it left an area on the map, end it with update_map effects_end ["Web"] (it ends every area of that name)',
    );
  });

  // RX4: the sheet can't see the map, so the hero's Spirit Guardians and another creature's area of the same name look
  // alike to it (srd:spell:spirit-guardians: "Protective spirits flit around you in a 15-foot Emanation for the
  // duration"). The clause says what its call does, and on the map the call does just that.
  it('says the call in its area clause ends every area of that name, as it does on the map', () => {
    const r = concentrationChange(concentrating(sampleCharacter(), 'Spirit Guardians'), null);
    expect(r.notice).toBe(
      'Player ended concentration on Spirit Guardians; if it left an area on the map, end it with update_map effects_end ["Spirit Guardians"] (it ends every area of that name)',
    );
    const combat = sampleMappedCombat();
    const [hero, bandit] = combat.combatants;
    const guardians = (id: string, fromId: string): MapEffect => ({
      id,
      label: 'Spirit Guardians',
      spec: { shape: 'emanation', sizeFt: 15, fromId },
      rects: [],
      terrain: ['difficult'],
      duration: 'lasting',
      round: 1,
      turnOfId: fromId,
    });
    const mapped = { ...combat, map: { ...combat.map!, effects: [guardians('e1', hero.id), guardians('e2', bandit.id)] } };
    const done = editMap(mapped, r.character, { effectsEnd: ['Spirit Guardians'] });
    expect(done.ok && done.state.map?.effects).toEqual([]);
  });

  it('puts the reminder about an AC set by hand for the spell in the DM notice, not in a toast the player cannot act on', () => {
    const r = concentrationChange(hasted(), null);
    expect(r.character.armorClass).toBe(14);
    expect(r.notice).toBe(
      'Player ended concentration on Haste; if it left an area on the map, end it with update_map effects_end ["Haste"] (it ends every area of that name) — AC 14 was set by hand for Haste: if it counted Haste, set the AC back to 12 (armor and abilities).',
    );
    expect(r.warning).toBeFalsy();
  });

  // srd:condition:unconscious: "You have the Incapacitated and Prone conditions".
  it('says what ended with it when damage drops the hero to 0 HP; damage she stays up through is told as before', () => {
    const webbed = concentrating(sampleCharacter(), 'Web');
    const down = damageChange(webbed, 12);
    expect(down.character).toMatchObject({ hp: { current: 0 }, spellcasting: { concentratingOn: null } });
    expect(down.notice).toBe(
      'Player changed HP 12 → 0 (12 damage) — dropped to 0 HP; Concentration on Web ends (Unconscious); if it left an area on the map, end it with update_map effects_end ["Web"] (it ends every area of that name)',
    );
    expect(down.warning).toBeUndefined();
    const sof = damageChange(shieldOfFaith(), 20);
    expect(sof.character.armorClass).toBe(12);
    expect(sof.notice).toBe(
      'Player changed HP 12 → 0 (20 damage) — dropped to 0 HP; Concentration on Shield of Faith ends (Unconscious); Shield of Faith ends: AC 14 → 12; if Shield of Faith still protects the hero, record it again with ac_spells_add',
    );
    const haste = damageChange(hasted(), 12);
    expect(haste.notice).toMatch(/; Concentration on Haste ends \(Unconscious\); .* — AC 14 was set by hand for Haste: if it counted Haste, set the AC back to 12 \(armor and abilities\)\.$/);
    expect(haste.warning).toBeUndefined();
    // srd:rule:concentration, Damage: "The DC equals 10 or half the damage taken (round down), whichever number is higher".
    const hit = damageChange(webbed, 5);
    expect(hit).toMatchObject({ notice: 'Player changed HP 12 → 7 (5 damage)', warning: 'Concentration check: DC 10 Constitution saving throw to keep Web.' });
  });

  // srd:condition:paralyzed: "You have the Incapacitated condition"; srd:condition:incapacitated: "Your Concentration is broken".
  it('says what ended with it when an Incapacitating condition goes on; another condition is told as before', () => {
    const webbed = concentrating(sampleCharacter(), 'Web');
    const paralyzed = addConditionChange(webbed, 'paralyzed');
    expect(paralyzed.character.spellcasting?.concentratingOn).toBeNull();
    expect(paralyzed.notice).toBe(
      'Player added the Paralyzed condition; Concentration on Web ends (Paralyzed); if it left an area on the map, end it with update_map effects_end ["Web"] (it ends every area of that name)',
    );
    expect(addConditionChange(shieldOfFaith(), 'stunned').notice).toBe(
      'Player added the Stunned condition; Concentration on Shield of Faith ends (Stunned); Shield of Faith ends: AC 14 → 12; if Shield of Faith still protects the hero, record it again with ac_spells_add',
    );
    const prone = addConditionChange(webbed, 'prone');
    expect(prone).toMatchObject({ notice: 'Player added the Prone condition', character: { spellcasting: { concentratingOn: 'Web' } } });
    // The engine's refusal reaches the player alone.
    const dead = sampleCharacter({ deathSaves: { successes: 0, failures: 3, stable: false, dead: true } });
    expect(addConditionChange(dead, 'prone')).toEqual({ character: dead, notice: null, warning: "The dead don't gain conditions." });
  });

  // srd:condition:exhaustion: "You die if your Exhaustion level is 6."
  it('says what ended with it when Exhaustion 6 kills the hero, the reminder for the DM alone', () => {
    const r = exhaustionChange({ ...hasted(), exhaustion: 5 }, 6);
    expect(r.character.deathSaves.dead).toBe(true);
    expect(r.notice).toBe(
      'Player changed exhaustion 5 → 6; Concentration on Haste ends (death); if it left an area on the map, end it with update_map effects_end ["Haste"] (it ends every area of that name) — AC 14 was set by hand for Haste: if it counted Haste, set the AC back to 12 (armor and abilities).',
    );
    expect(r.warning).toBeUndefined();
    expect(exhaustionChange(concentrating(sampleCharacter(), 'Web'), 1)).toMatchObject({ notice: 'Player changed exhaustion 0 → 1' });
  });

  // srd:rule:damage-and-healing-dropping-to-0-hit-points-instant-death: "A creature dies if its Hit Point maximum
  // reaches 0." The DM hears what ended with the Concentration, as on the sheet's other ends (sheet note 2).
  it('says what ended with it when a Hit Point maximum of 0 kills the hero, the reminder about an AC set by hand included', () => {
    const drained = hpMaxChange(hasted(), { name: 'Life Drain', change: -17, ends: 'long-rest' });
    expect(drained.character).toMatchObject({ deathSaves: { dead: true }, spellcasting: { concentratingOn: null }, armorClass: 14 });
    expect(drained.notice).toBe(
      'Player changed their Hit Point maximum: HP maximum 17 → 0 (Life Drain −17, until a Long Rest): a creature dies if its Hit Point maximum reaches 0; Concentration on Haste ends (death); if it left an area on the map, end it with update_map effects_end ["Haste"] (it ends every area of that name) — AC 14 was set by hand for Haste: if it counted Haste, set the AC back to 12 (armor and abilities).',
    );
    expect(drained.warning).toBeUndefined();
    // Without a Concentration the notice is as it was.
    expect(hpMaxChange(sampleCharacter(), { name: 'Life Drain', change: -17, ends: 'long-rest' }).notice).toBe(
      'Player changed their Hit Point maximum: HP maximum 17 → 0 (Life Drain −17, until a Long Rest): a creature dies if its Hit Point maximum reaches 0',
    );
  });

  // srd:spell:aid: "Each target's Hit Point maximum and current Hit Points increase by 5 for the duration", so its end
  // takes the 5 back; srd:rule:damage-and-healing-dropping-to-0-hit-points-instant-death: "A creature dies if its Hit
  // Point maximum reaches 0." Ending Aid (its chip's ×) under a bigger drain is that death, told as the other ends tell
  // it (RS1).
  it('says what ended with it when ending Aid takes the maximum to 0, the reminder for the DM alone', () => {
    const died = 'Player ended a Hit Point maximum adjustment: Aid +5 ends: HP maximum 2 → 0 — a creature dies if its Hit Point maximum reaches 0';
    const haste = endHpMaxChange(aidedAndDrained(hasted()), 'Aid', 'long-rest');
    expect(haste.character).toMatchObject({ hp: { max: 0 }, deathSaves: { dead: true }, spellcasting: { concentratingOn: null }, armorClass: 14 });
    expect(haste.notice).toBe(
      `${died}; Concentration on Haste ends (death); if it left an area on the map, end it with update_map effects_end ["Haste"] (it ends every area of that name) — AC 14 was set by hand for Haste: if it counted Haste, set the AC back to 12 (armor and abilities).`,
    );
    expect(haste.warning).toBeUndefined();
    // srd:spell:invisibility: "A creature you touch has the Invisible condition until the spell ends".
    const invisible = endHpMaxChange(aidedAndDrained(concentrating(sampleCharacter({ conditions: [{ id: 'invisible', source: 'Invisibility' }] }), 'Invisibility')), 'Aid', 'long-rest');
    expect(invisible.notice).toBe(
      `${died}; Concentration on Invisibility ends (death); Mira Voss is Invisible (source: Invisibility): if the spell caused it, remove it with update_character conditions_remove; if it left an area on the map, end it with update_map effects_end ["Invisibility"] (it ends every area of that name)`,
    );
    expect(invisible.warning).toBeUndefined();
    // srd:spell:web: "The webs fill a 20-foot Cube there for the duration."
    expect(endHpMaxChange(aidedAndDrained(concentrating(sampleCharacter(), 'Web')), 'Aid', 'long-rest').notice).toBe(
      `${died}; Concentration on Web ends (death); if it left an area on the map, end it with update_map effects_end ["Web"] (it ends every area of that name)`,
    );
    // Without a Concentration the notice and its toast are as they were.
    const plain = endHpMaxChange(aidedAndDrained(sampleCharacter()), 'Aid', 'long-rest');
    expect(plain.notice).toBe(died);
    expect(plain.warning).toBeUndefined();
  });

  // srd:rule:damage-and-healing-dropping-to-0-hit-points-instant-death, Massive Damage: "the character dies if the
  // remainder equals or exceeds their Hit Point maximum"; srd:condition:exhaustion: "You die if your Exhaustion level is
  // 6." No spell protects the dead, so the DM isn't asked to record Shield of Faith again (sheet note 4).
  it('asks the DM to record Shield of Faith again only while the hero lives', () => {
    const massive = damageChange(shieldOfFaith(), 40);
    expect(massive.character).toMatchObject({ deathSaves: { dead: true }, armorClass: 12 });
    expect(massive.notice).toBe('Player changed HP 12 → 0 (40 damage) — dropped to 0 HP; Concentration on Shield of Faith ends (death); Shield of Faith ends: AC 14 → 12');
    expect(exhaustionChange({ ...shieldOfFaith(), exhaustion: 5 }, 6).notice).toBe(
      'Player changed exhaustion 5 → 6; Concentration on Shield of Faith ends (death); Shield of Faith ends: AC 14 → 12',
    );
    expect(hpMaxChange(shieldOfFaith(), { name: 'Life Drain', change: -17, ends: 'long-rest' }).notice).toBe(
      'Player changed their Hit Point maximum: HP maximum 17 → 0 (Life Drain −17, until a Long Rest): a creature dies if its Hit Point maximum reaches 0; Concentration on Shield of Faith ends (death); Shield of Faith ends: AC 14 → 12',
    );
    // srd:spell:aid: the same death when ending Aid takes the maximum to 0 (RS1).
    expect(endHpMaxChange(aidedAndDrained(shieldOfFaith()), 'Aid', 'long-rest').notice).toBe(
      'Player ended a Hit Point maximum adjustment: Aid +5 ends: HP maximum 2 → 0 — a creature dies if its Hit Point maximum reaches 0; Concentration on Shield of Faith ends (death); Shield of Faith ends: AC 14 → 12',
    );
    // Unconscious at 0 HP, alive: the hint stays.
    expect(damageChange(shieldOfFaith(), 12).notice).toMatch(/; if Shield of Faith still protects the hero, record it again with ac_spells_add$/);
  });

  // srd:spell:invisibility: "A creature you touch has the Invisible condition until the spell ends"; srd:rule:
  // concentration: "If the effect's creator loses Concentration, the effect ends." The sheet sees the hero's own
  // conditions, so a sheet-side end names those that name the spell, as the DM's tools do (P7 item 1).
  it("names the hero's own conditions that name the spell, with the call that removes them, before the area clause", () => {
    const invisible = concentrating(sampleCharacter({ conditions: [{ id: 'invisible', source: 'Invisibility' }, { id: 'prone', source: 'Fell unconscious' }] }), 'Invisibility');
    const call = 'if the spell caused it, remove it with update_character conditions_remove';
    expect(concentrationChange(invisible, null).notice).toBe(
      `Player ended concentration on Invisibility; Mira Voss is Invisible (source: Invisibility): ${call}; if it left an area on the map, end it with update_map effects_end ["Invisibility"] (it ends every area of that name)`,
    );
    expect(damageChange(invisible, 12).notice).toBe(
      `Player changed HP 12 → 0 (12 damage) — dropped to 0 HP; Concentration on Invisibility ends (Unconscious); Mira Voss is Invisible (source: Invisibility): ${call}; if it left an area on the map, end it with update_map effects_end ["Invisibility"] (it ends every area of that name)`,
    );
    // srd:spell:faerie-fire (Concentration, up to 1 minute): a homebrew condition named by its duration, on a hero with
    // no name, when another Concentration starts.
    const glowing = concentrating(sampleCharacter({ name: '  ', conditions: [{ id: 'Glowing', duration: 'until\nFaerie Fire ends' }] }), 'Faerie Fire');
    expect(concentrationChange(glowing, 'Detect Magic').notice).toBe(
      `Player is now concentrating on Detect Magic (ending Faerie Fire); The hero has "Glowing" (duration: until Faerie Fire ends): ${call}; if it left an area on the map, end it with update_map effects_end ["Faerie Fire"] (it ends every area of that name)`,
    );
    // A condition that doesn't name the spell, or a spell no condition names, adds nothing.
    expect(concentrationChange(concentrating(sampleCharacter({ conditions: [{ id: 'invisible', source: 'Potion of Invisibility' }] }), 'Web'), null).notice).toBe(
      'Player ended concentration on Web; if it left an area on the map, end it with update_map effects_end ["Web"] (it ends every area of that name)',
    );
  });

  // H1: a Concentration recorded under a sheet copy's noted name (a Spell Scroll's "Hold Person (scroll)",
  // srd:magic-item:spell-scroll) is that spell's. The area clause names the spell without the note, an AC spell's copy
  // gets none (srd:spell:shield-of-faith: "a +2 bonus to AC for the duration"; srd:spell:mage-armor: "Duration: 8
  // hours"), and the hero's own condition sourced by the spell is named by that source (srd:spell:invisibility: "A
  // creature you touch has the Invisible condition until the spell ends").
  it("reads a sheet copy's noted name as its spell: the area clause without the note, none for an AC spell's copy, the hero's condition by its source (H1; srd:spell:hold-person; srd:spell:shield-of-faith; srd:spell:invisibility)", () => {
    expect(concentrationChange(concentrating(sampleCharacter(), 'Hold Person (scroll)'), null).notice).toBe(
      'Player ended concentration on Hold Person (scroll); if it left an area on the map, end it with update_map effects_end ["Hold Person"] (it ends every area of that name)',
    );
    // srd:spell:web: "The webs fill a 20-foot Cube there for the duration."
    expect(damageChange(concentrating(sampleCharacter(), 'Web (scroll)'), 12).notice).toBe(
      'Player changed HP 12 → 0 (12 damage) — dropped to 0 HP; Concentration on Web (scroll) ends (Unconscious); if it left an area on the map, end it with update_map effects_end ["Web"] (it ends every area of that name)',
    );
    // A Shield of Faith copy's +2 ends with it, and it left no area.
    const faith = withAcSpells(concentrating(sampleCharacter(), 'Shield of Faith (scroll)'), 'Shield of Faith');
    expect(faith).toMatchObject({ armorClass: 14, acSpells: ['Shield of Faith'] });
    const ended = concentrationChange(faith, null);
    expect(ended.character.armorClass).toBe(12);
    expect(ended.notice).toBe(
      'Player ended concentration on Shield of Faith (scroll); Shield of Faith ends: AC 14 → 12; if Shield of Faith still protects the hero, record it again with ac_spells_add',
    );
    // An older save's Concentration on a Mage Armor copy: no area, no reminder (the spell needs no Concentration).
    expect(concentrationChange(concentrating(sampleCharacter({ armorClass: 15, acFormula: 'set by the DM: Mage Armor' }), 'Mage Armor (scroll)'), null).notice).toBe(
      'Player ended concentration on Mage Armor (scroll)',
    );
    const invisible = concentrating(sampleCharacter({ conditions: [{ id: 'invisible', source: 'Invisibility' }] }), 'Invisibility (scroll)');
    expect(concentrationChange(invisible, null).notice).toBe(
      'Player ended concentration on Invisibility (scroll); Mira Voss is Invisible (source: Invisibility): if the spell caused it, remove it with update_character conditions_remove; if it left an area on the map, end it with update_map effects_end ["Invisibility"] (it ends every area of that name)',
    );
    // A name that is only a note is no spell's: the clause names it as it is.
    expect(concentrationChange(concentrating(sampleCharacter(), '(scroll)'), null).notice).toBe(
      'Player ended concentration on (scroll); if it left an area on the map, end it with update_map effects_end ["(scroll)"] (it ends every area of that name)',
    );
  });
});

// srd:spell:mage-armor: "The spell ends early if the target dons armor"; srd:rule:armor: Light Armor takes "1 Minute to
// Don or Doff". The sheet's equip toggle is bookkeeping, not donning, so the spell stays recorded and the DM decides.
describe('armor put on while Mage Armor is recorded', () => {
  const leather: InventoryItem = { id: 'leather', name: 'Leather Armor', quantity: 1, category: 'armor' };
  const shield: InventoryItem = { id: 'shield', name: 'Shield', quantity: 1, category: 'shield' };
  const mira = () => withAcSpells(sampleCharacter({ armorTraining: ['Light armor', 'Shields'], inventory: [leather, shield] }), 'Mage Armor');

  it("keeps Mage Armor, which stops counting, and tells the DM how to end it if the armor really went on", () => {
    const r = itemEquipChange(mira(), 'leather', true, null);
    expect(r.character).toMatchObject({ armorClass: 13, acSpells: ['Mage Armor'] });
    expect(r.notice).toBe(
      'Player equipped Leather Armor (AC 15 → 13) — Mage Armor isn\'t counted while Mira Voss wears armor: if Mira Voss really put it on, end it with ac_spells_end ["Mage Armor"].',
    );
    expect(r.warning).toBeUndefined();
    // Taken off again, Mage Armor counts again.
    const off = itemEquipChange(r.character, 'leather', false, null);
    expect(off).toMatchObject({ notice: 'Player unequipped Leather Armor (AC 13 → 15)', character: { armorClass: 15 } });
  });

  it('says nothing more for a Shield (Mage Armor still counts) or without the record', () => {
    expect(itemEquipChange(mira(), 'shield', true, null).notice).toBe('Player equipped Shield (AC 15 → 17)');
    const plain = sampleCharacter({ armorTraining: ['Light armor'], inventory: [leather] });
    expect(itemEquipChange(plain, 'leather', true, null).notice).toBe('Player equipped Leather Armor (AC 12 → 13)');
  });
});

// srd:rule:armor-one-at-a-time: "A creature can wear only one suit of armor at a time and wield only one Shield at a
// time." An SRD magic armor or shield takes the place of the armor it is made of
// (srd:rule:magic-item-categories-armor).
describe('SRD magic armor and shields on the sheet count as the armor they are made of', () => {
  const SRD = new Map((JSON.parse(compendiumRaw) as CompendiumEntry[]).map((e) => [e.id, e]));
  const linked = (id: string, slug: string, patch: Partial<InventoryItem> = {}): InventoryItem => {
    const entry = SRD.get(`srd:magic-item:${slug}`)!;
    const requiresAttunement = entry.data?.attunement === true;
    return { id, name: entry.name, quantity: 1, category: 'magic-item', magic: true, compendiumId: entry.id, requiresAttunement, ...patch };
  };
  const mail: InventoryItem = { id: 'mail', name: 'Chain Mail', quantity: 1, category: 'armor' };
  const shield: InventoryItem = { id: 'shield', name: 'Shield', quantity: 1, category: 'shield' };
  const armorTraining = ['Light armor', 'Medium armor', 'Heavy armor', 'Shields'];
  const worn = (c: Character) => c.inventory.filter((i) => i.equipped).map((i) => i.name);

  it('Dragon Scale Mail takes off worn Chain Mail, and Chain Mail takes it off again (srd:magic-item:dragon-scale-mail)', () => {
    const c = sampleCharacter({ armorTraining, inventory: [mail, linked('dsm', 'dragon-scale-mail')] });
    // Scale Mail's 14 + DEX 2, and "you gain a +1 bonus to Armor Class" once attuned ("Requires Attunement").
    const scale = itemEquipChange(c, 'dsm', true, null);
    expect(scale.notice).toBe('Player equipped Dragon Scale Mail (AC 12 → 16)');
    const attuned = itemAttuneChange(scale.character, 'dsm', true);
    expect(attuned.notice).toBe('Player attuned to Dragon Scale Mail (AC 16 → 17)');
    // Chain Mail on: the Dragon Scale Mail comes off (Mira Voss's Strength 8 is below Chain Mail's 13).
    const chain = itemEquipChange(attuned.character, 'mail', true, null);
    expect(worn(chain.character)).toEqual(['Chain Mail']);
    expect(chain.notice).toBe('Player equipped Chain Mail (AC 17 → 16; Speed 30 → 20 ft)');
    const back = itemEquipChange(chain.character, 'dsm', true, null);
    expect(worn(back.character)).toEqual(['Dragon Scale Mail']);
    expect(back.notice).toBe('Player equipped Dragon Scale Mail (AC 16 → 17; Speed 20 → 30 ft)');
  });

  it('a Sentinel Shield tagged as armor is a Shield: Chain Mail stays on and the worn Shield comes off (srd:magic-item:sentinel-shield)', () => {
    const sentinel = linked('sentinel', 'sentinel-shield', { category: 'armor' });
    const c = sampleCharacter({ armorTraining, armorClass: 18, acFormula: 'Chain Mail 16 + Shield 2', inventory: [{ ...mail, equipped: true }, { ...shield, equipped: true }, sentinel] });
    const taken = itemEquipChange(c, 'sentinel', true, null);
    expect(worn(taken.character)).toEqual(['Chain Mail', 'Sentinel Shield']);
    expect(taken.character.armorClass).toBe(18);
    // And the plain Shield takes the Sentinel Shield's place again.
    expect(worn(itemEquipChange(taken.character, 'shield', true, null).character)).toEqual(['Chain Mail', 'Shield']);
  });

  it('a bare Elven Chain put on under Mage Armor is armor of unknown type: both warnings for the DM, the same toast (srd:magic-item:elven-chain)', () => {
    const mira = withAcSpells(sampleCharacter({ armorTraining, inventory: [linked('ec', 'elven-chain')] }), 'Mage Armor');
    const r = itemEquipChange(mira, 'ec', true, null);
    expect(r.character).toMatchObject({ armorClass: 15, acSpells: ['Mage Armor'] });
    expect(r.notice).toBe(
      'Player equipped Elven Chain — AC kept at 15: Elven Chain can be Chain Mail or Chain Shirt, and its name doesn\'t say which: replace it with one that does, as "Elven Chain (Chain Mail)" or "Elven Chain (Chain Shirt)", or set the AC by hand. Mage Armor isn\'t counted while Mira Voss wears armor: if Mira Voss really put it on, end it with ac_spells_end ["Mage Armor"].',
    );
    expect(r.warning).toBe("Your AC stays 15: your gear alone can't settle it, so your DM will be told with your next message.");
  });
});

// srd:rule:armor-one-at-a-time: the sheet's Equip reads an item's slot as the DM's equip does (the engine's armorSlot).
describe("the sheet's Equip puts away by the engine's slot, with the catalog (srd:rule:armor-one-at-a-time)", () => {
  const worn = (c: Character) => c.inventory.filter((i) => i.equipped).map((i) => i.name);

  it('a suit only the catalog names, or one the SRD tables name with no category, takes the worn suit off', () => {
    const coat: EquipmentOption = { id: 'lib:x:item:wyrmhide', name: 'Wyrmhide Coat', category: 'armor', armorClass: 13, armorType: 'medium' };
    const c = sampleCharacter({
      armorTraining: ['Light armor', 'Medium armor', 'Heavy armor', 'Shields'],
      armorClass: 16,
      acFormula: 'Chain Mail 16',
      inventory: [
        { id: 'mail', name: 'Chain Mail', quantity: 1, category: 'armor', equipped: true },
        { id: 'coat', name: 'Wyrmhide Coat', quantity: 1, category: 'other' },
        { id: 'plate', name: 'Plate Armor', quantity: 1 },
      ],
    });
    expect(worn(itemEquipChange(c, 'coat', true, [coat]).character)).toEqual(['Wyrmhide Coat']);
    // Without the catalog the coat isn't known as armor, so the Chain Mail stays on.
    expect(worn(itemEquipChange(c, 'coat', true, null).character)).toEqual(['Chain Mail', 'Wyrmhide Coat']);
    expect(worn(itemEquipChange(c, 'plate', true, null).character)).toEqual(['Plate Armor']);
  });
});

describe('prepared checkboxes on the Spells tab', () => {
  it('prepares and unprepares a spell by id and tells the DM', () => {
    // The sample Wizard's spellbook holds Sleep unprepared (srd:rule:wizard-spellcasting: prepared "from your spellbook").
    const prepared = preparedChange(sampleCharacter(), 'srd:spell:sleep', true);
    expect(prepared.character.spellcasting?.spells.find((s) => s.id === 'srd:spell:sleep')?.prepared).toBe(true);
    expect(prepared.notice).toBe('Player prepared Sleep');
    const unprepared = preparedChange(prepared.character, 'srd:spell:sleep', false);
    expect(unprepared.character.spellcasting?.spells.find((s) => s.id === 'srd:spell:sleep')?.prepared).toBe(false);
    expect(unprepared.notice).toBe('Player unprepared Sleep');
  });

  it("changes nothing for a spell already so, one that's gone, or one always prepared (srd:rule:gaining-spells)", () => {
    const c = sampleCharacter();
    expect(preparedChange(c, 'srd:spell:shield', true)).toEqual({ character: c, notice: null, warning: null });
    expect(preparedChange(c, 'srd:spell:wish', true).character).toBe(c);
    // "A spell that you always have prepared doesn't count against the number of spells on that list": no checkbox.
    const always: KnownSpell = { id: 'srd:spell:bless', name: 'Bless', level: 1, prepared: true, alwaysPrepared: true, source: 'Life Domain' };
    const blessed = sampleCharacter({ spellcasting: { ...c.spellcasting!, spells: [...c.spellcasting!.spells, always] } });
    expect(preparedChange(blessed, 'srd:spell:bless', false).character).toBe(blessed);
  });
});

// The choices form's changes on the real engine, the SRD's own class tables and its spells.
describe("spell choices from the sheet (SRD 5.2.1, each class's Spellcasting)", () => {
  const SPELLS = (JSON.parse(compendiumRaw) as CompendiumEntry[]).filter((e) => e.kind === 'spell');
  const entryOf = (name: string): CompendiumEntry => {
    const found = SPELLS.find((e) => nameKey(e.name) === nameKey(name));
    if (!found) throw new Error(`no SRD spell ${name}`);
    return found;
  };
  /** A sheet spell for a picked rules-index entry, as the form makes it. */
  const pick = (name: string) => knownSpellFromEntry(entryOf(name)) as KnownSpell;
  const own = (name: string, source: string, extra: Partial<KnownSpell> = {}): KnownSpell => ({ ...pick(name), source, ...extra });
  const cls = (name: string): ClassOption => {
    const found = SRD_BUILDER_DATA.classes.find((c) => c.name === name);
    if (!found) throw new Error(`no SRD class ${name}`);
    return found;
  };
  const entry = (name: string, level: number): ClassLevel => {
    const o = cls(name);
    return { classId: o.id, name: o.name, level, hitDie: o.hitDie, casterType: o.casterType, ...(o.spellcastingAbility ? { spellcastingAbility: o.spellcastingAbility } : {}) };
  };
  /** `n` placeholder spells for a class: they count, and no picked name clashes with them. */
  const fill = (className: string, n: number, level: number, tag = 'x'): KnownSpell[] =>
    Array.from({ length: n }, (_, i) => ({ id: `fill-${className}-${tag}${level}-${i}`, name: `${className} ${tag}${level}-${i}`, level, prepared: true, source: className }));
  const hero = (classes: ClassLevel[], spells: KnownSpell[], picks: SpellPicksOwed[]): Character =>
    sampleCharacter({ classes, features: [], spellcasting: { ability: 'cha', slots: {}, spells, concentratingOn: null, spellPicks: picks } });
  const choice = (classId: string, extra: Partial<SpellPicksChoice>): SpellPicksChoice => ({ classId, cantrips: [], spellbook: [], prepared: [], prepare: [], ...extra });
  const spellsOf = (c: Character) => c.spellcasting?.spells ?? [];
  const named = (c: Character, name: string) => spellsOf(c).find((s) => s.name === name);
  const openPicks = (c: Character) => c.spellcasting?.spellPicks ?? [];

  /** The sample Wizard 3 at Wizard 4 with its choices open: 1 cantrip, 6 spellbook spells and 2 prepared spells owed. */
  const wizard4 = (): Character => {
    const base = sampleCharacter();
    return { ...base, classes: base.classes.map((cl) => ({ ...cl, level: 4 })), spellcasting: { ...base.spellcasting!, spellPicks: [{ classId: 'srd:class:wizard' }] } };
  };

  it("adds a Wizard's cantrip and book spells, prepares from the book, and keeps the record while the book is short (srd:rule:wizard-spellcasting)", () => {
    // "Whenever you gain a Wizard level after 1, add two Wizard spells of your choice to your spellbook", and prepared
    // spells are "chosen from your spellbook": a new book spell is prepared only when chosen to prepare.
    const r = spellPicksChange(
      wizard4(),
      cls('Wizard'),
      choice('srd:class:wizard', { cantrips: [pick('Ray of Frost')], spellbook: [pick('Web'), pick('Hold Person')], prepare: ['srd:spell:web', 'srd:spell:sleep'] }),
    );
    expect(r.notice).toBe('Player chose spells for Wizard 4: cantrip Ray of Frost; spellbook Web, Hold Person; prepared Web, Sleep; still to choose: 4 spellbook spells (4 of level 1)');
    expect(named(r.character, 'Ray of Frost')).toMatchObject({ id: 'srd:spell:ray-of-frost', level: 0, source: 'Wizard', prepared: true });
    expect(named(r.character, 'Web')).toMatchObject({ level: 2, source: 'Wizard', prepared: true, concentration: true });
    expect(named(r.character, 'Hold Person')).toMatchObject({ source: 'Wizard', prepared: false });
    expect(named(r.character, 'Sleep')?.prepared).toBe(true);
    // The table's count is met for cantrips and prepared spells; the record stays for the book, without swaps.
    expect(owedSpells(r.character, r.character.classes[0], cls('Wizard'))).toMatchObject({ cantrips: { owed: 0 }, prepared: { owed: 0 }, spellbook: { owed: 4 } });
    expect(openPicks(r.character)).toEqual([{ classId: 'srd:class:wizard' }]);
    // The rest of the book closes the choices: Misty Step is in the book already (a held name is never taken again); the
    // places left are the earlier levels', of level 1 ("Each of these spells must be of a level for which you have spell
    // slots"), so Shatter and Knock have none; and a fifth new spell has no place.
    const more = ['Find Familiar', 'Mage Armor', 'Thunderwave', 'Misty Step', 'Shatter', 'Grease', 'Knock', 'Feather Fall'].map(pick);
    const done = spellPicksChange(r.character, cls('Wizard'), choice('srd:class:wizard', { spellbook: more }));
    expect(done.notice).toBe('Player chose spells for Wizard 4: spellbook Find Familiar, Mage Armor, Thunderwave, Grease');
    expect(openPicks(done.character)).toEqual([]);
    for (const name of ['Shatter', 'Knock', 'Feather Fall']) expect(named(done.character, name)).toBeUndefined();
    expect(spellsOf(done.character).filter((s) => s.name === 'Misty Step')).toHaveLength(1);
  });

  it('names a book spell with its book, as feats are', () => {
    const ashen: CompendiumEntry = { id: 'lib:gloam:40', sourceId: 'gloam', sourceName: GLOAMWOOD_TITLE, kind: 'spell', name: 'Ashen Choir', text: 'Invented.', data: { level: 2, classes: ['Wizard'] } };
    const r = spellPicksChange(wizard4(), cls('Wizard'), choice('srd:class:wizard', { spellbook: [knownSpellFromEntry(ashen)!], prepare: [ashen.id] }));
    expect(r.notice).toBe(
      `Player chose spells for Wizard 4: spellbook Ashen Choir (${GLOAMWOOD_TITLE}); prepared Ashen Choir (${GLOAMWOOD_TITLE}); still to choose: 1 cantrip, 5 spellbook spells (1 up to level 2 and 4 of level 1) and 1 prepared spell`,
    );
    expect(named(r.character, 'Ashen Choir')?.ref).toMatchObject({ entryId: 'lib:gloam:40', textCopied: false });
  });

  /** A Sorcerer 5 at its table (5 cantrips, 9 prepared, Fire Bolt and Burning Hands among them) gaining Sorcerer 6. */
  const sorcerer6 = (): Character =>
    hero(
      [entry('Sorcerer', 6)],
      [own('Fire Bolt', 'Sorcerer'), ...fill('Sorcerer', 4, 0), own('Burning Hands', 'Sorcerer'), ...fill('Sorcerer', 8, 1)],
      [{ classId: 'srd:class:sorcerer', replaceSpell: true, replaceCantrip: true }],
    );

  it("replaces a spell on gaining a level, one for one, and closes what's met (srd:rule:sorcerer-spellcasting)", () => {
    // "Whenever you gain a Sorcerer level, you can replace one spell on your list with another Sorcerer spell for which
    // you have spell slots." Sorcerer 6 prepares 10: one new spell, and the replacement takes the given-up one's place.
    const r = spellPicksChange(sorcerer6(), cls('Sorcerer'), choice('srd:class:sorcerer', { prepared: [pick('Haste'), pick('Fireball')], giveUpSpell: 'srd:spell:burning-hands' }));
    expect(r.notice).toBe('Player chose spells for Sorcerer 6: prepared Haste; replaced Burning Hands with Fireball');
    expect(named(r.character, 'Burning Hands')).toBeUndefined();
    expect(named(r.character, 'Fireball')).toMatchObject({ source: 'Sorcerer', prepared: true });
    expect(owedSpells(r.character, r.character.classes[0], cls('Sorcerer'))?.prepared).toEqual({ target: 10, held: 10, owed: 0 });
    expect(openPicks(r.character)).toEqual([]);
  });

  it('replaces a cantrip too; a spell given up with no replacement picked stays (srd:rule:sorcerer-spellcasting)', () => {
    // "Whenever you gain a Sorcerer level, you can replace one of your cantrips from this feature with another Sorcerer cantrip."
    const swapped = spellPicksChange(sorcerer6(), cls('Sorcerer'), choice('srd:class:sorcerer', { cantrips: [pick('Ray of Frost')], giveUpCantrip: 'srd:spell:fire-bolt' }));
    expect(swapped.notice).toBe('Player chose spells for Sorcerer 6: replaced Fire Bolt with Ray of Frost; still to choose: 1 prepared spell');
    expect(named(swapped.character, 'Fire Bolt')).toBeUndefined();
    // The level's swaps lapse with its choices; what is still owed stays open.
    expect(openPicks(swapped.character)).toEqual([{ classId: 'srd:class:sorcerer' }]);
    const start = sorcerer6();
    const giveUpOnly = spellPicksChange(start, cls('Sorcerer'), choice('srd:class:sorcerer', { giveUpSpell: 'srd:spell:burning-hands' }));
    expect(giveUpOnly.character).toBe(start);
    expect(giveUpOnly.notice).toBeNull();
  });

  it('revalidates on the latest sheet: a name it now holds, a spell given up that is gone, picks past the table (srd:rule:gaining-spells)', () => {
    const latest = sorcerer6();
    // Meanwhile the DM added Haste and another Sorcerer spell, and Burning Hands is gone: the table has no room left but
    // the swap's, and the swap has nothing to give up.
    const changed: Character = {
      ...latest,
      spellcasting: { ...latest.spellcasting!, spells: [...spellsOf(latest).filter((s) => s.name !== 'Burning Hands'), own('Haste', 'Granted in play'), ...fill('Sorcerer', 1, 1, 'dm')] },
    };
    const r = spellPicksChange(changed, cls('Sorcerer'), choice('srd:class:sorcerer', { prepared: [pick('Haste'), pick('Fireball'), pick('Fly')], giveUpSpell: 'srd:spell:burning-hands' }));
    expect(r.notice).toBe('Player chose spells for Sorcerer 6: prepared Fireball');
    expect(named(r.character, 'Haste')).toMatchObject({ source: 'Granted in play' });
    expect(named(r.character, 'Fly')).toBeUndefined();
    // A record the sheet no longer has (closed elsewhere) takes no swap: the given-up spell stays.
    const closed: Character = { ...latest, spellcasting: { ...latest.spellcasting!, spellPicks: [] } };
    const noSwap = spellPicksChange(closed, cls('Sorcerer'), choice('srd:class:sorcerer', { prepared: [pick('Haste'), pick('Fireball')], giveUpSpell: 'srd:spell:burning-hands' }));
    expect(noSwap.notice).toBe('Player chose spells for Sorcerer 6: prepared Haste');
    expect(named(noSwap.character, 'Burning Hands')).toBeDefined();
  });

  it('gives up only a spell on the list: an unprepared one frees no place (srd:rule:sorcerer-spellcasting)', () => {
    // "you can replace one spell on your list with another Sorcerer spell": Burning Hands, left unprepared, isn't on the
    // list, so it takes no swap; the class keeps to its table's 10.
    const start = sorcerer6();
    const unprepared = { ...start, spellcasting: { ...start.spellcasting!, spells: spellsOf(start).map((s) => (s.name === 'Burning Hands' ? { ...s, prepared: false } : s)) } };
    const r = spellPicksChange(unprepared, cls('Sorcerer'), choice('srd:class:sorcerer', { prepared: [pick('Haste'), pick('Fireball'), pick('Counterspell')], giveUpSpell: 'srd:spell:burning-hands' }));
    expect(r.notice).toBe('Player chose spells for Sorcerer 6: prepared Haste, Fireball');
    expect(named(r.character, 'Burning Hands')).toMatchObject({ prepared: false });
    expect(owedSpells(r.character, r.character.classes[0], cls('Sorcerer'))?.prepared).toEqual({ target: 10, held: 10, owed: 0 });
  });

  it("keeps each level's limit on spellbook spells chosen late, and prepares a copied spell from the book (srd:rule:wizard-spellcasting)", () => {
    // "Whenever you gain a Wizard level after 1, add two Wizard spells … Each of these spells must be of a level for which
    // you have spell slots": a Wizard 3 at its table taken to Wizard 5 owes Wizard 4's two (level 1–2) and Wizard 5's two.
    const unprepared = (spells: KnownSpell[]) => spells.map((sp) => ({ ...sp, prepared: false }));
    const copy = own('Invisibility', 'Wizard (copied)', { prepared: false });
    const w = hero([entry('Wizard', 5)], [...fill('Wizard', 3, 0), ...fill('Wizard', 6, 1), ...unprepared(fill('Wizard', 4, 1, 'book')), copy], [{ classId: 'srd:class:wizard' }]);
    const r = spellPicksChange(
      w,
      cls('Wizard'),
      choice('srd:class:wizard', { spellbook: [pick('Fireball'), pick('Counterspell'), pick('Fly'), pick('Web'), pick('Haste')], prepare: ['srd:spell:invisibility'] }),
    );
    // Fly would be a third of level 3 and Haste a fifth spell: neither has a place.
    expect(r.notice).toBe('Player chose spells for Wizard 5: spellbook Fireball, Counterspell, Web; prepared Invisibility; still to choose: 1 cantrip, 1 spellbook spell (1 up to level 2) and 2 prepared spells');
    expect(named(r.character, 'Fly')).toBeUndefined();
    // The copy is prepared like the book's other spells and counts against the Prepared Spells column; it stays a copy.
    expect(named(r.character, 'Invisibility')).toMatchObject({ source: 'Wizard (copied)', prepared: true });
    expect(owedSpells(r.character, r.character.classes[0], cls('Wizard'))).toMatchObject({ spellbook: { owed: 1 }, prepared: { held: 7 }, bookCaps: [2] });
  });

  it("skips a class's choices: the record closes and the DM hears what wasn't chosen", () => {
    const r = skipSpellPicksChange(wizard4(), cls('Wizard'), 'srd:class:wizard');
    expect(r.notice).toBe('Player skipped their spell choices for Wizard 4 (not chosen: 1 cantrip, 6 spellbook spells and 2 prepared spells)');
    expect(openPicks(r.character)).toEqual([]);
    expect(spellsOf(r.character)).toEqual(spellsOf(wizard4()));
    // A level that only lets the class swap (srd:rule:bard-spellcasting, Bard 12): nothing new was owed.
    const bard = hero([entry('Bard', 12)], [...fill('Bard', 4, 0), ...fill('Bard', 16, 1)], [{ classId: 'srd:class:bard', replaceSpell: true, replaceCantrip: true }]);
    expect(skipSpellPicksChange(bard, cls('Bard'), 'srd:class:bard').notice).toBe('Player skipped their spell choices for Bard 12 (kept their spells)');
    // Nothing open: nothing to skip.
    expect(skipSpellPicksChange(r.character, cls('Wizard'), 'srd:class:wizard')).toMatchObject({ character: r.character, notice: null });
  });

  /** A Cleric 3 with its 6 prepared spells, Bless and Guiding Bolt among them. */
  const cleric3 = (): Character => hero([entry('Cleric', 3)], [...fill('Cleric', 3, 0), own('Bless', 'Cleric'), own('Guiding Bolt', 'Cleric'), ...fill('Cleric', 4, 1)], []);

  it("changes a Cleric's prepared spells after a Long Rest, one for one (srd:rule:cleric-spellcasting)", () => {
    // "Whenever you finish a Long Rest, you can change your list of prepared spells, replacing any of the spells there with
    // other Cleric spells for which you have spell slots."
    const r = restSpellChange(cleric3(), cls('Cleric'), { classId: 'srd:class:cleric', giveUp: ['srd:spell:bless'], picks: [pick('Sanctuary')] });
    expect(r.notice).toBe('Player changed their Cleric prepared spells (allowed after a Long Rest): Bless → Sanctuary');
    expect(named(r.character, 'Bless')).toBeUndefined();
    expect(named(r.character, 'Sanctuary')).toMatchObject({ source: 'Cleric', prepared: true });
    // Count-neutral: two given up and one picked replaces one; the table's count never moves.
    const one = restSpellChange(cleric3(), cls('Cleric'), { classId: 'srd:class:cleric', giveUp: ['srd:spell:bless', 'srd:spell:guiding-bolt'], picks: [pick('Spiritual Weapon')] });
    expect(one.notice).toBe('Player changed their Cleric prepared spells (allowed after a Long Rest): Bless → Spiritual Weapon');
    expect(named(one.character, 'Guiding Bolt')).toBeDefined();
    const before = owedSpells(cleric3(), cleric3().classes[0], cls('Cleric'))?.prepared;
    for (const c of [r.character, one.character]) expect(owedSpells(c, c.classes[0], cls('Cleric'))?.prepared).toEqual(before);
    // A replacement the sheet already holds, or above the class's own slots (Cleric 3: level 2), isn't taken.
    expect(restSpellChange(cleric3(), cls('Cleric'), { classId: 'srd:class:cleric', giveUp: ['srd:spell:bless'], picks: [pick('Guiding Bolt')] }).notice).toBeNull();
    expect(restSpellChange(cleric3(), cls('Cleric'), { classId: 'srd:class:cleric', giveUp: ['srd:spell:bless'], picks: [pick('Revivify')] }).notice).toBeNull();
    // A spell above the class's own spell level, recorded under its name, isn't on its list: nothing to give up there.
    const above = hero([entry('Cleric', 3)], [...fill('Cleric', 3, 0), own('Revivify', 'Cleric'), ...fill('Cleric', 6, 1)], []);
    expect(restSpellChange(above, cls('Cleric'), { classId: 'srd:class:cleric', giveUp: ['srd:spell:revivify'], picks: [pick('Sanctuary')] }).notice).toBeNull();
  });

  it('lets a Paladin replace one spell after a Long Rest, and a Wizard one cantrip (srd:rule:paladin-spellcasting, srd:rule:wizard-spellcasting)', () => {
    // Paladin: "Whenever you finish a Long Rest, you can replace one spell on your list with another Paladin spell".
    const paladin = hero([entry('Paladin', 3)], [own('Bless', 'Paladin'), own('Cure Wounds', 'Paladin'), ...fill('Paladin', 2, 1)], []);
    const r = restSpellChange(paladin, cls('Paladin'), { classId: 'srd:class:paladin', giveUp: ['srd:spell:bless', 'srd:spell:cure-wounds'], picks: [pick('Shield of Faith'), pick('Heroism')] });
    expect(r.notice).toBe('Player changed their Paladin prepared spells (allowed after a Long Rest): Bless → Shield of Faith');
    expect(named(r.character, 'Cure Wounds')).toBeDefined();
    // Wizard: "Whenever you finish a Long Rest, you can replace one of your cantrips from this feature with another Wizard
    // cantrip"; its prepared spells change with the sheet's checkboxes, so a spell given up here is left alone.
    const w = restSpellChange(sampleCharacter(), cls('Wizard'), {
      classId: 'srd:class:wizard',
      giveUp: ['srd:spell:shield'],
      picks: [pick('Mage Armor')],
      giveUpCantrip: 'srd:spell:light',
      cantrip: pick('Ray of Frost'),
    });
    expect(w.notice).toBe('Player changed their Wizard cantrips (allowed after a Long Rest): Light → Ray of Frost');
    expect(named(w.character, 'Shield')).toBeDefined();
    expect(named(w.character, 'Ray of Frost')).toMatchObject({ level: 0, source: 'Wizard' });
    // A Bard has no Long Rest change (srd:rule:bard-spellcasting: "Whenever you gain a Bard level").
    const bard = hero([entry('Bard', 3)], [own('Sleep', 'Bard')], []);
    expect(restSpellChange(bard, cls('Bard'), { classId: 'srd:class:bard', giveUp: ['srd:spell:sleep'], picks: [pick('Heroism')] }).character).toBe(bard);
  });

  // srd:rule:concentration: "The following factors break Concentration": Another Concentration Effect, Damage,
  // Incapacitated or Dead. Replacing a prepared spell isn't among them, so the spell being cast goes on (S2).
  it("keeps a running Concentration on a spell a level's swap gives up, and the AC set by hand for it (srd:rule:sorcerer-spellcasting)", () => {
    // "Whenever you gain a Sorcerer level, you can replace one spell on your list with another Sorcerer spell".
    const sorcerer = hero(
      [entry('Sorcerer', 6)],
      [own('Fire Bolt', 'Sorcerer'), ...fill('Sorcerer', 4, 0), own('Haste', 'Sorcerer'), ...fill('Sorcerer', 8, 1)],
      [{ classId: 'srd:class:sorcerer', replaceSpell: true }],
    );
    const hasted = setConcentration({ ...sorcerer, armorClass: 14, acFormula: 'set by the DM: Haste' }, 'Haste').character;
    const r = spellPicksChange(hasted, cls('Sorcerer'), choice('srd:class:sorcerer', { prepared: [pick('Fireball'), pick('Fly')], giveUpSpell: 'srd:spell:haste' }));
    expect(r.notice).toBe('Player chose spells for Sorcerer 6: prepared Fireball; replaced Haste with Fly');
    expect(named(r.character, 'Haste')).toBeUndefined();
    expect(r.character).toMatchObject({ armorClass: 14, acFormula: 'set by the DM: Haste', spellcasting: { concentratingOn: 'Haste' } });
  });

  // srd:spell:shield-of-faith: "granting it a +2 bonus to AC for the duration" (Concentration, up to 10 minutes).
  it("keeps the hero's own Shield of Faith, and its +2, through the change after a Long Rest (srd:rule:paladin-spellcasting)", () => {
    const paladin = hero([entry('Paladin', 3)], [own('Bless', 'Paladin'), own('Shield of Faith', 'Paladin'), own('Cure Wounds', 'Paladin'), ...fill('Paladin', 1, 1)], []);
    const shielded = addAcSpell(setConcentration(paladin, 'Shield of Faith').character, 'Shield of Faith').character;
    expect(shielded).toMatchObject({ armorClass: 14, acFormula: '10 + DEX 2 + Shield of Faith 2' });
    const r = restSpellChange(shielded, cls('Paladin'), { classId: 'srd:class:paladin', giveUp: ['srd:spell:shield-of-faith'], picks: [pick('Heroism')] });
    expect(r.notice).toBe('Player changed their Paladin prepared spells (allowed after a Long Rest): Shield of Faith → Heroism');
    expect(named(r.character, 'Shield of Faith')).toBeUndefined();
    expect(r.character).toMatchObject({ armorClass: 14, acFormula: '10 + DEX 2 + Shield of Faith 2', acSpells: ['Shield of Faith'], spellcasting: { concentratingOn: 'Shield of Faith' } });
  });
});
