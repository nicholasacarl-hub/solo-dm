/**
 * The shared table as the play screen reads it (Part C): the view of the table open for the loaded campaign and the
 * heroes played on this device. A campaign that isn't shared gets null from each, so its screens stay as before.
 */
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isDead } from '@/engine/party';
import { characterLevel } from '@/engine/rules';
import { useGame } from '@/state/gameStore';
import { playsHere, useShare, type ShareView } from '@/state/shareStore';
import { deviceId } from '@/storage/party/shareState';
import type { Campaign, Character } from '@/types';

/** The view, when it is the loaded campaign's table. */
function ownView(view: ShareView, loaded: string | null): ShareView | null {
  return view.campaignId !== null && view.campaignId === loaded ? view : null;
}

/** The shared table's view for the loaded campaign, or null (other campaigns). Re-renders on every poll. */
export function useTableView(): ShareView | null {
  const loaded = useGame((s) => s.campaignId);
  const view = useShare();
  return ownView(view, loaded);
}

/** True while the loaded campaign is the shared campaign open at the table. */
export function useIsSharedTable(): boolean {
  const loaded = useGame((s) => s.campaignId);
  return useShare((v) => ownView(v, loaded) !== null);
}

/** The same outside React. */
export function tableView(): ShareView | null {
  return ownView(useShare.getState(), useGame.getState().campaignId);
}

/**
 * A hero is played here (A10's playsHere): its seat, both heroes while Both here is on, or a hero no device seats.
 * Every hero is, without a table or with a damaged record (whose status line stops play anyway).
 */
export function playedHere(view: Pick<ShareView, 'record' | 'bothHere'> | null, characterId: string, me = deviceId()): boolean {
  return !view?.record || playsHere(view.record, characterId, me, view.bothHere);
}

/** The ids of the heroes played here, or null for a campaign that isn't shared. */
export function hereIdsNow(): string[] | null {
  const view = tableView();
  if (!view) return null;
  const me = deviceId();
  return useGame
    .getState()
    .party.map((h) => h.id)
    .filter((id) => playedHere(view, id, me));
}

/** The ids of the heroes played here, or null for a campaign that isn't shared; the same array between polls. */
export function useHereIds(): readonly string[] | null {
  const loaded = useGame((s) => s.campaignId);
  const ids = useGame(useShallow((s) => s.party.map((h) => h.id)));
  // A string, so a poll that changes nothing here re-renders nothing.
  const key = useShare((v) => {
    const view = ownView(v, loaded);
    if (!view) return null;
    const me = deviceId();
    return ids.filter((id) => playedHere(view, id, me)).join('\n');
  });
  return useMemo(() => (key === null ? null : key === '' ? [] : key.split('\n')), [key]);
}

/** Where a hero of a shared campaign is played, for the Party panel (C8). */
export type HeroPlace = 'here' | 'elsewhere' | 'nowhere';

/** Seated on this device (or Both here) → here; on another device → elsewhere; on none → nowhere. */
export function heroPlace(view: Pick<ShareView, 'record' | 'bothHere'>, characterId: string, me = deviceId()): HeroPlace {
  const seats = view.record?.file.seats ?? {};
  if (seats[me] === characterId) return 'here';
  if (Object.values(seats).includes(characterId)) return view.bothHere ? 'here' : 'elsewhere';
  return 'nowhere';
}

/** The hero is dying: 0 Hit Points, not stable and not dead. */
export function isDying(hero: Pick<Character, 'hp' | 'deathSaves' | 'exhaustion'>): boolean {
  return hero.hp.current <= 0 && !hero.deathSaves.stable && !isDead(hero);
}

/** The DM found a level-up ready while the hero's player wasn't at the device running it (HeroSeat.levelUpAt). */
export function levelUpMarked(seats: Campaign['party'], hero: Character): boolean {
  const at = seats?.find((s) => s.characterId === hero.id)?.levelUpAt;
  return at !== undefined && at === characterLevel(hero);
}
