import { describe, expect, it, vi } from 'vitest';

vi.mock('@/engine', () => import('./testing/fakeEngine'));
vi.mock('@/data', () => import('./testing/fakeData'));
vi.mock('@/state/gameStore', () => import('./testing/fakeGameStoreModule'));

import { DEFAULT_SETTINGS, MODELS, type AppSettings, type SessionRequest, type TranscriptMessage } from '@/types';
import { BETA_FALLBACKS, BETA_THINKING_BINDING, BETA_THINKING_UPDATES, buildMessageRequest, effectiveSettings } from './request';
import { DM_TOOLS } from './tools/definitions';

const transcript: TranscriptMessage[] = [
  { id: 't1', sessionId: 's', seq: 1, createdAt: 1, param: { role: 'user', content: [{ type: 'text', text: '<game_state>\n</game_state>' }, { type: 'text', text: 'Hi' }] } },
];

function request(settings: Partial<AppSettings> = {}) {
  return buildMessageRequest({ ...DEFAULT_SETTINGS, ...settings }, { systemPrompt: 'SYSTEM' }, transcript);
}

describe('buildMessageRequest', () => {
  it('builds the default request: adaptive thinking with drop_block, effort, cached system, auto-cached tail', () => {
    const r = request();
    expect(r.model).toBe('claude-opus-5-5');
    expect(r.max_tokens).toBe(32000);
    expect(r.thinking).toEqual({ type: 'adaptive', display: 'omitted', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
    expect(r.output_config).toEqual({ effort: 'medium' });
    expect(r.system).toEqual([{ type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral', ttl: '1h' } }]);
    expect(r.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(r.betas).toEqual([BETA_THINKING_BINDING, BETA_FALLBACKS]);
    expect(r.fallbacks).toBe('default');
    expect(r.messages).toEqual([transcript[0].param]);
    expect(r.tools).toEqual(DM_TOOLS);
  });

  it('never sends sampling parameters, forced tool choice or a prefill', () => {
    const r = request() as unknown as Record<string, unknown>;
    for (const key of ['temperature', 'top_p', 'top_k', 'tool_choice', 'stop_sequences']) expect(r).not.toHaveProperty(key);
    expect(request().messages.at(-1)?.role).not.toBe('assistant');
  });

  it('adds the progress-updates beta only for display "updates"', () => {
    const r = request({ thinkingDisplay: 'updates' });
    expect(r.betas).toEqual([BETA_THINKING_BINDING, BETA_THINKING_UPDATES, BETA_FALLBACKS]);
    expect(r.thinking).toMatchObject({ display: 'updates' });
    expect(request({ thinkingDisplay: 'summarized' }).betas).not.toContain(BETA_THINKING_UPDATES);
  });

  it('opts into fallbacks only when enabled and the model supports them', () => {
    const haiku = request({ model: 'claude-haiku-5-5' });
    expect(haiku.betas).toEqual([BETA_THINKING_BINDING]);
    expect(haiku).not.toHaveProperty('fallbacks');
    const off = request({ useFallbacks: false });
    expect(off.betas).toEqual([BETA_THINKING_BINDING]);
    expect(off).not.toHaveProperty('fallbacks');
    expect(request({ model: 'claude-sonnet-5-5' }).fallbacks).toBe('default');
  });

  it('uses the chosen cache TTL for both breakpoints and the chosen effort, model and max tokens', () => {
    const r = request({ cacheTtl: '5m', effort: 'high', model: 'claude-sonnet-5-5', maxTokens: 16000 });
    expect(r.system).toEqual([{ type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral', ttl: '5m' } }]);
    expect(r.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
    expect(r.output_config).toEqual({ effort: 'high' });
    expect(r.model).toBe('claude-sonnet-5-5');
    expect(r.max_tokens).toBe(16000);
  });

  it('sends the identical tools array every time', () => {
    expect(JSON.stringify(request().tools)).toBe(JSON.stringify(request({ effort: 'low' }).tools));
  });
});

describe("a shared campaign's frozen request settings (party batch 2, B1)", () => {
  const listed = (pick: (m: (typeof MODELS)[number]) => boolean) => {
    const found = MODELS.find(pick);
    if (!found) throw new Error('No listed model fits the test.');
    return found.id;
  };
  /** Another model than the default, with fallbacks; and one without them. */
  const OTHER = listed((m) => m.id !== DEFAULT_SETTINGS.model && m.supportsFallbacks);
  const NO_FALLBACKS = listed((m) => !m.supportsFallbacks);
  const FROZEN: SessionRequest = { model: OTHER, effort: 'max', thinkingDisplay: 'updates', cacheTtl: '5m', useFallbacks: true };
  const device: AppSettings = { ...DEFAULT_SETTINGS, apiKey: 'sk-ant-TEST-ONLY', maxTokens: 12_000 };

  it('effectiveSettings lays the five frozen settings over this device\'s, and returns them as they are without', () => {
    expect(effectiveSettings(device, {})).toBe(device);
    expect(effectiveSettings(device, { request: FROZEN })).toEqual({ ...device, ...FROZEN });
  });

  it('takes nothing else from the stored row: max tokens and the key stay this device\'s', () => {
    const stored = { ...FROZEN, maxTokens: 1, apiKey: 'sk-ant-TEST-OTHER', mockMode: true } as SessionRequest;
    const r = effectiveSettings(device, { request: stored });
    expect(r).toEqual({ ...device, ...FROZEN });
    expect(r.maxTokens).toBe(12_000);
  });

  it("builds the request from the session's model, effort, thinking display (with its beta), cache TTL and fallbacks", () => {
    const r = buildMessageRequest(device, { systemPrompt: 'SYSTEM', request: FROZEN }, transcript);
    expect(r.model).toBe(OTHER);
    expect(r.max_tokens).toBe(12_000);
    expect(r.output_config).toEqual({ effort: 'max' });
    expect(r.thinking).toEqual({ type: 'adaptive', display: 'updates', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
    expect(r.system).toEqual([{ type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral', ttl: '5m' } }]);
    expect(r.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
    expect(r.betas).toEqual([BETA_THINKING_BINDING, BETA_THINKING_UPDATES, BETA_FALLBACKS]);
    expect(r.fallbacks).toBe('default');

    // Fallbacks follow the session too: off there, or a frozen model without them, sends none.
    const off = buildMessageRequest(device, { systemPrompt: 'SYSTEM', request: { ...FROZEN, useFallbacks: false } }, transcript);
    expect(off.betas).toEqual([BETA_THINKING_BINDING, BETA_THINKING_UPDATES]);
    expect(off).not.toHaveProperty('fallbacks');
    const plain = buildMessageRequest(device, { systemPrompt: 'SYSTEM', request: { ...FROZEN, model: NO_FALLBACKS } }, transcript);
    expect(plain).not.toHaveProperty('fallbacks');
  });

  it('sends the same bytes from two devices with different settings, but for max_tokens', () => {
    const other: AppSettings = {
      ...DEFAULT_SETTINGS,
      apiKey: 'sk-ant-TEST-ONLY-2',
      model: NO_FALLBACKS,
      effort: 'low',
      thinkingDisplay: 'summarized',
      cacheTtl: '1h',
      useFallbacks: false,
      maxTokens: 8_000,
    };
    const session = { systemPrompt: 'SYSTEM', request: FROZEN };
    const here = buildMessageRequest(device, session, transcript);
    const there = buildMessageRequest(other, session, transcript);
    expect(there.max_tokens).toBe(8_000);
    expect(JSON.stringify({ ...there, max_tokens: 0 })).toBe(JSON.stringify({ ...here, max_tokens: 0 }));
  });

  it('leaves a session without frozen settings exactly as before', () => {
    expect(JSON.stringify(buildMessageRequest(device, { systemPrompt: 'SYSTEM' }, transcript))).toBe(
      JSON.stringify(buildMessageRequest(device, { systemPrompt: 'SYSTEM', request: undefined }, transcript)),
    );
    expect(buildMessageRequest({ ...DEFAULT_SETTINGS }, { systemPrompt: 'SYSTEM' }, transcript)).toEqual(request());
  });
});
