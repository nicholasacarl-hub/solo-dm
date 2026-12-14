/**
 * Two heroes at one device (Campaign.party): seats, names, death, lookups by name and by fight row, and the XP
 * split. Pure. A one-hero campaign has no party key; every function here reads it as that one hero.
 */
import { nameKey } from '@/lib/id';
import type { Campaign, Character, Combatant, CombatState, HeroSeat } from '@/types';

export const MAX_HEROES = 2;

type Seats = Pick<Campaign, 'characterId' | 'party'>;

/** Every hero's Character id in seat order: the seats, else the one hero, else none. */
export function heroIds(campaign: Seats | null | undefined): string[] {
  if (!campaign) return [];
  if (campaign.party?.length) return campaign.party.map((s) => s.characterId);
  return campaign.characterId ? [campaign.characterId] : [];
}

/** The sheets in seat order (heroIds); a sheet without a seat is left out. */
export function inSeatOrder(campaign: Seats, sheets: readonly (Character | null | undefined)[]): Character[] {
  const byId = new Map(sheets.flatMap((c) => (c ? [[c.id, c] as const] : [])));
  return heroIds(campaign).flatMap((id) => byId.get(id) ?? []);
}

/** A hero's name for text: the trimmed name, or "The hero" when it is blank. */
export function heroName(hero: Pick<Character, 'name'>): string {
  return hero.name.trim() || 'The hero';
}

/**
 * The hero is dead: by the death saves, or at Exhaustion 6 (srd:condition:exhaustion: "You die if your Exhaustion
 * level is 6.").
 */
export function isDead(hero: Pick<Character, 'deathSaves' | 'exhaustion'>): boolean {
  return hero.deathSaves.dead || hero.exhaustion >= 6;
}

/** A campaign made for two heroes whose second hero isn't built yet. */
export function awaitingSecondHero(campaign: Pick<Campaign, 'party'> | null | undefined): boolean {
  return campaign?.party !== undefined && campaign.party.length < MAX_HEROES;
}

/** The hero's player is away (HeroSeat.away). Never true with one hero. */
export function isAway(campaign: Pick<Campaign, 'party'> | null | undefined, characterId: string): boolean {
  return campaign?.party?.some((s) => s.characterId === characterId && s.away === true) ?? false;
}

/** The hero a name means: the full name (nameKey), else a first name only one hero has; null when none or unsure. */
export function findHero<T extends Pick<Character, 'name'>>(heroes: readonly T[], name: string): T | null {
  const key = nameKey(name);
  if (!key) return null;
  const full = heroes.filter((h) => nameKey(h.name) === key);
  if (full.length) return full.length === 1 ? full[0] : null;
  const first = heroes.filter((h) => nameKey(h.name.trim().split(/\s+/)[0] ?? '') === key);
  return first.length === 1 ? first[0] : null;
}

/** A fight's row for a hero: the one with its characterId, else (one hero: rows carry no id) the hero row. */
export function heroRow(state: CombatState, characterId?: string): Combatant | undefined {
  const rows = state.combatants.filter((c) => c.isPlayer);
  return rows.find((c) => c.characterId !== undefined && c.characterId === characterId) ?? rows.find((c) => c.characterId === undefined);
}

/** One hero's sheet, or both heroes' (in seat order): what the spell-end cascades read. */
export type HeroSheets = Character | readonly Character[] | null;

export function sheetsOf(heroes: HeroSheets): readonly Character[] {
  if (heroes === null) return [];
  return 'id' in heroes ? [heroes] : heroes;
}

/** The sheet a hero row plays: by its characterId, else (one hero) the one sheet. */
export function sheetOf(row: Combatant, heroes: readonly Character[]): Character | undefined {
  if (!row.isPlayer) return undefined;
  return row.characterId === undefined ? heroes[0] : heroes.find((h) => h.id === row.characterId);
}

export interface XpHero {
  id: string;
  /** Has a row in the fight that ends. */
  fought: boolean;
  away: boolean;
  dead: boolean;
}

/**
 * A fight's XP with two heroes: the award split evenly between the living heroes who fought, rounded down
 * (srd:rule:round-down); a hero who was away gets the same share, a dead hero none. The GM awards XP
 * (srd:rule:experience-points): the even split is this app's way of doing it. Null when no hero who fought lives.
 */
export function xpShares(award: number, heroes: readonly XpHero[]): { share: number; ids: string[] } | null {
  const fighters = heroes.filter((h) => h.fought && !h.dead).length;
  if (fighters === 0) return null;
  return { share: Math.floor(award / fighters), ids: heroes.filter((h) => !h.dead && (h.fought || h.away)).map((h) => h.id) };
}

/** The seats with `characterId` as the lead's: the first seat renamed, or a first seat when there is none. */
export function withLeadSeat(party: readonly HeroSeat[], characterId: string): HeroSeat[] {
  return party.length ? [{ ...party[0], characterId }, ...party.slice(1)] : [{ characterId }];
}

/** "Start without them": a campaign waiting for its second hero becomes a one-hero campaign (no party key). */
export function withoutParty<C extends Pick<Campaign, 'party'>>(campaign: C): C {
  const { party: _party, ...solo } = campaign;
  return solo as C;
}

/**
 * A save's seats made to agree with the sheets it carries (read leniently: a hand-edited file): seats without a
 * sheet or repeated go, the lead's seat comes first (added when missing), at most MAX_HEROES, a lone seat never
 * away, and never every hero away. No party key: unchanged, unless the save carries more than one sheet (each then
 * gets a seat, so no hero is lost).
 */
export function normalizeParty<C extends Seats>(campaign: C, sheetIds: readonly string[]): C {
  const raw: unknown = campaign.party ?? (sheetIds.length > 1 ? sheetIds.map((characterId) => ({ characterId })) : undefined);
  // A party of null (a hand-edited save) reads as no party key.
  if (raw === undefined) return campaign.party === undefined ? campaign : withoutParty(campaign);
  const seats = (Array.isArray(raw) ? raw : []).flatMap(readSeat);
  const known = seats.filter((s, i) => sheetIds.includes(s.characterId) && seats.findIndex((x) => x.characterId === s.characterId) === i);
  const lead = campaign.characterId;
  const ordered = lead ? [known.find((s) => s.characterId === lead) ?? { characterId: lead }, ...known.filter((s) => s.characterId !== lead)] : [];
  const party = ordered.slice(0, MAX_HEROES);
  // One seat is never away (nobody else is at the table), and neither are both.
  if (party[0] && (party.length < MAX_HEROES || party.every((s) => s.away))) {
    const { away: _away, ...seat } = party[0];
    party[0] = seat;
  }
  return { ...campaign, party };
}

/** A seat as read from a save: its hero, `away` only when true, `levelUpAt` only as a level from 1 to 19. */
function readSeat(value: unknown): HeroSeat[] {
  if (typeof value !== 'object' || value === null) return [];
  const { characterId, away, levelUpAt } = value as Record<string, unknown>;
  if (typeof characterId !== 'string' || !characterId) return [];
  const ready = typeof levelUpAt === 'number' && Number.isInteger(levelUpAt) && levelUpAt >= 1 && levelUpAt <= 19;
  return [{ characterId, ...(away === true && { away: true as const }), ...(ready && { levelUpAt }) }];
}
