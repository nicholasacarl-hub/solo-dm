/**
 * Two heroes: whose move it is (docs/DESIGN.md, Two heroes and Two devices). Pure. The UI shows it, and a shared
 * campaign publishes it as head.next when a move ends, so the DM can't depend on the UI for it.
 */
import { currentCombatant } from './combat';
import { findHero, isAway, isDead } from './party';
import type { Campaign, Character, CombatState, LogEntry } from '@/types';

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
export function loggedMoveId(log: readonly LogEntry[], party: readonly Character[], isOoc: (text: string) => boolean): string | null {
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
