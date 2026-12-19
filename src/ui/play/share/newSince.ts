/**
 * "New since you last played" (extras E2): at a shared table, a divider before the first log entry newer than the
 * one this device's player last saw, placed when the table's first look at GitHub is done and when a move or an edit
 * of the other device has just been shown. Shared campaigns only: PlayScreen starts watchSeen with the table.
 */
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { useGame } from '@/state/gameStore';
import { useShare, type ShareView } from '@/state/shareStore';
import { onSharedWrite } from '@/storage/party/shareState';
import type { LogEntry } from '@/types';
import { readSeen, writeSeen, type Seen } from './seen';

/** The open shared table's divider: the entry it sits before, or null. Memory only. */
export interface NewSince {
  campaignId: string | null;
  entryId: string | null;
}

export const useNewSince: UseBoundStore<StoreApi<NewSince>> = create<NewSince>()(() => ({ campaignId: null, entryId: null }));

/** The first entry after `seen` (by id; when that entry is gone, the first stamped later); -1 for none. */
export function firstNewIndex(log: readonly Pick<LogEntry, 'id' | 'createdAt'>[], seen: Seen | null): number {
  if (!seen) return -1;
  const at = log.findIndex((entry) => entry.id === seen.id);
  if (at >= 0) return at + 1 < log.length ? at + 1 : -1;
  return log.findIndex((entry) => entry.createdAt > seen.at);
}

const pageVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

/**
 * Watch the shared table of `campaignId` from its opening (PlayScreen's listenToTable): place and clear the divider,
 * and keep what this device's player has seen. Returns the stop, which runs before the campaign unloads.
 */
export function watchSeen(campaignId: string): () => void {
  let seen = readSeen(campaignId);
  let started = false;
  let shown = 0;
  useNewSince.setState({ campaignId, entryId: null });

  const newest = (): Seen | null => {
    const game = useGame.getState();
    const last = game.campaignId === campaignId ? game.log.at(-1) : undefined;
    return last ? { id: last.id, at: last.createdAt } : null;
  };
  const remember = () => {
    const point = newest();
    if (!point) return;
    seen = point;
    writeSeen(campaignId, point);
  };
  /** The divider is on screen: its entry is still in the story. */
  const dividerShowing = () => {
    const { campaignId: id, entryId } = useNewSince.getState();
    return id === campaignId && entryId !== null && useGame.getState().log.some((entry) => entry.id === entryId);
  };
  /** The player looked away, came back or left: the newest entry, unless new entries still wait behind the divider. */
  const keepSeen = () => {
    if (started && !dividerShowing()) remember();
  };
  const place = () => {
    if (dividerShowing()) return;
    const game = useGame.getState();
    if (game.campaignId !== campaignId) return;
    const i = firstNewIndex(game.log, seen);
    if (i >= 0) useNewSince.setState({ campaignId, entryId: game.log[i].id });
  };
  const onView = (view: ShareView, before: ShareView) => {
    if (view.campaignId !== campaignId) return;
    if (view.runningHere) {
      // The player plays: this device took the turn.
      if (!before.runningHere) useNewSince.setState({ campaignId, entryId: null });
      return;
    }
    if (!view.ready) return;
    if (!started) {
      started = true;
      shown = view.shown;
      // A first visit since this device joined (or since this marker came in): what is here counts as seen.
      if (seen === null) remember();
      else place();
    } else if (view.shown !== shown) {
      shown = view.shown;
      place();
    }
  };
  // Hidden: what the player saw. Shown again: what landed here meanwhile (this device's own DM answer) is seen too;
  // a move of the other device that arrived meanwhile has placed the divider, which keeps it new.
  const onVisibility = () => keepSeen();
  const onPageHide = () => {
    if (pageVisible()) keepSeen();
  };
  const stopView = useShare.subscribe(onView);
  const stopWrites = onSharedWrite((id) => {
    if (id === campaignId && pageVisible()) remember();
  });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);
  return () => {
    stopView();
    stopWrites();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    if (pageVisible()) keepSeen();
    if (useNewSince.getState().campaignId === campaignId) useNewSince.setState({ campaignId: null, entryId: null });
  };
}
