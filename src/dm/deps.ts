/**
 * Everything the DM needs from the outside world, behind one object that tests can replace.
 * Production code reads the live Zustand stores, the rules index and the Anthropic client;
 * tests swap in an in-memory store, a fake client and instant timers via setDmDeps().
 */
import type {
  BetaMessage,
  BetaRawMessageStreamEvent,
  MessageCreateParamsBase,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { getRulesIndex, invalidateRulesIndex, loadBuilderData, type RulesIndex } from '@/data';
import type { Rng } from '@/engine';
import { imagesAvailable, requestIllustration, type IllustrationRequest, type IllustrationStart } from '@/images';
import { newId } from '@/lib/id';
import { useGame, type GameStore } from '@/state/gameStore';
import { getSettings } from '@/state/settingsStore';
import { sharedTable, type SharedTable } from '@/state/shareStore';
import { listLibrarySources } from '@/storage';
import type { AppSettings, BuilderData } from '@/types';
import { getAnthropicClient } from './client';

/** The parts of a message stream the agent loop uses. The SDK's BetaMessageStream satisfies it. */
export interface DmMessageStream extends AsyncIterable<BetaRawMessageStreamEvent> {
  finalMessage(): Promise<BetaMessage>;
  abort(): void;
}

/** The parts of the Anthropic client the agent loop uses. */
export interface DmClient {
  beta: {
    messages: {
      stream(params: MessageCreateParamsBase, options?: { signal?: AbortSignal }): DmMessageStream;
    };
  };
}

/** Illustrations (src/images): whether they can be made now, and starting one in the background. */
export interface DmImages {
  /** A key is set and the player's frequency isn't "off" (the reason says what's missing). */
  available(settings: AppSettings): { ok: true } | { ok: false; reason: string };
  /** Resolves once the pending image is in the log; the picture is painted in the background. */
  request(req: IllustrationRequest): Promise<IllustrationStart>;
}

/** The parts of the Anthropic client testApiKey uses. */
export interface KeyCheckClient {
  models: { list(params: { limit: number }): PromiseLike<unknown> };
}

export interface DmDeps {
  /** A fresh snapshot of the game store (state + actions). */
  store: () => GameStore;
  settings: () => AppSettings;
  /** The real Anthropic client (the controller substitutes the mock DM in demo mode). */
  client: () => DmClient;
  keyClient: (apiKey: string) => KeyCheckClient;
  rulesIndex: () => Promise<RulesIndex>;
  invalidateRulesIndex: () => void;
  /**
   * Builder data for level_up, inventory_add, features_add and AC: merged, the SRD plus the accepted
   * options of the player's switched-on books (loadBuilderData, cached per rules-index version).
   * Callers treat a failure as "no data" and keep today's behavior.
   */
  builderData: () => Promise<BuilderData>;
  /** Imported books switched on in the player's Library (the DM searches them in every campaign). */
  libraryImports: () => Promise<{ id: string; name: string }[]>;
  images: DmImages;
  /** Randomness for engine calls; undefined = the engine's crypto RNG. */
  rng?: Rng;
  now: () => number;
  newId: () => string;
  /** Abortable delay (used by the mock DM to make streaming visible). */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Minimum interval between in-memory log updates while narration streams. */
  streamThrottleMs: number;
  /** The loaded campaign's shared table (Part A10), or null; tests leave it out. */
  shared?: () => SharedTable | null;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const defaultDeps: DmDeps = {
  store: () => useGame.getState(),
  settings: () => getSettings(),
  client: () => getAnthropicClient(),
  keyClient: (apiKey) => getAnthropicClient(apiKey),
  rulesIndex: () => getRulesIndex(),
  invalidateRulesIndex: () => invalidateRulesIndex(),
  builderData: () => loadBuilderData(),
  libraryImports: async () =>
    (await listLibrarySources()).filter((s) => s.kind === 'import' && s.enabled).map((s) => ({ id: s.id, name: s.title })),
  // Called lazily, so the images module may load after this one.
  images: {
    available: (settings) => imagesAvailable(settings),
    request: (req) => requestIllustration(req),
  },
  rng: undefined,
  now: () => Date.now(),
  newId: () => newId(),
  sleep: abortableSleep,
  streamThrottleMs: 60,
  shared: () => sharedTable(),
};

let current: DmDeps = defaultDeps;

export function deps(): DmDeps {
  return current;
}

/** Override some dependencies (tests). Returns the previous set so callers can restore it. */
export function setDmDeps(overrides: Partial<DmDeps>): DmDeps {
  const previous = current;
  current = { ...current, ...overrides };
  return previous;
}

export function resetDmDeps(): void {
  current = defaultDeps;
}
