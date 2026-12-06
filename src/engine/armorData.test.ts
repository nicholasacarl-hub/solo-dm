/**
 * Armor stats for worn items (SRD 5.2.1 "Armor Class", "Armor" table): numbers stored on an item (an
 * imported magic armor copied from the catalog) win over the catalog and the SRD table, and any equipped
 * item with armor numbers counts as worn armor whatever its category.
 */
import { describe, expect, it } from 'vitest';
import compendiumRaw from '../../public/srd/compendium.json?raw';
import { slugify } from '@/lib/id';
import type { CompendiumEntry, EquipmentOption, InventoryItem } from '@/types';
import {
  armorSlot,
  armorStatsOf,
  isSrdMagicArmorId,
  magicBonus,
  resolveArmor,
  SRD_MAGIC_ARMOR,
  srdMagicArmor,
  unknownArmorWords,
  wornArmor,
  type ArmorStats,
} from './armorData';

const chainMail: EquipmentOption = { id: 'srd:item:chain-mail', name: 'Chain Mail', category: 'armor', armorClass: 16, dexCap: 0, strengthRequirement: 13, stealthDisadvantage: true, armorType: 'heavy' };
const shield: EquipmentOption = { id: 'srd:item:shield', name: 'Shield', category: 'shield', armorClass: 2 };
const item = (patch: Partial<InventoryItem>): InventoryItem => ({ id: 'i1', name: 'Thing', quantity: 1, ...patch });

describe('armorStatsOf (SRD 5.2.1 Armor table)', () => {
  it('copies the numbers an inventory item needs', () => {
    expect(armorStatsOf(chainMail)).toEqual({ kind: 'armor', armorType: 'heavy', baseAc: 16, dexCap: 0, strength: 13, stealthDisadvantage: true });
    expect(armorStatsOf(shield)).toEqual({ kind: 'shield', baseAc: 2, dexCap: 0 });
    expect(armorStatsOf({ id: 'x', name: 'Rope', category: 'gear' })).toBeNull();
    expect(armorStatsOf({ id: 'x', name: 'Odd Armor', category: 'armor' })).toBeNull();
  });
});

describe('resolveArmor and wornArmor', () => {
  const stored = armorStatsOf(chainMail)!;

  it("reads the item's own armor numbers first (no catalog needed: DM tools, other devices)", () => {
    expect(resolveArmor(item({ name: "Warden's Mail", armor: stored }))).toEqual({ ...stored, name: "Warden's Mail" });
    expect(resolveArmor(item({ name: 'Chain Mail' }), [chainMail])?.baseAc).toBe(16);
    expect(resolveArmor(item({ name: 'Chain Mail' }))?.baseAc).toBe(16);
  });

  it('counts an equipped magic armor whatever its category, and leaves its bonus to the engine', () => {
    const mail = item({ name: "Warden's Mail +1", category: 'magic-item', equipped: true, armor: stored, bonuses: { ac: 1 } });
    const { known } = wornArmor([mail, item({ id: 'g', name: 'Lantern', category: 'gear', equipped: true })]);
    expect(known).toHaveLength(1);
    expect(known[0]).toMatchObject({ stats: { baseAc: 16 }, bonus: 0 });
    // Without structured bonuses the name's "+N" still counts, as before.
    expect(wornArmor([item({ name: 'Chain Mail +1', category: 'armor', equipped: true })]).known[0].bonus).toBe(1);
    expect(magicBonus('Chain Mail +2')).toBe(2);
  });

  it('ignores malformed stored numbers', () => {
    const odd = item({ name: 'Chain Mail', category: 'armor', armor: { kind: 'armor', baseAc: Number.NaN, dexCap: 0 } });
    expect(resolveArmor(odd)?.baseAc).toBe(16);
  });
});

describe('SRD magic armor and shields, by compendium id (srd:rule:magic-item-categories-armor)', () => {
  const SRD = JSON.parse(compendiumRaw) as CompendiumEntry[];
  const ENTRY = new Map(SRD.map((e) => [e.id, e]));
  /** An equipped item linked to an SRD entry, with the entry's attunement flag (as inventoryFromEntry copies it). */
  const linked = (slug: string, name?: string, patch: Partial<InventoryItem> = {}): InventoryItem => {
    const entry = ENTRY.get(`srd:magic-item:${slug}`);
    if (!entry) throw new Error(`no SRD entry ${slug}`);
    const requiresAttunement = entry.data?.attunement === true;
    return item({ name: name ?? entry.name, compendiumId: entry.id, category: 'magic-item', magic: true, equipped: true, requiresAttunement, ...patch });
  };
  /** What wornArmor makes of one item: its stats and bonus, 'unknown' (armor the app can't identify), or null. */
  const read = (i: InventoryItem): { stats: ArmorStats; bonus: number } | 'unknown' | null => {
    const { known, unknown } = wornArmor([i]);
    if (unknown.length) return 'unknown';
    return known.length ? { stats: known[0].stats, bonus: known[0].bonus } : null;
  };
  const shieldStats = (name: string): ArmorStats => ({ name, kind: 'shield', baseAc: 2, dexCap: 0 });

  it("has exactly the SRD's 19 entries of category Armor, each with its entry's baseItem and own AC bonus", () => {
    const entries = SRD.filter((e) => e.id.startsWith('srd:magic-item:') && e.data?.category === 'armor');
    expect(entries.map((e) => e.id).sort()).toEqual(Object.keys(SRD_MAGIC_ARMOR).sort());
    expect(entries).toHaveLength(19);
    for (const e of entries) {
      // Each id is its name's slug, so "Elven Chain (Chain Shirt)" finds srd:magic-item:elven-chain by name.
      expect(e.id).toBe(`srd:magic-item:${slugify(e.name)}`);
      expect(SRD_MAGIC_ARMOR[e.id].of).toBe(e.data?.baseItem);
      // "you gain a +1 bonus to Armor Class", never Arrow-Catching Shield's "+2 bonus to Armor Class against ranged…".
      const bonus = /\+(\d+) bonus to Armor Class(?! against)/.exec(e.text);
      expect(SRD_MAGIC_ARMOR[e.id].bonus ?? 0, e.id).toBe(bonus ? Number(bonus[1]) : 0);
    }
  });

  it('reads an id only when the table has it as its own key', () => {
    expect(isSrdMagicArmorId('srd:magic-item:elven-chain')).toBe(true);
    expect(isSrdMagicArmorId('toString')).toBe(false);
    expect(isSrdMagicArmorId('srd:magic-item:cloak-of-protection')).toBe(false);
    expect(isSrdMagicArmorId(undefined)).toBe(false);
    expect(read(item({ name: 'Dragon Scale Mail', compendiumId: 'toString', category: 'magic-item', equipped: true }))).toBeNull();
  });

  it('Dragon Scale Mail is Scale Mail, its +1 counted once attuned (srd:magic-item:dragon-scale-mail; srd:rule:magic-items-attunement)', () => {
    const scale = { kind: 'armor', armorType: 'medium', baseAc: 14, dexCap: 2, stealthDisadvantage: true } as const;
    expect(read(linked('dragon-scale-mail'))).toEqual({ stats: { ...scale, name: 'Dragon Scale Mail' }, bonus: 0 });
    expect(read(linked('dragon-scale-mail', undefined, { attuned: true }))).toEqual({ stats: { ...scale, name: 'Dragon Scale Mail' }, bonus: 1 });
    // One base: a note never changes it ("(Red)" names a dragon).
    const red = linked('dragon-scale-mail', 'Dragon Scale Mail (Red)', { attuned: true });
    expect(read(red)).toEqual({ stats: { ...scale, name: 'Dragon Scale Mail (Red)' }, bonus: 1 });
    // srd:rule:magic-items-wearing-and-wielding-items: "Magic armor must be donned".
    expect(read(linked('dragon-scale-mail', undefined, { attuned: true, equipped: false }))).toBeNull();
  });

  it('counts the +1 of Glamoured Studded Leather, which needs no attunement (srd:magic-item:glamoured-studded-leather)', () => {
    const studded = { kind: 'armor', armorType: 'light', baseAc: 12, dexCap: null, stealthDisadvantage: false } as const;
    expect(read(linked('glamoured-studded-leather'))).toEqual({ stats: { ...studded, name: 'Glamoured Studded Leather' }, bonus: 1 });
    expect(read(linked('glamoured-studded-leather', 'Glamoured Studded Leather (Leather Armor)'))).toEqual({
      stats: { ...studded, name: 'Glamoured Studded Leather (Leather Armor)' },
      bonus: 1,
    });
  });

  it('reads Plate Armor under Armor of Invulnerability, and a Shield under the shields (srd:magic-item:armor-of-invulnerability)', () => {
    expect(read(linked('armor-of-invulnerability', undefined, { attuned: true }))).toEqual({
      stats: { name: 'Armor of Invulnerability', kind: 'armor', armorType: 'heavy', baseAc: 18, dexCap: 0, strength: 15, stealthDisadvantage: true },
      bonus: 0,
    });
    expect(read(linked('sentinel-shield'))).toEqual({ stats: shieldStats('Sentinel Shield'), bonus: 0 });
    expect(read(linked('animated-shield', undefined, { attuned: true }))).toEqual({ stats: shieldStats('Animated Shield'), bonus: 0 });
  });

  it("counts Shield of the Cavalier's +2 once attuned, never Arrow-Catching Shield's ranged-only +2 (srd:magic-item:shield-of-the-cavalier)", () => {
    expect(read(linked('shield-of-the-cavalier'))).toEqual({ stats: shieldStats('Shield of the Cavalier'), bonus: 0 });
    expect(read(linked('shield-of-the-cavalier', undefined, { attuned: true }))).toEqual({ stats: shieldStats('Shield of the Cavalier'), bonus: 2 });
    // srd:magic-item:arrow-catching-shield: "+2 bonus to Armor Class against ranged attack rolls" is conditional.
    expect(read(linked('arrow-catching-shield', undefined, { attuned: true }))).toEqual({ stats: shieldStats('Arrow-Catching Shield'), bonus: 0 });
  });

  it("takes the armor a choice entry's note names, else leaves it unknown (srd:magic-item:dwarven-plate)", () => {
    // "If no type is specified, choose the type or determine it randomly": the DM's to do, no default.
    expect(read(linked('dwarven-plate'))).toBe('unknown');
    expect(read(linked('dwarven-plate', 'Dwarven Plate (Plate)'))).toEqual({
      stats: { name: 'Dwarven Plate (Plate)', kind: 'armor', armorType: 'heavy', baseAc: 18, dexCap: 0, strength: 15, stealthDisadvantage: true },
      bonus: 2,
    });
    expect(read(linked('dwarven-plate', 'Dwarven Plate (Half Plate)'))).toEqual({
      stats: { name: 'Dwarven Plate (Half Plate)', kind: 'armor', armorType: 'medium', baseAc: 15, dexCap: 2, stealthDisadvantage: true },
      bonus: 2,
    });
    expect(read(linked('plate-armor-of-etherealness', undefined, { attuned: true }))).toBe('unknown');
    const ethereal = linked('plate-armor-of-etherealness', 'Plate Armor of Etherealness (Plate Armor)', { attuned: true });
    expect(read(ethereal)).toMatchObject({ stats: { armorType: 'heavy', baseAc: 18 }, bonus: 0 });
  });

  it('counts Elven Chain as trained, as Chain Shirt or Chain Mail by its note (srd:magic-item:elven-chain)', () => {
    expect(read(linked('elven-chain'))).toBe('unknown');
    expect(read(linked('elven-chain', 'Elven Chain (Chain Shirt)'))).toEqual({
      stats: { name: 'Elven Chain (Chain Shirt)', kind: 'armor', armorType: 'medium', baseAc: 13, dexCap: 2, stealthDisadvantage: false, trained: true },
      bonus: 1,
    });
    // Any case; as Chain Mail it keeps the Strength and Stealth of Chain Mail.
    expect(read(linked('elven-chain', 'Elven Chain (chain mail)'))).toEqual({
      stats: { name: 'Elven Chain (chain mail)', kind: 'armor', armorType: 'heavy', baseAc: 16, dexCap: 0, strength: 13, stealthDisadvantage: true, trained: true },
      bonus: 1,
    });
    // A note naming none of its armors is just a note.
    expect(read(linked('elven-chain', 'Elven Chain (Plate Armor)'))).toBe('unknown');
    expect(read(linked('elven-chain', 'Elven Chain (+1)'))).toBe('unknown');
  });

  it('drops the Strength need and Stealth Disadvantage of Mithral Armor (srd:magic-item:mithral-armor)', () => {
    expect(read(linked('mithral-armor', 'Mithral Armor (Plate Armor)'))).toEqual({
      stats: { name: 'Mithral Armor (Plate Armor)', kind: 'armor', armorType: 'heavy', baseAc: 18, dexCap: 0, stealthDisadvantage: false },
      bonus: 0,
    });
    expect(read(linked('mithral-armor', 'Mithral Armor (Splint)'))).toEqual({
      stats: { name: 'Mithral Armor (Splint)', kind: 'armor', armorType: 'heavy', baseAc: 17, dexCap: 0, stealthDisadvantage: false },
      bonus: 0,
    });
    expect(read(linked('mithral-armor'))).toBe('unknown');
    // "Any Medium or Heavy, Except Hide Armor".
    expect(read(linked('mithral-armor', 'Mithral Armor (Hide Armor)'))).toBe('unknown');
  });

  it("counts Demon Armor's +1 once attuned (srd:magic-item:demon-armor)", () => {
    expect(read(linked('demon-armor', 'Demon Armor (Plate Armor)'))).toMatchObject({ stats: { baseAc: 18, strength: 15 }, bonus: 0 });
    expect(read(linked('demon-armor', 'Demon Armor (Plate Armor)', { attuned: true }))).toMatchObject({ stats: { baseAc: 18 }, bonus: 1 });
  });

  it('counts the "+1, +2, or +3" entries as their armor without the +N, which is their rarity\'s (srd:magic-item:shield-1-2-or-3)', () => {
    expect(read(linked('shield-1-2-or-3'))).toEqual({ stats: shieldStats('Shield, +1, +2, or +3'), bonus: 0 });
    expect(read(linked('shield-1-2-or-3', 'Shield, +1, +2, or +3 (+2)'))).toEqual({ stats: shieldStats('Shield, +1, +2, or +3 (+2)'), bonus: 0 });
    expect(read(linked('armor-1-2-or-3'))).toBe('unknown');
    const mail = linked('armor-1-2-or-3', 'Armor, +1, +2, or +3 (Chain Mail)');
    expect(read(mail)).toMatchObject({ stats: { armorType: 'heavy', baseAc: 16, strength: 13 }, bonus: 0 });
  });

  it("uses an item's own armor numbers and bonuses over the table, and reads no name without the id", () => {
    const own = linked('elven-chain', 'Elven Chain', { armor: { kind: 'armor', armorType: 'medium', baseAc: 13, dexCap: 2 }, bonuses: { ac: 1 } });
    expect(srdMagicArmor(own)).toBeNull();
    expect(read(own)).toEqual({ stats: { name: 'Elven Chain', kind: 'armor', armorType: 'medium', baseAc: 13, dexCap: 2 }, bonus: 0 });
    // Own bonuses, which the engine adds itself: the table's bonus isn't added too.
    expect(read(linked('dwarven-plate', 'Dwarven Plate (Plate Armor)', { bonuses: { ac: 2 } }))).toMatchObject({ stats: { baseAc: 18 }, bonus: 0 });
    // Not linked: today's paths (unknown armor; a magic item the tables don't name).
    expect(read(item({ name: 'Elven Chain', category: 'armor', equipped: true }))).toBe('unknown');
    expect(read(item({ name: 'Dragon Scale Mail', category: 'magic-item', equipped: true }))).toBeNull();
  });

  it("takes the table's kind over the item's category, past the categories armor readers skip", () => {
    expect(read(linked('sentinel-shield', undefined, { category: 'armor' }))).toEqual({ stats: shieldStats('Sentinel Shield'), bonus: 0 });
    expect(read(linked('sentinel-shield', undefined, { category: 'gear' }))).toBeNull();
    expect(srdMagicArmor(linked('sentinel-shield', undefined, { category: 'weapon' }))).toBeNull();
    const chain = linked('elven-chain', undefined, { category: 'shield' });
    expect(read(chain)).toBe('unknown');
    expect(srdMagicArmor(chain)).toEqual({ kind: 'armor', stats: null, bonus: 1 });
  });

  it("says how to name an unsettled choice, and keeps the words for armor the app can't identify", () => {
    const warning = (i: InventoryItem) => `AC kept at 12: ${unknownArmorWords(i)} set the AC by hand.`;
    expect(warning(linked('elven-chain'))).toBe(
      'AC kept at 12: Elven Chain can be Chain Mail or Chain Shirt, and its name doesn\'t say which: replace it with one that does, as "Elven Chain (Chain Mail)" or "Elven Chain (Chain Shirt)", or set the AC by hand.',
    );
    expect(unknownArmorWords(linked('dwarven-plate'))).toBe(
      'Dwarven Plate can be Half Plate Armor or Plate Armor, and its name doesn\'t say which: replace it with one that does, as "Dwarven Plate (Half Plate Armor)" or "Dwarven Plate (Plate Armor)", or',
    );
    expect(unknownArmorWords(linked('mithral-armor'))).toBe(
      'Mithral Armor can be any Medium or Heavy armor but Hide Armor, and its name doesn\'t say which: replace it with one that does, as "Mithral Armor (Plate Armor)", or',
    );
    expect(unknownArmorWords(linked('demon-armor'))).toBe(
      'Demon Armor can be any armor, and its name doesn\'t say which: replace it with one that does, as "Demon Armor (Plate Armor)", or',
    );
    // The "+1, +2, or +3" entry is pointed at the SRD's other naming, which counts its +N.
    expect(unknownArmorWords(linked('armor-1-2-or-3'))).toBe(
      'Armor, +1, +2, or +3 can be any armor, and its name doesn\'t say which: replace it with one that does, as "+1 Chain Mail", or',
    );
    // A note that names no armor: the examples are built from the name without it.
    expect(unknownArmorWords(linked('armor-of-resistance', 'Armor of Resistance (Fire)'))).toBe(
      'Armor of Resistance (Fire) can be any armor, and its name doesn\'t say which: replace it with one that does, as "Armor of Resistance (Plate Armor)", or',
    );
    expect(warning(item({ name: 'Dragonhide Coat', category: 'armor', equipped: true }))).toBe(
      "AC kept at 12: Dragonhide Coat's armor stats are unknown, so set the AC by hand.",
    );
  });
});

// srd:rule:armor-one-at-a-time: "A creature can wear only one suit of armor at a time and wield only one Shield at a
// time." armorSlot is the slot the sheet's Equip and the DM's equip (updateItem) both put away by.
describe('armorSlot: the slot an item takes when worn (srd:rule:armor-one-at-a-time)', () => {
  const linked = (slug: string, patch: Partial<InventoryItem> = {}): InventoryItem =>
    item({ name: slug, compendiumId: `srd:magic-item:${slug}`, category: 'magic-item', magic: true, ...patch });

  it('is the kind wornArmor counts the item as once equipped, worn now or not', () => {
    // Own armor numbers, whatever the category.
    expect(armorSlot(item({ name: "Warden's Mail", category: 'magic-item', armor: armorStatsOf(chainMail)! }))).toBe('armor');
    expect(armorSlot(item({ name: 'Bulwark', category: 'other', armor: { kind: 'shield', baseAc: 2, dexCap: 0 }, equipped: true }))).toBe('shield');
    // Named in the SRD tables (no category needed), and a Shield by its name even when tagged armor.
    expect(armorSlot(item({ name: 'Chain Mail' }))).toBe('armor');
    expect(armorSlot(item({ name: 'Plate', category: 'armor' }))).toBe('armor');
    expect(armorSlot(item({ name: 'Shield', category: 'armor' }))).toBe('shield');
    // Any item of category shield, though the tables don't name it.
    expect(armorSlot(item({ name: 'Spiked Shield', category: 'shield' }))).toBe('shield');
  });

  it('reads armor the catalog names, and armor of unknown stats as a suit of armor', () => {
    const coat: EquipmentOption = { id: 'lib:x:item:wyrmhide', name: 'Wyrmhide Coat', category: 'armor', armorClass: 13, armorType: 'medium' };
    expect(armorSlot(item({ name: 'Wyrmhide Coat', category: 'other' }), [coat])).toBe('armor');
    expect(armorSlot(item({ name: 'Wyrmhide Coat', category: 'other' }))).toBeUndefined();
    // Category armor without stats is armor the app can't identify: still a suit.
    expect(armorSlot(item({ name: 'Dragonhide Coat', category: 'armor' }))).toBe('armor');
  });

  it('takes an SRD magic armor by its table: a Shield entry is a Shield whatever its category (srd:rule:magic-item-categories-armor)', () => {
    expect(armorSlot(linked('dragon-scale-mail'))).toBe('armor');
    expect(armorSlot(linked('sentinel-shield', { category: 'armor' }))).toBe('shield');
    // A bare Elven Chain doesn't say which armor it is (srd:magic-item:elven-chain), but it is a suit all the same.
    expect(armorSlot(linked('elven-chain'))).toBe('armor');
    expect(armorSlot(linked('elven-chain', { category: 'shield' }))).toBe('armor');
  });

  it('gives no slot to weapons, gear and magic items the tables and the catalog leave out', () => {
    expect(armorSlot(item({ name: 'Dagger', category: 'weapon', equipped: true }))).toBeUndefined();
    expect(armorSlot(item({ name: 'Chain Mail', category: 'gear' }))).toBeUndefined();
    expect(armorSlot(item({ name: 'Ring of Protection', category: 'magic-item', magic: true }))).toBeUndefined();
    expect(armorSlot(linked('sentinel-shield', { category: 'gear' }))).toBeUndefined();
    expect(armorSlot(item({ name: 'Robe' }))).toBeUndefined();
  });
});
