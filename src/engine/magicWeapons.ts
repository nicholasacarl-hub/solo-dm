/**
 * A magic weapon's +N on the hero's sheet attacks (SRD 5.2.1 Magic Items, "Weapon, +1, +2, or +3": "You have a bonus to
 * attack rolls and damage rolls made with this magic weapon."). The +N comes from a book's numbers (`bonuses.attack`
 * and `bonuses.damage`) or from the item's name as the SRD writes it ("+1 Longsword"), and counts on the sheet attack
 * of the same weapon while the item is wielded: equipped, or attuned and not taken off, as for a book item's bonuses
 * (activeBonusItems). Never on a spell attack, and never on a weapon the sheet has no attack for: that one,
 * ammunition, a named weapon's own text (Sun Blade) and the Magic Weapon spell stay the DM's.
 */
import type { Attack, Character, InventoryItem } from '@/types';
import { nameKey } from '@/lib/id';
import { nameWords, sameWords, toInt, withoutNote } from './util';

/** A "+N" in a name: "+" and digits, after the start, a space, "(" or ",", and before the end, a space, ")" or ",". */
const PLUS_TOKEN = /(^|[\s(,])\+(\d+)(?=$|[\s),])/g;

/** "Weapon (Longsword)": the SRD entry's own form for the weapon a "+1 Weapon" is. */
const WEAPON_OF = /^weapon\s*\(([^()]+)\)$/i;

/**
 * The +N a name gives and the weapon it is a magic version of: "+1 Longsword", "Longsword, +1", "Longsword +1",
 * "Longsword (+1)" and "+1 Weapon (Longsword)" are +1 on a Longsword, "+1 Quarterstaff (arcane focus)" on a
 * Quarterstaff. Null unless the name holds exactly one +1, +2 or +3: the SRD's "Weapon, +1, +2, or +3" (its bonus is
 * its rarity's), "+4 Longsword", "Longsword+1", and a +N in a note with other words ("Dagger (+1 vs. Undead)") give
 * nothing.
 */
export function nameWeaponBonus(name: string): { bonus: number; kind: string } | null {
  if (typeof name !== 'string') return null;
  const tokens = [...name.matchAll(PLUS_TOKEN)];
  if (tokens.length !== 1) return null;
  const token = tokens[0];
  const bonus = Number(token[2]);
  if (!Number.isInteger(bonus) || bonus < 1 || bonus > 3) return null;
  let from = (token.index ?? 0) + token[1].length;
  let to = from + 1 + token[2].length;
  // In parentheses: alone, the parentheses go with it; beside other words, it is a condition the app can't judge.
  const open = name.lastIndexOf('(', from);
  if (open >= 0 && name.lastIndexOf(')', from) < open) {
    const close = name.indexOf(')', to);
    if (close < 0 || name.slice(open + 1, close).trim() !== name.slice(from, to)) return null;
    from = open;
    to = close + 1;
  }
  const rest = `${name.slice(0, from)} ${name.slice(to)}`
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*(?=\()/g, ' ')
    .replace(/^\s*,\s*|\s*,\s*$/g, '')
    .trim();
  const kind = (WEAPON_OF.exec(rest)?.[1] ?? withoutNote(rest)).trim();
  return kind ? { bonus, kind } : null;
}

/** An item's attack and damage +N and the weapon they are for; null for an item with neither. */
function itemPlus(item: InventoryItem): { kind: string; attack: number; damage: number } | null {
  const named = nameWeaponBonus(item.name);
  if (item.bonuses) {
    // A book's numbers win over its name, which is then read only for the weapon it names.
    const attack = Math.max(0, toInt(item.bonuses.attack));
    const damage = Math.max(0, toInt(item.bonuses.damage));
    return attack || damage ? { kind: named?.kind ?? withoutNote(item.name), attack, damage } : null;
  }
  return named ? { kind: named.kind, attack: named.bonus, damage: named.bonus } : null;
}

/** Is it a weapon of this attack's kind? The same words, never a looser match ("Crossbow" isn't a Light Crossbow). */
function isFor(kind: string, attack: Attack): boolean {
  return attack.ability !== 'spell' && sameWords(nameWords(kind), nameWords(attack.name));
}

/** Wielded, as an item bonus counts (activeBonusItems): equipped, or attuned and not taken off. */
function wielded(item: InventoryItem): boolean {
  return item.equipped === true || (item.attuned === true && item.equipped !== false);
}

/** SRD 5.2.1 Attunement: "you gain only its nonmagical benefits" without attuning to an item that requires it. */
export function needsAttunement(item: InventoryItem): boolean {
  return item.requiresAttunement === true && item.attuned !== true;
}

export interface WeaponMagicBonus {
  item: InventoryItem;
  /** Added to the attack roll. */
  attack: number;
  /** Added to the damage roll, once (a Critical Hit doubles only the dice). */
  damage: number;
}

/**
 * The magic weapon whose +N this sheet attack counts: the best wielded one of its kind (the higher attack bonus, then
 * the higher damage bonus, then the first on the sheet). An attack is made with one weapon, so copies never add up.
 */
export function weaponMagicBonus(c: Character, attack: Attack): WeaponMagicBonus | null {
  if (attack.ability === 'spell') return null;
  let best: WeaponMagicBonus | null = null;
  for (const item of c.inventory) {
    const plus = itemPlus(item);
    if (!plus || !isFor(plus.kind, attack) || !wielded(item) || needsAttunement(item)) continue;
    if (!best || plus.attack > best.attack || (plus.attack === best.attack && plus.damage > best.damage)) {
      best = { item, attack: plus.attack, damage: plus.damage };
    }
  }
  return best;
}

/** Where an item's attack and damage +N stands on this sheet, for its tag and the player's line. */
export type WeaponBonusState =
  | { state: 'counted'; attack: Attack }
  | { state: 'not-wielded'; attack: Attack }
  | { state: 'needs-attunement'; attack: Attack }
  | { state: 'outranked'; attack: Attack; by: WeaponMagicBonus }
  /** A book's numbers for a weapon the sheet has no attack for: the DM adds them. */
  | { state: 'no-attack' };

/**
 * An item's attack and damage +N on this sheet, with the numbers it gives: counted on the attack of its weapon; for
 * that attack but not counted now (another one would count instead, whatever this one's state; else not attuned, or
 * not wielded); or a book's numbers with no attack of its weapon on the sheet. Null for an item with no such +N, for a
 * book's numbers with no sheet attack on an item that needs an attunement it lacks, and for a name's +N no sheet attack
 * is for (a "+1 Shield" or "+1 Chain Mail", whose +1 goes to the AC).
 */
export function weaponBonusState(c: Character, item: InventoryItem): (WeaponBonusState & { bonus: { attack: number; damage: number } }) | null {
  const plus = itemPlus(item);
  if (!plus) return null;
  const bonus = { attack: plus.attack, damage: plus.damage };
  const attack = c.attacks.find((a) => isFor(plus.kind, a));
  if (!attack) return item.bonuses && !needsAttunement(item) ? { state: 'no-attack', bonus } : null;
  // What the attack would count with this one wielded and attuned: one that another still beats is outranked, since
  // equipping or attuning it wouldn't count it.
  const ready = { ...c, inventory: c.inventory.map((i) => (i.id === item.id ? { ...i, equipped: true, attuned: true } : i)) };
  const counted = weaponMagicBonus(ready, attack);
  // Another entry of the same weapon and numbers is a copy of the counted one, not a lesser weapon.
  const copy = counted && nameKey(counted.item.name) === nameKey(item.name) && counted.attack === plus.attack && counted.damage === plus.damage;
  if (counted && counted.item.id !== item.id && !copy) return { state: 'outranked', attack, by: counted, bonus };
  if (needsAttunement(item)) return { state: 'needs-attunement', attack, bonus };
  if (!wielded(item)) return { state: 'not-wielded', attack, bonus };
  return { state: 'counted', attack, bonus };
}

/** The sheet attack a magic weapon's name is for ("+1 Longsword" → the Longsword attack), or undefined. */
export function attackForWeaponName(c: Character, name: string): Attack | undefined {
  const named = nameWeaponBonus(name);
  return named ? c.attacks.find((a) => isFor(named.kind, a)) : undefined;
}
