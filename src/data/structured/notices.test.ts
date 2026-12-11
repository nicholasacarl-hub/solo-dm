/**
 * The review's name-collision notice (spec §3.9.2): what accepting a record that shares an SRD name does,
 * by kind. Invented names only.
 */
import { describe, expect, it } from 'vitest';
import { SRD_SOURCE_ID, type StructuredKind } from '@/types';
import { nameNotices, noticeIndex } from './notices';

const index = noticeIndex([
  { sourceId: SRD_SOURCE_ID, sourceName: 'SRD 5.2.1', name: 'Lamp Warden', kind: 'class' },
  { sourceId: SRD_SOURCE_ID, sourceName: 'SRD 5.2.1', name: 'Wick Oath', kind: 'subclass' },
  { sourceId: SRD_SOURCE_ID, sourceName: 'SRD 5.2.1', name: 'Mothfolk', kind: 'species' },
  { sourceId: SRD_SOURCE_ID, sourceName: 'SRD 5.2.1', name: 'Lamp Ward', kind: 'feat' },
  { sourceId: SRD_SOURCE_ID, sourceName: 'SRD 5.2.1', name: 'Gloom Drake', kind: 'monster' },
]);
const notice = (kind: StructuredKind, name: string, format: string, extra: Record<string, unknown> = {}) =>
  nameNotices({ kind, name, sourceId: 'gloam', data: { format, ...extra } }, index).find((w) => w.code === 'name-collision')?.message ?? '';

describe('nameNotices: a name the engine treats specially', () => {
  const engineNotices = (kind: StructuredKind, name: string, extra: Record<string, unknown> = {}) =>
    nameNotices({ kind, name, sourceId: 'gloam', data: { format: '2024', ...extra } }, index).filter((w) => w.code === 'engine-name');

  it("warns for a feat named Alert or Tough, not for a species trait or class feature of the name, which the feat's numbers never reach", () => {
    expect(engineNotices('feat', 'Alert').map((w) => w.message)).toEqual([
      "The app gives a feat named “Alert” the SRD Alert's automatic effect. Rename this one if it works differently.",
    ]);
    // Tough isn't an SRD feat: the notice says what the app counts.
    expect(engineNotices('feat', 'Tough').map((w) => w.message)).toEqual([
      "The app gives a feat named “Tough” the Tough feat's Hit Points (twice the level when it's taken, then 2 a level). Rename this one if it works differently.",
    ]);
    for (const name of ['Alert', 'Tough']) {
      expect(engineNotices('species', 'Lantern Folk', { traits: [{ name, description: 'Invented.' }] }), name).toEqual([]);
      expect(engineNotices('class', 'Lamp Keeper', { features: [{ name, level: 1, description: 'Invented.' }] }), name).toEqual([]);
    }
    // Another name the engine reads on any feature still warns on a part.
    expect(engineNotices('class', 'Lamp Keeper', { features: [{ name: 'Improved Critical', level: 3, description: 'Invented.' }] }).map((w) => w.message)).toEqual([
      "The app gives anything named “Improved Critical” the SRD Improved Critical's automatic effect. Rename this one if it works differently.",
    ]);
  });

  it("warns for the four names whose Advantage the app applies, not for a trait it only notes, nor for an older edition's own Danger Sense or Remarkable Athlete (srd:species:gnome; srd:rule:barbarian-danger-sense; srd:rule:barbarian-feral-instinct; srd:rule:fighter-champion-remarkable-athlete; srd:species:elf)", () => {
    const says = (name: string) => `The app gives anything named “${name}” the SRD ${name}'s automatic effect. Rename this one if it works differently.`;
    const messages = (kind: StructuredKind, name: string, extra: Record<string, unknown>) => engineNotices(kind, name, extra).map((w) => w.message);
    expect(messages('species', 'Lantern Folk', { traits: [{ name: 'Gnomish Cunning', description: 'Invented.' }] })).toEqual([says('Gnomish Cunning')]);
    for (const name of ['Danger Sense', 'Feral Instinct', 'Remarkable Athlete']) {
      expect(messages('class', 'Lamp Keeper', { features: [{ name, level: 2, description: 'Invented.' }] }), name).toEqual([says(name)]);
    }
    expect(messages('species', 'Lantern Folk', { traits: [{ name: 'Fey Ancestry', description: 'Invented.' }] })).toEqual([]);
    // An older edition's class or subclass keeps its own two (the app gives them nothing); its Feral Instinct reads the
    // same in either edition, and anything else of the name, an older book's feat included, gets the effect.
    const older = [{ name: 'Danger Sense', level: 2, description: 'Invented.' }, { name: 'Feral Instinct', level: 7, description: 'Invented.' }];
    expect(messages('class', 'Lamp Keeper', { format: '2014', features: older })).toEqual([says('Feral Instinct')]);
    expect(messages('subclass', 'Lamp Champion', { format: '2014', features: [{ name: 'Remarkable Athlete', level: 7, description: 'Invented.' }] })).toEqual([]);
    expect(messages('feat', 'Danger Sense', { format: '2014' })).toEqual([says('Danger Sense')]);
  });
});

describe('nameNotices: a record named like an SRD entry', () => {
  const RULE = "If its Edition is 2024, the lists a player chooses from show it in place of the SRD's.";

  it('says what a 2024 option does in the lists a player chooses from', () => {
    expect(notice('class', 'Lamp Warden', '2024')).toBe(
      `The SRD also has a class called “Lamp Warden”. Once you accept this one, combat and the DM use this book's version when they look that name up. ${RULE} Both stay in the Library.`,
    );
    for (const kind of ['subclass', 'species', 'feat'] as const) expect(notice(kind, { subclass: 'Wick Oath', species: 'Mothfolk', feat: 'Lamp Ward' }[kind], '2014')).toContain(RULE);
  });

  it('stays true when review changes the Edition or a feat’s category (the notice is kept as written)', () => {
    expect(notice('class', 'Lamp Warden', '2014')).toBe(notice('class', 'Lamp Warden', '2024'));
    expect(notice('feat', 'Lamp Ward', '2024', { category: 'general' })).toBe(notice('feat', 'Lamp Ward', '2014', { category: 'origin' }));
  });

  it('says nothing about lists for a kind no list offers (a monster)', () => {
    const text = notice('monster', 'Gloom Drake', '2024');
    expect(text).toContain('combat and the DM use this book');
    expect(text).not.toContain('lists');
  });
});
