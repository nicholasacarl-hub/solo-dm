/**
 * A hero's imported classes' and subclasses' editions (data/options/editions.ts), which the engine's class rules read:
 * kept in step with the option's own record, never taken from another book's option of the name; and Draconic
 * Resilience's Hit Points owed once a 2024 book's Sorcerer plays by the SRD's rules (SRD 5.2.1 Draconic Sorcery).
 * Invented books only.
 */
import { describe, expect, it } from 'vitest';
import { sampleCharacter } from '@/test/fixtures';
import { EXPECTED_MERGED, importedRef } from '@/test/structuredFixtures';
import type { Character, ClassLevel, ClassOption, OptionSource, PlayerRollRequest, SourceFormat, SubclassOption } from '@/types';
import { levelUp } from '@/engine/progression';
import { rollSituation } from '@/engine/situation';
import { hitPointsOwedForEditions, withClassEditions } from './editions';

const wick = EXPECTED_MERGED.classes.find((c) => c.id === 'lib:gloam:class:wickwright') as ClassOption;
const fingerprint = wick.features.find((f) => f.ref?.bookFingerprint)?.ref?.bookFingerprint as string;
/** The SRD Fighter, and the book's Ember Warden attached to it (the book's subclasses live in their class's list). */
const fighter = EXPECTED_MERGED.classes.find((c) => c.id === 'srd:class:fighter') as ClassOption;
const ember = fighter.subclasses.find((s) => s.id === 'lib:gloam:subclass:ember-warden') as SubclassOption;
/** The book's subclass on the SRD Fighter: an option-level ref (importedRef's defaults name Ember Warden). */
const warden = (format?: SourceFormat): Partial<ClassLevel> => ({
  subclass: 'Ember Warden',
  subclassId: ember.id,
  subclassRef: { ...importedRef({ part: undefined, bookFingerprint: fingerprint }), ...(format ? { format } : {}) },
});
const entry = (format?: SourceFormat, patch: Partial<ClassLevel> = {}): ClassLevel => ({
  classId: wick.id,
  name: 'Wickwright',
  level: 2,
  hitDie: 8,
  casterType: 'half',
  ref: { ...importedRef({ entryId: wick.id, kind: 'class', entryName: 'Wickwright', part: undefined, bookFingerprint: fingerprint }), ...(format ? { format } : {}) },
  ...patch,
});
const hero = (...classes: ClassLevel[]): Character => ({ ...sampleCharacter(), classes: [{ classId: 'srd:class:fighter', name: 'Fighter', level: 1, hitDie: 10, casterType: 'none' }, ...classes] });
const of = (book: ClassOption, sourceId: string, format: SourceFormat, bookFingerprint: string): ClassOption => ({
  ...book,
  id: `lib:${sourceId}:class:wickwright`,
  source: { ...(book.source as OptionSource), sourceId, format },
  features: book.features.map((f) => ({ ...f, ...(f.ref ? { ref: { ...f.ref, sourceId, bookFingerprint } } : {}) })),
});

describe('withClassEditions', () => {
  it("records each imported class's edition from its own record: a hero made before refs did, an Edition changed in review", () => {
    expect(wick.source?.format).toBe('2024');
    expect(withClassEditions(hero(entry()), EXPECTED_MERGED.classes).classes[1].ref?.format).toBe('2024');
    expect(withClassEditions(hero(entry('2014')), EXPECTED_MERGED.classes).classes[1].ref?.format).toBe('2024');
    const older = { ...wick, source: { ...(wick.source as OptionSource), format: '2014' as const } };
    expect(withClassEditions(hero(entry('2024')), [older]).classes[1].ref?.format).toBe('2014');
  });

  it("never takes another book's class of the name: a class whose book is off or gone keeps what it has", () => {
    // The hero's book is off; another book's Wickwright, in another edition, is on.
    const otherBook = of(wick, 'ember', '2014', 'fp-ember');
    for (const format of ['2024', '2014'] as const) {
      const kept = hero(entry(format));
      expect(withClassEditions(kept, [otherBook])).toBe(kept);
    }
    // Nor fill a missing one from it.
    const unknown = hero(entry());
    expect(withClassEditions(unknown, [otherBook])).toBe(unknown);
  });

  it("fills a missing edition from a copy of the same book's text (moved to another device), never overwrites one", () => {
    const moved = of(wick, 'g2', '2024', fingerprint);
    expect(withClassEditions(hero(entry()), [moved]).classes[1].ref?.format).toBe('2024');
    const recorded = hero(entry('2014'));
    expect(withClassEditions(recorded, [moved])).toBe(recorded);
  });

  it('returns the same character when nothing changes', () => {
    const current = hero(entry('2024'));
    expect(withClassEditions(current, EXPECTED_MERGED.classes)).toBe(current);
  });
});

describe("withClassEditions: a book's subclass, whose edition the engine reads (srd:rule:fighter-champion-remarkable-athlete)", () => {
  /** The SRD Fighter 3 with the book's Ember Warden: the hero's only imported option. */
  const onFighter = (format?: SourceFormat): Character => ({
    ...sampleCharacter(),
    classes: [{ classId: fighter.id, name: 'Fighter', level: 3, hitDie: 10, casterType: 'none', ...warden(format) }],
  });
  /** Builder classes: the SRD Fighter with these book subclasses beside its own (none: the book is off or gone). */
  const offering = (...subclasses: SubclassOption[]): ClassOption[] => [{ ...fighter, subclasses: [...fighter.subclasses.filter((s) => !s.source), ...subclasses] }];
  /** The subclass in another book (or in a copy of the same book's text, by its fingerprint). */
  const subOf = (sub: SubclassOption, sourceId: string, format: SourceFormat, bookFingerprint: string): SubclassOption => ({
    ...sub,
    id: `lib:${sourceId}:subclass:ember-warden`,
    source: { ...(sub.source as OptionSource), sourceId, format },
    features: sub.features.map((f) => ({ ...f, ...(f.ref ? { ref: { ...f.ref, sourceId, bookFingerprint } } : {}) })),
  });
  const reviewed = (sub: SubclassOption, format: SourceFormat): SubclassOption => ({ ...sub, source: { ...(sub.source as OptionSource), format } });
  const recorded = (c: Character) => c.classes.map((cl) => cl.subclassRef?.format);

  it("records a subclass ref's edition from the subclass's own record, on an SRD class or a book's", () => {
    expect(ember.source?.format).toBe('2024');
    expect(recorded(withClassEditions(onFighter(), EXPECTED_MERGED.classes))).toEqual(['2024']);
    // An older book subclass on the SRD Cleric is recorded as such.
    const cleric = EXPECTED_MERGED.classes.find((c) => c.id === 'srd:class:cleric') as ClassOption;
    const dusk = cleric.subclasses.find((s) => s.source) as SubclassOption;
    expect(dusk.source?.format).toBe('2014');
    const duskRef = importedRef({ entryId: dusk.id, entryName: dusk.name, part: undefined, bookFingerprint: fingerprint });
    const priest: Character = { ...sampleCharacter(), classes: [{ classId: cleric.id, name: 'Cleric', level: 3, hitDie: 8, casterType: 'full', subclass: dusk.name, subclassId: dusk.id, subclassRef: duskRef }] };
    expect(recorded(withClassEditions(priest, EXPECTED_MERGED.classes))).toEqual(['2014']);
    // The book's Wickwright and its own subclass, neither ref recording an edition: both are recorded.
    const order = wick.subclasses[0];
    const orderRef = importedRef({ entryId: order.id, entryName: order.name, part: undefined, bookFingerprint: fingerprint });
    const both = withClassEditions(hero(entry(undefined, { subclass: order.name, subclassId: order.id, subclassRef: orderRef })), EXPECTED_MERGED.classes);
    expect(both.classes[1]).toMatchObject({ ref: { format: '2024' }, subclassRef: { ...orderRef, format: '2024' } });
  });

  it('follows an Edition changed in review, either way', () => {
    expect(recorded(withClassEditions(onFighter('2014'), offering(ember)))).toEqual(['2024']);
    expect(recorded(withClassEditions(onFighter('2024'), offering(reviewed(ember, '2014'))))).toEqual(['2014']);
  });

  it("keeps what it has while the subclass's book is switched off or gone", () => {
    for (const format of ['2024', '2014', undefined] as const) {
      const kept = onFighter(format);
      expect(withClassEditions(kept, offering())).toBe(kept);
      expect(withClassEditions(kept, [])).toBe(kept);
    }
  });

  it("never takes another book's subclass of the same name, nor fills a missing edition from it", () => {
    // The hero's book is off; another book's Ember Warden is on, in either edition.
    for (const other of ['2024', '2014'] as const) {
      const otherBook = subOf(ember, 'ember', other, 'fp-ember');
      for (const format of ['2024', '2014', undefined] as const) {
        const kept = onFighter(format);
        expect(withClassEditions(kept, offering(otherBook)), `${format} beside ${other}`).toBe(kept);
      }
    }
  });

  it("fills a missing edition from a copy of the same book's text (moved to another device), never overwrites one", () => {
    const moved = subOf(ember, 'g2', '2014', fingerprint);
    expect(recorded(withClassEditions(onFighter(), offering(moved)))).toEqual(['2014']);
    const kept = onFighter('2024');
    expect(withClassEditions(kept, offering(moved))).toBe(kept);
  });

  it('returns the same character when nothing changes', () => {
    const current = onFighter('2024');
    expect(withClassEditions(current, EXPECTED_MERGED.classes)).toBe(current);
    // The SRD's own subclass: no ref to keep.
    const srd: Character = { ...sampleCharacter(), classes: [{ classId: fighter.id, name: 'Fighter', level: 3, hitDie: 10, casterType: 'none', subclass: 'Champion', subclassId: 'srd:subclass:champion' }] };
    expect(withClassEditions(srd, EXPECTED_MERGED.classes)).toBe(srd);
  });

  it("end to end: a book's Champion recorded as 2014 gets no Remarkable Athlete until its record, now 2024, is followed (srd:rule:fighter-champion-remarkable-athlete; srd:subclass:champion)", () => {
    // The Lamp Folio (an invented book) prints a Champion; review corrected its Edition to 2024 after the hero took it.
    const champion: SubclassOption = {
      id: 'lib:lamp:subclass:champion',
      name: 'Champion',
      summary: '',
      features: [{ level: 3, name: 'Remarkable Athlete', description: '' }],
      source: { sourceId: 'lamp', title: 'The Lamp Folio', recordId: 'rec:lamp:subclass:champion', format: '2024', adaptations: [] },
    };
    const lampRef = { sourceId: 'lamp', sourceTitle: 'The Lamp Folio', entryId: champion.id, kind: 'subclass' as const, entryName: 'Champion', textHash: '', textCopied: false };
    const athlete: Character = {
      ...sampleCharacter(),
      classes: [{ classId: fighter.id, name: 'Fighter', level: 3, hitDie: 10, casterType: 'none', subclass: 'Champion', subclassId: champion.id, subclassRef: { ...lampRef, format: '2014' } }],
      // Copied from the subclass: the copy's ref names it (refs.ts refFor).
      features: [{ id: 'ra', name: 'Remarkable Athlete', source: 'subclass', sourceName: 'Champion', description: '', ref: { ...lampRef, part: 'Remarkable Athlete', level: 3 } }],
    };
    const initiative: PlayerRollRequest = { rollType: 'initiative', revealDc: false, advantage: 'normal', reason: 'test' };
    const rolls: PlayerRollRequest[] = [initiative, { ...initiative, rollType: 'skill', skill: 'athletics' }];
    for (const r of rolls) expect(rollSituation(athlete, r).advantage, r.rollType).toEqual([]);
    const followed = withClassEditions(athlete, offering(champion));
    expect(recorded(followed)).toEqual(['2024']);
    for (const r of rolls) expect(rollSituation(followed, r).advantage, r.rollType).toEqual(['Remarkable Athlete']);
  });
});

describe('hitPointsOwedForEditions', () => {
  const sorcerer = (format: SourceFormat | undefined, level: number): ClassLevel => ({
    ...entry(format, { classId: 'lib:lamp:class:sorcerer', name: 'Sorcerer', level, hitDie: 6, casterType: 'full' }),
  });
  const resilient = (c: Character): Character => ({ ...c, features: [...c.features, { id: 'dr', name: 'Draconic Resilience', source: 'subclass', description: '' }] });

  it("owes Draconic Resilience's Hit Points once, when a hero made before refs recorded editions gets its book Sorcerer's", () => {
    // SRD 5.2.1 Draconic Sorcery, Sorcerer 5: 3 at level 3, then 1 at each of levels 4 and 5.
    expect(hitPointsOwedForEditions(resilient(hero(sorcerer(undefined, 5))), resilient(hero(sorcerer('2024', 5))))).toBe(5);
    // A 2014 book's Sorcerer plays by its own rules: nothing.
    expect(hitPointsOwedForEditions(resilient(hero(sorcerer(undefined, 5))), resilient(hero(sorcerer('2014', 5))))).toBe(0);
  });

  it("pays a Sorcerer leveled before its edition was recorded once: level-up waits, and the top-up pays every level", () => {
    const legacy = resilient(hero(sorcerer(undefined, 5)));
    const leveled = levelUp(legacy, { className: 'Sorcerer', classId: 'lib:lamp:class:sorcerer', hpMethod: 'average' });
    // The d6 average 4 + CON 1, and no Draconic Resilience yet.
    expect(leveled.hpGained).toBe(5);
    const recorded = { ...leveled.character, classes: leveled.character.classes.map((cl) => (cl.ref ? { ...cl, ref: { ...cl.ref, format: '2024' as const } } : cl)) };
    // SRD 5.2.1 Draconic Sorcery at Sorcerer 6: one per Sorcerer level, paid once.
    expect(hitPointsOwedForEditions(leveled.character, recorded)).toBe(6);
  });

  it("owes nothing for a subclass's edition recorded alone: Draconic Resilience's Hit Points go by the class's rules", () => {
    // The invented 2024 book's Sorcerer (the Wickwright's data under the SRD class's name), and its own subclass.
    const book: ClassOption = { ...wick, id: 'lib:lamp:class:sorcerer', name: 'Sorcerer' };
    const order = book.subclasses[0];
    const ordered = (format?: SourceFormat): Partial<ClassLevel> => ({
      subclass: order.name,
      subclassId: order.id,
      subclassRef: { ...importedRef({ entryId: order.id, entryName: order.name, part: undefined, bookFingerprint: fingerprint }), ...(format ? { format } : {}) },
    });
    // The class's edition is recorded; its subclass's is recorded now, as a load or a review does.
    const before = resilient(hero({ ...sorcerer('2024', 5), ...ordered() }));
    const after = withClassEditions(before, [...EXPECTED_MERGED.classes, book]);
    expect(after.classes[1]).toMatchObject({ ref: before.classes[1].ref, subclassRef: { format: '2024' } });
    expect(hitPointsOwedForEditions(before, after)).toBe(0);
    // The SRD Sorcerer with a book's subclass: it already played by the SRD's rules.
    const srd = (format?: SourceFormat) => resilient(hero({ classId: 'srd:class:sorcerer', name: 'Sorcerer', level: 5, hitDie: 6, casterType: 'full', ...ordered(format) }));
    for (const from of [undefined, '2014'] as const) {
      expect(hitPointsOwedForEditions(resilient(hero({ ...sorcerer('2024', 5), ...ordered(from) })), resilient(hero({ ...sorcerer('2024', 5), ...ordered('2024') })))).toBe(0);
      expect(hitPointsOwedForEditions(srd(from), srd('2024'))).toBe(0);
    }
    // Recorded together with its class's for the first time: the class's levels are owed, once.
    expect(hitPointsOwedForEditions(resilient(hero({ ...sorcerer(undefined, 5), ...ordered() })), resilient(hero({ ...sorcerer('2024', 5), ...ordered('2024') })))).toBe(5);
  });

  it('owes nothing without the feature or a change, and nothing for an Edition changed in review, either way or back again', () => {
    expect(hitPointsOwedForEditions(hero(sorcerer(undefined, 5)), hero(sorcerer('2024', 5)))).toBe(0);
    const same = resilient(hero(sorcerer('2024', 5)));
    expect(hitPointsOwedForEditions(same, same)).toBe(0);
    // 2024 → Older → 2024: the maximum kept what was given, so the way back owes nothing either.
    const [newer, older] = [resilient(hero(sorcerer('2024', 5))), resilient(hero(sorcerer('2014', 5)))];
    expect(hitPointsOwedForEditions(newer, older)).toBe(0);
    expect(hitPointsOwedForEditions(older, newer)).toBe(0);
  });
});
