import { describe, expect, it } from 'vitest';
import builderRaw from '../../public/srd/builder.json?raw';
import type { Attack, BuilderData, Character, Feature, ImportedRef } from '@/types';
import { importedPlaceholder, redactImported, wrapImported } from '@/lib/importedContent';
import { sampleCharacter } from '@/test/fixtures';
import { GLOAMWOOD_MARKERS, GLOAMWOOD_TITLE, importedRef, TEXT } from '@/test/structuredFixtures';
import { addAcSpell, adjustHpMax, applyDamage } from './character';
import { characterSheetText, characterStatusLine, magicWeaponAttackLines, SHEET_TEXT_MAX, sheetCutsText, sheetSpeedText, weaponBonusChangeText } from './summary';
import { beginTransformation, endTransformation } from './transform';

const mira = (overrides: Partial<Character> = {}) => sampleCharacter(overrides);

describe('characterStatusLine', () => {
  it('summarizes the sample character on one line', () => {
    expect(characterStatusLine(mira())).toBe(
      'Mira Voss (Wizard 3) · HP 12/17 · AC 12 · Slots 1st 3/4, 2nd 2/2 · Hit Dice 2/3 d6 · Heroic Inspiration',
    );
  });

  it('shows temp HP, conditions, exhaustion, speed changes and concentration', () => {
    const c = mira({
      hp: { max: 17, current: 12, temp: 5 },
      conditions: [{ id: 'poisoned' }, { id: 'Hexed' }],
      exhaustion: 1,
      heroicInspiration: false,
      spellcasting: { ...mira().spellcasting!, concentratingOn: 'Detect Magic' },
    });
    expect(characterStatusLine(c)).toBe(
      'Mira Voss (Wizard 3) · HP 12/17 (+5 temp) · AC 12 · Speed 25 ft · Slots 1st 3/4, 2nd 2/2 · Hit Dice 2/3 d6 · Conditions: Poisoned, Hexed · Exhaustion 1 · Concentrating: Detect Magic',
    );
  });

  it('keeps the duration and source each condition was set with, on the status line and the sheet (SRD 5.2.1 srd:rule:condition)', () => {
    const c = mira({
      conditions: [
        { id: 'frightened', duration: 'until the end of your next turn', source: 'Ghost' },
        { id: 'restrained', duration: 'until freed', source: 'Web (escape DC 12)' },
        { id: 'Cursed', duration: 'until the drowned bell in the lighthouse tolls three times at midnight', source: 'Morgra' },
        { id: 'prone' },
      ],
      exhaustion: 2,
    });
    const listed =
      'Frightened (until the end of your next turn; Ghost), Restrained (until freed; Web (escape DC 12)), Cursed (until the drowned bell in the lighthouse tolls three times…; Morgra), Prone';
    expect(characterStatusLine(c)).toContain(` · Conditions: ${listed} · Exhaustion 2 · `);
    expect(characterSheetText(c)).toContain(`**Exhaustion** 2 (−4 to D20 Tests) · **Conditions** ${listed}\n`);
  });

  it('flags dying, stable and dead characters', () => {
    const down = applyDamage(mira(), 12).character;
    expect(characterStatusLine(down)).toContain('HP 0/17 · Dying (death saves: 0 successes, 0 failures)');
    expect(characterStatusLine({ ...down, deathSaves: { successes: 0, failures: 0, stable: true, dead: false } })).toContain('Stable at 0 HP');
    expect(characterStatusLine({ ...down, deathSaves: { successes: 0, failures: 3, stable: false, dead: true } })).toContain('DEAD');
  });

  it('shows Pact Magic and multiclass levels', () => {
    const c = mira({
      classes: [...mira().classes, { classId: 'srd:class:warlock', name: 'Warlock', level: 2, hitDie: 8, casterType: 'pact', spellcastingAbility: 'cha' }],
      spellcasting: { ...mira().spellcasting!, pact: { slotLevel: 1, slots: { max: 2, used: 1 } } },
    });
    expect(characterStatusLine(c)).toContain('(Wizard 3 / Warlock 2)');
    expect(characterStatusLine(c)).toContain('Pact 1/2 (1st)');
  });
});

/** Speed from class features in what the DM reads: spec §1.3 (class extras). The heroes wear nothing unless a test says so. */
describe('Speed from class features on the status line and the sheet (SRD 5.2.1 srd:rule:monk-unarmored-movement, srd:rule:barbarian-fast-movement, srd:rule:ranger-roving)', () => {
  const classed = (classes: Array<[string, number]>, extra: Partial<Character> = {}) =>
    mira({
      classes: classes.map(([name, level]) => ({ classId: `srd:class:${name.toLowerCase()}`, name, level, hitDie: 8, casterType: 'none' as const })),
      inventory: [],
      spellcasting: undefined,
      ...extra,
    });
  const worn = (name: string) => [{ id: name, name, quantity: 1, category: 'armor' as const, equipped: true }];
  /** The sheet text's Speed, other speeds included: what follows "**Speed** " on the vitals line. */
  const speedPart = (c: Character) => /\*\*Speed\*\* (.*?) · \*\*Initiative\*\*/.exec(characterSheetText(c))?.[1];

  it('the status line names the bonuses in force, so the DM never adds them again', () => {
    expect(characterStatusLine(classed([['Monk', 6]]))).toBe(
      'Mira Voss (Monk 6) · HP 12/17 · AC 12 · Speed 45 ft (Unarmored Movement) · Hit Dice 2/3 d6 · Heroic Inspiration',
    );
    expect(characterStatusLine(classed([['Monk', 14], ['Barbarian', 5]]))).toContain(' · AC 12 · Speed 65 ft (Unarmored Movement, Fast Movement) · ');
    expect(characterStatusLine(classed([['Ranger', 6]], { exhaustion: 2 }))).toContain(' · AC 12 · Speed 30 ft (Roving) · ');
    // A Speed the DM raised by hand gets the bonus on top, in front of the DM every turn (spec §1.4).
    expect(characterStatusLine(classed([['Monk', 6]], { speed: 45 }))).toContain(' · AC 12 · Speed 60 ft (Unarmored Movement) · ');
  });

  it('the status line prints the number alone when every bonus is suspended or the Speed is 0 (srd:condition:grappled: "Your Speed is 0 and can\'t increase.")', () => {
    expect(characterStatusLine(classed([['Monk', 6]], { inventory: worn('Leather Armor') }))).toContain(' · AC 12 · Speed 30 ft · ');
    expect(characterStatusLine(classed([['Monk', 6]], { conditions: [{ id: 'grappled' }] }))).toContain(' · AC 12 · Speed 0 ft · ');
    expect(characterStatusLine(classed([['Monk', 6]], { speed: 0 }))).toContain(' · AC 12 · Speed 0 ft · ');
    // A bonus in force that the penalties outweigh names nothing: 5 + 10 − 25 ft, floored at 0.
    expect(characterStatusLine(classed([['Monk', 2]], { speed: 5, exhaustion: 5 }))).toContain(' · AC 12 · Speed 0 ft · ');
  });

  it('the sheet shows the base, then the bonuses in force, what gear suspends and the penalties', () => {
    expect(speedPart(classed([['Monk', 6]]))).toBe('45 ft (base 30 ft; Unarmored Movement: +15 ft)');
    expect(speedPart(classed([['Monk', 6]], { inventory: worn('Leather Armor') }))).toBe(
      '30 ft (base 30 ft; Unarmored Movement: no +15 ft in armor or with a Shield)',
    );
    expect(speedPart(classed([['Monk', 6]], { exhaustion: 2 }))).toBe('35 ft (base 30 ft; Unarmored Movement: +15 ft; Exhaustion 2: −10 ft)');
    expect(speedPart(classed([['Monk', 6], ['Barbarian', 5]], { inventory: worn('Hide Armor') }))).toBe(
      '40 ft (base 30 ft; Fast Movement: +10 ft; Unarmored Movement: no +15 ft in armor or with a Shield)',
    );
    // srd:rule:armor: Plate Armor "reduces the wearer's speed by 10 feet" below Strength 15, after the suspended bonus.
    expect(speedPart(classed([['Barbarian', 5]], { inventory: worn('Plate Armor') }))).toBe(
      '20 ft (base 30 ft; Fast Movement: no +10 ft in Heavy armor; Plate Armor needs Strength 15: −10 ft)',
    );
    expect(speedPart(classed([['Barbarian', 5]], { inventory: worn('Mithral Coat') }))).toBe(
      '30 ft (base 30 ft; Fast Movement: no +10 ft (Mithral Coat: armor type unknown))',
    );
    expect(speedPart(classed([['Monk', 6]], { conditions: [{ id: 'grappled' }] }))).toBe('0 ft (base 30 ft; Grappled: Speed 0)');
    expect(speedPart(classed([['Monk', 6]], { speed: 45 }))).toBe('60 ft (base 45 ft; Unarmored Movement: +15 ft)');
    // The same text for the DM tools' results.
    expect(sheetSpeedText(classed([['Monk', 6]]))).toBe('45 ft (base 30 ft; Unarmored Movement: +15 ft)');
    expect(sheetSpeedText(mira())).toBe('30 ft');
    expect(sheetSpeedText(mira({ exhaustion: 1 }))).toBe('25 ft (Exhaustion 1: −5 ft)');
  });

  it("the sheet lists Roving's Climb and Swim Speeds equal to Speed, other speeds in their stored order (srd:rule:ranger-roving: \"You also have a Climb Speed and a Swim Speed equal to your Speed.\")", () => {
    expect(speedPart(classed([['Ranger', 6]]))).toBe('40 ft (base 30 ft; Roving: +10 ft), climb 40 ft, swim 40 ft');
    expect(speedPart(classed([['Ranger', 6]], { otherSpeeds: { swim: 30, fly: 60 } }))).toBe('40 ft (base 30 ft; Roving: +10 ft), swim 40 ft, fly 60 ft, climb 40 ft');
    expect(speedPart(classed([['Ranger', 6]], { exhaustion: 2 }))).toBe('30 ft (base 30 ft; Roving: +10 ft; Exhaustion 2: −10 ft), climb 30 ft, swim 30 ft');
    expect(speedPart(classed([['Ranger', 6]], { conditions: [{ id: 'grappled' }] }))).toBe('0 ft (base 30 ft; Grappled: Speed 0)');
    // Anyone else's other speeds as stored, in their stored order, as before.
    expect(speedPart(mira({ otherSpeeds: { swim: 30, fly: 60 } }))).toBe('30 ft, swim 30 ft, fly 60 ft');
    expect(speedPart(mira({ otherSpeeds: { fly: 60, swim: 30 } }))).toBe('30 ft, fly 60 ft, swim 30 ft');
  });

  it('a hero without one of the features at its level reads as before, a 2014 book Monk included (DESIGN: stand-in classes)', () => {
    const ref: ImportedRef = { sourceId: 'lamp', sourceTitle: 'The Lamp Folio', entryId: 'lib:lamp:class:monk', kind: 'class', entryName: 'Monk', textHash: '', textCopied: false, format: '2014' };
    const olderMonk = mira({ classes: [{ classId: 'lib:lamp:class:monk', name: 'Monk', level: 6, hitDie: 8, casterType: 'none', ref }], inventory: [] });
    const heroes = [mira(), classed([['Monk', 1]]), classed([['Barbarian', 4]]), classed([['Ranger', 5]]), classed([['Fighter', 5], ['Monk', 1]]), olderMonk];
    for (const c of heroes) {
      expect(speedPart(c)).toBe('30 ft');
      expect(characterStatusLine(c)).not.toContain('Speed');
    }
    expect(speedPart(classed([['Monk', 1]], { exhaustion: 1 }))).toBe('25 ft (Exhaustion 1: −5 ft)');
    expect(characterStatusLine(classed([['Barbarian', 4]], { exhaustion: 1 }))).toContain(' · AC 12 · Speed 25 ft · ');
  });
});

describe('AC spells on the status line (srd:spell:mage-armor; srd:spell:shield-of-faith)', () => {
  it('names the spells the AC counts, so the DM never counts them again; nothing without them', () => {
    const both = addAcSpell(addAcSpell(mira(), 'Mage Armor').character, 'Shield of Faith').character;
    expect(characterStatusLine(both)).toBe(
      'Mira Voss (Wizard 3) · HP 12/17 · AC 17 (Mage Armor, Shield of Faith) · Slots 1st 3/4, 2nd 2/2 · Hit Dice 2/3 d6 · Heroic Inspiration',
    );
    expect(characterStatusLine(mira())).toContain(' · AC 12 · ');
    // Recorded but not counted (a higher Unarmored Defense, armor worn): not named (srd:rule:armor-class: "you can't use more than one").
    const barbarian = mira({
      abilityScores: { str: 16, dex: 14, con: 18, int: 8, wis: 10, cha: 10 },
      classes: [{ classId: 'srd:class:barbarian', name: 'Barbarian', level: 1, hitDie: 12, casterType: 'none' }],
      armorClass: 16,
      acFormula: 'Unarmored Defense: 10 + DEX 2 + CON 4',
    });
    const uncounted = addAcSpell(barbarian, 'Mage Armor').character;
    expect(uncounted.acSpells).toEqual(['Mage Armor']);
    expect(characterStatusLine(uncounted)).toContain(' · AC 16 · ');
    // The sheet's AC line already shows the formula; it reads the same as before.
    expect(characterSheetText(both)).toContain('**AC** 17 (Mage Armor: 13 + DEX 2 + Shield of Faith 2)');
  });
});

describe('Hit Point maximum adjustments in what the DM reads', () => {
  const adjusted = () => {
    let c = adjustHpMax(mira(), { name: 'Aid', change: 5, ends: 'long-rest' }).character;
    c = adjustHpMax(c, { name: 'Life Drain', change: -3, ends: 'long-rest' }).character;
    return adjustHpMax(c, { name: 'Tough (missed at 1st level)', change: 6, ends: 'never' }).character;
  };

  it('the status line names the effects that end, every turn (no game clock reminds the DM otherwise)', () => {
    expect(characterStatusLine(adjusted())).toBe(
      'Mira Voss (Wizard 3) · HP 23/25 · HP max includes Aid +5 (until a Long Rest), Life Drain −3 (until a Long Rest) · AC 12 · Slots 1st 3/4, 2nd 2/2 · Hit Dice 2/3 d6 · Heroic Inspiration',
    );
    // A lasting change alone adds nothing to the status line.
    const lasting = adjustHpMax(mira(), { name: 'Tough (missed at 1st level)', change: 6, ends: 'never' }).character;
    expect(characterStatusLine(lasting)).toBe(characterStatusLine(mira()).replace('HP 12/17', 'HP 18/23'));
  });

  it('the sheet names every entry, lasting ones too, right after HP', () => {
    expect(characterSheetText(adjusted())).toContain(
      '**HP 23/25** · **HP max includes** Aid +5 (until a Long Rest), Life Drain −3 (until a Long Rest), Tough (missed at 1st level) +6 (lasting) · **AC** 12',
    );
    expect(characterSheetText(mira())).not.toContain('HP max includes');
  });
});

describe('characterSheetText', () => {
  const sheet = characterSheetText(mira());

  it('is a markdown sheet with the numbers a DM needs', () => {
    expect(sheet.startsWith('## Mira Voss — Wizard 3 (Evoker)\n')).toBe(true);
    expect(sheet).toContain('900 XP (1,800 to level 4)');
    expect(sheet).toContain('**AC** 12 (10 + DEX)');
    expect(sheet).toContain('**Passive Perception** 13');
    expect(sheet).toContain('INT +5 (prof)');
    expect(sheet).toContain('Arcana +5 (prof)');
    expect(sheet).toContain('Stealth +2');
    expect(sheet).toContain('- **Dagger** +4 to hit, 1d4+2 piercing');
    expect(sheet).toContain('- **Fire Bolt** +5 to hit, 1d10 fire');
    expect(sheet).toContain('INT: save DC 13, spell attack +5');
    expect(sheet).toContain('- Cantrips: Fire Bolt, Light, Mage Hand, Prestidigitation (High Elf)');
    expect(sheet).toContain('Sleep (C, not prepared)');
    expect(sheet).toContain('**Magic Initiate (Wizard)** (Sage (Origin feat); 0/1 per long rest)');
    expect(sheet).toContain('Potion of Healing ×2 (magic)');
    expect(sheet).toContain('**Coins:** 23 gp, 30 sp, 14 cp (26.14 gp total)');
    expect(sheet).toContain('- Bonds: My missing mentor kept the lighthouse.');
  });

  it('is deterministic and compact', () => {
    expect(characterSheetText(mira())).toBe(sheet);
    expect(sheet).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    const approxTokens = sheet.length / 4;
    expect(approxTokens).toBeGreaterThan(300);
    expect(approxTokens).toBeLessThan(900);
  });

  it('shows scaled cantrip dice, Eldritch Blast beams and a Champion’s critical range', () => {
    const blast = { id: 'eb', name: 'Eldritch Blast', ability: 'spell' as const, proficient: true, damage: '1d10', damageType: 'force', addAbilityToDamage: false, notes: 'Cantrip' };
    const wizard5 = mira({ classes: [{ ...mira().classes[0], level: 5 }], attacks: [...mira().attacks, blast] });
    const text = characterSheetText(wizard5);
    expect(text).toContain('- **Fire Bolt** +6 to hit, 2d10 fire · 120 ft.');
    expect(text).toContain('- **Eldritch Blast** +6 to hit, 1d10 force · Cantrip · 2 beams at this level (one attack roll each)');
    expect(text).not.toContain('Critical Hit on');
    const champion = mira({ classes: [{ classId: 'srd:class:fighter', name: 'Fighter', level: 3, hitDie: 10, casterType: 'none', subclass: 'Champion' }] });
    const fighterSheet = characterSheetText(champion);
    expect(fighterSheet).toMatch(/- \*\*Dagger\*\* .* · Critical Hit on 19–20/);
    expect(fighterSheet).not.toMatch(/Fire Bolt.*Critical Hit/);
  });

  // An invented backstory of three paragraphs (about 800 characters) and long ideals: the old sheet kept the first
  // 500 and 200 characters, so the hero's goal and his weapon never reached the DM.
  const BACKSTORY = [
    'Kestrel Vane grew up on the salt flats east of Harrowmere, where the caravans stop only to water their oxen. His mother traded rope and lamp oil; his father was a story she told on cold nights.',
    "At twelve he found a dragon's shed scale half buried in the flats, warm as a hearthstone in his hand. He swore an oath over it: one day he will become a dragon himself, scales and wings and all.",
    'He fights with twin hooked blades joined by a length of black chain, a gift from the smith who taught him to throw them. He keeps the scale on a cord around his neck.',
  ];
  const IDEALS =
    'Transformation. Anything worth having is worth changing yourself to reach, and a person who stays the same out of fear has already lost. Freedom. No chain holds me that I did not forge myself. Loyalty to the few who stayed.';

  it("keeps the player's long text whole, paragraphs included, and handles a bare character", () => {
    const sheet = characterSheetText(mira({ personality: { ...mira().personality, backstory: BACKSTORY.join('\n\n'), ideals: IDEALS } }));
    expect(IDEALS.length).toBeGreaterThan(200);
    expect(sheet).toContain(`- Ideals: ${IDEALS}\n`);
    // Continuation lines are indented under their list item; the blank line between paragraphs stays blank.
    expect(sheet).toContain(`- Backstory: ${BACKSTORY.join('\n\n  ')}`);
    expect(sheet).toContain('a length of black chain');
    expect(sheet).not.toContain('…');
    expect(sheet).not.toContain('too long for this sheet');
    const bare = characterSheetText(mira({ spellcasting: undefined, attacks: [], features: [], inventory: [], personality: {} }));
    expect(bare).not.toContain('### Spellcasting');
    expect(bare).not.toContain('### Attacks');
    expect(bare).toContain('### Equipment\nnothing');
  });

  it('keeps lines, lists and indents, drops extra blank lines and spaces, and formats a one-line text as before', () => {
    const backstory = 'Born at sea.\r\n\r\n\r\n- Lost an eye to a squid\n  - Kept the squid\nNow:   a   lighthouse   keeper.   ';
    expect(characterSheetText(mira({ personality: { backstory } }))).toContain(
      '- Backstory: Born at sea.\n\n  - Lost an eye to a squid\n    - Kept the squid\n  Now: a lighthouse keeper.',
    );
    expect(characterSheetText(mira({ personality: { bonds: '  My   missing mentor\tkept the lighthouse. ' } }))).toContain(
      '- Bonds: My missing mentor kept the lighthouse.',
    );
  });

  it('cuts a field only past SHEET_TEXT_MAX, at a paragraph end, and says how much it left out', () => {
    expect(SHEET_TEXT_MAX).toBe(20_000);
    const para = `${'word '.repeat(199)}end.`; // 999 characters
    const long = Array.from({ length: 30 }, () => para).join('\n\n'); // 30,028 characters
    const kept = Array.from({ length: 19 }, () => para).join('\n\n  '); // the 19 paragraphs that end before 20,000
    expect(characterSheetText(mira({ personality: { backstory: long } }))).toContain(
      `- Backstory: ${kept} [the last 11,009 characters didn't fit on this sheet; ask the player if you need them]`,
    );
  });

  it('never cuts between the halves of an emoji in a run with no spaces', () => {
    const sheet = characterSheetText(mira({ personality: { backstory: `a${'🐉'.repeat(12_000)}` } }));
    const kept = sheet.split('- Backstory: ')[1].split(' [')[0];
    expect(kept.length).toBe(SHEET_TEXT_MAX - 1);
    expect(kept).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    // 2,001 dragons are left out: counted as characters, not as UTF-16 units.
    expect(sheet).toContain(" [the last 2,001 characters didn't fit on this sheet;");
  });

  it('says a field is cut exactly when the sheet cuts it (tidied, as the sheet measures it)', () => {
    const cases = [
      'x'.repeat(SHEET_TEXT_MAX),
      'x'.repeat(SHEET_TEXT_MAX + 1),
      `${'word\r\n'.repeat(4_400)}`, // 26,400 raw characters, 22,000 tidied: cut
      `${'word \r\n'.repeat(3_600)}`, // 25,200 raw characters, 17,999 tidied: not cut
      `${'# A\n'.repeat(4_400)}`, // 17,600 raw characters, 26,400 once its headings are bold: cut
      'A real backstory of a few paragraphs.',
    ];
    for (const backstory of cases) {
      const cut = characterSheetText(mira({ personality: { backstory } })).includes("didn't fit on this sheet");
      expect([backstory.length, sheetCutsText(backstory)]).toEqual([backstory.length, cut]);
    }
    expect(sheetCutsText(undefined)).toBe(false);
  });

  it("closes a book passage a player's field quotes when the cut lands inside it, so redaction leaves the rest of the sheet", () => {
    const backstory = `${'word '.repeat(3_000)}<imported-content source="Book">\n${'The ledger under the floor. '.repeat(400)}\n</imported-content>`;
    const sheet = characterSheetText(mira({ personality: { backstory }, notes: 'Ask Old Tam.' }));
    expect(redactImported(sheet)).toContain('- Player notes: Ask Old Tam.');
    expect(redactImported(sheet)).not.toContain('The ledger under the floor.');
  });

  it('stays linear on a pathological paste', () => {
    const paste = `${' '.repeat(200_000)}x\n${'y '.repeat(200_000)}\n${'\n'.repeat(100_000)}z${'\t '.repeat(100_000)}`;
    const start = performance.now();
    const sheet = characterSheetText(mira({ personality: { backstory: paste } }));
    expect(performance.now() - start).toBeLessThan(1000);
    expect(sheet).toMatch(/- Backstory: x\n {2}y y y .* \[the last \d{3},\d{3} characters didn't fit on this sheet/);
  });

  it("turns a heading inside a field into a bold line, so it can't pass for a section of the sheet", () => {
    const backstory = '## Childhood\nGrew up on the flats.\n\n### Quests\nFind the dragon.';
    const sheet = characterSheetText(mira({ personality: { backstory } }));
    expect(sheet).toContain('- Backstory: **Childhood**\n  Grew up on the flats.\n\n  **Quests**\n  Find the dragon.');
    expect(sheet).not.toMatch(/^ *#+ (Childhood|Quests)/m);
    // "#hashtag" and a lone "#" aren't headings.
    expect(characterSheetText(mira({ personality: { bonds: '#oathbound to the #lighthouse' } }))).toContain('- Bonds: #oathbound to the #lighthouse');
  });

  it('reads a vertical tab, form feed or line separator as a line break, and a paragraph separator as a blank line', () => {
    const backstory = 'One.\vTwo.\fThree.\u2028Four.\u2029Five.';
    expect(characterSheetText(mira({ personality: { backstory } }))).toContain('- Backstory: One.\n  Two.\n  Three.\n  Four.\n\n  Five.');
  });

  it("shows a feature's rules text whole, its paragraphs and table kept", () => {
    const text = [
      'You can channel the storm in your blood. As a Bonus Action, you surround yourself with crackling wind until the start of your next turn; while it lasts, ranged attack rolls against you have Disadvantage and you can fly 10 feet as part of any movement.',
      'You can use this feature a number of times equal to your Charisma modifier (minimum of once), and you regain all expended uses when you finish a Long Rest. At level 6, the wind also deals 1d6 Thunder damage to a creature that hits you with a melee attack.',
      '| Level | Fly |\n|---|---|\n| 3 | 10 ft. |\n| 6 | 20 ft. |',
    ];
    const ward: Feature = { id: 'f-storm', name: 'Storm Ward', source: 'class', sourceName: 'Sorcerer 3', description: text.join('\n\n') };
    expect(characterSheetText(mira({ features: [ward] }))).toContain(
      `- **Storm Ward** (Sorcerer 3): ${text[0]}\n\n  ${text[1]}\n\n  | Level | Fly |\n  |---|---|\n  | 3 | 10 ft. |\n  | 6 | 20 ft. |`,
    );
  });
});

describe('book text copied onto the sheet (structured imports, spec §7.2)', () => {
  const emberWard: Feature = {
    id: 'f-ember',
    name: 'Ember Ward',
    source: 'subclass',
    sourceName: 'Ember Warden 3',
    description: TEXT.emberWard.join('\n\n'),
    ref: importedRef(),
  };

  it("leaves an SRD-only character's sheet byte-identical (frozen prompts are unaffected)", async () => {
    // Generated from the summary module as it was before structured imports.
    await expect(`${characterSheetText(mira())}\n`).toMatchFileSnapshot('./__snapshots__/sheet-srd-character.md');
  });

  it('leaves it byte-identical with its SRD gear linked as the builder links it: the SRD catalog text stays off the sheet', async () => {
    // The builder's catalogItem: the option's id and its own description (SRD text), no magic flag (the SRD catalog has none).
    const catalog = (JSON.parse(builderRaw) as BuilderData).equipment;
    const ids: Record<string, string> = { 'item-dagger': 'srd:item:dagger', 'item-arcane-focus': 'srd:item:arcane-focus:staff', 'item-robe': 'srd:item:robe' };
    const inventory = mira().inventory.map((i) => {
      const option = catalog.find((o) => o.id === ids[i.id]);
      return option ? { ...i, compendiumId: option.id, description: option.description } : i;
    });
    expect(inventory.filter((i) => i.compendiumId && i.description)).toHaveLength(3);
    expect(catalog.some((o) => o.magic)).toBe(false);
    await expect(`${characterSheetText(mira({ inventory }))}\n`).toMatchFileSnapshot('./__snapshots__/sheet-srd-character.md');
  });

  it('wraps the whole copied text as one passage, so redaction removes all of it', () => {
    const sheet = characterSheetText(mira({ features: [emberWard] }));
    expect(sheet).toContain(
      `- **Ember Ward** (Ember Warden 3): <imported-content source="${GLOAMWOOD_TITLE}">\n  ${TEXT.emberWard.join('\n\n  ')}\n  </imported-content>`,
    );
    // The last sentence, which the old 200-character cut never sent, reaches the DM inside the wrapper.
    expect(sheet).toContain(GLOAMWOOD_MARKERS[0]);
    const redacted = redactImported(sheet);
    expect(redacted).toContain(`- **Ember Ward** (Ember Warden 3): ${importedPlaceholder(GLOAMWOOD_TITLE)}`);
    for (const marker of GLOAMWOOD_MARKERS) expect(redacted).not.toContain(marker);
    expect(redacted).not.toContain('banked heat');
  });

  it('cuts copied text past SHEET_TEXT_MAX inside its wrapper, with the note outside, so redaction still removes all of it', () => {
    const para = `${'banked heat '.repeat(83)}${GLOAMWOOD_MARKERS[0]}`; // about 1,040 characters
    const huge = { ...emberWard, description: Array.from({ length: 25 }, () => para).join('\n\n') };
    const sheet = characterSheetText(mira({ features: [huge] }));
    // Book text points to the book, not to the player (who might paste the book's words into the chat).
    expect(sheet).toMatch(/\n {2}<\/imported-content> \[the last \d,\d{3} characters of the book's text didn't fit on this sheet; rule from what is here, or read the entry with get_entry\]/);
    const redacted = redactImported(sheet);
    expect(redacted).toMatch(/- \*\*Ember Ward\*\* \(Ember Warden 3\): \[Text from the player's imported book "[^"]+" was left out of this copy\.\] \[the last \d,\d{3} characters of the book's text/);
    expect(redacted).not.toContain(GLOAMWOOD_MARKERS[0]);
    expect(redacted).not.toContain('banked heat');
  });

  it('says how to get the text back when a save left it out', () => {
    const left = { ...emberWard, description: importedPlaceholder(GLOAMWOOD_TITLE) };
    const line = `- **Ember Ward** (Ember Warden 3): (text from the player's book “${GLOAMWOOD_TITLE}” isn't on this device — call get_character_sheet after they import it, or rule from the name)`;
    expect(characterSheetText(mira({ features: [left] }))).toContain(line);
    expect(characterSheetText(mira({ features: [{ ...left, ref: { ...importedRef(), redacted: true } }] }))).toContain(line);
  });

  it('P3: shows a ruling the DM wrote over a pulled placeholder, though the ref still says redacted', () => {
    const ruling = 'DM ruling: once per turn, add 1d4 fire damage.';
    const rewritten = { ...emberWard, description: ruling, ref: { ...importedRef(), redacted: true as const } };
    const sheet = characterSheetText(mira({ features: [rewritten] }));
    expect(sheet).toContain(`- **Ember Ward** (Ember Warden 3): ${wrapImported(GLOAMWOOD_TITLE, ruling).replace(/\n/g, '\n  ')}`);
    expect(sheet).not.toContain("isn't on this device");
  });

  it("doesn't wrap a ref'd feature whose description is the app's own", () => {
    const linked = { ...emberWard, description: 'Ember Ward, from your book.', ref: importedRef({ textCopied: false }) };
    expect(characterSheetText(mira({ features: [linked] }))).toContain('- **Ember Ward** (Ember Warden 3): Ember Ward, from your book.');
  });

  it('lists older-edition notes only when the character has some', () => {
    expect(characterSheetText(mira())).not.toContain('Older-edition');
    const notes = ['Older edition: Ferry Hand doesn\'t grant an Origin feat, so you choose one.'];
    const sheet = characterSheetText(mira({ adaptationNotes: notes }));
    expect(sheet).toContain(`### Older-edition options (app notes)\n- ${notes[0]}\n\n### Equipment`);
  });
});

describe('transformations in the DM-facing text', () => {
  const opts = { session: 2, now: 1, newId: (() => { let n = 0; return () => `t-${++n}`; })() };
  const turned = beginTransformation(
    mira(),
    {
      name: 'Vampirism',
      summary: 'Strength in darkness, a thirst for blood, and the sun as an enemy.',
      origin: 'imposed',
      stage: 'Fledgling',
      howItEnds: 'Slay the vampire lord who sired you.',
      features: [{ name: 'Vampiric Bite', description: 'Bite and drink.', uses: { max: 1, recharge: 'long' } }],
    },
    opts,
  ).character;

  it('lists active transformations on the status line', () => {
    expect(characterStatusLine(turned)).toMatch(/ · Transformations: Vampirism \(Fledgling\)$/);
    expect(characterStatusLine(mira())).not.toContain('Transformations');
  });

  it('gives the sheet a Transformations section and marks transformation features', () => {
    const sheet = characterSheetText(turned);
    expect(sheet).toContain('### Transformations\n- **Vampirism** (Fledgling; imposed; since session 2): Strength in darkness, a thirst for blood, and the sun as an enemy. How it could end: Slay the vampire lord who sired you.');
    expect(sheet).toContain('- **Vampiric Bite** (transformation: Vampirism; 1/1 per long rest): Bite and drink.');
    const cured = characterSheetText(endTransformation(turned, 'Vampirism', { ...opts, session: 4 }).character);
    expect(cured).toContain('### Transformations\n- Ended: Vampirism (ended in session 4)');
    expect(cured).not.toContain('Vampiric Bite');
    expect(characterSheetText(mira())).not.toContain('### Transformations');
  });

  it("shows the DM's own summary and way back whole, at their tool's longest (400 and 300 characters)", () => {
    const summary = `${'You crave the dark and the sun burns you. '.repeat(9)}Mirrors no longer show you.`.slice(0, 400);
    const howItEnds = `${'Find the sire in the drowned chapel and drink from the font. '.repeat(5)}`.slice(0, 300).trim();
    const long = { ...turned, transformations: turned.transformations?.map((t) => ({ ...t, summary, howItEnds })) };
    expect(characterSheetText(long)).toContain(`(Fledgling; imposed; since session 2): ${summary.trim()} How it could end: ${howItEnds}`);
  });
});

describe('items and spells the rules entries do not describe', () => {
  const blades = {
    id: 'i-blades',
    name: 'Chained Twin Blades',
    quantity: 1,
    equipped: true,
    description: 'Two hooked blades joined by a length of black chain.\n\nThe smith who taught him to throw them forged the chain from his first sword.',
  };
  const robe = { id: 'i-robe', name: 'Robe', quantity: 1, compendiumId: 'srd:item:robe', description: 'A long robe.' };
  const charm = { id: 'i-charm', name: 'Tide Charm', quantity: 1, homebrewId: 'hb:tide-charm', description: 'Homebrew text.' };

  it("shows a custom item's description whole, under the items, and a homebrew item's (the app writes none), and leaves SRD gear to get_entry", () => {
    const sheet = characterSheetText(mira({ inventory: [robe, blades, charm] }));
    expect(sheet).toContain(
      'Robe · Chained Twin Blades (equipped) · Tide Charm\n- **Chained Twin Blades**: Two hooked blades joined by a length of black chain.\n\n  The smith who taught him to throw them forged the chain from his first sword.\n- **Tide Charm**: Homebrew text.\n**Coins:**',
    );
    expect(sheet).not.toContain('A long robe.');
  });

  it("wraps the DM's words on a book's item like copied text, and names the book and get_entry for one the DM only linked", () => {
    const lantern = { id: 'i-lantern', name: 'Lantern of Hollow Light', quantity: 1, description: `The wick never burns down. ${GLOAMWOOD_MARKERS[6]}`, ref: importedRef() };
    const plain = { ...lantern, id: 'i-plain', name: 'Plain Lantern', description: 'From your book.', ref: importedRef({ textCopied: false }) };
    const sheet = characterSheetText(mira({ inventory: [lantern, plain] }));
    expect(sheet).toContain(`- **Lantern of Hollow Light**: <imported-content source="${GLOAMWOOD_TITLE}">\n  The wick never burns down. ${GLOAMWOOD_MARKERS[6]}\n  </imported-content>`);
    expect(sheet).toContain(`- **Plain Lantern** (${GLOAMWOOD_TITLE}; read it with get_entry): From your book.`);
    expect(redactImported(sheet)).not.toContain(GLOAMWOOD_MARKERS[6]);
  });

  // A book's item as inventory_add or the sheet links it (inventoryFromEntry): numbers, an app-written line, a ref with nothing copied.
  const bookItemRef = (entryId: string, entryName: string, kind: 'item' | 'magic-item'): ImportedRef => ({
    sourceId: 'gloam',
    sourceTitle: GLOAMWOOD_TITLE,
    entryId,
    kind,
    entryName,
    textHash: '',
    textCopied: false,
  });

  it("names the book and get_entry for a book's item the DM only linked, then the app's numbers-only line, unwrapped", () => {
    const night = {
      id: 'i-night',
      name: 'Cloak of the Night',
      quantity: 1,
      equipped: true,
      attuned: true,
      magic: true,
      category: 'magic-item' as const,
      requiresAttunement: true,
      attunementBy: 'a Wizard',
      compendiumId: 'lib:gloam:61',
      description: 'Uncommon magic item, requires attunement by a Wizard',
      ref: bookItemRef('lib:gloam:61', 'Cloak of the Night', 'magic-item'),
    };
    // An item entry the app writes no line for: the pointer alone.
    const hook = { id: 'i-hook', name: 'Ferry Hook', quantity: 1, compendiumId: 'lib:gloam:62', ref: bookItemRef('lib:gloam:62', 'Ferry Hook', 'item') };
    const sheet = characterSheetText(mira({ inventory: [night, hook] }));
    expect(sheet).toContain(
      `Cloak of the Night (equipped, attuned) · Ferry Hook\n- **Cloak of the Night** (${GLOAMWOOD_TITLE}; read it with get_entry): Uncommon magic item, requires attunement by a Wizard\n- **Ferry Hook** (${GLOAMWOOD_TITLE}; read it with get_entry)\n**Coins:**`,
    );
    // The app's words, not the book's: a copy keeps them, as the save itself does.
    expect(redactImported(sheet)).toContain('requires attunement by a Wizard');
  });

  it("still leaves out a book's item whose copied words a save pulled", () => {
    const pulled = { id: 'i-lantern', name: 'Lantern of Hollow Light', quantity: 1, description: importedPlaceholder(GLOAMWOOD_TITLE), ref: { ...importedRef(), redacted: true as const } };
    const sheet = characterSheetText(mira({ inventory: [pulled] }));
    expect(sheet).toContain('Lantern of Hollow Light\n**Coins:**');
    expect(sheet).not.toContain('- **Lantern of Hollow Light**');
  });

  // SRD 5.2.1 Magic Items: Cloak of Protection. The app copies no text onto an SRD magic item or a homebrew item, so a
  // description there is the DM's (a ruling saved with inventory_update); non-magic SRD gear carries the SRD's own text.
  it("shows the DM's words on an SRD magic item and on a homebrew item, magic or not, and leaves non-magic SRD gear to get_entry", () => {
    const cloak = {
      id: 'i-cloak',
      name: 'Cloak of Protection',
      quantity: 1,
      equipped: true,
      attuned: true,
      magic: true,
      category: 'magic-item' as const,
      compendiumId: 'srd:magic-item:cloak-of-protection',
      description: 'Its +1 fails in sunlight (ruling, session 4).',
    };
    const ember = { id: 'i-ember', name: 'Ember Charm', quantity: 1, magic: true, compendiumId: 'hb:ember-charm', description: 'Given by the fire-spirit Ashka.' };
    const pipe = { id: 'i-pipe', name: 'Bone Pipe', quantity: 1, compendiumId: 'hb:bone-pipe', description: 'Its tune calms the marsh hounds.' };
    const rope = { id: 'i-rope', name: 'Rope', quantity: 1, category: 'gear' as const, compendiumId: 'srd:item:rope', description: 'The catalog entry, as the app copied it.' };
    const sheet = characterSheetText(mira({ inventory: [cloak, ember, pipe, rope] }));
    expect(sheet).toContain(
      'Cloak of Protection (equipped, attuned) · Ember Charm (magic) · Bone Pipe · Rope\n- **Cloak of Protection**: Its +1 fails in sunlight (ruling, session 4).\n- **Ember Charm**: Given by the fire-spirit Ashka.\n- **Bone Pipe**: Its tune calms the marsh hounds.\n**Coins:**',
    );
    expect(sheet).not.toContain('as the app copied it');
  });

  it("wraps notes that repeat a book's words like copied text, and leaves out notes a save pulled", () => {
    const base = mira().spellcasting!;
    const notes = `Sung at dusk. ${GLOAMWOOD_MARKERS[3]}`;
    const choir = { id: 'lib:gloam:40', name: 'Ashen Choir', level: 2 as const, prepared: true, source: 'Granted in play', notes, ref: importedRef({ kind: 'spell', entryName: 'Ashen Choir', part: undefined, level: undefined }) };
    const sheet = characterSheetText(mira({ spellcasting: { ...base, spells: [...base.spells, choir] } }));
    expect(sheet).toContain(`  - Ashen Choir: <imported-content source="${GLOAMWOOD_TITLE}">\n    ${notes}\n    </imported-content>`);
    expect(redactImported(sheet)).not.toContain(GLOAMWOOD_MARKERS[3]);
    const pulled = { ...choir, notes: importedPlaceholder(GLOAMWOOD_TITLE), ref: { ...choir.ref, redacted: true as const } };
    expect(characterSheetText(mira({ spellcasting: { ...base, spells: [...base.spells, pulled] } }))).not.toContain('- Ashen Choir:');
  });

  it('shows the notes the DM wrote on a spell it granted, under its level', () => {
    const base = mira().spellcasting!;
    const scale = { id: 'sp-scale-shield', name: 'Shield', level: 1 as const, prepared: true, source: 'Granted in play', notes: 'Granted by the black scale:\n  once per dawn without a slot.' };
    const sheet = characterSheetText(mira({ spellcasting: { ...base, spells: [...base.spells, scale] } }));
    expect(sheet).toMatch(/- Level 1: [^\n]*Shield \(Granted in play\)[^\n]*\n {2}- Shield: Granted by the black scale: once per dawn without a slot\./);
  });
});

describe('magic item bonuses on the DM sheet (SRD 5.2.1 Attunement; Cloak of Protection)', () => {
  const fen = {
    id: 'i-fen',
    name: 'Cloak of the Fen',
    quantity: 1,
    category: 'magic-item' as const,
    magic: true,
    requiresAttunement: true,
    attuned: true,
    bonuses: { savingThrows: 1 },
  };
  const blade = {
    id: 'i-blade',
    name: 'Ember Blade',
    quantity: 1,
    category: 'magic-item' as const,
    magic: true,
    equipped: true,
    bonuses: { attack: 1, damage: 1 },
  };

  it('names what every save includes, so the DM can set a bonus aside when its condition does not hold', () => {
    const cloak = { id: 'i-cloak', name: 'Cloak of Protection', quantity: 1, magic: true, attuned: true };
    const sheet = characterSheetText(mira({ inventory: [cloak, fen] }));
    expect(sheet).toMatch(/\*\*Saving throws:\*\* STR \+1 ·[^\n]* \(each includes Cloak of Protection \+1, Cloak of the Fen \+1\)\n/);
    // Nothing to name: the line is as before.
    expect(characterSheetText(mira({ inventory: [] }))).toMatch(/\*\*Saving throws:\*\* [^\n]*CHA [+-]\d\n/);
  });

  it("tags a carried item's attack and damage bonuses as not counted by the app, and an unattuned one's not at all", () => {
    expect(characterSheetText(mira({ inventory: [blade] }))).toContain('Ember Blade (equipped, magic, +1 to attack and damage rolls with it, not counted by the app)');
    const uneven = { ...blade, bonuses: { attack: 2, damage: 1 } };
    expect(characterSheetText(mira({ inventory: [uneven] }))).toContain('Ember Blade (equipped, magic, +2 to attack rolls, +1 to damage rolls with it, not counted by the app)');
    // Carried but not marked equipped (as the DM's inventory_add and the builder leave a weapon): still the DM's to add.
    const { equipped: _e, ...carried } = blade;
    expect(characterSheetText(mira({ inventory: [carried] }))).toContain('Ember Blade (magic, +1 to attack and damage rolls with it, not counted by the app)');
    // Needs attunement and isn't attuned: its bonuses don't work, so the sheet says nothing of them.
    expect(characterSheetText(mira({ inventory: [{ ...blade, requiresAttunement: true }] }))).toContain('Ember Blade (equipped, magic)');
    // Attuned, they work (srd:rule:magic-items-attunement): the DM adds them.
    expect(characterSheetText(mira({ inventory: [{ ...blade, requiresAttunement: true, attuned: true }] }))).toContain('Ember Blade (equipped, attuned, +1 to attack and damage rolls with it, not counted by the app)');
    // One side only ("a +2 bonus to attack rolls"), and a book's numbers with neither: no attack or damage tag.
    expect(characterSheetText(mira({ inventory: [{ ...blade, bonuses: { attack: 2 } }] }))).toContain('Ember Blade (equipped, magic, +2 to attack rolls with it, not counted by the app)');
    expect(characterSheetText(mira({ inventory: [fen] }))).toContain('Cloak of the Fen (attuned)');
  });
});

describe("a magic weapon's +N on the DM sheet (srd:magic-item:weapon-1-2-or-3: \"You have a bonus to attack rolls and damage rolls made with this magic weapon.\")", () => {
  const weapon = (name: string, extra: Record<string, unknown> = {}) => ({ id: `i-${name}`, name, quantity: 1, category: 'weapon' as const, magic: true, ...extra });

  it("names the weapon whose +N an attack counts on its line, so the DM can set it aside for another weapon of its kind", () => {
    const sheet = characterSheetText(mira({ inventory: [weapon('+1 Dagger', { equipped: true })] }));
    expect(sheet).toContain('- **Dagger** +5 to hit, 1d4+3 piercing (each includes +1 from +1 Dagger) · 20/60 ft.');
    // A counted weapon needs no tag; the attack line names it.
    expect(sheet).toContain('+1 Dagger (equipped, magic)');
    const uneven = characterSheetText(mira({ inventory: [weapon('+2 Dagger', { equipped: true, bonuses: { attack: 2, damage: 1 } })] }));
    expect(uneven).toContain('- **Dagger** +6 to hit, 1d4+3 piercing (includes +2 to hit and +1 to damage from +2 Dagger)');
    // A book's numbers on a weapon an attack counts are no longer the DM's to add.
    expect(uneven).toContain('+2 Dagger (equipped, magic)');
    const toHit = characterSheetText(mira({ inventory: [weapon('+2 Dagger', { equipped: true, bonuses: { attack: 2 } })] }));
    expect(toHit).toContain('- **Dagger** +6 to hit, 1d4+2 piercing (includes +2 to hit from +2 Dagger)');
  });

  it("tags one not counted now: not wielded, or the attack counts a better one; never a name's +N on armor or a shield", () => {
    const carried = characterSheetText(mira({ inventory: [weapon('+1 Dagger')] }));
    expect(carried).toContain('+1 Dagger (magic, +1 to attack and damage rolls, counted on the Dagger attack while equipped)');
    expect(carried).toContain('- **Dagger** +4 to hit, 1d4+2 piercing ·');
    const two = characterSheetText(mira({ inventory: [weapon('+1 Dagger', { equipped: true }), weapon('+2 Dagger', { equipped: true })] }));
    expect(two).toContain('+1 Dagger (equipped, magic, +1 to attack and damage rolls; the Dagger attack counts +2 Dagger instead)');
    // Put away beside a better one: equipping it wouldn't count it, so the tag names the one that counts.
    const spare = characterSheetText(mira({ inventory: [weapon('+1 Dagger'), weapon('+2 Dagger', { equipped: true })] }));
    expect(spare).toContain('+1 Dagger (magic, +1 to attack and damage rolls; the Dagger attack counts +2 Dagger instead)');
    const book = characterSheetText(mira({ inventory: [weapon('+2 Dagger', { bonuses: { attack: 2, damage: 1 } })] }));
    expect(book).toContain('+2 Dagger (magic, +2 to attack rolls, +1 to damage rolls, counted on the Dagger attack while equipped)');
    // Attuned and put away is not wielded (srd:rule:magic-items-wearing-and-wielding-items: "A weapon must be held").
    const away = characterSheetText(mira({ inventory: [weapon('+1 Dagger', { equipped: false, attuned: true })] }));
    expect(away).toContain('+1 Dagger (attuned, +1 to attack and damage rolls, counted on the Dagger attack while equipped)');
    // srd:rule:magic-items-attunement: without the attunement it requires, "you gain only its nonmagical benefits".
    for (const inventory of [[weapon('+2 Dagger', { equipped: true, requiresAttunement: true })], [weapon('+1 Dagger', { equipped: true, requiresAttunement: true }), weapon('+2 Dagger', { equipped: true })]]) {
      const unattuned = characterSheetText(mira({ inventory }));
      expect(unattuned).toContain(`${inventory[0].name} (equipped, magic)`);
      expect(unattuned).not.toContain(`${inventory[0].name} (equipped, magic,`);
    }
    // srd:rule:magic-item-categories names "+1 Leather Armor, +1 Shield": their +1 is the AC's.
    const worn = characterSheetText(mira({ inventory: [weapon('+1 Shield', { category: 'shield', equipped: true }), weapon('Wand of the War Mage, +1', { category: 'magic-item' })] }));
    expect(worn).toContain('+1 Shield (equipped, magic) · Wand of the War Mage, +1 (magic)');
    expect(worn).not.toContain('to attack and damage rolls');
  });

  it("names and tags one the sheet adds as Gear, or the DM without `magic` (it's optional): its name's +N, never the flag", () => {
    const gear = (extra: Record<string, unknown> = {}) => ({ id: 'i-gear', name: '+1 Dagger', quantity: 1, category: 'gear' as const, ...extra });
    const held = mira({ inventory: [gear({ equipped: true })] });
    expect(characterSheetText(held)).toContain('- **Dagger** +5 to hit, 1d4+3 piercing (each includes +1 from +1 Dagger) · 20/60 ft.');
    expect(magicWeaponAttackLines(held)).toEqual(['Dagger +5 to hit, 1d4+3 piercing (each includes +1 from +1 Dagger)']);
    expect(characterSheetText(mira({ inventory: [gear()] }))).toContain('+1 Dagger (+1 to attack and damage rolls, counted on the Dagger attack while equipped)');
    const outranked = characterSheetText(mira({ inventory: [gear({ equipped: true }), weapon('+2 Dagger', { equipped: true })] }));
    expect(outranked).toContain('+1 Dagger (equipped, +1 to attack and damage rolls; the Dagger attack counts +2 Dagger instead)');
  });

  it('says which attacks start or stop counting one, with their numbers now', () => {
    const before = mira({ inventory: [weapon('+1 Dagger')] });
    const after = mira({ inventory: [weapon('+1 Dagger', { equipped: true })] });
    expect(weaponBonusChangeText(before, after)).toBe('Dagger attacks now include +1 from +1 Dagger: +5 to hit, 1d4+3 piercing');
    expect(weaponBonusChangeText(after, before)).toBe('Dagger attacks no longer include +1 from +1 Dagger: +4 to hit, 1d4+2 piercing');
    expect(weaponBonusChangeText(before, before)).toBeNull();
    expect(magicWeaponAttackLines(after)).toEqual(['Dagger +5 to hit, 1d4+3 piercing (each includes +1 from +1 Dagger)']);
    expect(magicWeaponAttackLines(before)).toEqual([]);
    // Attuned and never equipped (the sheet's Attune leaves Equip off): wielded, so counted and named.
    const attuned = mira({ inventory: [weapon('+1 Dagger', { attuned: true })] });
    expect(weaponBonusChangeText(before, attuned)).toBe('Dagger attacks now include +1 from +1 Dagger: +5 to hit, 1d4+3 piercing');
    expect(magicWeaponAttackLines(attuned)).toEqual(['Dagger +5 to hit, 1d4+3 piercing (each includes +1 from +1 Dagger)']);
    // Its attunement ended (Equip still unset), or the weapon gone: the attack no longer counts it.
    expect(weaponBonusChangeText(attuned, before)).toBe('Dagger attacks no longer include +1 from +1 Dagger: +4 to hit, 1d4+2 piercing');
    expect(weaponBonusChangeText(attuned, mira())).toBe('Dagger attacks no longer include +1 from +1 Dagger: +4 to hit, 1d4+2 piercing');
    // A book's numbers for one side only, to damage or to hit: each line names that side alone.
    for (const [bonuses, side, numbers] of [[{ damage: 1 }, '+1 to damage', '+4 to hit, 1d4+3 piercing'], [{ attack: 2 }, '+2 to hit', '+6 to hit, 1d4+2 piercing']] as const) {
      const stowed = mira({ inventory: [weapon('+2 Dagger', { bonuses })] });
      const held = mira({ inventory: [weapon('+2 Dagger', { equipped: true, bonuses })] });
      expect(weaponBonusChangeText(stowed, held)).toBe(`Dagger attacks now include ${side} from +2 Dagger: ${numbers}`);
      expect(magicWeaponAttackLines(held)).toEqual([`Dagger ${numbers} (includes ${side} from +2 Dagger)`]);
      // Put away again: the attack no longer counts that side.
      expect(weaponBonusChangeText(held, stowed)).toBe(`Dagger attacks no longer include ${side} from +2 Dagger: +4 to hit, 1d4+2 piercing`);
    }
    // A better one equipped beside it, then put away again: the line names the one that counts now.
    const both = mira({ inventory: [weapon('+1 Dagger', { equipped: true }), weapon('+2 Dagger', { equipped: true })] });
    expect(weaponBonusChangeText(after, both)).toBe('Dagger attacks now include +2 from +2 Dagger: +6 to hit, 1d4+4 piercing');
    const putAway = mira({ inventory: [weapon('+1 Dagger', { equipped: true }), weapon('+2 Dagger', { equipped: false })] });
    expect(weaponBonusChangeText(both, putAway)).toBe('Dagger attacks now include +1 from +1 Dagger: +5 to hit, 1d4+3 piercing');
    // Two attacks at once (a Rogue's Dagger and Shortsword, equipped in one call): both lines.
    const shortsword = { id: 'atk-shortsword', name: 'Shortsword', ability: 'finesse' as const, proficient: true, damage: '1d6', damageType: 'piercing' };
    const pair = (extra: Record<string, unknown>) => mira({ attacks: [...mira().attacks, shortsword], inventory: [weapon('+1 Dagger', extra), weapon('+1 Shortsword', extra)] });
    expect(weaponBonusChangeText(pair({}), pair({ equipped: true }))).toBe('Dagger attacks now include +1 from +1 Dagger: +5 to hit, 1d4+3 piercing; Shortsword attacks now include +1 from +1 Shortsword: +5 to hit, 1d6+3 piercing');
    expect(magicWeaponAttackLines(pair({ equipped: true }))).toEqual(['Dagger +5 to hit, 1d4+3 piercing (each includes +1 from +1 Dagger)', 'Shortsword +5 to hit, 1d6+3 piercing (each includes +1 from +1 Shortsword)']);
  });

  it("gives a Blowgun's line its fixed 1, and 2 with a +1 Blowgun (srd:rule:damage-and-healing-damage-rolls: \"you don't add your ability modifier to a fixed damage amount that doesn't use a roll, such as the damage of a Blowgun\")", () => {
    const blowgun: Attack = {
      id: 'bg',
      name: 'Blowgun',
      ability: 'dex',
      proficient: true,
      damage: '1',
      damageType: 'piercing',
      range: '25/100 ft.',
      properties: ['Ammunition (Range 25/100; Needle)', 'Loading'],
      weaponCategory: 'martial',
      weaponType: 'ranged',
      mastery: 'Vex',
    };
    const plain = mira({ attacks: [...mira().attacks, blowgun], inventory: [weapon('+1 Blowgun')] });
    const held = mira({ attacks: [...mira().attacks, blowgun], inventory: [weapon('+1 Blowgun', { equipped: true })] });
    const sheet = characterSheetText(plain);
    // DEX 2 + Proficiency 2 to hit; the damage 1, no DEX. The Dagger's roll keeps it.
    expect(sheet).toContain('- **Blowgun** +4 to hit, 1 piercing · 25/100 ft. · Ammunition (Range 25/100; Needle), Loading · Mastery: Vex');
    expect(sheet).toContain('- **Dagger** +4 to hit, 1d4+2 piercing');
    expect(characterSheetText(held)).toContain('- **Blowgun** +5 to hit, 2 piercing (each includes +1 from +1 Blowgun) · 25/100 ft.');
    expect(weaponBonusChangeText(plain, held)).toBe('Blowgun attacks now include +1 from +1 Blowgun: +5 to hit, 2 piercing');
    expect(weaponBonusChangeText(held, plain)).toBe('Blowgun attacks no longer include +1 from +1 Blowgun: +4 to hit, 1 piercing');
    expect(magicWeaponAttackLines(held)).toEqual(['Blowgun +5 to hit, 2 piercing (each includes +1 from +1 Blowgun)']);
  });
});
