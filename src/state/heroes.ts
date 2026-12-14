/**
 * Two heroes in the game store: pure helpers shared by the store and its test fakes. A one-hero campaign's party
 * is [character]; every two-hero branch checks party.length > 1.
 */
import { readCompanions } from '@/engine/companions';
import { heroName, MAX_HEROES } from '@/engine/party';
import { xpToNextLevel } from '@/engine/progression';
import { characterLevel } from '@/engine/rules';
import { nameKey } from '@/lib/id';
import type { Campaign, Character } from '@/types';
import type { GameStoreState } from './gameStore';

type Heroes = Pick<GameStoreState, 'character' | 'party'>;

/** The state change that puts `sheet` in place: in `party` (by id) and as `character` when it is the hero in focus. */
export function withSheet(s: Heroes, sheet: Character): Heroes {
  const party = s.party.some((h) => h.id === sheet.id) ? s.party.map((h) => (h.id === sheet.id ? sheet : h)) : s.party;
  return { party, character: !s.character || s.character.id === sheet.id ? sheet : s.character };
}

/**
 * A hero of the party by id (the sheet in focus when it is that hero, as with one hero); without an id, the hero in
 * focus.
 */
export function heroById(s: Heroes, characterId?: string): Character | null {
  if (characterId === undefined || s.character?.id === characterId) return s.character;
  return s.party.find((h) => h.id === characterId) ?? null;
}

/** Why a second hero can't be added now, or null. With `name`, also a name another hero or a companion has. */
export function addHeroRefusal(
  s: Pick<GameStoreState, 'party' | 'campaign' | 'activeSession' | 'combat'>,
  name?: string,
): string | null {
  if (s.party.length === 0) return 'Build the first hero before adding a second.';
  if (s.party.length >= MAX_HEROES) return 'This campaign already has two heroes.';
  if (s.activeSession) return 'End the session at the table first, then add the hero.';
  if (s.combat?.active) return 'Finish the fight before adding a hero.';
  const key = name === undefined ? '' : nameKey(name);
  const taken = key && (s.party.some((h) => nameKey(h.name) === key) || readCompanions(s.campaign).some((c) => nameKey(c.name) === key));
  return taken ? `Another hero or a companion is already called ${name?.trim()}.` : null;
}

/**
 * Why a hero can't take this name: another hero has it (findHero couldn't tell them apart), else null. `others` are
 * the other heroes, so one hero never clashes.
 */
export function nameClash(others: readonly Pick<Character, 'name'>[], name: string): string | null {
  const key = nameKey(name);
  return key && others.some((h) => nameKey(h.name) === key) ? `The other hero is already called ${name.trim()}: give this hero another name.` : null;
}

/**
 * Two heroes: a notice about one hero names the hero ("Player is now concentrating…" → "Rook is now concentrating…")
 * or that hero's player ("Player set HP…" → "Rook's player set HP…"); any other gets "For Rook: " in front. One hero,
 * or no id: the text as it is.
 */
export function noticeFor(party: readonly Character[], text: string, characterId?: string): string {
  const hero = characterId !== undefined && party.length > 1 ? party.find((h) => h.id === characterId) : undefined;
  if (!hero) return text;
  const name = heroName(hero);
  const words = text.trimStart();
  const is = /^Player is\b/.exec(words);
  if (is) return `${name} is${words.slice(is[0].length)}`;
  const lead = /^(?:The player|Player)\b/.exec(words);
  return lead ? `${name}'s player${words.slice(lead[0].length)}` : `For ${name}: ${words}`;
}

/**
 * The optional hero id for a store action about one hero (updateCharacter, queueDmNotice): [id] with two heroes,
 * else [] — spread into the call, so a one-hero call keeps exactly its arguments (fn), (text).
 */
export function heroArgs(s: Pick<GameStoreState, 'party'>, characterId: string | undefined): [] | [string] {
  return s.party.length > 1 && characterId !== undefined ? [characterId] : [];
}

export function awayNotice(name: string): string {
  return `${name} is away: keep ${name} off-screen (out of scenes, rolls, rests and fights) until ${name}'s player is back.`;
}

/**
 * The back notice, with the level-up that waited: in an XP campaign when the hero has the XP; in a milestone campaign
 * when the other hero is a higher level now (the other hero may have leveled up meanwhile).
 */
export function backNotice(hero: Character, campaign: Pick<Campaign, 'settings'>, other?: Character): string {
  const name = heroName(hero);
  const back = `${name} is back: bring ${name} back into the story at a fitting moment.`;
  if (!campaign.settings.milestoneLeveling) return xpToNextLevel(hero) === 0 ? `${back} ${name} has enough XP to level up.` : back;
  const [mine, theirs] = [characterLevel(hero), other ? characterLevel(other) : 0];
  if (!other || theirs <= mine) return back;
  const o = heroName(other);
  return `${back} ${name} is level ${mine} and ${o} is level ${theirs}: if ${o} leveled up while ${name} was away, ${name} levels up now too.`;
}

/** The second hero joins. `shared`: a campaign shared on two devices, where that player plays from their own. */
export function joinNotice(name: string, level: number, shared = false): string {
  const where = shared ? 'from a second device' : 'at this device';
  return `${name} joins the party at level ${level}: a second player now plays ${name} ${where}. Bring ${name} into the story early in this session.`;
}

/**
 * Shared campaigns: the campaign with the hero's seat marked level-up ready at the hero's level (markLevelUpReady),
 * or null when the hero has no seat or the seat already says so.
 */
export function withLevelUpReady(campaign: Campaign, hero: Character): Campaign | null {
  const level = characterLevel(hero);
  const seat = campaign.party?.find((p) => p.characterId === hero.id);
  if (!seat || seat.levelUpAt === level) return null;
  return { ...campaign, party: campaign.party?.map((p) => (p.characterId === hero.id ? { ...p, levelUpAt: level } : p)) };
}
