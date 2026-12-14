/**
 * How the player sees cache reads in a shared campaign (C13): the cache numbers of the first request of this device's
 * latest move. That request shows whether the prompt cache came from the other device's move. UI only: it reads the
 * session's usage totals as the store keeps them, and no DM code changes.
 */
import { useEffect, useState } from 'react';
import { useGame } from '@/state/gameStore';
import { useShare } from '@/state/shareStore';
import type { UsageTotals } from '@/types';

export interface MoveCacheReading {
  /** Tokens the move's first request read from the prompt cache. */
  read: number;
  /** Tokens it wrote to the cache. */
  written: number;
  /** How long the session's cache lasts without a move ('5m' or '1h'). */
  ttl: '5m' | '1h';
}

type CacheCounts = Pick<UsageTotals, 'requests' | 'cacheReadTokens' | 'cacheWriteTokens'>;

const NO_USAGE: CacheCounts = { requests: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** A reading, and the session it was taken in (another session's reading doesn't show). */
interface Kept {
  sessionId: string;
  read: number;
  written: number;
}

/**
 * Arms when `useShare.runningHere` turns true, keeping the active session's usage; at the first change of
 * `usage.requests` after that, keeps the difference of the cache reads and writes. Null before this device's first
 * run in the session (and always for a campaign that isn't shared, which never runs as a shared table).
 */
export function useMoveCache(): MoveCacheReading | null {
  const [kept, setKept] = useState<Kept | null>(null);
  const sessionId = useGame((s) => s.activeSession?.id ?? null);
  const ttl = useGame((s): MoveCacheReading['ttl'] => (s.activeSession?.request?.cacheTtl === '5m' ? '5m' : '1h'));

  useEffect(() => {
    let campaignId = useShare.getState().campaignId;
    // Set while a move runs here, until its first request: the session and usage it is measured from.
    let armed: { sessionId: string | null; usage: CacheCounts } | null = null;
    const unShare = useShare.subscribe((state, prev) => {
      if (state.campaignId !== campaignId) {
        campaignId = state.campaignId;
        armed = null;
        setKept(null);
      }
      if (state.runningHere && !prev.runningHere) {
        const active = useGame.getState().activeSession;
        armed = { sessionId: active?.id ?? null, usage: active?.usage ?? NO_USAGE };
      } else if (!state.runningHere && prev.runningHere) {
        armed = null;
      }
    });
    const unGame = useGame.subscribe((state) => {
      const active = state.activeSession;
      if (!armed || !active) return;
      // A session the move started counts from zero.
      const base = active.id === armed.sessionId ? armed.usage : NO_USAGE;
      if (active.usage.requests === base.requests) return;
      armed = null;
      setKept({
        sessionId: active.id,
        read: active.usage.cacheReadTokens - base.cacheReadTokens,
        written: active.usage.cacheWriteTokens - base.cacheWriteTokens,
      });
    });
    return () => {
      unShare();
      unGame();
    };
  }, []);

  if (!kept || kept.sessionId !== sessionId) return null;
  return { read: kept.read, written: kept.written, ttl };
}
