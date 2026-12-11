/**
 * A hero's imported classes' and subclasses' editions (ImportedRef.format on ClassLevel.ref and subclassRef), which the
 * engine's class rules read (engine/classData.ts rulesClassFor: a 2024 book's class plays by the SRD class of its name;
 * engine/rules.ts hasAdvantageFeature: an older edition's Danger Sense or Remarkable Athlete isn't counted). Set when
 * an option is taken (refs.ts optionRef); kept in step here, on load and after a review (gameStore
 * refreshClassEditions). Pure.
 */
import { draconicResilienceHitPoints } from '@/engine/progression';
import { nameKey } from '@/lib/id';
import type { Character, ClassOption, ImportedRef } from '@/types';
import { optionFingerprint, type RefOption } from './refs';

/** A copy of the ref's own book (the same text, by its fingerprint): the book moved to another device. */
function sameText<T extends RefOption>(ref: ImportedRef, options: readonly T[]): T | undefined {
  if (!ref.bookFingerprint) return undefined;
  const key = nameKey(ref.entryName);
  return options.find((o) => o.source && nameKey(o.name) === key && optionFingerprint(o) === ref.bookFingerprint);
}

/**
 * The ref recording its option's edition: by the option's own record (its id among `options`), else, only where none
 * is recorded yet, a copy of the same book's text among them. The same ref when nothing changes.
 */
function inStep<T extends RefOption>(ref: ImportedRef | undefined, id: string | undefined, options: readonly T[]): ImportedRef | undefined {
  if (!ref) return ref;
  const own = id ? options.find((o) => o.id === id) : undefined;
  const format = own ? own.source?.format : ref.format ? undefined : sameText(ref, options)?.source?.format;
  return !format || ref.format === format ? ref : { ...ref, format };
}

/**
 * The character with each imported class's and subclass's ref recording its own record's edition: by the option's id
 * (heroes made before refs recorded it, and an Edition changed in review), else, only where none is recorded yet, a
 * copy of the same book's text. Never another book's option of the name: one whose book is switched off or gone keeps
 * what it has. A subclass's record is among its class's `subclasses` (merge.ts; `sharedSubclasses` repeats some of
 * them), whichever class the hero took it with. The same object when nothing changes.
 */
export function withClassEditions(c: Character, classes: readonly ClassOption[]): Character {
  const subclasses = classes.flatMap((o) => o.subclasses);
  let changed = false;
  const next = c.classes.map((cl) => {
    const ref = inStep(cl.ref, cl.classId, classes);
    const subclassRef = inStep(cl.subclassRef, cl.subclassId, subclasses);
    if (ref === cl.ref && subclassRef === cl.subclassRef) return cl;
    changed = true;
    return { ...cl, ...(ref ? { ref } : {}), ...(subclassRef ? { subclassRef } : {}) };
  });
  return changed ? { ...c, classes: next } : c;
}

/**
 * Hit Points owed when a class's edition is recorded for the first time (a hero made before refs recorded it):
 * Draconic Resilience's for the levels of a 2024 book's Sorcerer, which they didn't get while it didn't play by the
 * SRD's rules. An Edition changed in review later owes nothing and takes nothing back: the maximum keeps what was given,
 * so a round trip never pays twice. A hand mend of the same Hit Points made before (a lasting Hit Point maximum
 * adjustment) can be paid again here: the notice names the amount and the mend's record shows, so the DM takes one back.
 * Only class refs count: a subclass's edition recorded alone owes nothing (the Hit Points go by the class's rules).
 */
export function hitPointsOwedForEditions(before: Character, after: Character): number {
  const firstRecorded = after.classes.filter((cl) => cl.ref?.format && !before.classes.find((b) => b.classId === cl.classId)?.ref?.format);
  return draconicResilienceHitPoints({ features: after.features, classes: firstRecorded });
}
