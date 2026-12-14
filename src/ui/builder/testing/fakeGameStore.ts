/**
 * TEST ONLY: an in-memory stand-in for '@/state/gameStore' with spy actions, so UI tests don't
 * depend on storage. Usage:
 *
 *   vi.mock('@/state/gameStore', async () => (await import('@/ui/builder/testing/fakeGameStore')).fakeGameStoreModule());
 *   beforeEach(() => resetFakeGame({ character: sampleCharacter(), campaign: sampleCampaign() }));
 */
import { vi } from 'vitest';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { withLeadSeat } from '@/engine/party';
import type { GameStore } from '@/state/gameStore';
import { heroById, noticeFor, withLevelUpReady, withSheet } from '@/state/heroes';
import type { Campaign, Character, CombatState, LogEntry } from '@/types';

export type FakeGame = UseBoundStore<StoreApi<GameStore>>;

const initialDmStatus = { phase: 'idle' as const, activity: null, error: null, retryable: false };

const notUsed = (name: string) => () => {
  throw new Error(`fakeGameStore: ${name} is not faked`);
};

function actions(get: () => GameStore, set: (partial: Partial<GameStore>) => void): Partial<GameStore> {
  return {
    loadCampaign: vi.fn(async () => undefined),
    updateCampaign: vi.fn(async (patch: Partial<Campaign> | ((c: Campaign) => Campaign)) => {
      const current = get().campaign!;
      const next = typeof patch === 'function' ? patch(current) : { ...current, ...patch };
      set({ campaign: next });
      return next;
    }),
    // Two heroes as the store (A4): a hero after the first keeps its seat; any other is the lead.
    setCharacter: vi.fn(async (character: Character) => {
      if (get().party.some((h, i) => i > 0 && h.id === character.id)) {
        set({ ...withSheet(get(), character), character });
        return;
      }
      const campaign = get().campaign;
      set({
        character,
        party: [character, ...get().party.slice(1)],
        campaign: campaign
          ? { ...campaign, characterId: character.id, ...(campaign.party && { party: withLeadSeat(campaign.party, character.id) }) }
          : null,
      });
    }),
    updateCharacter: vi.fn(async (fn: (c: Character) => Character, characterId?: string) => {
      const current = heroById(get(), characterId);
      if (!current) throw new Error('No character loaded');
      const next = { ...fn(current), updatedAt: current.updatedAt + 1 };
      set(withSheet(get(), next));
      return next;
    }),
    addHero: vi.fn(async (character: Character) => {
      const s = get();
      const campaign = s.campaign;
      const seats = campaign?.party?.length ? campaign.party : s.party.length ? [{ characterId: s.party[0].id }] : [];
      set({
        party: [...s.party, character],
        character,
        campaign: campaign ? { ...campaign, party: [...seats, { characterId: character.id }] } : null,
      });
    }),
    focusHero: vi.fn((characterId: string) => {
      const hero = get().party.find((h) => h.id === characterId);
      if (hero) set({ character: hero });
    }),
    markLevelUpReady: vi.fn(async (characterId: string) => {
      const { campaign, party } = get();
      const hero = party.find((h) => h.id === characterId);
      const next = campaign && hero ? withLevelUpReady(campaign, hero) : null;
      if (next) set({ campaign: next });
    }),
    updateCombat: vi.fn(async (fn: (c: CombatState) => CombatState) => {
      const combat = get().combat;
      if (!combat) throw new Error('There is no combat running.');
      const next = fn(combat);
      if (next !== combat) set({ combat: next });
      return next;
    }),
    queueDmNotice: vi.fn((text: string, characterId?: string) =>
      set({ pendingDmNotices: [...get().pendingDmNotices, noticeFor(get().party, text, characterId)] }),
    ),
    appendLog: vi.fn(async (entry) => {
      const log = get().log;
      const full = { ...entry, id: `log-${log.length + 1}`, campaignId: 'camp-1', sessionId: null, seq: log.length + 1, createdAt: 1 } as LogEntry;
      set({ log: [...log, full] });
      return full;
    }),
  };
}

function baseState(): GameStore {
  const missing = [
    'unloadCampaign',
    'reload',
    'startSession',
    'updateSession',
    'endActiveSession',
    'appendTranscript',
    'truncateTranscriptAfter',
    'updateLog',
    'removeLog',
    'setCombat',
    'commitHeroMove',
    'undoHeroMove',
    'upsertJournal',
    'deleteJournal',
    'upsertQuest',
    'deleteQuest',
    'upsertClock',
    'deleteClock',
    'saveHomebrew',
    'deleteHomebrew',
    'addUsage',
    'setDmStatus',
    'requestInteraction',
    'resolveInteraction',
    'cancelInteraction',
    'takeDmNotices',
    'setAway',
  ] as const;
  const stubs = Object.fromEntries(missing.map((name) => [name, notUsed(name)])) as unknown as GameStore;
  return {
    ...stubs,
    campaignId: null,
    campaign: null,
    character: null,
    party: [],
    sessions: [],
    activeSession: null,
    transcript: [],
    log: [],
    combat: null,
    journal: [],
    quests: [],
    clocks: [],
    homebrew: [],
    dm: initialDmStatus,
    interaction: null,
    pendingDmNotices: [],
    heroMoveUndo: [],
    loading: false,
    loadError: null,
  } as GameStore;
}

let store: FakeGame | null = null;

export function fakeGameStoreModule(): { useGame: FakeGame; initialDmStatus: typeof initialDmStatus } {
  store = create<GameStore>()(() => baseState());
  return { useGame: store, initialDmStatus };
}

/** Reset the fake store with fresh spies and the given state. */
export function resetFakeGame(state: Partial<GameStore> = {}): FakeGame {
  if (!store) throw new Error('Mock @/state/gameStore with fakeGameStoreModule() first.');
  const s = store;
  s.setState(
    {
      ...baseState(),
      ...actions(s.getState, (p) => s.setState(p)),
      campaignId: state.campaign?.id ?? null,
      ...state,
      party: state.party ?? (state.character ? [state.character] : []),
    },
    true,
  );
  return s;
}

/** Make jsdom's <dialog> support showModal()/close() (used by the shared Dialog component). */
export function installDialogPolyfill(): void {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void; close?: () => void };
  if (typeof proto.showModal !== 'function') {
    proto.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
  }
  if (typeof proto.close !== 'function') {
    proto.close = function close(this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
  }
}
