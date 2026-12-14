/**
 * Initiative tracker and NPC hit points. Pure functions over CombatState.
 *
 * Event messages are player-facing: for combatants with hideHp they describe health
 * ("bloodied") instead of exact numbers. summarizeCombat(state) gives the DM the exact figures.
 */
import type { Character, Combatant, CombatState, GameEvent, HitPoints } from '@/types';
import { nameKey } from '@/lib/id';
import { playerTurnIndex } from './battleMap';
import { conditionDetails, conditionName } from './conditions';
import { roundsLeftText } from './spellEffects';
import { gameEvent, matchByName, toInt, warning } from './util';

function compareCombatants(a: Combatant, b: Combatant): number {
  return (
    b.initiative - a.initiative ||
    b.initiativeBonus - a.initiativeBonus ||
    Number(b.isPlayer) - Number(a.isPlayer) ||
    a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' })
  );
}

/** Highest initiative first; ties broken by initiativeBonus, then the player first, then name. */
export function sortCombatants(list: Combatant[]): Combatant[] {
  return [...list].sort(compareCombatants);
}

/** "Goblin 2" -> { base: "Goblin", n: 2 }. */
function splitNumber(name: string): { base: string; n: number | null } {
  const match = /^(.*?)\s+(\d+)$/.exec(name.trim());
  return match ? { base: match[1], n: Number(match[2]) } : { base: name.trim(), n: null };
}

/** A name that doesn't collide (case-insensitively) with `taken`: "Goblin" -> "Goblin 2" if "Goblin" exists. */
function uniqueName(name: string, taken: readonly string[]): string {
  const keys = new Set(taken.map((t) => t.trim().toLowerCase()));
  if (!keys.has(name.trim().toLowerCase())) return name.trim();
  const { base } = splitNumber(name);
  const used = taken
    .map(splitNumber)
    .filter((s) => s.base.toLowerCase() === base.toLowerCase())
    .map((s) => s.n ?? 1);
  let n = Math.max(1, ...used) + 1;
  while (keys.has(`${base} ${n}`.toLowerCase())) n++;
  return `${base} ${n}`;
}

/** Number duplicate names in one batch: three "Goblin" become "Goblin 1", "Goblin 2", "Goblin 3". */
function numberDuplicates(list: readonly Combatant[]): Combatant[] {
  const counts = new Map<string, number>();
  for (const c of list) counts.set(c.name.trim().toLowerCase(), (counts.get(c.name.trim().toLowerCase()) ?? 0) + 1);
  const seen = new Map<string, number>();
  const named: Combatant[] = [];
  for (const c of list) {
    const key = c.name.trim().toLowerCase();
    if ((counts.get(key) ?? 0) < 2) {
      named.push(c);
      continue;
    }
    let n = (seen.get(key) ?? 0) + 1;
    let candidate = `${c.name.trim()} ${n}`;
    const taken = [...list.map((x) => x.name), ...named.map((x) => x.name)];
    while (taken.some((t) => t.trim().toLowerCase() === candidate.toLowerCase())) candidate = `${c.name.trim()} ${++n}`;
    seen.set(key, n);
    named.push({ ...c, name: candidate });
  }
  return named;
}

function firstActiveIndex(combatants: readonly Combatant[]): number {
  const index = combatants.findIndex((c) => !c.defeated);
  return index < 0 ? 0 : index;
}

/** The combatant with its Reaction back (srd:rule:reaction: "until the start of your next turn"). */
function withReaction(c: Combatant): Combatant {
  if (c.reactionUsed === undefined) return c;
  const next = { ...c };
  delete next.reactionUsed;
  return next;
}

/** Start a combat at round 1, everyone with their Reaction. Duplicate names are numbered ("Goblin 1", "Goblin 2"). */
export function createCombat(combatants: Combatant[], encounterName?: string): CombatState {
  const sorted = sortCombatants(numberDuplicates(combatants)).map(withReaction);
  const state: CombatState = { active: true, round: 1, turnIndex: firstActiveIndex(sorted), combatants: sorted, startedAt: Date.now() };
  return encounterName?.trim() ? { ...state, encounterName: encounterName.trim() } : state;
}

export function currentCombatant(state: CombatState): Combatant | null {
  if (state.combatants.length === 0) return null;
  return state.combatants[Math.min(Math.max(0, state.turnIndex), state.combatants.length - 1)] ?? null;
}

/**
 * The turn of the combatant at `index` begins: its Reaction comes back (srd:rule:reaction). The single reset
 * point for reactionUsed: nextTurn, a wrap into the next round and removing the current creature all come here.
 */
function beginTurn(state: CombatState, index: number, round: number): CombatState {
  const c = state.combatants[index];
  const combatants = c.reactionUsed === undefined ? state.combatants : state.combatants.map((x, i) => (i === index ? withReaction(x) : x));
  return { ...state, combatants, turnIndex: index, round };
}

/** First non-defeated combatant at or after `start` (wrapping, which starts a new round). */
function advanceFrom(state: CombatState, start: number): CombatState {
  const n = state.combatants.length;
  if (n === 0) return { ...state, turnIndex: 0 };
  for (let step = 0; step < n; step++) {
    const raw = start + step;
    const index = raw % n;
    if (!state.combatants[index].defeated) return beginTurn(state, index, state.round + (raw >= n ? 1 : 0));
  }
  return { ...state, turnIndex: Math.min(Math.max(0, state.turnIndex), n - 1) };
}

/** Advance to the next non-defeated combatant; increments the round when wrapping. */
export function nextTurn(state: CombatState): CombatState {
  if (state.combatants.length === 0 || state.combatants.every((c) => c.defeated)) return state;
  return advanceFrom(state, state.turnIndex + 1);
}

/** Insert by initiative; the current turn keeps pointing at the same creature. Duplicate names get a number. */
export function addCombatant(state: CombatState, combatant: Combatant): CombatState {
  const named = { ...combatant, name: uniqueName(combatant.name, state.combatants.map((c) => c.name)) };
  const at = state.combatants.findIndex((c) => compareCombatants(named, c) < 0);
  const index = at < 0 ? state.combatants.length : at;
  const combatants = [...state.combatants.slice(0, index), named, ...state.combatants.slice(index)];
  if (state.combatants.length === 0) return { ...state, combatants, turnIndex: 0 };
  return { ...state, combatants, turnIndex: index <= state.turnIndex ? state.turnIndex + 1 : state.turnIndex };
}

/** Remove a combatant. Removing the creature whose turn it is passes the turn to the next one. */
export function removeCombatant(state: CombatState, id: string): CombatState {
  const index = state.combatants.findIndex((c) => c.id === id);
  if (index < 0) return state;
  const combatants = state.combatants.filter((c) => c.id !== id);
  if (index < state.turnIndex) return { ...state, combatants, turnIndex: state.turnIndex - 1 };
  if (index > state.turnIndex) return { ...state, combatants };
  if (combatants.length === 0) return { ...state, combatants, turnIndex: 0 };
  // The current creature left: whoever was next acts now.
  return advanceFrom({ ...state, combatants }, index);
}

/** Patch a combatant (its id never changes). Initiative changes re-sort it; the current turn stays put. */
export function updateCombatant(state: CombatState, id: string, patch: Partial<Combatant>): CombatState {
  const index = state.combatants.findIndex((c) => c.id === id);
  if (index < 0) return state;
  const old = state.combatants[index];
  const updated: Combatant = { ...old, ...patch, id: old.id };
  if (patch.hp && patch.defeated === undefined && !updated.isPlayer) updated.defeated = updated.hp !== undefined && updated.hp.current <= 0;
  const resort = patch.initiative !== undefined || patch.initiativeBonus !== undefined || patch.name !== undefined;
  if (!resort) return { ...state, combatants: state.combatants.map((c, i) => (i === index ? updated : c)) };
  const currentId = currentCombatant(state)?.id;
  const combatants = sortCombatants(state.combatants.map((c, i) => (i === index ? updated : c)));
  const turnIndex = Math.max(0, combatants.findIndex((c) => c.id === currentId));
  return { ...state, combatants, turnIndex };
}

/** Find by id, or by case-insensitive name ("goblin 2"); a unique partial name ("bandit c") also works. */
export function findCombatant(state: CombatState, idOrName: string): Combatant | undefined {
  const query = idOrName.trim();
  if (!query) return undefined;
  const byId = state.combatants.find((c) => c.id === query);
  if (byId) return byId;
  const key = nameKey(query);
  return state.combatants.find((c) => nameKey(c.name) === key) ?? matchByName(state.combatants, query, (c) => c.name).match;
}

/** Player-safe health for hidden HP: "unhurt" | "scratched" | "bloodied" (≤ half) | "near death" (≤ 1/4) | "down". */
export function healthDescriptor(hp: HitPoints): 'unhurt' | 'scratched' | 'bloodied' | 'near death' | 'down' {
  if (hp.current <= 0) return 'down';
  if (hp.current >= hp.max) return 'unhurt';
  if (hp.current * 4 <= hp.max) return 'near death';
  if (hp.current * 2 <= hp.max) return 'bloodied';
  return 'scratched';
}

function hpText(c: Combatant, hp: HitPoints, forPlayer: boolean): string {
  if (forPlayer && c.hideHp) return healthDescriptor(hp);
  return `HP ${hp.current}/${hp.max}${hp.temp > 0 ? ` (+${hp.temp} temp)` : ''}`;
}

function npcTarget(state: CombatState, id: string): Combatant | string {
  const target = state.combatants.find((c) => c.id === id) ?? findCombatant(state, id);
  if (!target) return `No combatant "${id}".`;
  if (target.isPlayer) return `${target.name}'s HP live on the character sheet — apply damage or healing to the character instead.`;
  if (!target.hp) return `${target.name} has no tracked HP.`;
  return target;
}

/** Damage a non-player combatant: temp HP first; defeated at 0 HP. */
export function damageCombatant(state: CombatState, id: string, amount: number): { state: CombatState; events: GameEvent[] } {
  const target = npcTarget(state, id);
  if (typeof target === 'string') return { state, events: [warning(target)] };
  const damage = Math.max(0, toInt(amount));
  if (damage === 0) return { state, events: [] };
  const hp = target.hp as HitPoints;
  const absorbed = Math.min(Math.max(0, hp.temp), damage);
  const next: HitPoints = { ...hp, temp: hp.temp - absorbed, current: Math.max(0, hp.current - (damage - absorbed)) };
  const defeated = next.current <= 0;
  const updated: Combatant = { ...target, hp: next, defeated: target.defeated || defeated };
  const combatants = state.combatants.map((c) => (c.id === target.id ? updated : c));
  const status = defeated ? ' — defeated' : '';
  const message = target.hideHp
    ? `${target.name} takes ${damage} damage (${healthDescriptor(next)})${status}`
    : `${target.name} takes ${damage} damage (HP ${hp.current} → ${next.current}${absorbed ? `, ${absorbed} absorbed by temporary HP` : ''})${status}`;
  return { state: { ...state, combatants }, events: [gameEvent('combat', message)] };
}

export function healCombatant(state: CombatState, id: string, amount: number): { state: CombatState; events: GameEvent[] } {
  const target = npcTarget(state, id);
  if (typeof target === 'string') return { state, events: [warning(target)] };
  const heal = Math.max(0, toInt(amount));
  if (heal === 0) return { state, events: [] };
  const hp = target.hp as HitPoints;
  const next: HitPoints = { ...hp, current: Math.min(hp.max, hp.current + heal) };
  const revived = target.defeated && next.current > 0;
  const updated: Combatant = { ...target, hp: next, defeated: next.current > 0 ? false : target.defeated };
  const combatants = state.combatants.map((c) => (c.id === target.id ? updated : c));
  const back = revived ? ' — back in the fight' : '';
  const message = target.hideHp
    ? `${target.name} regains ${next.current - hp.current} HP (${healthDescriptor(next)})${back}`
    : `${target.name} regains ${next.current - hp.current} HP (HP ${hp.current} → ${next.current})${back}`;
  return { state: { ...state, combatants }, events: [gameEvent('combat', message)] };
}

function sideLabel(c: Combatant, forPlayer: boolean): string {
  if (c.isPlayer || c.side === 'player') return forPlayer ? (c.characterId ? 'hero' : 'you') : 'PC';
  return c.side;
}

/** The DM's view adds each condition's duration and source; the player's keeps bare names (a source may name a hidden creature). */
function conditionText(c: Combatant, forPlayer: boolean): string {
  return c.conditions.map((x) => `${conditionName(x.id)}${x.level ? ` ${x.level}` : ''}${forPlayer ? '' : conditionDetails(x)}`).join(', ');
}

/**
 * The DM's view of a spell's time: an NPC's Concentration ("Concentrating: Hold Person (7 rounds left)"), or the
 * hero's countdown when it is for the sheet's spell ("Bless: 7 rounds left"; her status line already says
 * Concentrating). Never in the player's view: a creature doesn't know it was targeted by a spell with no perceptible
 * effect (srd:rule:casting-spells-effects-targets).
 */
function concentrationText(c: Combatant, heroConcentration: string | null | undefined): string | null {
  if (!c.isPlayer) {
    const held = c.concentration;
    if (!held) return null;
    return `Concentrating: ${held.spell}${held.roundsLeft !== undefined ? ` (${roundsLeftText(held.roundsLeft)})` : ''}`;
  }
  const countdown = c.concentrationCountdown;
  if (!countdown || !heroConcentration?.trim() || nameKey(countdown.spell) !== nameKey(heroConcentration)) return null;
  return `${heroConcentration.trim()}: ${roundsLeftText(countdown.roundsLeft)}`;
}

function combatantLine(c: Combatant, position: number, current: boolean, forPlayer: boolean, opts: SummaryOptions): string {
  const bits = [`Init ${c.initiative}`];
  const sheet = c.isPlayer && c.characterId !== undefined ? opts.heroes?.find((h) => h.id === c.characterId) : undefined;
  // The hero's AC is the sheet's: the copy start_combat stored goes stale when a spell or a shield changes it mid-fight.
  const ac = c.isPlayer ? (sheet ? sheet.armorClass : opts.heroAc) : c.ac;
  // A creature whose HP the DM hides keeps its AC hidden from the player too.
  if (ac !== undefined && !(forPlayer && c.hideHp && !c.isPlayer)) bits.push(`AC ${ac}`);
  if (c.hp) bits.push(hpText(c, c.hp, forPlayer));
  const conditions = conditionText(c, forPlayer);
  if (conditions) bits.push(conditions);
  const concentration = forPlayer ? null : concentrationText(c, sheet ? sheet.spellcasting?.concentratingOn : opts.heroConcentration);
  if (concentration) bits.push(concentration);
  if (c.defeated) bits.push('defeated');
  // The stat block behind a name is DM knowledge (a "Hooded Stranger" may be a Vampire Spawn).
  const showKind = !forPlayer && c.statBlockName && nameKey(c.statBlockName) !== nameKey(c.name.replace(/\s+\d+$/, ''));
  const kind = showKind ? ` [${c.statBlockName}]` : '';
  const notes = c.notes?.trim() && !forPlayer ? ` — ${c.notes.trim()}` : '';
  // The DM's view marks creatures the hero hasn't noticed (the player's view leaves them out).
  const hidden = !forPlayer && c.hidden ? ' [hidden]' : '';
  return `${current ? '→' : ' '} ${position}. ${c.name} (${sideLabel(c, forPlayer)})${hidden}${kind} · ${bits.join(' · ')}${notes}`;
}

export interface SummaryOptions {
  /** The player's view (see summarizeCombat). */
  forPlayer?: boolean;
  /** The hero's AC from the sheet (character.armorClass); without it the hero's line shows no AC. */
  heroAc?: number;
  /** The sheet's Concentration (Spellcasting.concentratingOn): the DM's view shows its countdown on the hero's line. */
  heroConcentration?: string | null;
  /** Two heroes: each hero row's AC and Concentration come from the sheet its characterId names. */
  heroes?: readonly Character[];
}

/**
 * Text summary of the tracker: round, turn order with initiative, HP, AC, conditions.
 * forPlayer = true is safe to show the player: no stat block names or DM notes, for hideHp
 * combatants a health descriptor instead of exact HP and no AC, no conditions' durations or sources, no Concentration,
 * and no hidden combatants at all — during a hidden creature's turn the last visible creature before it reads as
 * current (D42).
 * The DM's view tags hidden combatants "[hidden]", and shows an NPC's Concentration ("Concentrating: Hold Person (7
 * rounds left)") and the countdown of the hero's ("Bless: 7 rounds left", with heroConcentration).
 * heroAc is the hero's AC from the sheet (character.armorClass); without it the hero's line shows no AC.
 * With `heroes` (two heroes), each hero row reads its own sheet's AC and Concentration, and the player's view labels
 * hero rows 'hero'.
 */
export function summarizeCombat(state: CombatState, opts: SummaryOptions = {}): string {
  if (!state.active) return `Combat ended${state.encounterName ? `: ${state.encounterName}` : ''}.`;
  const forPlayer = !!opts.forPlayer;
  let current = currentCombatant(state);
  let currentIndex = state.turnIndex;
  if (forPlayer && current?.hidden) {
    currentIndex = playerTurnIndex(state);
    current = state.combatants[currentIndex] ?? null;
  }
  const header = `Combat${state.encounterName ? `: ${state.encounterName}` : ''} — round ${state.round}${current ? `, ${current.name}'s turn` : ''}`;
  const shown = state.combatants.map((c, i) => ({ c, i })).filter(({ c }) => !(forPlayer && c.hidden));
  const lines = shown.map(({ c, i }, n) => combatantLine(c, n + 1, i === currentIndex, forPlayer, opts));
  return [header, ...lines].join('\n');
}
