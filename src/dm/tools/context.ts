/**
 * What a tool handler receives, plus helpers shared by the handlers: precondition checks,
 * atomic character updates, and log lines.
 */
import {
  conditionKey,
  conditionName,
  findHero,
  heroName,
  isAway,
  matchStandardCondition,
  normalizeConditionId,
  type HeroSheets,
} from '@/engine';
import type { DmPhase, GameStore } from '@/state/gameStore';
import type { SharedTable } from '@/state/shareStore';
import type {
  ActiveCondition,
  Campaign,
  Character,
  CombatState,
  D20TestResult,
  GameEvent,
  NewLogEntry,
  PlayerRollType,
  ToolActivityIcon,
} from '@/types';
import type { DmDeps } from '../deps';

export interface ToolContext {
  deps: DmDeps;
  /** Aborted when the player cancels; handlers waiting on the player must stop. */
  signal: AbortSignal;
  /** Update the status bar while the tool runs. */
  status(activity: string, phase?: Extract<DmPhase, 'tool' | 'waiting-player'>): void;
}

/** What goes back to Claude as the tool_result. */
export interface ToolOutcome {
  content: string;
  isError?: boolean;
}

/** A problem with the tool call itself (bad target, missing field, rule violation): returned as is_error. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export function ok(content: string): ToolOutcome {
  return { content };
}

export function fail(content: string): ToolOutcome {
  return { content, isError: true };
}

export function requireCampaign(store: GameStore): Campaign {
  if (!store.campaign) throw new ToolInputError('No campaign is loaded.');
  return store.campaign;
}

export function requireCharacter(store: GameStore): Character {
  if (!store.character) {
    throw new ToolInputError('The hero has no character sheet yet. Ask the player to finish their character in the builder.');
  }
  return store.character;
}

/** Two heroes are in play (the store's party): every two-hero branch of the DM checks this. */
export function twoHeroes(store: Pick<GameStore, 'party'>): boolean {
  return store.party.length > 1;
}

/** What spell-end cascades and checks read: the one hero's sheet (or null), or both heroes' in seat order. */
export function heroSheets(store: Pick<GameStore, 'party' | 'character'>): HeroSheets {
  return twoHeroes(store) ? store.party : store.character;
}

/** Tools that act on one hero, and whether an away hero is refused. take_rest picks its heroes itself (B4). */
export const HERO_TOOLS: ReadonlyMap<string, { present: boolean }> = new Map([
  ['request_player_roll', { present: true }],
  ['update_character', { present: false }],
  ['level_up', { present: true }],
  ['transform_character', { present: true }],
  ['get_character_sheet', { present: false }],
]);

/** Why an away hero can't act now. */
export function awayRefusal(hero: Pick<Character, 'name'>): string {
  const n = heroName(hero);
  return `${n} is away: this waits until ${n}'s player is back. Keep ${n} off-screen until then.`;
}

/**
 * Two heroes: the hero a tool's `hero` names (findHero: the full name, or a first name only one hero has). Missing
 * or unknown is an error naming both; with `present`, an away hero is refused.
 */
export function requireHero(store: Pick<GameStore, 'party' | 'campaign'>, name: string | undefined, opts: { present: boolean }): Character {
  const names = store.party.map((h) => `"${h.name.trim()}"`).join(' or ');
  if (name === undefined) throw new ToolInputError(`Two heroes are in play: pass hero ${names}.`);
  const hero = findHero(store.party, name);
  if (!hero) throw new ToolInputError(`No hero is called "${name.trim()}": pass hero ${names}.`);
  if (opts.present && isAway(store.campaign, hero.id)) throw new ToolInputError(awayRefusal(hero));
  return hero;
}

/** A log line written for one hero of two: the player's roll card carries the hero's id, a tool line the name. */
function heroEntry(entry: NewLogEntry, hero: Character): NewLogEntry {
  if (entry.kind === 'roll' && entry.actor === 'player') return { ...entry, characterId: hero.id };
  if (entry.kind === 'tool') return { ...entry, summary: `${heroName(hero)}: ${entry.summary}` };
  return entry;
}

/**
 * Two heroes: the context a tool runs in for one hero. Its store is the live store with that hero as `character`,
 * so the one-hero code (rolls, sheet changes, level-ups, rests, dialogs, log lines) acts on that hero. One hero: ctx.
 */
export function forHero(ctx: ToolContext, characterId: string): ToolContext {
  if (!twoHeroes(ctx.deps.store())) return ctx;
  const store = (): GameStore => {
    const s = ctx.deps.store();
    const hero = s.party.find((h) => h.id === characterId);
    if (!hero) throw new ToolInputError("That hero isn't part of this campaign.");
    return {
      ...s,
      character: hero,
      updateCharacter: (fn, id) => s.updateCharacter(fn, id ?? characterId),
      // The roll and Hit Dice dialogs name the hero; a confirm dialog isn't about one hero.
      requestInteraction: (request) => s.requestInteraction(request.kind === 'confirm' ? request : { ...request, characterId }),
      appendLog: (entry) => s.appendLog(heroEntry(entry, hero)),
    };
  };
  return { ...ctx, deps: { ...ctx.deps, store } };
}

/** Shared campaigns: the hero's player isn't at the device running the DM (the app rolls; saves, level-ups wait). */
export function playedElsewhere(ctx: Pick<ToolContext, 'deps'>, hero: Pick<Character, 'id'>): boolean {
  const table = ctx.deps.shared?.();
  return table !== undefined && table !== null && !table.playsHere(hero.id);
}

/** What the DM is told about a hero played on the other device (B5), by the hero's name. */
export const PLAYED_ELSEWHERE = {
  /** T1: a roll the app made for the hero (performPlayerRoll, any roll mode but 'auto'). */
  rolled: (name: string): string => `Rolled by the app: ${name}'s player isn't at this device.`,
  /** T2: Hit Point Dice the app spent in a Short Rest (any roll mode but 'auto'). */
  hitDice: (name: string): string => `Hit Point Dice spent by the app: ${name}'s player isn't at this device.`,
  /** T3: a death saving throw waits for a message from the hero's player (every roll mode). */
  deathSave: (name: string): string =>
    `${name}'s player isn't at this device, so ${name}'s death saving throw waits: end your response at ${name}'s turn (choices ${name}), and call request_player_roll for it in reply to a message from ${name}'s player.`,
  /** T4: level_up waits for a message from the hero's player (every roll mode). */
  levelUp: (name: string): string =>
    `${name}'s player isn't at this device, so ${name}'s level-up waits: tell the players it's ready, and call level_up with hero "${name}" in reply to a message from ${name}'s player. If ${name}'s player levels ${name} up on the sheet instead, the app tells you.`,
  /** T5: levelUpReadyLine for a present hero played on the other device. */
  levelUpReady: (name: string): string =>
    `${name} has enough XP to level up. ${name}'s player isn't at this device: tell the players it's ready, and call level_up with hero "${name}" in reply to a message from ${name}'s player.`,
} as const;

/**
 * The line for a hero who can level up: today's words with one hero; with two, by name (an away hero's waits). A
 * shared campaign's hero played on the other device gets T5 (`shared`: the DM's deps().shared).
 */
export function levelUpReadyLine(store: Pick<GameStore, 'party' | 'campaign'>, hero: Character, shared?: SharedTable | null): string {
  if (!twoHeroes(store)) return 'The hero has enough XP to level up: call level_up at a fitting moment.';
  const name = heroName(hero);
  if (isAway(store.campaign, hero.id)) return `${name} has enough XP to level up; the level-up waits until ${name}'s player is back.`;
  if (shared && !shared.playsHere(hero.id)) return PLAYED_ELSEWHERE.levelUpReady(name);
  return `${name} has enough XP to level up: call level_up with hero "${name}" at a fitting moment.`;
}

/** Result shape of the engine's pure character functions. */
export interface CharacterChange {
  character: Character;
}

/**
 * Apply a pure engine change atomically through the store and return the engine's full result.
 * `fn` runs against the store's latest character.
 */
export async function mutateCharacter<T extends CharacterChange>(
  ctx: ToolContext,
  fn: (c: Character) => T,
): Promise<T> {
  const store = ctx.deps.store();
  requireCharacter(store);
  let result: T | undefined;
  await store.updateCharacter((c) => {
    result = fn(c);
    return result.character;
  });
  if (!result) throw new Error('The character update did not run.');
  return result;
}

/** Precondition texts about the game state (returned with fail(), spec §4.2). */
export const NO_COMBAT = 'No combat is active. Use start_combat first.';
export const NO_MAP = 'This fight has no battle map: describe positions in words, or add one with update_map create.';
export const MAPS_OFF = "Battle maps are Off in this campaign's table rules: keep this fight in the theater of the mind.";
/** Two heroes: battle maps are for one hero for now (the map tools refuse; start_combat ignores a map). */
export const PARTY_MAPS = "Battle maps aren't available with two heroes yet: keep this fight in the theater of the mind.";
export const PARTY_MAP_IGNORED = "Battle maps aren't available with two heroes yet: the map was ignored.";

/**
 * Apply a pure engine change to the store's latest combat (store.updateCombat) and return the engine's full result.
 * Every combat handler does its awaiting first (rules index, rolls, the player's answers), then writes once through
 * this against the latest state, so nothing written meanwhile (a move the player committed) is lost. When `fn`
 * returns the same state, nothing is written. Throwing inside `fn` aborts the write.
 */
export async function mutateCombat<T extends { state: CombatState }>(ctx: ToolContext, fn: (c: CombatState) => T): Promise<T> {
  const store = ctx.deps.store();
  if (!store.combat) throw new ToolInputError(NO_COMBAT);
  let result: T | undefined;
  await store.updateCombat((c) => {
    result = fn(c);
    return result.state;
  });
  if (!result) throw new Error('The combat update did not run.');
  return result;
}

export async function logEntry(ctx: ToolContext, entry: NewLogEntry): Promise<void> {
  await ctx.deps.store().appendLog(entry);
}

export async function logTool(
  ctx: ToolContext,
  tool: string,
  icon: ToolActivityIcon,
  summary: string,
  extra: { detail?: string; secret?: boolean; refId?: string } = {},
): Promise<void> {
  const entry: NewLogEntry = { kind: 'tool', tool, icon, summary };
  if (extra.detail) entry.detail = extra.detail;
  if (extra.secret) entry.secret = true;
  if (extra.refId) entry.refId = extra.refId;
  await logEntry(ctx, entry);
}

export async function logRoll(
  ctx: ToolContext,
  roll: {
    actor: 'player' | 'dm';
    purpose: string;
    result: D20TestResult;
    secret?: boolean;
    manual?: boolean;
    rollType?: PlayerRollType;
  },
): Promise<void> {
  const entry: NewLogEntry = {
    kind: 'roll',
    actor: roll.actor,
    purpose: roll.purpose,
    roll: roll.result,
    secret: roll.secret ?? false,
  };
  if (roll.manual) entry.manual = true;
  if (roll.rollType) entry.rollType = roll.rollType;
  await logEntry(ctx, entry);
}

export function eventLines(events: readonly GameEvent[]): string[] {
  return events.map((e) => (e.type === 'warning' ? `Warning: ${e.message}` : e.message));
}

export function warningsOf(events: readonly GameEvent[]): GameEvent[] {
  return events.filter((e) => e.type === 'warning');
}

export function changesOf(events: readonly GameEvent[]): GameEvent[] {
  return events.filter((e) => e.type !== 'warning');
}

/**
 * A line for each added name kept as a homebrew condition although a condition's word is in it ("Protection from
 * Poison"): the DM's name decides (the engine's strict match), and the DM sees that no rules of that condition
 * apply and how to apply them. Only names among the creature's conditions `after` the change count, so an add the
 * engine refused gets no line.
 */
export function keptHomebrewLines(added: readonly { condition: string }[] | undefined, after: readonly ActiveCondition[]): string[] {
  const lines = (added ?? []).flatMap(({ condition }) => {
    const name = condition.trim();
    const word = matchStandardCondition(name) ? null : normalizeConditionId(name);
    if (!word || !after.some((c) => conditionKey(c.id) === conditionKey(name))) return [];
    const standard = conditionName(word);
    return [`Kept "${name}" as a homebrew condition: no ${standard} rules apply. To apply ${standard}, add "${standard}".`];
  });
  return [...new Set(lines)];
}

/** Copy of an object without its undefined values (so upserts never blank existing fields). */
export function defined<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  return out;
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
