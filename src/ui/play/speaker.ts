/**
 * Two heroes at one device: whose move it is and which hero the next words go as. One hero: no speaker, and nothing
 * changes (the hook's selector then returns the same values every time). A shared campaign (C1): the speaker is always
 * a hero played on this device. Whose move it is lives in the engine (src/engine/whoseMove.ts); it is re-exported here.
 */
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isOoc } from '@/dm';
import { isAway, isDead } from '@/engine/party';
import { loggedMoveId as loggedMoveIdIn, turnHeroId, whoseMove, type Move } from '@/engine/whoseMove';
import { useGame } from '@/state/gameStore';
import type { Campaign, Character, LogEntry } from '@/types';
import { usePlayView } from './playView';
import { hereIdsNow, useHereIds } from './share/table';

export { turnHeroId, whoseMove, type Move };

/**
 * The hero the log gives the move to (engine loggedMoveId), with the DM's own reading of out-of-character words.
 */
export function loggedMoveId(log: readonly LogEntry[], party: readonly Character[]): string | null {
  return loggedMoveIdIn(log, party, isOoc);
}

/**
 * The hero the next words go as: the hand pick (any hero at the table, a dead one's player included), else whose
 * move it is, else the hero on screen, else the first who can act, else the first at the table. A shared campaign
 * passes the heroes played here (`here`): only those can speak, so a move that is another device's hero's is skipped.
 */
export function speakerFor(
  party: readonly Character[],
  seats: Campaign['party'],
  pick: string | null,
  move: Move | null,
  focusedId: string | undefined,
  here?: readonly string[] | null,
): Character | null {
  if (party.length < 2) return null;
  const table = party.filter((h) => !isAway({ party: seats }, h.id) && (!here || here.includes(h.id)));
  const able = table.filter((h) => !isDead(h));
  const moved = move && (!here || here.includes(move.hero.id)) ? move.hero : undefined;
  return table.find((h) => h.id === pick) ?? moved ?? able.find((h) => h.id === focusedId) ?? able[0] ?? table[0] ?? null;
}

/** The speaker now, outside React (sendToDm). */
export function currentSpeaker(): Character | null {
  const s = useGame.getState();
  if (s.party.length < 2) return null;
  const seats = s.campaign?.party;
  const move = whoseMove(s.party, seats, turnHeroId(s.combat), loggedMoveId(s.log, s.party));
  return speakerFor(s.party, seats, usePlayView.getState().speaker, move, s.character?.id, hereIdsNow());
}

const NO_HEROES: Character[] = [];

/**
 * The speaker and whose move it is, for the composer. The selector returns ids and stored references, so streaming
 * narration re-renders it only when whose move it is changes.
 */
export function useSpeaker(): { speaker: Character | null; move: Move | null } {
  const { party, seats, turnId, loggedId, focusedId } = useGame(
    useShallow((s) => {
      const two = s.party.length > 1;
      return {
        party: two ? s.party : NO_HEROES,
        seats: two ? s.campaign?.party : undefined,
        turnId: two ? turnHeroId(s.combat) : null,
        loggedId: two ? loggedMoveId(s.log, s.party) : null,
        focusedId: two ? s.character?.id : undefined,
      };
    }),
  );
  const pick = usePlayView((s) => s.speaker);
  // A shared campaign: the heroes played here (null otherwise).
  const here = useHereIds();
  return useMemo(() => {
    const move = whoseMove(party, seats, turnId, loggedId);
    return { move, speaker: speakerFor(party, seats, pick, move, focusedId, here) };
  }, [party, seats, turnId, loggedId, pick, focusedId, here]);
}

/** Two heroes: the current name of the hero a log entry belongs to (its characterId); undefined otherwise. */
export function useHeroName(characterId: string | undefined): string | undefined {
  return useGame((s) => (characterId === undefined ? undefined : s.party.find((h) => h.id === characterId)?.name.trim() || undefined));
}
