/**
 * Seed the real game store with fixtures and spy-wrapped fake actions, so tests can render the
 * Play screen without IndexedDB or the DM and assert on store calls.
 */
import { vi, type Mock } from 'vitest';
import { useGame, type GameStoreActions, type GameStoreState } from '@/state/gameStore';
import { useShare, type ShareView } from '@/state/shareStore';
import { writeShare, type ShareRecord } from '@/storage/party/shareState';
import { createFakeActions, fixtureState } from './fakeGame';

export type ActionSpies = { [K in keyof GameStoreActions]: Mock<GameStoreActions[K]> };

export function seedGame(overrides: Partial<GameStoreState> = {}): ActionSpies {
  const fakes = createFakeActions();
  const spies: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(fakes)) spies[name] = vi.fn(fn);
  // A test that swaps the hero gets a matching party unless it sets one.
  const state = { ...fixtureState(), ...overrides };
  useGame.setState({ ...state, party: overrides.party ?? (state.character ? [state.character] : []), ...spies });
  return spies as unknown as ActionSpies;
}

/**
 * A shared campaign for Part C's tests: the record (writeShare, under its head's campaign id) and the shared table's
 * view (useShare), ready, with no problem, unless `view` says otherwise.
 */
export function seedShared(record: ShareRecord, view: Partial<ShareView> = {}): void {
  const campaignId = record.file.campaignId;
  writeShare(campaignId, record);
  useShare.setState({
    campaignId,
    ready: true,
    record,
    problem: null,
    publishing: false,
    runningHere: false,
    unsent: false,
    bothHere: false,
    editsOff: null,
    ...view,
  });
}
