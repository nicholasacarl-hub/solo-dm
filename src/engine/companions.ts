/**
 * The hero's companions: creatures the DM runs (a hireling, an animal, a rescued prisoner), kept on the campaign
 * with their own Hit Points and conditions. In the rules a companion is a monster ("A monster is a creature
 * controlled by the GM, even if the creature is benevolent.", srd:rule:monster) and, in a fight, the hero's ally
 * (srd:rule:ally). Pure; no line it returns names a DM tool.
 */
import { nameKey } from '@/lib/id';
import {
  CREATURE_SIZES,
  type ActiveCondition,
  type AdvantageState,
  type Combatant,
  type CombatState,
  type Companion,
  type CreatureSize,
  type CreatureSpeeds,
  type HitPoints,
} from '@/types';
import { conditionDetails, conditionKey, conditionName, INCAPACITATING_CONDITIONS, matchStandardCondition } from './conditions';
import type { ConditionNaming } from './spellEffects';
import { namesSpell, toInt } from './util';

/** The most companions the app keeps: each one adds a turn to every round of a fight (and DM requests to a turn). */
export const MAX_COMPANIONS = 4;

/** What createCompanion needs: the stat block's numbers (hpMax: its Hit Points) and map stats. */
export interface NewCompanion {
  id: string;
  name: string;
  statBlockId: string;
  statBlockName: string;
  ac: number;
  initiativeBonus: number;
  hpMax: number;
  size?: CreatureSize;
  speeds?: CreatureSpeeds;
  reachFt?: number;
}

/** One companion as the Party section shows it: in a fight, its fight row's Hit Points and conditions (live). */
export interface PartyMember {
  companion: Companion;
  hp: HitPoints;
  conditions: ActiveCondition[];
}

export interface CompanionConditionChange {
  companion: Companion;
  added: ActiveCondition[];
  removed: ActiveCondition[];
  /** Names to remove that matched none of its conditions, as given (trimmed). */
  missed: string[];
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const whole = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null);
const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const SPEED_KEYS = ['walk', 'fly', 'swim', 'climb', 'burrow'] as const;

/** Speeds in feet (whole, 0 or more) and hover, as a fight's rows are read (mapNormalize); none left: null. */
function readSpeeds(value: unknown): CreatureSpeeds | null {
  const r = record(value);
  if (!r) return null;
  const out: CreatureSpeeds = {};
  for (const key of SPEED_KEYS) {
    const feet = whole(r[key]);
    if (feet !== null && feet >= 0) out[key] = feet;
  }
  if (Object.keys(out).length === 0) return null;
  if (typeof r.hover === 'boolean') out.hover = r.hover;
  return out;
}

function readCompanion(item: unknown): Companion | null {
  const r = record(item);
  const hp = record(r?.hp);
  if (!r || !hp) return null;
  const id = text(r.id);
  const name = text(r.name);
  const statBlockId = text(r.statBlockId);
  const statBlockName = text(r.statBlockName);
  const ac = whole(r.ac);
  const initiativeBonus = whole(r.initiativeBonus);
  const max = whole(hp.max);
  if (!id || !name || !statBlockId || !statBlockName || ac === null || initiativeBonus === null) return null;
  if (max === null || max < 1) return null;
  const conditions = Array.isArray(r.conditions)
    ? r.conditions.filter((x): x is ActiveCondition => text(record(x)?.id) !== null)
    : [];
  const size = typeof r.size === 'string' && (CREATURE_SIZES as readonly string[]).includes(r.size) ? r.size : null;
  const speeds = readSpeeds(r.speeds);
  const reachFt = whole(r.reachFt);
  // Fields this version doesn't know pass through, so a newer version's survive this one's writes.
  const { away: _away, size: _size, speeds: _speeds, reachFt: _reach, ...rest } = r;
  return {
    ...rest,
    id,
    name,
    statBlockId,
    statBlockName,
    ac,
    initiativeBonus,
    hp: { max, current: Math.max(0, Math.min(max, whole(hp.current) ?? max)), temp: Math.max(0, whole(hp.temp) ?? 0) },
    conditions,
    ...(r.away === true ? { away: true } : {}),
    ...(size ? { size: size as CreatureSize } : {}),
    ...(speeds ? { speeds } : {}),
    ...(reachFt !== null && reachFt >= 5 && reachFt <= 60 ? { reachFt } : {}),
  } as Companion;
}

/**
 * The campaign's companions, read leniently (IndexedDB rows and imported files are never validated on the way in):
 * an entry without an id, a name, its stat block's id and name, AC, initiative bonus or an HP maximum of at least 1
 * is left out; current HP is clamped to 0..max (missing: max) and temp HP to 0 or more; damaged map stats are left
 * out; fields this version doesn't know are kept. No list: none.
 */
export function readCompanions(campaign: { companions?: unknown } | null | undefined): Companion[] {
  const raw = campaign?.companions;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const c = readCompanion(item);
    return c ? [c] : [];
  });
}

/** The campaign with this list; the key is left out when the list is empty (as in a save from before companions). */
export function withCompanions<C extends { companions?: Companion[] }>(campaign: C, list: readonly Companion[]): C {
  const { companions: _dropped, ...rest } = campaign;
  return (list.length > 0 ? { ...rest, companions: [...list] } : rest) as C;
}

/** The companion with this name (nameKey: case and spacing don't matter). */
export function findCompanion(list: readonly Companion[], name: string): Companion | undefined {
  const key = nameKey(name);
  return list.find((c) => nameKey(c.name) === key);
}

/** A new companion at full Hit Points, without conditions. */
export function createCompanion(input: NewCompanion): Companion {
  const { hpMax, size, speeds, reachFt, ...rest } = input;
  return {
    ...rest,
    name: input.name.trim(),
    hp: { max: hpMax, current: hpMax, temp: 0 },
    conditions: [],
    ...(size ? { size } : {}),
    ...(speeds ? { speeds } : {}),
    ...(reachFt !== undefined ? { reachFt } : {}),
  };
}

/**
 * Damage: temporary HP first ("those points are lost first", srd:rule:damage-and-healing-temporary-hit-points),
 * never below 0 ("you can't have less than 0", srd:rule:hit-points).
 */
export function damageCompanion(c: Companion, amount: number): { companion: Companion; line: string } {
  const damage = Math.max(0, toInt(amount));
  const absorbed = Math.min(c.hp.temp, damage);
  const current = Math.max(0, c.hp.current - (damage - absorbed));
  const soaked = absorbed ? `, ${absorbed} absorbed by temporary HP` : '';
  return {
    companion: { ...c, hp: { ...c.hp, temp: c.hp.temp - absorbed, current } },
    line: `${c.name} takes ${damage} damage (HP ${c.hp.current} → ${current}${soaked})`,
  };
}

/**
 * Healing, up to the maximum ("Your Hit Points can't exceed your Hit Point maximum",
 * srd:rule:damage-and-healing-healing). From 0 HP a recorded Unconscious ends, for it lasts "until you regain any Hit
 * Points" (srd:rule:damage-and-healing-dropping-to-0-hit-points-falling-unconscious), and the companion stays Prone
 * ("When this condition ends, you remain Prone.", srd:condition:unconscious), as the hero's healing does.
 */
export function healCompanion(c: Companion, amount: number): { companion: Companion; line: string } {
  const current = Math.min(c.hp.max, c.hp.current + Math.max(0, toInt(amount)));
  const line = `${c.name} regains ${current - c.hp.current} HP (HP ${c.hp.current} → ${current})`;
  const has = (id: string) => c.conditions.some((x) => conditionKey(x.id) === id);
  if (!(c.hp.current <= 0 && current > 0 && has('unconscious'))) return { companion: { ...c, hp: { ...c.hp, current } }, line };
  const awake = c.conditions.filter((x) => conditionKey(x.id) !== 'unconscious');
  const conditions = has('prone') ? awake : [...awake, { id: 'prone', source: 'Fell unconscious' }];
  return { companion: { ...c, hp: { ...c.hp, current }, conditions }, line: `${line}; Unconscious ends, still Prone` };
}

/** The Exhaustion level in a creature's conditions: 0 without it, else its level clamped to 1..6 (none stored: 1). */
export function exhaustionOf(conditions: readonly ActiveCondition[]): number {
  const x = conditions.find((k) => conditionKey(k.id) === 'exhaustion');
  return x ? Math.min(6, Math.max(1, toInt(x.level, 1))) : 0;
}

/**
 * A condition added to a creature that has `have`: Exhaustion on one that has it gains a level, at most 6 ("This
 * condition is cumulative. Each time you receive it, you gain 1 Exhaustion level. You die if your Exhaustion level is
 * 6.", srd:condition:exhaustion); anything else comes back as given.
 */
export function stackedExhaustion(have: readonly ActiveCondition[], added: ActiveCondition): ActiveCondition {
  const level = exhaustionOf(have);
  return level > 0 && conditionKey(added.id) === 'exhaustion' ? { ...added, level: Math.min(6, level + 1) } : added;
}

/**
 * Add and remove conditions as a fight does for an NPC (update_combat's matching): a name removes the condition
 * stored by that name, else the standard condition the name strictly is; an added one replaces one of its kind,
 * except Exhaustion, which gains a level (stackedExhaustion). Removing Exhaustion ends every level, as for the hero.
 */
export function changeCompanionConditions(
  c: Companion,
  add: readonly { condition: string; source?: string; duration?: string }[],
  remove: readonly string[],
): CompanionConditionChange {
  const idOf = (name: string) => matchStandardCondition(name)?.id ?? name.trim();
  const find = (key: string) => c.conditions.find((x) => conditionKey(x.id) === key);
  const removed: ActiveCondition[] = [];
  const missed: string[] = [];
  for (const name of remove) {
    const hit = find(conditionKey(name)) ?? find(conditionKey(idOf(name)));
    if (!hit) missed.push(name.trim());
    else if (!removed.includes(hit)) removed.push(hit);
  }
  const removedKeys = new Set(removed.map((x) => conditionKey(x.id)));
  // One at a time, each on the list the ones before it left, so a repeat in one call stacks (Exhaustion) or
  // replaces (anything else) as separate calls would.
  let conditions = c.conditions.filter((x) => !removedKeys.has(conditionKey(x.id)));
  const added: ActiveCondition[] = [];
  for (const x of add) {
    const next = stackedExhaustion(conditions, {
      id: idOf(x.condition),
      ...(x.source !== undefined ? { source: x.source } : {}),
      ...(x.duration !== undefined ? { duration: x.duration } : {}),
    });
    conditions = [...conditions.filter((y) => conditionKey(y.id) !== conditionKey(next.id)), next];
    added.push(next);
  }
  return { companion: { ...c, conditions }, added, removed, missed };
}

/**
 * The hero's Long Rest for every companion, away or not (srd:rule:long-rest: "To start a Long Rest, you must have at
 * least 1 Hit Point."; "Regain All HP."; "Exhaustion Reduced."): one with at least 1 HP regains all its Hit Points,
 * loses its temporary HP (srd:rule:damage-and-healing-temporary-hit-points) and one Exhaustion level, the condition
 * ending at 0 (srd:condition:exhaustion). One at 0 HP stays as it is, and so does one at Exhaustion 6, which is dead
 * ("You die if your Exhaustion level is 6.", srd:condition:exhaustion) and can't regain Hit Points (srd:rule:dead).
 * Lines: "Brindle HP 5/5, Exhaustion ends".
 */
export function longRestCompanions(list: readonly Companion[]): { companions: Companion[]; lines: string[] } {
  const lines: string[] = [];
  const companions = list.map((c) => {
    const level = exhaustionOf(c.conditions);
    if (level >= 6) {
      lines.push(`${c.name} stays at Exhaustion 6 (dead by the rules)`);
      return c;
    }
    if (c.hp.current < 1) {
      lines.push(`${c.name} stays at 0 HP (a Long Rest needs at least 1 HP)`);
      return c;
    }
    const conditions = c.conditions.flatMap((x) =>
      conditionKey(x.id) !== 'exhaustion' ? [x] : level > 1 ? [{ ...x, level: level - 1 }] : [],
    );
    const exhaustion = level > 1 ? `, Exhaustion ${level} → ${level - 1}` : level === 1 ? ', Exhaustion ends' : '';
    lines.push(`${c.name} HP ${c.hp.max}/${c.hp.max}${exhaustion}`);
    return { ...c, hp: { max: c.hp.max, current: c.hp.max, temp: 0 }, conditions };
  });
  return { companions, lines };
}

/**
 * How a companion rolls Initiative, from its conditions. Initiative is "a Dexterity check"
 * (srd:rule:combat-the-order-of-combat-initiative): Poisoned gives Disadvantage (srd:condition:poisoned), and so do
 * being surprised (same section) and Incapacitated or a condition that includes it (srd:condition:incapacitated,
 * "Surprised."); Invisible gives Advantage (srd:condition:invisible, "Surprise."); the two cancel. Exhaustion lowers
 * the roll by 2 per level (srd:condition:exhaustion, "D20 Tests Affected.").
 */
export function companionInitiative(c: Companion, surprised: boolean): { modifier: number; advantage: AdvantageState } {
  const keys = new Set(c.conditions.map((x) => conditionKey(x.id)));
  const worse = surprised || keys.has('poisoned') || [...keys].some((k) => INCAPACITATING_CONDITIONS.has(k));
  const better = keys.has('invisible');
  const advantage: AdvantageState = worse === better ? 'normal' : worse ? 'disadvantage' : 'advantage';
  return { modifier: c.initiativeBonus - 2 * exhaustionOf(c.conditions), advantage };
}

/** Its fight row: an ally at its current HP and conditions, never hidden, numbers shown to the player. */
export function companionCombatant(c: Companion, opts: { id: string; initiative: number }): Combatant {
  return {
    id: opts.id,
    name: c.name,
    side: 'ally',
    isPlayer: false,
    initiative: opts.initiative,
    initiativeBonus: c.initiativeBonus,
    ac: c.ac,
    hp: { max: c.hp.max, current: c.hp.current, temp: c.hp.temp },
    conditions: c.conditions.map((x) => ({ ...x })),
    statBlockId: c.statBlockId,
    statBlockName: c.statBlockName,
    defeated: c.hp.current <= 0,
    hideHp: false,
    companionId: c.id,
    ...(c.size ? { size: c.size } : {}),
    ...(c.speeds ? { speeds: { ...c.speeds } } : {}),
    ...(c.reachFt !== undefined ? { reachFt: c.reachFt } : {}),
  };
}

/** True while an active fight has a row for this companion. */
export function companionInFight(combat: CombatState | null | undefined, companionId: string): boolean {
  return !!combat?.active && combat.combatants.some((x) => x.companionId === companionId);
}

/**
 * What a fight did to the companions: each one with a row among `combatants` takes that row's current and temporary
 * HP (current clamped to 0..its maximum) and conditions. Its maximum, `away` and everything else stay; a companion
 * without a row is unchanged. Writing the same rows twice changes nothing.
 */
export function writeBackCompanions(list: readonly Companion[], combatants: readonly Combatant[]): Companion[] {
  return list.map((c) => {
    const row = combatants.find((x) => x.companionId === c.id && !x.isPlayer);
    if (!row?.hp) return c;
    const current = Math.max(0, Math.min(c.hp.max, toInt(row.hp.current)));
    const temp = Math.max(0, toInt(row.hp.temp));
    return { ...c, hp: { max: c.hp.max, current, temp }, conditions: row.conditions.map((x) => ({ ...x })) };
  });
}

/** The Party section's view: each companion with its fight row's HP and conditions while an active fight has one. */
export function partyView(list: readonly Companion[], combat: CombatState | null | undefined): PartyMember[] {
  return list.map((c) => {
    const row = combat?.active ? combat.combatants.find((x) => x.companionId === c.id && x.hp) : undefined;
    return { companion: c, hp: row?.hp ?? c.hp, conditions: row?.conditions ?? c.conditions };
  });
}

/**
 * Companions' conditions whose source or duration names `spell`, read as conditionsNaming reads them (namesSpell):
 * the ones the spell may have imposed, which end with it ("If the effect's creator loses Concentration, the effect
 * ends.", srd:rule:concentration).
 */
export function companionConditionsNaming(list: readonly Companion[], spell: string): ConditionNaming[] {
  return list.flatMap((c) =>
    c.conditions
      .filter((x) => namesSpell(x.source, spell) || namesSpell(x.duration, spell))
      .map((condition) => ({ who: c.name, isHero: false, condition })),
  );
}

/**
 * One companion for the DM: "Brindle (Mastiff): AC 12, HP 3/5, Poisoned (1 hour; Giant spider venom)"; the stat
 * block's name only when it differs from the companion's, "away" when it is; "Brindle (Mastiff): in the fight" when
 * the fight's tracker holds the numbers.
 */
export function companionText(c: Companion, inFight = false): string {
  const tags = [nameKey(c.statBlockName) !== nameKey(c.name) ? c.statBlockName : '', c.away ? 'away' : ''].filter(Boolean);
  const label = `${c.name}${tags.length ? ` (${tags.join(', ')})` : ''}`;
  if (inFight) return `${label}: in the fight`;
  const temp = c.hp.temp > 0 ? ` (+${c.hp.temp} temp)` : '';
  const conditions = c.conditions.map((x) => `${conditionName(x.id)}${x.level ? ` ${x.level}` : ''}${conditionDetails(x)}`);
  return `${label}: ${[`AC ${c.ac}`, `HP ${c.hp.current}/${c.hp.max}${temp}`, ...conditions].join(', ')}`;
}

/** The <game_state> line, or null without companions: "Companions: " and each companionText, joined by " · ". */
export function partyLine(list: readonly Companion[], combat: CombatState | null | undefined): string | null {
  if (list.length === 0) return null;
  return `Companions: ${list.map((c) => companionText(c, companionInFight(combat, c.id))).join(' · ')}`;
}
