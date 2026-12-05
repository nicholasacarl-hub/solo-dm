/**
 * Small helpers shared by the engine modules (not part of the public engine API, except withoutNote, which index.ts
 * exports so the DM tools read a noted name by the engine's one rule).
 */
import type { GameEvent, GameEventType } from '@/types';
import { nameKey } from '@/lib/id';

export function gameEvent(type: GameEventType, message: string): GameEvent {
  return { type, message };
}

export function warning(message: string): GameEvent {
  return { type: 'warning', message };
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** A finite number truncated to an integer; anything else becomes `fallback`. */
export function toInt(n: unknown, fallback = 0): number {
  return typeof n === 'number' && Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** Copy with a strictly increasing updatedAt. */
export function touch<T extends { updatedAt: number }>(obj: T): T {
  return { ...obj, updatedAt: Math.max(Date.now(), obj.updatedAt + 1) };
}

/** 12345 -> "12,345" (locale-independent, so prompt text stays deterministic). */
export function formatInt(n: number): string {
  const digits = Math.abs(Math.trunc(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return n < 0 ? `-${digits}` : digits;
}

/** "a, b and c" */
export function listJoin(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Lower-case words of a name or a label ("Cutthroat's smoke" → cutthroat, s, smoke). */
export function phraseWords(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Does the word list `label` contain `phrase` as a run of whole words (its last word also as a plural)? */
export function containsPhrase(label: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length === 0) return false;
  const last = phrase.length - 1;
  const same = (word: string, w: string, j: number) => word === w || (j === last && (word === `${w}s` || word === `${w}es`));
  for (let i = 0; i + phrase.length <= label.length; i++) if (phrase.every((w, j) => same(label[i + j], w, j))) return true;
  return false;
}

/** Does `text` name `name` as whole words, case-insensitively ("Hold Person (Cultist Fanatic)" names Hold Person; "Webs" names Web)? */
export function namesPhrase(text: unknown, name: string): boolean {
  return typeof text === 'string' && typeof name === 'string' && containsPhrase(phraseWords(text), phraseWords(name));
}

/** A name's one trailing parenthetical, as stat blocks, DMs and sheet copies write it: "Hold Person (3rd level)". */
const NOTED = /^(.*\S)\s*\(([^()]*)\)\s*$/;

/**
 * A name less its one trailing parenthetical note: "Hold Person (3rd level)" and a sheet copy's "Hold Person (scroll)"
 * are "Hold Person". A name with none, or that is only a parenthetical ("(scroll)"), is returned as it is.
 */
export function withoutNote(name: string): string {
  return (typeof name === 'string' && NOTED.exec(name)?.[1]) || name;
}

/** That trailing note, trimmed: "Elven Chain (Chain Shirt)" → "Chain Shirt". Null for a name without one or "X ( )". */
export function noteOf(name: string): string | null {
  const note = typeof name === 'string' ? NOTED.exec(name)?.[2]?.trim() : undefined;
  return note || null;
}

/**
 * Does `text` name `spell` as whole words (namesPhrase), or name it without its trailing note (withoutNote)? A
 * Concentration recorded under a sheet copy's "Haste (scroll)" is named by "set by the DM: Haste", and one on "Hold
 * Person (scroll)" by a condition sourced "Hold Person".
 */
export function namesSpell(text: unknown, spell: string): boolean {
  if (namesPhrase(text, spell)) return true;
  const bare = withoutNote(spell);
  return bare !== spell && namesPhrase(text, bare);
}

// ---------------------------------------------------------------------------
// Fuzzy name matching (features, items, spells, attacks, combatants)
// ---------------------------------------------------------------------------

/** Crude singular form so "Torches" finds "Torch" and "daggers" finds "Dagger". */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(ches|shes|xes|sses|zes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** A name's words, case- and punctuation-insensitive, each in stem's crude singular: "+1 Daggers" → ["1", "dagger"]. */
export function nameWords(text: string): string[] {
  return nameKey(text).split('-').filter(Boolean).map(stem);
}

export function sameWords(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((w, i) => w === b[i]);
}

export interface NameMatch<T> {
  /** The single best match, if the query is unambiguous. */
  match?: T;
  /** Everything that matched at the best tier (more than one = ambiguous). */
  candidates: T[];
}

/**
 * Case- and punctuation-insensitive lookup in tiers: exact name, same words (plural-insensitive),
 * name starts with the query's words, name contains all of the query's words. Exact matches win even
 * when duplicated; looser tiers only match when exactly one item qualifies.
 */
export function matchByName<T>(items: readonly T[], query: string, getName: (item: T) => string): NameMatch<T> {
  const key = nameKey(query);
  if (!key) return { candidates: [] };
  const exact = items.filter((item) => nameKey(getName(item)) === key);
  if (exact.length > 0) return { match: exact[0], candidates: exact };

  const q = nameWords(query);
  const tiers: Array<(w: string[]) => boolean> = [
    (w) => sameWords(w, q),
    (w) => q.length <= w.length && q.every((word, i) => w[i] === word),
    (w) => q.every((word) => w.includes(word)),
  ];
  for (const test of tiers) {
    const hits = items.filter((item) => test(nameWords(getName(item))));
    if (hits.length === 1) return { match: hits[0], candidates: hits };
    if (hits.length > 1) return { candidates: hits };
  }
  return { candidates: [] };
}

/** Warning text for a failed lookup ("No feature named …" / "… matches several features: …"). */
export function lookupProblem<T>(kind: string, query: string, found: NameMatch<T>, getName: (item: T) => string): string {
  if (found.candidates.length > 1) {
    const names = found.candidates.slice(0, 5).map(getName).join(', ');
    return `"${query}" matches several ${kind}s (${names}) — use the full name.`;
  }
  return `No ${kind} named "${query}".`;
}
