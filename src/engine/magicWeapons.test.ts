/**
 * A magic weapon's +N on the hero's sheet attacks. SRD 5.2.1 Magic Items, "Weapon, +1, +2, or +3"
 * (srd:magic-item:weapon-1-2-or-3): "You have a bonus to attack rolls and damage rolls made with this magic weapon."
 */
import { describe, expect, it } from 'vitest';
import type { Attack, Character, InventoryItem } from '@/types';
import { sampleCharacter } from '@/test/fixtures';
import { attackForWeaponName, nameWeaponBonus, weaponBonusState, weaponMagicBonus } from './magicWeapons';
import { attackBonus, attackDamageExpression } from './rules';

const item = (name: string, extra: Partial<InventoryItem> = {}): InventoryItem => ({ id: `item-${name}`, name, quantity: 1, category: 'weapon', magic: true, ...extra });
/** Mira Voss (Wizard 3, DEX 14): Dagger +4 to hit, 1d4+2 piercing; Fire Bolt a spell attack. */
const mira = (...items: InventoryItem[]): Character => {
  const c = sampleCharacter();
  return { ...c, inventory: [...c.inventory, ...items] };
};
const dagger = (c: Character): Attack => c.attacks.find((a) => a.name === 'Dagger') as Attack;
const fireBolt = (c: Character): Attack => c.attacks.find((a) => a.name === 'Fire Bolt') as Attack;
const longsword: Attack = { id: 'atk-ls', name: 'Longsword', ability: 'str', proficient: true, damage: '1d8', damageType: 'slashing', weaponCategory: 'martial', weaponType: 'melee' };
const crossbow: Attack = { id: 'atk-xb', name: 'Light Crossbow', ability: 'dex', proficient: true, damage: '1d8', damageType: 'piercing', weaponCategory: 'simple', weaponType: 'ranged' };

describe('nameWeaponBonus: the +N a name gives, as the SRD writes it', () => {
  it('reads one +1, +2 or +3 and the weapon it is a magic version of (srd:rule:magic-item-categories: "+1 Longsword")', () => {
    expect(nameWeaponBonus('+1 Longsword')).toEqual({ bonus: 1, kind: 'Longsword' });
    expect(nameWeaponBonus('Longsword, +2')).toEqual({ bonus: 2, kind: 'Longsword' });
    expect(nameWeaponBonus('Longsword +3')).toEqual({ bonus: 3, kind: 'Longsword' });
    expect(nameWeaponBonus('Longsword (+1)')).toEqual({ bonus: 1, kind: 'Longsword' });
    // The SRD entry's own form, and a note about the item.
    expect(nameWeaponBonus('+1 Weapon (Longsword)')).toEqual({ bonus: 1, kind: 'Longsword' });
    expect(nameWeaponBonus('+1 Weapon (Light Crossbow)')).toEqual({ bonus: 1, kind: 'Light Crossbow' });
    expect(nameWeaponBonus('Weapon, +1 (Longsword)')).toEqual({ bonus: 1, kind: 'Longsword' });
    expect(nameWeaponBonus('Weapon (Longsword), +1')).toEqual({ bonus: 1, kind: 'Longsword' });
    expect(nameWeaponBonus('+1 Quarterstaff (arcane focus)')).toEqual({ bonus: 1, kind: 'Quarterstaff' });
    expect(nameWeaponBonus('Quarterstaff +1 (arcane focus)')).toEqual({ bonus: 1, kind: 'Quarterstaff' });
    expect(nameWeaponBonus('+1 Hand Crossbow (off-hand, 1 of 2)')).toEqual({ bonus: 1, kind: 'Hand Crossbow' });
    for (const note of ['Mira’s', 'no. 2', 'Misty Step 1/day', 'silvered, engraved', 'silvered; engraved', 'Frostbite: cold']) {
      expect(nameWeaponBonus(`+1 Dagger (${note})`), note).toEqual({ bonus: 1, kind: 'Dagger' });
    }
    expect(nameWeaponBonus('Longsword, +1 (Frostbite)')).toEqual({ bonus: 1, kind: 'Longsword' });
    expect(nameWeaponBonus('Sling Bullet +1')).toEqual({ bonus: 1, kind: 'Sling Bullet' });
    // Extra dice in a note ("+2d6") are no +N: Giant Slayer's +1 holds against any foe (srd:magic-item:giant-slayer).
    expect(nameWeaponBonus('+1 Dagger (+2d6 vs. Giants)')).toEqual({ bonus: 1, kind: 'Dagger' });
    // A comma right before it, and a note before it rather than after.
    expect(nameWeaponBonus('Longsword,+1')).toEqual({ bonus: 1, kind: 'Longsword' });
    expect(nameWeaponBonus('Quarterstaff (arcane focus) +1')).toEqual({ bonus: 1, kind: 'Quarterstaff' });
    // Its +N alone in its own parentheses, after a note or before one: the parentheses go with it.
    expect(nameWeaponBonus('Quarterstaff (arcane focus) (+1)')).toEqual({ bonus: 1, kind: 'Quarterstaff' });
    expect(nameWeaponBonus('Quarterstaff (+1) (arcane focus)')).toEqual({ bonus: 1, kind: 'Quarterstaff' });
  });

  it('gives nothing for a name whose bonus it can\'t tell (srd:magic-item:weapon-1-2-or-3: "The bonus is determined by the weapon\'s rarity")', () => {
    for (const name of ['Weapon, +1, +2, or +3', 'Ammunition, +1, +2, or +3', '+1 Longsword (+3 vs. Constructs)', 'Dagger (+1 vs. Undead)', 'Mace (vs. Constructs +3)', 'Mace (vs. Constructs, +3)', 'Dagger (+1, vs. Undead)', 'Mace (Constructs: +3)', 'Mace (vs. Constructs; +3)', 'Dagger (silvered, +1 vs. Undead)', '+4 Longsword', 'Longsword+1', 'Longsword', '+1', 'Dagger of Venom']) {
      expect(nameWeaponBonus(name), name).toBeNull();
    }
  });
});

describe("weaponMagicBonus: the +N a sheet attack counts", () => {
  it('counts a wielded "+1 Dagger" on the Dagger attack, to hit and to damage, and never on a spell attack', () => {
    const c = mira(item('+1 Dagger', { equipped: true }));
    expect(weaponMagicBonus(c, dagger(c))).toMatchObject({ item: { name: '+1 Dagger' }, attack: 1, damage: 1 });
    expect(attackBonus(c, dagger(c))).toBe(5);
    expect(attackDamageExpression(c, dagger(c))).toBe('1d4+3');
    // The SRD entry's own form too: a "+1 Weapon (Dagger)" is a +1 Dagger.
    const srdForm = mira(item('+1 Weapon (Dagger)', { equipped: true }));
    expect(weaponMagicBonus(srdForm, dagger(srdForm))?.attack).toBe(1);
    expect(weaponMagicBonus(c, fireBolt(c))).toBeNull();
    expect(attackBonus(c, fireBolt(c))).toBe(attackBonus(mira(), fireBolt(mira())));
    // Not even an item named like the spell (a DM's homebrew "+1 Fire Bolt" focus): a spell attack is no weapon's.
    const focus = mira(item('+1 Fire Bolt', { category: 'magic-item', equipped: true }));
    expect(weaponMagicBonus(focus, fireBolt(focus))).toBeNull();
    expect(weaponBonusState(focus, focus.inventory.at(-1) as InventoryItem)).toBeNull();
  });

  it('adds the +N once on a Critical Hit, which doubles only the dice (srd:rule:damage-and-healing-critical-hits: "Roll the attack\'s damage dice twice, add them together, and add any relevant modifiers as normal")', () => {
    const c = mira(item('+1 Dagger', { equipped: true }));
    expect(attackDamageExpression(c, dagger(c), true)).toBe('2d4+3');
  });

  it('adds the +N to damage with no dice too (srd:magic-item:weapon-1-2-or-3: "You have a bonus to attack rolls and damage rolls made with this magic weapon.")', () => {
    const blowgun: Attack = { id: 'atk-bg', name: 'Blowgun', ability: 'dex', proficient: true, damage: '1', damageType: 'piercing', weaponCategory: 'martial', weaponType: 'ranged' };
    const bg = { ...mira(item('+1 Blowgun', { equipped: true })), attacks: [blowgun] };
    // srd:rule:damage-and-healing-damage-rolls: its fixed 1 takes no DEX ("you don't add your ability modifier to a
    // fixed damage amount that doesn't use a roll, such as the damage of a Blowgun"), but the +1 counts, once on a
    // Critical Hit.
    expect(attackDamageExpression({ ...bg, inventory: [] }, blowgun)).toBe('1');
    expect(attackDamageExpression(bg, blowgun)).toBe('2');
    expect(attackDamageExpression(bg, blowgun, true)).toBe('2');
    // The attack roll: DEX 2 + Proficiency 2 + the +1.
    expect(attackBonus(bg, blowgun)).toBe(5);
  });

  it('counts it only while wielded: equipped, or attuned and not put away (srd:rule:magic-items-wearing-and-wielding-items: "A weapon must be held.")', () => {
    const carried = mira(item('+1 Dagger'));
    expect(weaponMagicBonus(carried, dagger(carried))).toBeNull();
    expect(attackBonus(carried, dagger(carried))).toBe(4);
    const putAway = mira(item('+1 Dagger', { equipped: false, attuned: true }));
    expect(weaponMagicBonus(putAway, dagger(putAway))).toBeNull();
    const attuned = mira(item('+1 Dagger', { attuned: true }));
    expect(weaponMagicBonus(attuned, dagger(attuned))?.attack).toBe(1);
    // Attuned whatever else the item records: Gear not flagged magic, or a weapon that requires no attunement.
    const plain = mira(item('+1 Dagger', { attuned: true, magic: false, category: 'gear' }));
    expect(weaponMagicBonus(plain, dagger(plain))?.attack).toBe(1);
    const unbound = mira(item('+1 Dagger', { attuned: true, requiresAttunement: false }));
    expect(weaponMagicBonus(unbound, dagger(unbound))?.attack).toBe(1);
  });

  it('needs the attunement a weapon requires (srd:rule:magic-items-attunement: "you gain only its nonmagical benefits")', () => {
    const c = mira(item('+2 Dagger', { equipped: true, requiresAttunement: true }));
    expect(weaponMagicBonus(c, dagger(c))).toBeNull();
    const attuned = mira(item('+2 Dagger', { equipped: true, requiresAttunement: true, attuned: true }));
    expect(weaponMagicBonus(attuned, dagger(attuned))?.attack).toBe(2);
  });

  it('counts the best wielded one, and copies never add up: one attack is made with one weapon', () => {
    const c = mira(item('+1 Dagger', { equipped: true }), item('Dagger +2', { id: 'two', equipped: true }), item('+1 Dagger', { id: 'copy', equipped: true }));
    expect(weaponMagicBonus(c, dagger(c))).toMatchObject({ item: { id: 'two' }, attack: 2, damage: 2 });
    expect(attackBonus(c, dagger(c))).toBe(6);
    // Mira's plain Daggers are equipped too: they don't hide the magic one.
    expect(c.inventory.find((i) => i.name === 'Dagger')?.equipped).toBe(true);
    // A higher to-hit bonus first, whatever the damage: a book's "+3 bonus to attack rolls" beats a +2 Dagger.
    const accurate = item('Dagger, +3', { id: 'accurate', equipped: true, bonuses: { attack: 3 } });
    for (const crossed of [mira(accurate, item('+2 Dagger', { equipped: true })), mira(item('+2 Dagger', { equipped: true }), accurate)]) {
      expect(weaponMagicBonus(crossed, dagger(crossed))).toMatchObject({ item: { id: 'accurate' }, attack: 3, damage: 0 });
    }
    // The same to-hit bonus: the one with the higher damage bonus, whatever comes first on the sheet.
    const uneven = mira(item('Dagger, +2', { id: 'book', equipped: true, bonuses: { attack: 2, damage: 1 } }), item('+2 Dagger', { id: 'name', equipped: true }));
    expect(weaponMagicBonus(uneven, dagger(uneven))).toMatchObject({ item: { id: 'name' }, attack: 2, damage: 2 });
    const first = mira(item('+2 Dagger', { id: 'name', equipped: true }), item('Dagger, +2', { id: 'book', equipped: true, bonuses: { attack: 2, damage: 1 } }));
    expect(weaponMagicBonus(first, dagger(first))).toMatchObject({ item: { id: 'name' }, damage: 2 });
    // The same numbers: the first on the sheet.
    const tie = mira(item('+1 Dagger', { id: 'first', equipped: true }), item('Dagger, +1', { id: 'second', equipped: true }));
    expect(weaponMagicBonus(tie, dagger(tie))?.item.id).toBe('first');
  });

  it("takes a book's numbers over the name, attack and damage apart, for the weapon its name says", () => {
    const sword = { ...sampleCharacter(), attacks: [longsword], inventory: [item('+2 Longsword', { equipped: true, bonuses: { attack: 2, damage: 1 } })] };
    expect(weaponMagicBonus(sword, longsword)).toMatchObject({ attack: 2, damage: 1 });
    expect(attackDamageExpression(sword, longsword)).toBe('1d8');
    expect(attackDamageExpression({ ...sword, inventory: [] }, longsword)).toBe('1d8-1');
    // One side only, as a book gives "a +2 bonus to attack rolls": only that roll counts it.
    const toHit = mira(item('+2 Dagger', { equipped: true, bonuses: { attack: 2 } }));
    expect([attackBonus(toHit, dagger(toHit)), attackDamageExpression(toHit, dagger(toHit))]).toEqual([6, '1d4+2']);
    const toDamage = mira(item('+2 Dagger', { equipped: true, bonuses: { damage: 1 } }));
    expect([attackBonus(toDamage, dagger(toDamage)), attackDamageExpression(toDamage, dagger(toDamage))]).toEqual([4, '1d4+3']);
    // A book's weapon not named after its weapon (Ember Blade) has no sheet attack the app can tell it is for.
    const ember = { ...sword, inventory: [item('Ember Blade', { equipped: true, bonuses: { attack: 1, damage: 1 } })] };
    expect(weaponMagicBonus(ember, longsword)).toBeNull();
  });

  it('matches the weapon by its words only: a plural such as "+1 Daggers", never a looser match', () => {
    const daggers = mira(item('+1 Daggers', { equipped: true }));
    expect(weaponMagicBonus(daggers, dagger(daggers))?.attack).toBe(1);
    // The plural of a Mace, Sickle, Glaive, Lance or Pike too: a pair of "+1 Sickles" is for the Sickle attack.
    const sickle: Attack = { id: 'atk-sk', name: 'Sickle', ability: 'str', proficient: true, damage: '1d4', damageType: 'slashing', weaponCategory: 'simple', weaponType: 'melee' };
    expect(weaponMagicBonus({ ...sampleCharacter(), attacks: [sickle], inventory: [item('+1 Sickles', { quantity: 2, equipped: true })] }, sickle)?.attack).toBe(1);
    const ranged = { ...sampleCharacter(), attacks: [crossbow], inventory: [item('+1 Crossbow', { equipped: true })] };
    expect(weaponMagicBonus(ranged, crossbow)).toBeNull();
    // weaponBonusState finds the attack the same way: "+1 Daggers" is for the Dagger attack, "+1 Crossbow" for none.
    expect(['+1 Daggers', '+1 Crossbow'].map((n) => weaponBonusState({ ...mira(item(n)), attacks: [...mira().attacks, crossbow] }, item(n))?.state ?? null)).toEqual(['not-wielded', null]);
    const light = { ...ranged, inventory: [item('Light Crossbow +1', { equipped: true })] };
    expect(weaponMagicBonus(light, crossbow)?.attack).toBe(1);
    // More words don't match either: a Sling Bullet +1 is magic ammunition (srd:magic-item:ammunition-1-2-or-3).
    const sling: Attack = { id: 'atk-sl', name: 'Sling', ability: 'dex', proficient: true, damage: '1d4', damageType: 'bludgeoning', weaponCategory: 'simple', weaponType: 'ranged' };
    expect(weaponMagicBonus({ ...sampleCharacter(), attacks: [sling], inventory: [item('Sling Bullet +1', { equipped: true })] }, sling)).toBeNull();
  });
});

describe('weaponBonusState: where an item\'s +N stands, for its tag and line', () => {
  it('counted, not wielded, needing attunement, or outranked by a better one', () => {
    const plus1 = item('+1 Dagger', { equipped: true });
    const counted = mira(plus1);
    expect(weaponBonusState(counted, plus1)).toMatchObject({ state: 'counted', attack: { name: 'Dagger' }, bonus: { attack: 1, damage: 1 } });
    const carried = item('+1 Dagger');
    expect(weaponBonusState(mira(carried), carried)).toMatchObject({ state: 'not-wielded', attack: { name: 'Dagger' } });
    const unattuned = item('+1 Dagger', { equipped: true, requiresAttunement: true });
    expect(weaponBonusState(mira(unattuned), unattuned)).toMatchObject({ state: 'needs-attunement' });
    // Carried and not attuned: attuning is what counts it (attuned and not put away is wielded), so that is the state.
    const stowed = item('+1 Dagger', { requiresAttunement: true });
    expect(weaponBonusState(mira(stowed), stowed)).toMatchObject({ state: 'needs-attunement' });
    const attunedNow = { ...stowed, attuned: true };
    expect(weaponBonusState(mira(attunedNow), attunedNow)).toMatchObject({ state: 'counted' });
    const plus2 = item('+2 Dagger', { id: 'two', equipped: true });
    expect(weaponBonusState(mira(plus1, plus2), plus1)).toMatchObject({ state: 'outranked', by: { item: { id: 'two' } } });
    // A copy of the counted one is counted with it.
    const copy = item('+1 Dagger', { id: 'copy', equipped: true });
    expect(weaponBonusState(mira(plus1, copy), copy)).toMatchObject({ state: 'counted' });
  });

  it("names the one the attack counts instead for a lesser one put away or not attuned, which equipping or attuning wouldn't count", () => {
    const plus2 = item('+2 Dagger', { id: 'two', equipped: true });
    const carried = item('+1 Dagger', { id: 'one' });
    expect(weaponBonusState(mira(carried, plus2), carried)).toMatchObject({ state: 'outranked', by: { item: { id: 'two' } } });
    const unattuned = item('+1 Dagger', { id: 'one', equipped: true, requiresAttunement: true });
    expect(weaponBonusState(mira(plus2, unattuned), unattuned)).toMatchObject({ state: 'outranked', by: { item: { id: 'two' } } });
    // The same numbers under another name: the first on the sheet counts, so equipping the later one changes nothing.
    const equal = item('Dagger, +1', { id: 'equal' });
    expect(weaponBonusState(mira(item('+1 Dagger', { equipped: true }), equal), equal)).toMatchObject({ state: 'outranked' });
    // A better one counts once equipped or attuned, and so does a put-away copy of the one that counts.
    const better = item('+2 Dagger', { id: 'better', equipped: false });
    expect(weaponBonusState(mira(item('+1 Dagger', { equipped: true }), better), better)).toMatchObject({ state: 'not-wielded' });
    const stronger = item('+2 Dagger', { id: 'stronger', equipped: true, requiresAttunement: true });
    expect(weaponBonusState(mira(item('+1 Dagger', { equipped: true }), stronger), stronger)).toMatchObject({ state: 'needs-attunement' });
    const spare = item('+1 Dagger', { id: 'spare', equipped: false });
    expect(weaponBonusState(mira(item('+1 Dagger', { equipped: true }), spare), spare)).toMatchObject({ state: 'not-wielded' });
  });

  it("a book's numbers with no sheet attack of their weapon are the DM's; a name's +N no attack is for is no weapon's", () => {
    const ember = item('Ember Blade', { bonuses: { attack: 1, damage: 1 } });
    expect(weaponBonusState(mira(ember), ember)).toEqual({ state: 'no-attack', bonus: { attack: 1, damage: 1 } });
    // A name with more words than an attack's is not for it: a book "Dagger of Venom" or "Moonlit Dagger" is the DM's.
    for (const book of ['Dagger of Venom', 'Moonlit Dagger'].map((n) => item(n, { bonuses: { attack: 1, damage: 1 } }))) {
      expect(weaponBonusState(mira(book), book), book.name).toEqual({ state: 'no-attack', bonus: { attack: 1, damage: 1 } });
    }
    // srd:rule:magic-item-categories names "+1 Leather Armor, +1 Shield": their +1 goes to the AC.
    for (const name of ['+1 Shield', '+1 Chain Mail', 'Wand of the War Mage, +1', 'Ring of Protection +1', '+1 Greataxe']) {
      const thing = item(name, { equipped: true });
      expect(weaponBonusState(mira(thing), thing), name).toBeNull();
    }
    // A book's numbers without an attack or damage bonus give none, whatever the name says.
    for (const book of [item('Cloak of the Fen', { category: 'magic-item', attuned: true, bonuses: { savingThrows: 1 } }), item('+1 Shield', { category: 'shield', equipped: true, bonuses: { ac: 1 } })]) {
      expect(weaponBonusState(mira(book), book), book.name).toBeNull();
    }
  });
});

describe('attackForWeaponName', () => {
  it('finds the sheet attack a magic weapon\'s name is for', () => {
    const c = mira();
    expect(attackForWeaponName(c, '+1 Dagger')?.name).toBe('Dagger');
    expect(attackForWeaponName(c, 'Dagger, +2')?.name).toBe('Dagger');
    expect(attackForWeaponName(c, '+1 Weapon (Dagger)')?.name).toBe('Dagger');
    expect(attackForWeaponName(c, '+1 Longsword')).toBeUndefined();
    expect(attackForWeaponName(c, 'Dagger')).toBeUndefined();
    // By the same words the +N counts by: a "+1 Crossbow" isn't for a Light Crossbow attack.
    const crossbow = { id: 'atk-lc', name: 'Light Crossbow', ability: 'dex' as const, proficient: true, damage: '1d8', damageType: 'piercing' };
    const archer = { ...c, attacks: [...c.attacks, crossbow] };
    expect(attackForWeaponName(archer, '+1 Crossbow')).toBeUndefined();
    expect(attackForWeaponName(archer, '+1 Light Crossbow')?.name).toBe('Light Crossbow');
    // And by a plural or another case, as the +N counts: a pair of "+1 Daggers" is for the Dagger attack.
    expect(attackForWeaponName(c, '+1 Daggers')?.name).toBe('Dagger');
    expect(attackForWeaponName(c, '+1 dagger')?.name).toBe('Dagger');
  });
});
