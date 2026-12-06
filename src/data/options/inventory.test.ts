/**
 * Linking an added item to an SRD magic armor or shield named with its armor in a note, as the SRD writes armor
 * (srd:rule:magic-item-rarity: "+1 Armor (Plate Armor)"): by the entry's id, after the exact links.
 */
import { describe, expect, it } from 'vitest';
import compendiumRaw from '../../../public/srd/compendium.json?raw';
import type { CompendiumEntry } from '@/types';
import { linkInventoryItem, srdArmorWithNote } from './inventory';

const SRD = new Map((JSON.parse(compendiumRaw) as CompendiumEntry[]).map((e) => [e.id, e]));
const get = (id: string) => SRD.get(id);

describe('srdArmorWithNote and linkInventoryItem (srd:rule:magic-item-categories-armor)', () => {
  it('links an SRD magic armor named with a note, with the entry\'s spelling and attunement (srd:magic-item:elven-chain)', () => {
    expect(linkInventoryItem('Elven Chain (Chain Shirt)', 1, [], undefined, undefined, get)).toEqual({
      name: 'Elven Chain (Chain Shirt)',
      quantity: 1,
      compendiumId: 'srd:magic-item:elven-chain',
      magic: true,
      category: 'magic-item',
      requiresAttunement: false,
    });
    // srd:magic-item:dragon-scale-mail: "Requires Attunement"; the note is kept as written, trimmed.
    expect(linkInventoryItem('dragon scale mail (Red)', 2, [], undefined, undefined, get)).toEqual({
      name: 'Dragon Scale Mail (Red)',
      quantity: 2,
      compendiumId: 'srd:magic-item:dragon-scale-mail',
      magic: true,
      category: 'magic-item',
      requiresAttunement: true,
    });
    expect(srdArmorWithNote('Arrow Catching Shield (x)', get)?.name).toBe('Arrow-Catching Shield (x)');
    expect(srdArmorWithNote('Dwarven Plate ( Plate )', get)?.name).toBe('Dwarven Plate (Plate)');
  });

  it('links nothing else: no note, another item, a second note, or no index', () => {
    for (const name of ['Cloak of Protection (worn)', 'Chain Mail (Elven Chain)', 'Elven Chain (Chain Shirt) (+1)', 'Shield (+1)', 'Elven Chain', 'Elven Chain ( )', '(Chain Shirt)']) {
      expect(srdArmorWithNote(name, get), name).toBeNull();
      expect(linkInventoryItem(name, 1, [], undefined, undefined, get), name).toBeNull();
    }
    expect(srdArmorWithNote('Elven Chain (Chain Shirt)', () => undefined)).toBeNull();
    // Callers that pass no lookup by id link exact names only, as before.
    expect(linkInventoryItem('Elven Chain (Chain Shirt)', 1, [])).toBeNull();
  });

  it("a book's entry that wins the bare name doesn't block the SRD's under its noted name", () => {
    const book: CompendiumEntry = {
      id: 'lib:gloam:7',
      sourceId: 'gloam',
      sourceName: 'The Gloamwood Almanac',
      kind: 'magic-item',
      name: 'Elven Chain',
      text: '',
      data: { rarity: 'rare', attunement: false },
    };
    // A by-name lookup that ranks the book's entry first, whatever the name adds.
    const findEntry = () => book;
    expect(linkInventoryItem('Elven Chain', 1, [], findEntry, undefined, get)).toMatchObject({ name: 'Elven Chain', compendiumId: 'lib:gloam:7' });
    expect(linkInventoryItem('Elven Chain (Chain Mail)', 1, [], findEntry, undefined, get)).toMatchObject({
      name: 'Elven Chain (Chain Mail)',
      compendiumId: 'srd:magic-item:elven-chain',
    });
  });
});
