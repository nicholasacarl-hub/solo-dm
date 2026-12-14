/**
 * Two heroes at one device: whose move it is and which hero the next words go as. One hero: no speaker, and nothing
 * changes (the hook's selector then returns the same values every time).
 */
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isOoc } from '@/dm';
import { currentCombatant } from '@/engine/combat';
import { findHero, isAway, isDead } from '@/engine/party';
import { useGame } from '@/state/gameStore';
import type { Campaign, Character, CombatState, LogEntry } from '@/types';
import { usePlayView } from './playView';

export interface Move {
  hero: Character;
  /**
   * 'turn': the hero's turn in a fight. 'move': the DM named the hero, the DM hasn't answered the hero's words yet,
   * or only this hero can act.
   */
  kind: 'turn' | 'move';
}

/** In a fight, the hero whose turn it is (the current row's characterId); else null. */
export function turnHeroId(combat: CombatState | null): string | null {
  const row = combat?.active ? currentCombatant(combat) : null;
  return row?.isPlayer && row.characterId !== undefined ? row.characterId : null;
}

/**
 * The hero the log gives the move to: the one the DM's newest finished narration named after "choices"
 * (DmLogEntry.next) since the last in-character player message, or, when the DM said nothing after that message
 * (stopped before any narration, or failed), that message's hero. The DM's answer to an out-of-character message
 * leaves the move where it was, so the scan goes past it (isOoc: the DM's own reading, "(OOC)" included). Null when
 * none, or when the name fits no hero.
 */
export function loggedMoveId(log: readonly LogEntry[], party: readonly Character[]): string | null {
  let named: string | null | undefined;
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e.kind === 'dm') {
      if (!e.streaming && named === undefined) named = e.next ?? null;
    } else if (e.kind === 'player') {
      if (isOoc(e.text)) named = undefined;
      else if (named === undefined) return e.characterId ?? null;
      else break;
    } else if (e.kind === 'session') {
      break;
    }
  }
  return named ? (findHero(party, named)?.id ?? null) : null;
}

/**
 * Whose move it is among the heroes who can act (at the table and alive): in a fight the hero whose turn it is, else
 * the hero the log gives it to, else the only one who can act. Null with one hero, or when either may act.
 */
export function whoseMove(
  party: readonly Character[],
  seats: Campaign['party'],
  turnId: string | null,
  loggedId: string | null,
): Move | null {
  if (party.length < 2) return null;
  const able = party.filter((h) => !isAway({ party: seats }, h.id) && !isDead(h));
  const turn = able.find((h) => h.id === turnId);
  if (turn) return { hero: turn, kind: 'turn' };
  const hero = able.find((h) => h.id === loggedId) ?? (able.length === 1 ? able[0] : undefined);
  return hero ? { hero, kind: 'move' } : null;
}

/**
 * The hero the next words go as: the hand pick (any hero at the table, a dead one's player included), else whose
 * move it is, else the hero on screen, else the first who can act, else the first at the table.
 */
export function speakerFor(
  party: readonly Character[],
  seats: Campaign['party'],
  pick: string | null,
  move: Move | null,
  focusedId: string | undefined,
): Character | null {
  if (party.length < 2) return null;
  const table = party.filter((h) => !isAway({ party: seats }, h.id));
  const able = table.filter((h) => !isDead(h));
  return table.find((h) => h.id === pick) ?? move?.hero ?? able.find((h) => h.id === focusedId) ?? able[0] ?? table[0] ?? null;
}

/** The speaker now, outside React (sendToDm). */
export function currentSpeaker(): Character | null {
  const s = useGame.getState();
  if (s.party.length < 2) return null;
  const seats = s.campaign?.party;
  const move = whoseMove(s.party, seats, turnHeroId(s.combat), loggedMoveId(s.log, s.party));
  return speakerFor(s.party, seats, usePlayView.getState().speaker, move, s.character?.id);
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
  return useMemo(() => {
    const move = whoseMove(party, seats, turnId, loggedId);
    return { move, speaker: speakerFor(party, seats, pick, move, focusedId) };
  }, [party, seats, turnId, loggedId, pick, focusedId]);
}

/** Two heroes: the current name of the hero a log entry belongs to (its characterId); undefined otherwise. */
export function useHeroName(characterId: string | undefined): string | undefined {
  return useGame((s) => (characterId === undefined ? undefined : s.party.find((h) => h.id === characterId)?.name.trim() || undefined));
}
