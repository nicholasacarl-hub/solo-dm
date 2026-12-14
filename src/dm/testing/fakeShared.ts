/**
 * TEST ONLY: a SharedTable for the DM's tests (deps().shared), recording the turns it is asked to take and the moves
 * it is asked to finish. Without options it plays every hero here, can run, takes at once and publishes.
 */
import type { SharedTable, TurnRequest } from '@/state/shareStore';

export interface FakeSharedOptions {
  seat?: string | null;
  playsHere?: (id: string) => boolean;
  cannotRun?: string | null;
  take?: (turn: TurnRequest) => Promise<void>;
  finish?: () => Promise<'published' | 'lost' | 'kept'>;
  holds?: boolean;
}

export function fakeSharedTable(opts: FakeSharedOptions = {}): {
  table: SharedTable;
  calls: { take: TurnRequest[]; finish: (string | null)[] };
} {
  const calls = { take: [] as TurnRequest[], finish: [] as (string | null)[] };
  const table: SharedTable = {
    seat: opts.seat ?? null,
    playsHere: (id) => (opts.playsHere ? opts.playsHere(id) : true),
    cannotRun: () => opts.cannotRun ?? null,
    async take(turn) {
      calls.take.push(turn);
      await opts.take?.(turn);
    },
    async finish(next) {
      calls.finish.push(next);
      return opts.finish ? opts.finish() : 'published';
    },
    holds: () => opts.holds ?? false,
  };
  return { table, calls };
}
