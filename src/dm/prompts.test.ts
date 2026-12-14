import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/engine', () => import('./testing/fakeEngine'));
vi.mock('@/data', () => import('./testing/fakeData'));
vi.mock('@/state/gameStore', () => import('./testing/fakeGameStoreModule'));

import {
  sampleCampaign,
  sampleCharacter,
  sampleClocks,
  sampleCombat,
  sampleJournal,
  sampleMappedCombat,
  sampleParty,
  samplePartyCampaign,
  samplePartyCombat,
  sampleQuests,
  sampleSession,
} from '@/test/fixtures';
import type { BattleMapsMode, MapEffect } from '@/types';
import type { HomebrewEntry, Quest, TransformationsMode } from '@/types';
import { illustrationsSection, type IllustrationMode } from './modes';
import { buildSystemPrompt, DM_INSTRUCTIONS, MAGIC_WEAPON_RULE, PARTY_INSTRUCTIONS, SHARED_INSTRUCTIONS, type PromptInput } from './prompts';
import { PLAYED_ELSEWHERE } from './tools/context';
import { SHARED_NO_PICTURE } from './tools/images';

function homebrew(name: string, status: 'active' | 'retired', campaignId: string | null = 'camp-1'): HomebrewEntry {
  return {
    id: `hb:${name}`,
    sourceId: 'homebrew',
    sourceName: 'Homebrew',
    kind: 'boon',
    name,
    summary: `${name} summary`,
    text: `${name} text`,
    campaignId,
    origin: 'dm',
    status,
    createdAt: 5,
    updatedAt: 6,
  };
}

function input(overrides: Partial<PromptInput> = {}): PromptInput {
  return {
    campaign: sampleCampaign({ settings: { ...sampleCampaign().settings, enabledSources: ['srd-5.2.1', 'lib-phb'] } }),
    character: sampleCharacter(),
    sessions: [
      sampleSession({ id: 's2', number: 2, status: 'ended', recap: 'You reached the breakwater.', dmNotes: 'Halvard is below.' }),
      sampleSession({ id: 's1', number: 1, status: 'ended', recap: 'You met Old Tam.', dmNotes: 'Old notes.' }),
    ],
    sessionNumber: 3,
    quests: sampleQuests(),
    journal: sampleJournal(),
    clocks: sampleClocks(),
    homebrew: [homebrew('Tide Ward', 'active'), homebrew('Old Curse', 'retired'), homebrew('Shared Charm', 'active', null)],
    combat: null,
    librarySources: [{ id: 'lib-phb', name: 'My PHB notes' }],
    ...overrides,
  };
}

describe('buildSystemPrompt', () => {
  it('is deterministic: identical state gives identical text, whatever the input order', () => {
    const a = buildSystemPrompt(input());
    const b = buildSystemPrompt(input());
    expect(b).toBe(a);
    const shuffled = input({
      journal: [...sampleJournal()].reverse(),
      quests: [...sampleQuests()].reverse(),
      clocks: [...sampleClocks()].reverse(),
      sessions: [...input().sessions].reverse(),
      homebrew: [...input().homebrew].reverse(),
    });
    expect(buildSystemPrompt(shuffled)).toBe(a);
  });

  it('starts with the stable DM instructions and contains no timestamps or ids', () => {
    const text = buildSystemPrompt(input());
    expect(text.startsWith(DM_INSTRUCTIONS)).toBe(true);
    expect(text).not.toMatch(/1700000000000|camp-1|char-1|j-\d|q-\d|clk-\d/);
  });

  it('covers the essentials of running the table', () => {
    for (const phrase of [
      'Never decide or narrate what the hero says, does, thinks or feels',
      'Second person, present tense',
      'Order of truth',
      'Never invent numbers',
      'uncertain and failure would matter',
      '5 very easy, 10 easy, 15 medium, 20 hard, 25 very hard, 30 nearly impossible',
      'request_player_roll',
      'fail',
      'Never fudge, never retcon',
      'Enemies fight to win',
      'Run situations, not plots',
      'update_clocks',
      'set_scene with new_scene: true',
      'consult_oracle',
      'Heroic Inspiration',
      'kind "ruling"',
      'secret: true',
      'create_homebrew',
      'Lines are hard limits',
      'fade to black',
      '[X-card]',
      '<ooc>',
      'choices',
      // A trigger for one of the hero's Reactions pauses the enemy turn for the player's decision.
      'stop before you apply the result',
      'Opportunity Attack',
      'Shield',
      // Heroic Inspiration can actually be spent, and a rules reroll isn't a retcon.
      'heroic_inspiration: false and request_player_roll again with the same parameters',
      'is not a retcon',
      // Level-up choices can be recorded.
      'ability_scores for an Ability Score Improvement',
      // Attacks that aren't on the sheet.
      'a spell the hero knows (a spell attack), or another weapon together with `ability`',
      '<unanswered_turn>',
    ]) {
      expect(DM_INSTRUCTIONS, phrase).toContain(phrase);
    }
  });

  it("leaves the bonuses the app doesn't count to the DM's judgment, applied through the numbers it passes", () => {
    const rolls = section(DM_INSTRUCTIONS, '## Rolls and rulings');
    const bonuses = rolls.split('\n').find((line) => line.startsWith('- Bonuses:')) ?? '';
    for (const phrase of [
      // srd:magic-item:weapon-1-2-or-3: "You have a bonus to attack rolls and damage rolls made with this magic
      // weapon." srd:rule:magic-items-wearing-and-wielding-items: "A weapon must be held." Counted while equipped.
      `the app counts only what the sheet names: ability and proficiency on attacks, ${MAGIC_WEAPON_RULE} while it is equipped or attuned (equip the one the hero wields with update_character inventory_update equipped: true, in the inventory_add call or later; the app reads the +N from a book's numbers or from the name as the SRD writes it, "+1 Longsword", not "Weapon, +1, +2, or +3"; the attack line and the roll result name it), the AC formula's parts, what the Saving throws line lists, the Skills line's totals (Thaumaturge and Magician included), the Defenses line and the Advantage sources above`,
      // srd:magic-item:ammunition-1-2-or-3: "Once it hits a target, the ammunition is no longer magical."
      "a magic weapon's +N with no sheet attack of its weapon, or in its own text, as Sun Blade's +2; magic ammunition's",
      // srd:rule:weapons-properties-light: the extra attack "must be made with a different Light weapon".
      "a magic weapon's +N on an attack made with another weapon of its kind, as the plain Dagger of a pair: the result gives the total without it",
      'cover (Half +2, Three-Quarters +5 to AC and Dexterity saves), a fighting style (Archery), a spell (Bless, Shield)',
      'an attack or damage bonus, tagged "not counted by the app"',
      "one from an SRD or homebrew item's text",
      'one its text gives only in some situations',
      "a counted one whose condition doesn't hold",
      'Fold a flat one into the number you pass',
      'not a death saving throw: its DC stays 10',
      "or a monster's against the hero's spell",
      'roll a die the hero adds (Bless) first, with request_player_roll roll_type "custom", and lower the dc by it',
      // srd:spell:mage-armor and srd:spell:shield-of-faith are counted by the app; srd:spell:shield's +5 stays the DM's.
      // D13: exact about what the app ends (srd:spell:shield-of-faith "Concentration, up to 10 minutes"; srd:spell:mage-armor
      // "Duration: 8 hours", over by a Long Rest's end) and what the DM ends (another caster's Shield of Faith).
      "Mage Armor and Shield of Faith: record them with update_character ac_spells_add (the app applies them, and ends the hero's own Shield of Faith with the hero's Concentration and Mage Armor at a Long Rest; end another caster's Shield of Faith with ac_spells_end); fold Shield's +5 into the dc; set armor_class for other lasting changes.",
      'without giving away a hidden DC or AC',
      'get_entry',
    ]) {
      expect(bonuses, phrase).toContain(phrase);
    }
    // Kept verbatim: a session whose frozen prompt lacks it gets the one-time magic weapons note (session.ts).
    expect(bonuses).toContain(MAGIC_WEAPON_RULE);
    expect(DM_INSTRUCTIONS).not.toContain('a +1 weapon');
    expect(DM_INSTRUCTIONS).not.toContain('- Magic items:');
    expect(bonuses).not.toContain('set armor_class for a lasting change (Mage Armor)');
    expect(bonuses).not.toContain('the app applies and ends them');
    // The order of truth and table talk leave a number the app worked out to the text it came from.
    expect(DM_INSTRUCTIONS).toContain("When sources disagree, the earlier one wins, except that a rule's, feature's or item's own text, or a ruling you recorded, beats a number the app worked out from it (see Bonuses).");
    expect(section(DM_INSTRUCTIONS, '## Table talk')).toContain('A number the app worked out is different: if they point to a condition it missed');
  });

  it('says exactly what the app applies to the hero\'s rolls, and that cover is not Advantage', () => {
    const rolls = section(DM_INSTRUCTIONS, '## Rolls and rulings');
    const advantage = rolls.split('\n').find((line) => line.startsWith('- Advantage and Disadvantage')) ?? '';
    expect(advantage).toContain('the app applies only what it tracks, and names it in the result');
    // What the app applies, start_combat's Initiative roll included, and what it only notes, after the roll, on a save
    // (srd:species:gnome; srd:rule:barbarian-danger-sense; srd:rule:fighter-champion-remarkable-athlete;
    // srd:rule:barbarian-feral-instinct; srd:species:halfling; srd:species:elf; srd:species:dwarf). An older edition's
    // Danger Sense, which the app doesn't count, is one it only notes: the DM isn't left thinking the app applied it.
    expect(advantage).toContain(
      "Halfling Luck, a Champion's critical range, and the Advantage of Gnomish Cunning (Intelligence, Wisdom and Charisma saves), Danger Sense (Dexterity saves, unless the hero is Incapacitated; an older edition's is only noted, after the roll), Remarkable Athlete (Initiative, and Athletics checks made with Strength) and Feral Instinct (Initiative), start_combat's Initiative roll included.",
    );
    // Gnomish Cunning is a species trait, which a form that replaces the hero's game statistics doesn't keep, and the
    // app keeps no state for one: the DM cancels it there, and a save that also has Disadvantage rolls as a custom roll
    // (srd:rule:druid-wild-shape; srd:species:gnome; srd:rule:d20-tests-advantage-disadvantage-they-don-t-stack).
    expect(advantage).toContain(
      `Gnomish Cunning is a species trait, which a form that replaces the hero's game statistics (Wild Shape) doesn't keep: while the hero is in one, pass "disadvantage" on an Intelligence, Wisdom or Charisma save to cancel it, or "advantage" if something else gives Advantage; if something else gives Disadvantage, use roll_type "custom" with expression "2d20kl1" plus the save's modifier.`,
    );
    expect(advantage).toContain(
      'Pass anything else before the roll: Brave (Frightened), Fey Ancestry (Charmed) or Dwarven Resilience (Poisoned) on a save to avoid or end that condition, Frightened or Grappled when it applies (the result only notes them, after the roll), another trait or feature (such as Rage), help, the fiction; passing one the app also applies changes nothing.',
    );
    // A save trait the DM missed, a noted Danger Sense included: the save is asked again, the first roll set aside
    // whatever it showed.
    expect(advantage).toContain(
      "If the result notes Brave, Fey Ancestry or Dwarven Resilience on a save that was to avoid or end that condition, or Danger Sense on a save its text covers, and you didn't count it, ask for the save again with it counted before you narrate: only the new roll counts, whatever the first showed.",
    );
    // One Advantage state per roll: the DM's own circumstances that hold both cancel what the app adds too
    // (srd:rule:d20-tests-advantage-disadvantage-they-don-t-stack).
    expect(advantage).toContain(
      'When what you would pass holds both Advantage and Disadvantage, the roll has neither, whatever the app adds: pass "disadvantage" where the app gives that roll Advantage, "advantage" where it gives Disadvantage, else "normal".',
    );
    // No pronoun for the hero, and no trait the app now applies left for the DM to pass.
    expect(advantage).toContain("armor (Stealth, armor the hero isn't trained with)");
    expect(advantage).not.toContain('a trait or feature (Gnomish Cunning, Danger Sense, Dwarven Resilience)');
    expect(advantage).toContain("Cover isn't Advantage: it adds to AC and Dexterity saves (see Bonuses).");
    // Invisible's Advantage is applied on every attack, so the DM cancels it against a creature that sees the hero, and
    // where another Disadvantage leaves no value that reaches the rules' roll, takes Invisible off for that attack; a
    // Blinded or Deafened hero's sight or hearing checks are only noted, so the DM fails them without a roll.
    expect(advantage).toContain(
      'Invisible\'s Advantage on every attack (against a creature that can see the hero it doesn\'t apply: pass "disadvantage" to cancel it, or "advantage" if something else gives Advantage; if something else gives Disadvantage, take Invisible off with update_character for that attack and put it back after if it lasts)',
    );
    expect(advantage).toContain("A Blinded or Deafened hero's sight or hearing checks are only noted after the roll: call those failed without rolling.");
    expect(advantage).not.toMatch(/already applies their own conditions, armor and traits/);
  });

  it("has NPCs' Concentration recorded, so the app rolls their saves and counts durations (srd:rule:concentration)", () => {
    const concentration = section(DM_INSTRUCTIONS, '## 2024 rules reminders').split('\n').find((line) => line.startsWith('- Concentration:')) ?? '';
    expect(concentration).toBe(
      "- Concentration: one spell at a time. Taking damage requires a Constitution saving throw against DC 10 or half the damage taken (round down), whichever is higher, up to DC 30. Record an NPC's or monster's with update_combat concentrate: the app rolls their saves and counts durations.",
    );
  });

  it("freezes an NPC's Concentration and the hero's countdown into \"Combat in progress\" (the DM's view)", () => {
    const combat = sampleCombat();
    combat.combatants[0] = { ...combat.combatants[0], concentrationCountdown: { spell: 'Bless', roundsLeft: 7 } };
    combat.combatants[1] = { ...combat.combatants[1], concentration: { spell: 'Hold Person', roundsLeft: 4 } };
    const blessing = sampleCharacter({ spellcasting: { ...sampleCharacter().spellcasting!, concentratingOn: 'Bless' } });
    const fight = section(buildSystemPrompt(input({ character: blessing, combat })), '## Combat in progress');
    expect(fight).toContain('Mira Voss · AC 12 · Bless: 7 rounds left');
    expect(fight).toContain('Bandit 1 · HP 4/11 · Concentrating: Hold Person (4 rounds left)');
    // Without the records the section is as before.
    expect(section(buildSystemPrompt(input({ combat: sampleCombat() })), '## Combat in progress')).not.toContain('Concentrating');
  });

  it('has the DM mark a hero another creature stabilized, so the saves stop (SRD 5.2.1 Stabilizing a Character)', () => {
    const dying = DM_INSTRUCTIONS.split('\n').find((line) => line.startsWith('- Dying:')) ?? '';
    expect(dying).toContain(
      'When another creature stabilizes them (the Help action\'s DC 10 Wisdom (Medicine) check, a Healer\'s Kit, Spare the Dying), mark it with update_character conditions_add "Stable"',
    );
    expect(dying).toContain('unhealed they regain 1 HP after 1d4 hours (roll_dice 1d4, then update_character hp healing 1)');
  });

  it('has the player pick new spells on the sheet, and the DM record the ones they name under the class (srd:rule:gaining-spells)', () => {
    // The sheet counts a class's spells by their source: a spell the DM records as "Granted in play" leaves the class
    // owing it again, and a Wizard's spellbook addition isn't prepared (srd:rule:wizard-spellcasting). A copied spell
    // comes on top of the two each Wizard level adds ("Copying a Spell into the Book"), so it has a source of its own.
    const leveling = section(DM_INSTRUCTIONS, '## Memory and bookkeeping').split('\n').find((line) => line.startsWith('- Leveling follows')) ?? '';
    expect(leveling).toContain(
      'The player picks new spells on their sheet; record spells they name to you with spells_add, source the class\'s name ("Wizard"; prepared: false for a spell only added to a Wizard\'s spellbook), so the sheet counts them; a spell copied into a spellbook (or added to it free) takes source "Wizard (copied)", so it isn\'t counted among the two each level adds, and prepared: false unless the player prepares it.',
    );
    // After the choices the DM already records.
    expect(leveling.indexOf('features_add for a feat or feature')).toBeLessThan(leveling.indexOf('The player picks new spells'));
  });

  it('gives damage, spells, rulings, charges and missed calls their verified paths', () => {
    const rolls = section(DM_INSTRUCTIONS, '## Rolls and rulings');
    // A damage roll's expression replaces the sheet attack's dice (the dice dialog uses it first).
    expect(rolls).toContain('for extra damage on a sheet attack — Sneak Attack, Divine Smite — the whole damage, the sheet\'s dice and modifier (with the magic weapon\'s +N its attack line names) plus the extra, "1d6+3+2d6"');
    // srd:rule:weapons-properties-light: "you don't add your ability modifier to the extra attack's damage unless that
    // modifier is negative": a magic weapon's +N isn't one.
    expect(rolls).toContain('so give it in `expression` without one but with that weapon\'s own +N ("1d4", "1d4+1" for a +1 Dagger, or "1d4+2d6" with Sneak Attack)');
    // srd:rule:weapons-mastery-properties: Graze "can be increased only by increasing the ability modifier";
    // Topple's DC is "8 plus the ability modifier used to make the attack roll and your Proficiency Bonus".
    // srd:spell:true-strike attacks with "the weapon used in the spell's casting", rolled as a spell attack.
    expect(rolls).toContain("Graze's damage (the ability modifier) and Topple's DC (8 + the ability modifier + the Proficiency Bonus) never add a magic weapon's +N; True Strike rolls as a spell attack, so add its weapon's +N yourself.");
    expect(rolls).toContain("the app applies the Defenses line's resistances, immunities and vulnerabilities and says so, so pass the damage before them; halve for any other resistance, such as Rage, yourself");
    expect(rolls).toContain("a Light weapon's extra attack adds no ability modifier unless it's negative or the hero has Two-Weapon Fighting");
    // srd:rule:damage-and-healing-damage-rolls: "you don't add your ability modifier to a fixed damage amount that
    // doesn't use a roll, such as the damage of a Blowgun". The engine prices a sheet attack so; a Blowgun found in
    // play has no sheet attack (only the builder makes them), so its damage is the DM's `expression`.
    expect(rolls).toContain(
      "(the app adds ability and proficiency, never a magic weapon's +N: raise the dc by the Proficiency Bonus if the hero isn't proficient with it, lower it by a magic weapon's +N, and give its damage, modifier and +N included, in `expression` (no modifier on a fixed amount that uses no roll: \"1\" for a Blowgun, \"2\" for a +1 Blowgun)) — and dc = the target's AC.",
    );
    expect(rolls).toContain('a hit of two damage types is still one call: apply the Defenses line to each part yourself, pass the total without damage_type, and say what you halved');
    expect(rolls).toContain('unless the sheet gives a free casting they use (Magic Initiate, a lineage spell, Favored Enemy');
    expect(rolls).toContain("they cast it as a Ritual, or it comes from a scroll or an item's charges");
    expect(rolls).toContain('while they could cast Shield (prepared, with a slot or a free casting left)');
    expect(rolls).toContain('(kind "ruling", naming the item when it\'s about one)');
    expect(section(DM_INSTRUCTIONS, '## Memory and bookkeeping')).toContain('- Item charges: for an item with charges, add a feature named for it (features_add, source "item", uses_max = its charges, recharge "none")');
    expect(section(DM_INSTRUCTIONS, '## Memory and bookkeeping')).toContain('uses_max stops at 20: for an item with more, keep the count in its description (inventory_update) or its journal entry');
    expect(DM_INSTRUCTIONS).toContain('if you find one you narrated but never recorded, make the call now and say so in a brief aside');
  });

  it('has the DM deal 0 for a damage total below 0 it rolls itself (srd:rule:damage-and-healing-damage-rolls)', () => {
    // srd:rule:damage-and-healing-damage-rolls: "If there's a penalty to the damage, it's possible to deal 0 damage but
    // not negative damage." The app floors only the rolls it knows are damage, so roll_dice's other totals stand (a
    // monster's 1d4-3 can come to -2), and update_character and update_combat take no amount below 0.
    const rolls = section(buildSystemPrompt(input()), '## Rolls and rulings');
    expect(rolls.split('\n').find((line) => line.startsWith('- You roll for NPCs and monsters'))).toBe(
      '- You roll for NPCs and monsters, random tables and hidden checks with roll_dice; a damage total below 0 deals 0. Use secret: true when the result would spoil something; the app keeps it behind the screen.',
    );
  });

  it('keeps rulings when homebrew is off', () => {
    const text = buildSystemPrompt(input({ campaign: { ...input().campaign, settings: { ...input().campaign.settings, homebrewFreedom: 'none' } } }));
    expect(text).toContain('never call create_homebrew. Rulings on what the rules leave open are still yours: make them and record them (update_journal, kind "ruling").');
  });

  it('renders the campaign: table rules, safety, chronicle, hero, quests, journal, clocks, homebrew, library, scene', () => {
    const text = buildSystemPrompt(input());
    expect(text).toContain('- Name: The Drowned Lantern');
    expect(text).toContain('This is session 3.');
    expect(text).toContain('Balanced — use the rules as written');
    expect(text).toContain('Moderate — improvise new spells, magic items, monsters, boons and minor rules whenever the story calls for them');
    expect(text).toContain('Standard — about 120–180 words per response.');
    expect(text).toContain('Tap to roll');
    expect(text).toContain('Leveling: milestone');
    expect(text).toContain('I love puzzles');
    expect(text).toContain('Lines (never include, not even off-screen): Harm to children');
    expect(text).toContain('Veils (may happen, but only off-screen — fade to black): Torture');
    // The chronicle: every recap in order, plus the latest DM notes only.
    expect(text.indexOf('You met Old Tam.')).toBeLessThan(text.indexOf('You reached the breakwater.'));
    expect(text).toContain('Your private notes from session 2');
    expect(text).toContain('Halvard is below.');
    expect(text).not.toContain('Old notes.');
    expect(text).toContain('# Mira Voss');
    expect(text).toContain('- [active] Find Keeper Halvard');
    expect(text).toContain('  - [x] Question Old Tam');
    expect(text).toContain('Keeper Halvard (missing) [SECRET');
    expect(text).toContain('### Rulings (house rules');
    expect(text).toContain('Climbing wet stone');
    expect(text).toContain('- The tide turns: 1/4 (countdown).');
    expect(text).toContain('Something stirs below: 2/6 (threat, secret)');
    expect(text).toContain('- Tide Ward (boon): Tide Ward summary');
    expect(text).toContain("Shared Charm (boon) (shared from the player's library)");
    expect(text).not.toContain('Old Curse summary');
    expect(text).toContain('- My PHB notes (imported by the player');
    expect(text).toContain('- Location: Saltmarsh Docks');
    expect(text).toContain('- Tension: 5 of 9');
    expect(text).not.toContain('## Combat in progress');
  });

  it('explains reviewed entries, older-format notes and left-out book text only when the player has imports (spec §6.5)', () => {
    const reviewed = '- Entries marked "reviewed" in lookups carry numbers the player checked; start_combat uses them when you leave AC, HP and initiative out. "Adapted for 2024" lines say how the app fitted older-format content: keep the sheet as the app set it unless the player agrees to a change.';
    const leftOut = `- Text marked "[Text from the player's imported book … was left out of this copy.]" can be read again: get_character_sheet for the hero's features, get_entry for rules.`;
    const withImports = buildSystemPrompt(input());
    expect(withImports).toContain(`- My PHB notes (imported by the player — look its content up before relying on it)\n${reviewed}\n${leftOut}`);
    const srdOnly = buildSystemPrompt(input({ librarySources: [{ id: 'srd-5.2.1', name: 'SRD 5.2.1' }, { id: 'homebrew', name: 'Homebrew' }] }));
    expect(srdOnly).not.toContain('reviewed');
    expect(srdOnly).not.toContain('was left out of this copy');
    expect(srdOnly).toContain('## Rules library (lookup_rules and get_entry search all of it)\n- SRD 5.2.1 (always available)\n\n');
  });

  it('describes each table-rule level and includes an active combat', () => {
    const base = sampleCampaign();
    const text = buildSystemPrompt(
      input({
        campaign: {
          ...base,
          settings: {
            ...base.settings,
            homebrewFreedom: 'none',
            narrationLength: 'brief',
            rulesFidelity: 'strict',
            difficulty: 'brutal',
            playerRollMode: 'physical',
            milestoneLeveling: false,
            showDmRolls: true,
          },
        },
        combat: sampleCombat(),
      }),
    );
    expect(text).toContain('never call create_homebrew');
    expect(text).toContain('about 60–100 words');
    expect(text).toContain('Strict — run the rules as written');
    expect(text).toContain('Brutal — the world does not scale');
    expect(text).toContain('Physical dice');
    expect(text).toContain('experience points');
    expect(text).toContain('shown to the player');
    expect(text).toContain('## Combat in progress');
    expect(text).toContain('Bandit 1');
  });

  it("freezes the hero's AC from the sheet into \"Combat in progress\", not the tracker's copy from the start of the fight", () => {
    // The fight's copy of the hero says AC 12; a shield donned mid-fight made the sheet's 14.
    const fight = section(buildSystemPrompt(input({ character: sampleCharacter({ armorClass: 14 }), combat: sampleCombat() })), '## Combat in progress');
    expect(fight.split('\n').find((line) => line.includes('Mira Voss ·'))).toBe('  17 Mira Voss · AC 14');
  });

  it('handles a brand-new campaign without a character or history', () => {
    const text = buildSystemPrompt(
      input({ character: null, sessions: [], quests: [], journal: [], clocks: [], homebrew: [], sessionNumber: 1 }),
    );
    expect(text).toContain('Nothing yet — this is the first session.');
    expect(text).toContain('The player has not made a character yet.');
    expect(text).toContain('## Quests\nNone yet.');
    expect(text).toContain('Start two or three for the threats in play.');
  });
});

/** The text of one `## ` section of a prompt (up to the next `## ` or `# ` heading). */
function section(text: string, heading: string): string {
  const start = text.indexOf(`\n${heading}`);
  if (start < 0) return '';
  const rest = text.slice(start + 1);
  const next = rest.slice(heading.length).search(/\n#{1,2} /);
  return next < 0 ? rest : rest.slice(0, heading.length + next);
}

function withModes(transformations: TransformationsMode | undefined, illustrations?: IllustrationMode): string {
  const base = sampleCampaign();
  return buildSystemPrompt(input({ campaign: { ...base, settings: { ...base.settings, transformations } }, illustrations }));
}

describe('journal lines', () => {
  it('points to search_memory for the rest of details the line cuts, and only then', () => {
    const [tam, ...rest] = sampleJournal();
    const long = { ...tam, details: `${'He mends nets by the harbor every morning and watches the lantern. '.repeat(6)}The end.` };
    const prompt = buildSystemPrompt(input({ journal: [long, ...rest] }));
    expect(prompt).toContain(`… (search_memory "Old Tam" has all of it)`);
    expect(buildSystemPrompt(input())).not.toContain('has all of it');
  });
});

describe('homebrew on the fly', () => {
  it('encourages improvising homebrew within the campaign setting, balanced, announced and saved', () => {
    const homebrew = section(DM_INSTRUCTIONS, '## Homebrew');
    for (const phrase of [
      'Improvise homebrew whenever the story calls for it, within the homebrew-freedom table rule',
      'a fey bargain with teeth',
      "Don't wait for a gap in the rules",
      'named SRD comparables',
      'create_homebrew',
      'announce it to the player before it affects a roll',
      'If the player vetoes something, retire or rework it without argument.',
    ]) {
      expect(homebrew, phrase).toContain(phrase);
    }
  });
});

describe('transformations, driven by the campaign setting', () => {
  it('a missing setting means Offered: offered only, no quota, costs, stages, a way it could end', () => {
    const text = section(withModes(undefined), '## Transformations');
    expect(text.startsWith('## Transformations: Offered\n')).toBe(true);
    for (const phrase of [
      'temptations, bargains, rewards or curses-with-a-choice',
      'nothing changes unless the player chooses it in the fiction',
      'player_chose_it: true',
      'No quota: the fiction decides how often',
      "Never shoehorn one in where it doesn't fit or make it routine",
      'never withhold one the player actively pursues and earns',
      'real costs and drawbacks along with its powers',
      'balanced like homebrew against named SRD comparables',
      'unfold in stages',
      "Respect the player's attachment to the hero they built",
      'how_it_ends',
      'transform_character',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
    expect(text).not.toContain('imposed');
    expect(withModes('offered')).toBe(withModes(undefined));
  });

  it('Consequences adds imposed transformations, telegraphed, with a path back', () => {
    const text = section(withModes('consequences'), '## Transformations');
    expect(text.startsWith('## Transformations: Consequences\n')).toBe(true);
    for (const phrase of [
      "the player's knowing choices can also transform the hero even if they'd rather not",
      'bitten by a vampire lord after ignoring the warnings',
      'origin "imposed"',
      'Telegraph the danger clearly before it lands',
      'always leave a story path to resist, reverse or cure it',
      'No quota',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });

  it('Off keeps the hero as built, without the rest of the guidance', () => {
    const text = section(withModes('off'), '## Transformations');
    expect(text).toContain('## Transformations: Off\nThe hero stays as built and changes only through normal leveling.');
    expect(text).toContain('Never begin or advance a transformation');
    expect(text).not.toContain('No quota');
  });
});

describe('illustrations, driven by the setting and the OpenAI key', () => {
  it('renders the guidance for each mode', () => {
    const off = section(withModes('offered', 'off'), '## Illustrations');
    expect(off).toContain('## Illustrations: Off\n');
    expect(off).toContain('Never call show_image.');
    const unavailable = section(withModes('offered'), '## Illustrations');
    expect(unavailable).toContain('## Illustrations: Not set up\n');
    expect(unavailable).toContain('Never call show_image or bring up pictures');
    expect(unavailable).toContain('add an OpenAI API key in Settings → Illustrations');
    const request = section(withModes('offered', 'request'), '## Illustrations');
    expect(request).toContain('## Illustrations: On request\nCall show_image only when the player asks to see something');
    expect(request).toContain('never on your own initiative');
    expect(request).toContain("keep narrating, and don't describe the picture or wait for it");
    const moments = section(withModes('offered', 'moments'), '## Illustrations');
    for (const phrase of ['a key moment', 'arriving somewhere new, a big reveal, a fight about to start', 'at most about once per scene', 'Never for routine beats']) {
      expect(moments, phrase).toContain(phrase);
    }
  });

  it('lets an out-of-character request for a picture use show_image', () => {
    expect(section(DM_INSTRUCTIONS, '## Table talk')).toContain('If they ask to see something, use show_image as the illustrations rule allows.');
  });
});

describe('ambitions and an indifferent world', () => {
  it('takes the player anywhere, but makes ambitions earned, tracked on clocks, and fallible', () => {
    const text = section(DM_INSTRUCTIONS, '## Ambitions and an indifferent world');
    for (const phrase of [
      'The player may take the story anywhere',
      'adapt your prepared material to their direction instead of steering them back to it',
      "You needn't indulge every whim",
      'a declaration is not progress',
      'When the player commits to one, record it with update_quest (ambition: true)',
      'no objectives of your own',
      'Add objectives only for concrete steps the hero has identified themselves',
      'never turn an ambition into a checklist of steps you invented',
      'progress clock (update_clocks, kind "progress")',
      '6 segments for a local goal, up to 12',
      'Advance it only for concrete accomplishments earned in the fiction',
      'allies won, resources secured, rivals outplayed, risks survived, rolls made',
      'roll it back for setbacks',
      'threat clock for the opposition',
      'egregious ones can close the door for good',
      'The world is indifferent — not adversarial, not accommodating',
      'NPCs and factions pursue their own interests',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });

  it('lists ambitions in their own group of the quest log', () => {
    const ambition: Quest = {
      id: 'q-amb',
      campaignId: 'camp-1',
      title: 'Found a thieves\' guild',
      status: 'active',
      summary: 'Mira wants the docks to answer to her.',
      objectives: [{ id: 'o-a', text: 'Win over the dockside urchins', done: false }],
      ambition: true,
      createdAt: 2,
      updatedAt: 2,
    };
    const text = buildSystemPrompt(input({ quests: [...sampleQuests(), ambition] }));
    const quests = section(text, '## Quests');
    expect(quests.indexOf('- [active] Find Keeper Halvard')).toBeLessThan(quests.indexOf('### Ambitions'));
    expect(quests).toContain("### Ambitions (the hero's own goals: no checklists; progress only for what they earn, on their clocks)\n- [active] Found a thieves' guild");
    const onlyAmbition = section(buildSystemPrompt(input({ quests: [ambition] })), '## Quests');
    expect(onlyAmbition).toContain('## Quests\nNone besides the ambitions below.');
  });
});

describe('the new sections stay deterministic', () => {
  it('renders identical text for identical settings, and different text when a mode changes', () => {
    expect(withModes('consequences', 'moments')).toBe(withModes('consequences', 'moments'));
    expect(withModes('consequences', 'moments')).not.toBe(withModes('consequences', 'request'));
    const text = withModes('off', 'request');
    const campaignPart = text.indexOf('# This campaign');
    const order = ['## Table rules', '## Transformations: Off', '## Illustrations: On request', '## Safety'].map((h) => text.indexOf(h, campaignPart));
    expect(order.every((at, i) => at > campaignPart && (i === 0 || at > order[i - 1]))).toBe(true);
    expect(DM_INSTRUCTIONS).not.toMatch(/## (Transformations|Illustrations):/);
  });
});

function withBattleMaps(battleMaps: BattleMapsMode | undefined): string {
  const base = sampleCampaign();
  return buildSystemPrompt(input({ campaign: { ...base, settings: { ...base.settings, battleMaps } } }));
}

describe('the battle map in the prompt (spec §5.1–§5.3)', () => {
  it('names the battle map among the books the app keeps, and the map steps of combat flow and Reactions', () => {
    expect(DM_INSTRUCTIONS).toContain('The character sheet, dice, initiative, the battle map, quests, journal, clocks and scene live in the app');
    expect(DM_INSTRUCTIONS).toContain(
      "on a battle map move it first (move_tokens), then roll attacks and damage, apply them, then update_combat next_turn; creatures that share an initiative roll still take separate turns — until it is the hero's turn",
    );
    expect(DM_INSTRUCTIONS).toContain("Calls that don't depend on each other can go in the same response (damage, then next_turn).");
    expect(DM_INSTRUCTIONS).toContain(
      "a foe leaving their reach (an Opportunity Attack — on a battle map, move_tokens asks the player itself and gives you the answer, so don't ask again)",
    );
    expect(DM_INSTRUCTIONS).not.toMatch(/## Battle maps/);
  });

  it("renders the campaign's battle-maps rule after the illustrations section (missing = When it helps)", () => {
    const text = withBattleMaps(undefined);
    const campaignPart = text.indexOf('# This campaign');
    const at = (h: string) => text.indexOf(h, campaignPart);
    expect(at('## Illustrations:')).toBeLessThan(at('## Battle maps: When it helps'));
    expect(at('## Battle maps: When it helps')).toBeLessThan(at('## Safety'));
    expect(withBattleMaps('auto')).toBe(text);
    expect(section(withBattleMaps('off'), '## Battle maps')).toContain('## Battle maps: Off\n');
    expect(section(withBattleMaps('always'), '## Battle maps')).toContain('## Battle maps: Every fight\n');
  });

  it('freezes the map layout into "Combat in progress" for a session that starts mid-fight, without ids', () => {
    const combat = sampleMappedCombat();
    const web: MapEffect = {
      id: 'e20',
      label: 'Web',
      spec: { shape: 'squares', rects: [{ x0: 6, y0: 6, x1: 9, y1: 9 }] },
      rects: [{ x0: 6, y0: 6, x1: 9, y1: 9 }],
      terrain: ['difficult', 'obscured'],
      duration: 'lasting',
      round: 2,
      turnOfId: 'c-1',
    };
    const text = buildSystemPrompt(input({ combat: { ...combat, map: { ...(combat.map as NonNullable<typeof combat.map>), effects: [web] } } }));
    const fight = section(text, '## Combat in progress');
    expect(fight).toContain('Battle map at the start of this session (<game_state> has the current positions): Dockside warehouse, 16×12 squares (A1 top-left)');
    expect(fight).toContain(
      'Terrain: wall (office wall) L5:P5 · door (office door, closed) N5 · wall (pillar) I4 · half cover (crates) E5:F6 · difficult (spilled grain) H8:J9 · deep water (flooded dock) N10:P12 · hazard (brazier) G11',
    );
    expect(fight).toContain('Places: the loading door A5:B7 · the office L1:P4');
    expect(fight).toContain('Effects: Web G7:J10 (difficult, obscured)');
    expect(fight).not.toMatch(/\bc-\d|map-\d|\b[tpe]\d+\b/);
    expect(buildSystemPrompt(input({ combat: sampleCombat() }))).not.toContain('Battle map at the start');
  });
});

describe('two heroes (party batch 1)', () => {
  const party = (overrides: Partial<PromptInput> = {}) => input({ campaign: samplePartyCampaign({ settings: input().campaign.settings }), heroes: sampleParty(), ...overrides });

  it('starts with the two-hero instructions, then both sheets in seat order and no one-hero sheet', () => {
    const text = buildSystemPrompt(party());
    expect(text.startsWith(`${PARTY_INSTRUCTIONS}\n\n# This campaign\n`)).toBe(true);
    const sheets = text.slice(text.indexOf('## The heroes (sheets at the start of this session)\n'));
    expect(sheets).toMatch(/^## The heroes \(sheets at the start of this session\)\n# Mira Voss\n[\s\S]*\n\n# Linnet Corbie\n/);
    expect(sheets).toContain('The sheets change during play; the <game_state> block and tool results are current.');
    expect(text).not.toContain('## The hero (');
  });

  it("summarizes a fight with each hero row reading its own sheet", () => {
    const text = buildSystemPrompt(party({ combat: samplePartyCombat() }));
    expect(text).toContain('Mira Voss · AC 12');
    expect(text).toContain('Linnet Corbie · AC 16');
  });

  it('holds the two-hero play section and its whose-move example, not the solo one', () => {
    expect(PARTY_INSTRUCTIONS).toContain('\n## Two heroes\n');
    expect(PARTY_INSTRUCTIONS).toContain('```choices Ash\nClimb after the rope');
    expect(PARTY_INSTRUCTIONS).not.toContain('## Solo play');
    expect(DM_INSTRUCTIONS).toContain('\n## Solo play\n');
    expect(DM_INSTRUCTIONS).not.toContain('## Two heroes');
  });
});

describe('two devices (party batch 2, B7)', () => {
  /** sha256 of PARTY_INSTRUCTIONS on e98ed76, before the two-device refactor: the one-device prompt stays as it was. */
  const PARTY_SHA = '77cdd1f63d71f7375ab8b1d01cd81e320b001ba06215710ef9fc11894307bce8';
  const PARTY_TABLE = 'Two players take turns at one device, and each plays one hero.';
  const P1 = "Two players each play one hero, each from their own device, and the app gives you one player's message at a time.";
  const P2 =
    "- Two devices: each player plays from their own device, and the device that sends a message runs your response; the other player reads it when you finish. A tool result that says a hero's player isn't at this device means the app made that hero's roll or spent that hero's Hit Point Dice itself: narrate it as usual. That hero is still at the table, unlike an away hero, but that hero's death saving throws and level-ups wait for a message from that hero's player. When the other hero's player needs to decide something that matters, end your response there and name that hero in the choices block.";
  const LAST_PARTY_BULLET = '- Mix exploration, social scenes and combat. Keep travel and downtime brief unless the players want detail.';
  const party = (overrides: Partial<PromptInput> = {}) => input({ campaign: samplePartyCampaign({ settings: input().campaign.settings }), heroes: sampleParty(), ...overrides });

  it('keeps the one-device two-hero instructions byte for byte', () => {
    expect(createHash('sha256').update(PARTY_INSTRUCTIONS).digest('hex')).toBe(PARTY_SHA);
  });

  it("holds P1 where the one-device sentence stands, and its two-hero section ends with P2; nothing else differs", () => {
    expect(SHARED_INSTRUCTIONS).toContain(P1);
    expect(SHARED_INSTRUCTIONS).not.toContain(PARTY_TABLE);
    expect(section(SHARED_INSTRUCTIONS, '## Two heroes').trimEnd().endsWith(`${LAST_PARTY_BULLET}\n${P2}`)).toBe(true);
    expect(PARTY_INSTRUCTIONS.split(PARTY_TABLE)).toHaveLength(2);
    expect(PARTY_INSTRUCTIONS.split(LAST_PARTY_BULLET)).toHaveLength(2);
    expect(SHARED_INSTRUCTIONS).toBe(PARTY_INSTRUCTIONS.replace(PARTY_TABLE, P1).replace(LAST_PARTY_BULLET, `${LAST_PARTY_BULLET}\n${P2}`));
  });

  it('starts a shared two-hero prompt with SHARED_INSTRUCTIONS; the rest is the one-device prompt', () => {
    const shared = buildSystemPrompt(party({ shared: true, illustrations: 'shared' }));
    expect(shared.startsWith(`${SHARED_INSTRUCTIONS}\n\n# This campaign\n`)).toBe(true);
    expect(shared).toContain(`\n${illustrationsSection('shared')}\n`);
    const alone = buildSystemPrompt(party({ illustrations: 'shared' }));
    expect(alone.startsWith(`${PARTY_INSTRUCTIONS}\n\n# This campaign\n`)).toBe(true);
    expect(shared.slice(SHARED_INSTRUCTIONS.length)).toBe(alone.slice(PARTY_INSTRUCTIONS.length));
    // Not shared: as before, whatever else is set.
    expect(buildSystemPrompt(party({ shared: false }))).toBe(buildSystemPrompt(party()));
    // One hero never meets the two-device part.
    expect(buildSystemPrompt(input({ shared: true })).startsWith(`${DM_INSTRUCTIONS}\n\n# This campaign\n`)).toBe(true);
  });

  it('calls no hero he, she, him, her, his, hers, himself or herself in P1, P2, P3 or T1 to T6', () => {
    const pronoun = /\b(he|she|him|her|his|hers|himself|herself)\b/i;
    const words = [
      P1,
      P2,
      illustrationsSection('shared'),
      PLAYED_ELSEWHERE.rolled('Rook'),
      PLAYED_ELSEWHERE.hitDice('Rook'),
      PLAYED_ELSEWHERE.deathSave('Rook'),
      PLAYED_ELSEWHERE.levelUp('Rook'),
      PLAYED_ELSEWHERE.levelUpReady('Rook'),
      SHARED_NO_PICTURE,
    ];
    for (const text of words) expect(text, text).not.toMatch(pronoun);
  });
});
