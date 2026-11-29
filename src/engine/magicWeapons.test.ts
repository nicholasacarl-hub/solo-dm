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
    expect(nameWeaponBonus('Weapon, +1 (Longsword)')).toEqual({ bonus: 1, kind: 'Longsword' });
    expect(nameWeaponBonus('+1 Quarterstaff (arcane focus)')).toEqual({ bonus: 1, kind: 'Quarterstaff' });
    expect(nameWeaponBonus('Longsword, +1 (Frostbite)')).toEqual({ bonus: 1, kind: 'Longsword' });
    expect(nameWeaponBonus('Sling Bullet +1')).toEqual({ bonus: 1, kind: 'Sling Bullet' });
  });

  it('gives nothing for a name whose bonus it can\'t tell (srd:magic-item:weapon-1-2-or-3: "The bonus is determined by the weapon\'s rarity")', () => {
    for (const name of ['Weapon, +1, +2, or +3', 'Ammunition, +1, +2, or +3', '+1 Longsword (+3 vs. Constructs)', 'Dagger (+1 vs. Undead)', '+4 Longsword', 'Longsword+1', 'Longsword', '+1', 'Dagger of Venom']) {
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

  it('counts it only while wielded: equipped, or attuned and not put away (srd:rule:magic-items-wearing-and-wielding-items: "A weapon must be held.")', () => {
    const carried = mira(item('+1 Dagger'));
    expect(weaponMagicBonus(carried, dagger(carried))).toBeNull();
    expect(attackBonus(carried, dagger(carried))).toBe(4);
    const putAway = mira(item('+1 Dagger', { equipped: false, attuned: true }));
    expect(weaponMagicBonus(putAway, dagger(putAway))).toBeNull();
    const attuned = mira(item('+1 Dagger', { attuned: true }));
    expect(weaponMagicBonus(attuned, dagger(attuned))?.attack).toBe(1);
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
    // The same to-hit bonus: the one with the higher damage bonus, whatever comes first on the sheet.
    const uneven = mira(item('Dagger, +2', { id: 'book', equipped: true, bonuses: { attack: 2, damage: 1 } }), item('+2 Dagger', { id: 'name', equipped: true }));
    expect(weaponMagicBonus(uneven, dagger(uneven))).toMatchObject({ item: { id: 'name' }, attack: 2, damage: 2 });
  });

  it("takes a book's numbers over the name, attack and damage apart, for the weapon its name says", () => {
    const sword = { ...sampleCharacter(), attacks: [longsword], inventory: [item('+2 Longsword', { equipped: true, bonuses: { attack: 2, damage: 1 } })] };
    expect(weaponMagicBonus(sword, longsword)).toMatchObject({ attack: 2, damage: 1 });
    expect(attackDamageExpression(sword, longsword)).toBe('1d8');
    expect(attackDamageExpression({ ...sword, inventory: [] }, longsword)).toBe('1d8-1');
    // A book's weapon not named after its weapon (Ember Blade) has no sheet attack the app can tell it is for.
    const ember = { ...sword, inventory: [item('Ember Blade', { equipped: true, bonuses: { attack: 1, damage: 1 } })] };
    expect(weaponMagicBonus(ember, longsword)).toBeNull();
  });

  it('matches the weapon by its words only: plural-insensitive, never a looser match', () => {
    const daggers = mira(item('+1 Daggers', { equipped: true }));
    expect(weaponMagicBonus(daggers, dagger(daggers))?.attack).toBe(1);
    const ranged = { ...sampleCharacter(), attacks: [crossbow], inventory: [item('+1 Crossbow', { equipped: true })] };
    expect(weaponMagicBonus(ranged, crossbow)).toBeNull();
    const light = { ...ranged, inventory: [item('Light Crossbow +1', { equipped: true })] };
    expect(weaponMagicBonus(light, crossbow)?.attack).toBe(1);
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

  it("a book's numbers with no sheet attack of their weapon are the DM's; a name's +N no attack is for is no weapon's", () => {
    const ember = item('Ember Blade', { bonuses: { attack: 1, damage: 1 } });
    expect(weaponBonusState(mira(ember), ember)).toEqual({ state: 'no-attack', bonus: { attack: 1, damage: 1 } });
    // srd:rule:magic-item-categories names "+1 Leather Armor, +1 Shield": their +1 goes to the AC.
    for (const name of ['+1 Shield', '+1 Chain Mail', 'Wand of the War Mage, +1', 'Ring of Protection +1', '+1 Greataxe']) {
      const thing = item(name, { equipped: true });
      expect(weaponBonusState(mira(thing), thing), name).toBeNull();
    }
  });
});

describe('attackForWeaponName', () => {
  it('finds the sheet attack a magic weapon\'s name is for', () => {
    const c = mira();
    expect(attackForWeaponName(c, '+1 Dagger')?.name).toBe('Dagger');
    expect(attackForWeaponName(c, 'Dagger, +2')?.name).toBe('Dagger');
    expect(attackForWeaponName(c, '+1 Longsword')).toBeUndefined();
    expect(attackForWeaponName(c, 'Dagger')).toBeUndefined();
  });
});
