/**
 * Armor reference data (SRD 5.2.1 "Armor" table) and helpers to resolve worn items to armor stats.
 * The catalog passed in by callers (BuilderData.equipment) wins; this table is the fallback.
 * SRD 5.2.1 magic armor and shields count as the armor they are made of, by compendium id (SRD_MAGIC_ARMOR).
 */
import type { EquipmentOption, InventoryItem, ItemArmorStats } from '@/types';
import { needsAttunement } from './magicWeapons';
import { noteOf, withoutNote } from './util';

export type ArmorType = 'light' | 'medium' | 'heavy';

/**
 * Armor numbers (base AC and DEX cap; a shield's bonus) with the armor's name. `trained`: the wearer counts as trained
 * with it whatever the training (srd:magic-item:elven-chain).
 */
export type ArmorStats = ItemArmorStats & { name: string; trained?: true };

const light = (name: string, baseAc: number, stealth = false): ArmorStats => ({
  name,
  kind: 'armor',
  armorType: 'light',
  baseAc,
  dexCap: null,
  stealthDisadvantage: stealth,
});
const medium = (name: string, baseAc: number, stealth = false): ArmorStats => ({
  name,
  kind: 'armor',
  armorType: 'medium',
  baseAc,
  dexCap: 2,
  stealthDisadvantage: stealth,
});
const heavy = (name: string, baseAc: number, strength?: number): ArmorStats => ({
  name,
  kind: 'armor',
  armorType: 'heavy',
  baseAc,
  dexCap: 0,
  strength,
  stealthDisadvantage: true,
});

export const SRD_ARMOR: readonly ArmorStats[] = [
  light('Padded Armor', 11, true),
  light('Leather Armor', 11),
  light('Studded Leather Armor', 12),
  medium('Hide Armor', 12),
  medium('Chain Shirt', 13),
  medium('Scale Mail', 14, true),
  medium('Breastplate', 14),
  medium('Half Plate Armor', 15, true),
  heavy('Ring Mail', 14),
  heavy('Chain Mail', 16, 13),
  heavy('Splint Armor', 17, 15),
  heavy('Plate Armor', 18, 15),
];

const SHIELD: ArmorStats = { name: 'Shield', kind: 'shield', baseAc: 2, dexCap: 0 };

/** SRD 5.2.1 armor plus the Shield. */
export const SRD_ARMOR_AND_SHIELD: readonly ArmorStats[] = [...SRD_ARMOR, SHIELD];

/** "+1 Chain Mail" / "Chain mail +2" -> 1 / 2. */
export function magicBonus(name: string): number {
  const match = /(?:^|[\s(])\+([1-3])(?=$|[\s)])/.exec(name);
  return match ? Number(match[1]) : 0;
}

/** Comparison key that ignores case, punctuation, a "+N" bonus and the word "armor". */
function armorKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/(?:^|\s)\+[1-3](?=$|\s)/g, ' ')
    .replace(/\barmou?r\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * The armor numbers of a catalog option (armor or shield), as copied onto an inventory item so AC works
 * without the catalog (DM tools, other devices). Null for anything else, or armor without an AC.
 */
export function armorStatsOf(option: EquipmentOption): ItemArmorStats | null {
  if (option.category !== 'armor' && option.category !== 'shield') return null;
  if (option.category === 'shield') return { kind: 'shield', baseAc: option.armorClass ?? 2, dexCap: 0 };
  if (option.armorClass === undefined) return null;
  const dexCap =
    option.dexCap !== undefined ? option.dexCap : option.armorType === 'heavy' ? 0 : option.armorType === 'medium' ? 2 : null;
  const stats: ItemArmorStats = {
    kind: 'armor',
    armorType: option.armorType ?? (dexCap === 0 ? 'heavy' : dexCap === null ? 'light' : 'medium'),
    baseAc: option.armorClass,
    dexCap,
  };
  if (option.strengthRequirement !== undefined) stats.strength = option.strengthRequirement;
  if (option.stealthDisadvantage !== undefined) stats.stealthDisadvantage = option.stealthDisadvantage;
  return stats;
}

function fromCatalog(option: EquipmentOption): ArmorStats | null {
  const stats = armorStatsOf(option);
  return stats ? { name: option.name, ...stats } : null;
}

/** Numbers stored on the item (structured imports) win; anything malformed is ignored. */
function fromItem(item: InventoryItem): ArmorStats | null {
  const armor = item.armor;
  if (!armor || (armor.kind !== 'armor' && armor.kind !== 'shield') || !Number.isFinite(armor.baseAc)) return null;
  return { ...armor, name: item.name };
}

/**
 * Armor stats for an inventory item: the numbers stored on the item, then the catalog by compendium id,
 * the catalog by name, then the SRD table (SRD 5.2.1 "Armor").
 */
export function resolveArmor(item: InventoryItem, catalog: readonly EquipmentOption[] = []): ArmorStats | null {
  const own = fromItem(item);
  if (own) return own;
  const byId = item.compendiumId ? catalog.find((o) => o.id === item.compendiumId) : undefined;
  const fromId = byId ? fromCatalog(byId) : null;
  if (fromId) return fromId;
  const key = armorKey(item.name);
  if (!key) return null;
  for (const option of catalog) {
    if (armorKey(option.name) === key) {
      const stats = fromCatalog(option);
      if (stats) return stats;
    }
  }
  return SRD_ARMOR_AND_SHIELD.find((a) => armorKey(a.name) === key) ?? null;
}

export interface WornArmor {
  item: InventoryItem;
  stats: ArmorStats;
  /**
   * Magic +N bonus parsed from the item name, or an SRD magic armor's own AC bonus (srdMagicArmor); 0 for items with
   * structured `bonuses`, which the engine adds itself.
   */
  bonus: number;
}

const MAYBE_ARMOR = new Set(['armor', 'shield', 'magic-item', 'other']);

/** SRD 5.2.1 baseItem texts that leave the armor to choose (srd:rule:magic-item-categories-armor). */
const ANY_ARMOR = 'Any Light, Medium, or Heavy';
const MEDIUM_OR_HEAVY = 'Any Medium or Heavy, Except Hide Armor';

/** An SRD magic armor: `of` its entry's baseItem, `bonus` its own AC bonus, and what it changes in its armor. */
interface SrdMagicArmorRow {
  of: string;
  bonus?: number;
  /** srd:magic-item:mithral-armor: no Strength requirement and no Stealth Disadvantage. */
  mithral?: true;
  /** srd:magic-item:elven-chain: "You are considered trained with this armor". */
  trained?: true;
}

/**
 * The SRD 5.2.1 magic armor and shields (category Armor), by compendium id: the armor each is made of, verbatim
 * from its entry's baseItem, and its own AC bonus ("While wearing this armor, you gain a +1 bonus to Armor Class").
 * None counts Arrow-Catching Shield's +2, which is only "against ranged attack rolls", or the "+1, +2, or +3"
 * entries' bonus, which is their rarity's: an item doesn't store it.
 */
export const SRD_MAGIC_ARMOR: Readonly<Record<string, SrdMagicArmorRow>> = {
  'srd:magic-item:adamantine-armor': { of: MEDIUM_OR_HEAVY },
  'srd:magic-item:animated-shield': { of: 'Shield' },
  'srd:magic-item:armor-1-2-or-3': { of: ANY_ARMOR },
  'srd:magic-item:armor-of-invulnerability': { of: 'Plate Armor' },
  'srd:magic-item:armor-of-resistance': { of: ANY_ARMOR },
  'srd:magic-item:armor-of-vulnerability': { of: ANY_ARMOR },
  'srd:magic-item:arrow-catching-shield': { of: 'Shield' },
  'srd:magic-item:demon-armor': { of: ANY_ARMOR, bonus: 1 },
  'srd:magic-item:dragon-scale-mail': { of: 'Scale Mail', bonus: 1 },
  'srd:magic-item:dwarven-plate': { of: 'Half Plate Armor or Plate Armor', bonus: 2 },
  'srd:magic-item:elven-chain': { of: 'Chain Mail or Chain Shirt', bonus: 1, trained: true },
  'srd:magic-item:glamoured-studded-leather': { of: 'Studded Leather Armor', bonus: 1 },
  'srd:magic-item:mithral-armor': { of: MEDIUM_OR_HEAVY, mithral: true },
  'srd:magic-item:plate-armor-of-etherealness': { of: 'Half Plate Armor or Plate Armor' },
  'srd:magic-item:sentinel-shield': { of: 'Shield' },
  'srd:magic-item:shield-1-2-or-3': { of: 'Shield' },
  'srd:magic-item:shield-of-missile-attraction': { of: 'Shield' },
  'srd:magic-item:shield-of-the-cavalier': { of: 'Shield', bonus: 2 },
  'srd:magic-item:spellguard-shield': { of: 'Shield' },
};

/** One of SRD_MAGIC_ARMOR's ids (its own keys only: "toString" isn't one). */
export function isSrdMagicArmorId(id: unknown): id is string {
  return typeof id === 'string' && Object.hasOwn(SRD_MAGIC_ARMOR, id);
}

/** The armors (or the Shield) a baseItem allows, from the SRD tables. */
function basesOf(of: string): readonly ArmorStats[] {
  if (of === 'Shield') return [SHIELD];
  if (of === ANY_ARMOR) return SRD_ARMOR;
  if (of === MEDIUM_OR_HEAVY) return SRD_ARMOR.filter((a) => a.armorType !== 'light' && a.name !== 'Hide Armor');
  return of.split(' or ').flatMap((name) => SRD_ARMOR.filter((a) => a.name === name));
}

/**
 * An item linked to an SRD magic armor or shield (by its compendium id, never by its name), worn as the armor it is
 * made of (srd:rule:magic-item-categories-armor: "An item in the Armor category is typically a magical version of
 * armor"): `kind` its table's (a Shield whatever the item's category), `stats` that armor's numbers named after the
 * item, and `bonus` the entry's own AC bonus. An entry of one armor is that armor ("Dragon Scale Mail (Red)" is Scale
 * Mail); one with a choice is the armor its name's note names ("Elven Chain (Chain Shirt)", as the SRD writes "+1
 * Armor (Plate Armor)"), else `stats` is null: "If no type is specified, choose the type or determine it randomly",
 * which is the DM's to do. Null for an item with armor numbers of its own (they win), one of a category the armor
 * readers skip (gear, a weapon), or any other id.
 */
export function srdMagicArmor(
  item: InventoryItem,
): { kind: ArmorStats['kind']; stats: ArmorStats | null; bonus: number } | null {
  if (fromItem(item) || (item.category !== undefined && !MAYBE_ARMOR.has(item.category))) return null;
  if (!isSrdMagicArmorId(item.compendiumId)) return null;
  const row = SRD_MAGIC_ARMOR[item.compendiumId];
  const bases = basesOf(row.of);
  const note = noteOf(item.name);
  const base = bases.length === 1 ? bases[0] : bases.find((b) => note !== null && armorKey(b.name) === armorKey(note));
  const found = { kind: bases[0].kind, bonus: row.bonus ?? 0 };
  if (!base) return { ...found, stats: null };
  let stats: ArmorStats = { ...base, name: item.name };
  if (row.mithral) {
    // "If the armor normally imposes Disadvantage on Dexterity (Stealth) checks or has a Strength requirement, the
    // mithral version of the armor doesn't." Its category, AC and the training it needs stay the armor's.
    const { strength: _strength, ...rest } = stats;
    stats = { ...rest, stealthDisadvantage: false };
  }
  if (row.trained) stats = { ...stats, trained: true };
  return { ...found, stats };
}

/**
 * Equipped items that are armor or a shield (weapons, gear and tools never count, unless the item
 * carries armor numbers of its own: magic armor whatever its category). `unknown` lists equipped items
 * categorized as armor whose stats couldn't be found, and SRD magic armor whose name doesn't say which of
 * its entry's armors it is (srdMagicArmor). An SRD magic armor's own bonus is its `bonus`, and counts only
 * once attuned when it requires that (srd:rule:magic-items-attunement: "you gain only its nonmagical benefits").
 */
export function wornArmor(
  items: readonly InventoryItem[],
  catalog: readonly EquipmentOption[] = [],
): { known: WornArmor[]; unknown: InventoryItem[] } {
  const known: WornArmor[] = [];
  const unknown: InventoryItem[] = [];
  for (const item of items) {
    if (!item.equipped) continue;
    const own = fromItem(item);
    if (!own && item.category !== undefined && !MAYBE_ARMOR.has(item.category)) continue;
    const srd = srdMagicArmor(item);
    if (srd) {
      const bonus = item.bonuses || needsAttunement(item) ? 0 : srd.bonus;
      if (srd.stats) known.push({ item, stats: srd.stats, bonus });
      else unknown.push(item);
      continue;
    }
    // Any equipped shield works like a Shield even when its name isn't in the tables ("Spiked Shield").
    const stats = own ?? resolveArmor(item, catalog) ?? (item.category === 'shield' ? { ...SHIELD, name: item.name } : null);
    if (stats) known.push({ item, stats, bonus: item.bonuses ? 0 : magicBonus(item.name) });
    else if (item.category === 'armor') unknown.push(item);
  }
  return { known, unknown };
}

/**
 * The slot an item takes when worn (srd:rule:armor-one-at-a-time: "A creature can wear only one suit of armor at a time
 * and wield only one Shield at a time"): the kind wornArmor counts it as once equipped, 'armor' for armor of unknown
 * stats, else undefined. So an item's own armor numbers, an SRD magic armor by its table (a Shield entry is a Shield
 * whatever its category), armor named in the catalog or the SRD tables, and any item of category shield take one.
 * One rule for the sheet's Equip and the engine's updateItem.
 */
export function armorSlot(item: InventoryItem, catalog: readonly EquipmentOption[] = []): ArmorStats['kind'] | undefined {
  const { known, unknown } = wornArmor([{ ...item, equipped: true }], catalog);
  if (known.length) return known[0].stats.kind;
  return unknown.length ? 'armor' : undefined;
}

/**
 * Why armor the app can't identify keeps the AC, for a warning that goes on "… set the AC by hand.": "Dragonhide
 * Coat's armor stats are unknown, so", or, for an SRD magic armor whose name doesn't say which of its entry's armors
 * it is, the choice and how to name it: "Elven Chain can be Chain Mail or Chain Shirt, and its name doesn't say
 * which: replace it with one that does, as "Elven Chain (Chain Mail)" or "Elven Chain (Chain Shirt)", or".
 */
export function unknownArmorWords(item: InventoryItem): string {
  const srd = srdMagicArmor(item);
  if (!srd || srd.stats || !isSrdMagicArmorId(item.compendiumId)) return `${item.name}'s armor stats are unknown, so`;
  const { of } = SRD_MAGIC_ARMOR[item.compendiumId];
  const name = withoutNote(item.name);
  const choices =
    of === ANY_ARMOR ? 'any armor' : of === MEDIUM_OR_HEAVY ? 'any Medium or Heavy armor but Hide Armor' : of;
  // The "+1, +2, or +3" entry is better named the SRD's other way, which counts its +N ("+1 Chain Mail").
  const examples =
    item.compendiumId === 'srd:magic-item:armor-1-2-or-3'
      ? ['+1 Chain Mail']
      : of.startsWith('Any ')
        ? [`${name} (Plate Armor)`]
        : of.split(' or ').map((armor) => `${name} (${armor})`);
  const as = examples.map((e) => `"${e}"`).join(' or ');
  return `${item.name} can be ${choices}, and its name doesn't say which: replace it with one that does, as ${as}, or`;
}
