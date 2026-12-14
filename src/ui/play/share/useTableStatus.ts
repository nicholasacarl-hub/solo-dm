/**
 * The shared table's status line (C4) from the stores, for the line itself and for the controls that follow it (Send,
 * the session card, choices and rests: C5). Null for a campaign that isn't shared.
 */
import { useShallow } from 'zustand/react/shallow';
import { currentCombatant } from '@/engine/combat';
import { awaitingSecondHero } from '@/engine/party';
import { useGame } from '@/state/gameStore';
import { useSettings } from '@/state/settingsStore';
import { deviceId } from '@/storage/party/shareState';
import { isBusyPhase } from '../dmStatus';
import { usePlayView } from '../playView';
import { useSpeaker } from '../speaker';
import { useTableView } from './table';
import { tableMove, tableStatus, type TableStatusLine } from './tableStatus';

/** The status line now, or null (another campaign, or this device runs the DM). */
export function useTableStatus(): TableStatusLine | null {
  const view = useTableView();
  const game = useGame(
    useShallow((s) => ({
      busyHere: isBusyPhase(s.dm.phase),
      party: s.party,
      seats: s.campaign?.party,
      awaitingHero: awaitingSecondHero(s.campaign),
      hasSession: s.activeSession !== null,
      // One hero: a fight's current row is the hero's (its rows carry no characterId).
      heroRowsTurn: s.party.length === 1 && s.combat?.active === true && currentCombatant(s.combat)?.isPlayer === true,
    })),
  );
  const { move } = useSpeaker();
  const settings = useSettings(useShallow((s) => ({ hasKey: s.apiKey.trim() !== '', mockMode: s.mockMode })));
  const typed = usePlayView((s) => s.draft.trim() !== '');
  if (!view) return null;
  return tableStatus({
    me: deviceId(),
    view,
    busyHere: game.busyHere,
    party: game.party,
    seats: game.seats,
    awaitingHero: game.awaitingHero,
    hasSession: game.hasSession,
    move: tableMove(game.party, move, game.heroRowsTurn),
    hasKey: settings.hasKey,
    mockMode: settings.mockMode,
    typed,
    now: Date.now(),
  });
}

/** C5's rule for Send, choices and rests in a shared campaign: the words why they are off, or null when they're on. */
export function sendOff(status: TableStatusLine | null): string | null {
  return status && status.tone !== 'ready' ? status.lead : null;
}
