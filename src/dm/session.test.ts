import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/engine', () => import('./testing/fakeEngine'));
vi.mock('@/data', () => import('./testing/fakeData'));
vi.mock('@/state/gameStore', () => import('./testing/fakeGameStoreModule'));

import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaRefusalStopDetails,
  BetaToolResultBlockParam,
  MessageCreateParamsBase,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { APIConnectionError } from '@anthropic-ai/sdk';
import { isToldAndAnswered } from '@/engine';
import { isSeqAnswered } from '@/lib/answered';
import { heroMoveBlock, pendingPlayerStop } from '@/state/heroMove';
import { TurnRefusal, type TurnRequest } from '@/state/shareStore';
import { sampleCharacter, sampleMappedCombat, sampleParty, samplePartyCampaign, samplePartyCombat, sampleStopCombat } from '@/test/fixtures';
import { DEFAULT_IMAGE_SETTINGS, DEFAULT_SETTINGS, MODELS } from '@/types';
import type { BattleMap, CombatState, DmLogEntry, PlayerLogEntry, TranscriptMessage, TurnMove } from '@/types';
import { MAX_ITERATIONS, MAX_MAPPED_ITERATIONS, NOTES } from './agent';
import { resetDmDeps } from './deps';
import { describeError } from './errors';
import { illustrationsSection } from './modes';
import { DM_INSTRUCTIONS, MAGIC_WEAPON_RULE, PARTY_INSTRUCTIONS, SHARED_INSTRUCTIONS } from './prompts';
import { makeMessage, textBlock, thinkingBlock, toolUseBlock } from './scripted';
import { canRegenerate } from './index';
import { DmSessionController, isMagicWeaponsNote, LATE_MOVES_NOTE, magicWeaponsNote, MAGIC_WEAPONS_NOTE, openingRequest, parseNotices, WRAP_UP_REQUEST } from './session';
import { systemNotes } from './transcript';
import { fakeDice } from './testing/fakeEngine';
import { fakeSharedTable, type FakeSharedOptions } from './testing/fakeShared';
import { autoRespond } from './testing/fakeStore';
import { answerRolls, NO_IMAGE_KEY, setupHarness, type Harness, type HarnessOptions } from './testing/harness';

beforeEach(() => fakeDice.reset());
afterEach(() => resetDmDeps());

const end = (text: string) => makeMessage([textBlock(text)], 'end_turn');

function blocksOf(param: BetaMessageParam): BetaContentBlockParam[] {
  if (param.role === 'system' || typeof param.content === 'string') return [];
  return param.content;
}

function textOfUser(param: BetaMessageParam, index: number): string {
  const block = blocksOf(param)[index];
  return block?.type === 'text' ? block.text : '';
}

function toolResults(param: BetaMessageParam): BetaToolResultBlockParam[] {
  return blocksOf(param).filter((b): b is BetaToolResultBlockParam => b.type === 'tool_result');
}

/** The app's notes a system message carries, in the order the DM reads them. */
const notesOf = (m: TranscriptMessage) => systemNotes([m]).flatMap(parseNotices);

const refusal: BetaRefusalStopDetails = {
  type: 'refusal',
  category: null,
  explanation: null,
  fallback_credit_token: null,
  fallback_has_prefill_claim: null,
  recommended_model: null,
};

/** The append-only invariant: identical system/tools, and each request extends the previous one. */
function expectAppendOnly(requests: MessageCreateParamsBase[]): void {
  const [first] = requests;
  for (const [i, request] of requests.entries()) {
    expect(JSON.stringify(request.system), `system of request ${i}`).toBe(JSON.stringify(first.system));
    expect(JSON.stringify(request.tools), `tools of request ${i}`).toBe(JSON.stringify(first.tools));
    if (i === 0) continue;
    const previous = requests[i - 1].messages;
    expect(request.messages.length).toBeGreaterThan(previous.length);
    previous.forEach((m, j) => expect(JSON.stringify(request.messages[j]), `request ${i} message ${j}`).toBe(JSON.stringify(m)));
  }
}

describe('beginOrResume', () => {
  it('freezes a system prompt, logs the session start, and lets the DM open the adventure', async () => {
    fakeDice.queue(9);
    const h = setupHarness({
      steps: [
        makeMessage(
          [
            thinkingBlock('Open on the docks.', 'sig-open'),
            toolUseBlock('toolu_scene', 'set_scene', { location: 'Saltmarsh Docks', time_of_day: 'dusk', new_scene: true }),
            toolUseBlock('toolu_journal', 'update_journal', { entries: [{ kind: 'npc', name: 'Captain Ysolde', summary: 'Harbor master with a secret.' }] }),
          ],
          'tool_use',
        ),
        end('The fog parts. **Captain Ysolde** waits on the pier.\n\n```choices\nGreet her\nHang back\n```'),
      ],
    });
    await h.controller.beginOrResume();

    const s = h.s();
    expect(s.activeSession?.number).toBe(1);
    expect(s.campaign?.sessionCount).toBe(1);
    const prompt = s.activeSession?.systemPrompt ?? '';
    expect(prompt.startsWith(DM_INSTRUCTIONS)).toBe(true);
    expect(prompt).toContain('The Drowned Lantern');
    expect(h.client.requests[0].system).toEqual([{ type: 'text', text: prompt, cache_control: { type: 'ephemeral', ttl: '1h' } }]);

    expect(s.log[0]).toMatchObject({ kind: 'session', event: 'start', sessionNumber: 1 });
    expect(s.log.at(-1)).toMatchObject({ kind: 'dm', choices: ['Greet her', 'Hang back'] });
    expect(textOfUser(s.transcript[0].param, 1)).toContain('<app_request type="session_start" session="1">');
    expect(s.campaign?.scene.location).toBe('Saltmarsh Docks');
    expect(s.journal.some((j) => j.name === 'Captain Ysolde')).toBe(true);

    // No-op when a session is already active.
    await h.controller.beginOrResume();
    expect(h.client.requests).toHaveLength(2);
  });

  it('opens later sessions with a "previously" instruction and the chronicle in the prompt', async () => {
    const h = setupHarness({
      campaign: { sessionCount: 1 },
      state: {
        sessions: [
          {
            id: 'old',
            campaignId: 'camp-1',
            number: 1,
            status: 'ended',
            model: 'claude-opus-5-5',
            systemPrompt: 'old prompt',
            startedAt: 1,
            endedAt: 2,
            recap: 'You found the drowned bell.',
            dmNotes: 'The bell is cursed.',
            usage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0 },
            contextTokens: 0,
          },
        ],
      },
      steps: [end('*Previously…* You found the drowned bell.')],
    });
    await h.controller.beginOrResume();
    const s = h.s();
    expect(s.activeSession?.number).toBe(2);
    expect(s.activeSession?.systemPrompt).toContain('You found the drowned bell.');
    expect(s.activeSession?.systemPrompt).toContain('The bell is cursed.');
    expect(textOfUser(s.transcript[0].param, 1)).toContain('session="2"');
  });
});

describe('the append-only invariant', () => {
  it('keeps system and tools byte-identical and only ever extends the messages', async () => {
    fakeDice.queue(9, 14);
    const h = setupHarness({
      steps: [
        makeMessage([thinkingBlock('Plan the opening.', 'sig-1'), toolUseBlock('toolu_1', 'set_scene', { location: 'Docks', new_scene: true })], 'tool_use'),
        makeMessage([thinkingBlock('Now narrate.', 'sig-2'), textBlock('The docks are quiet.')], 'end_turn'),
        makeMessage([thinkingBlock('A stealth check.', 'sig-3'), toolUseBlock('toolu_2', 'roll_dice', { expression: '1d20+1', purpose: 'Guard Perception', secret: true })], 'tool_use'),
        makeMessage([textBlock('The guard yawns.')], 'end_turn'),
        makeMessage([thinkingBlock('Look it up.', 'sig-4'), toolUseBlock('toolu_3', 'lookup_rules', { query: 'opportunity attacks' })], 'tool_use'),
        end('You slip past.'),
      ],
    });
    await h.controller.beginOrResume();
    h.s().queueDmNotice('The player changed narration length to brief.');
    await h.controller.sendPlayerMessage('I sneak past the guard.');
    await h.controller.sendPlayerMessage('OOC: what triggers an opportunity attack?');

    expect(h.client.requests).toHaveLength(6);
    expectAppendOnly(h.client.requests);
    // The notice arrived as a system message right after that turn's user message.
    const third = h.client.requests[2].messages;
    expect(third.at(-1)?.role).toBe('system');
    expect(third.at(-2)?.role).toBe('user');
    // Thinking blocks were passed back unchanged.
    expect(JSON.stringify(h.client.requests[5].messages)).toContain('"signature":"sig-1"');
    // No request ever ended with a finished assistant message (no prefill).
    for (const r of h.client.requests) expect(r.messages.at(-1)?.role).not.toBe('assistant');
  });
});

describe('regenerate', () => {
  it('re-runs the last response when it only read state, trimming from the end', async () => {
    const h = setupHarness({
      withSession: true,
      steps: [
        makeMessage([toolUseBlock('toolu_s', 'get_character_sheet', {})], 'tool_use'),
        end('First draft.'),
        end('Second draft.'),
      ],
    });
    h.s().queueDmNotice('Settings changed.');
    await h.controller.sendPlayerMessage('Describe my gear.');
    expect(h.controller.regenerateProblem()).toBeNull();
    expect(canRegenerate()).toBe(true);
    await h.controller.regenerate();

    const s = h.s();
    expect(s.log.map((e) => e.kind)).toEqual(['player', 'dm']);
    expect((s.log[1] as DmLogEntry).text).toBe('Second draft.');
    expect(s.transcript.map((m) => m.param.role)).toEqual(['user', 'system', 'assistant']);
    // The regenerated request is exactly the original turn's first request.
    expect(h.client.requests[2].messages).toEqual(h.client.requests[0].messages);
  });

  it('refuses when the last response changed the game state', async () => {
    fakeDice.queue(12);
    const h = setupHarness({
      withSession: true,
      steps: [makeMessage([toolUseBlock('toolu_r', 'roll_dice', { expression: '1d20', purpose: 'Luck' })], 'tool_use'), end('Fate decides.')],
    });
    await h.controller.sendPlayerMessage('I trust to luck.');
    expect(canRegenerate()).toBe(false);
    await expect(h.controller.regenerate()).rejects.toThrow(/already changed the game.*roll_dice/);
    expect(h.client.requests).toHaveLength(2);
  });

  it('refuses when there is nothing to regenerate', async () => {
    const h = setupHarness({ withSession: true });
    await expect(h.controller.regenerate()).rejects.toThrow(/no DM response/i);
  });
});

describe('endSession', () => {
  it('records final notes, writes the recap privately, and ends the session', async () => {
    const h = setupHarness({
      withSession: true,
      steps: [
        end('You reach the lighthouse.'),
        makeMessage([toolUseBlock('toolu_j', 'update_journal', { entries: [{ kind: 'location', name: 'The Lighthouse', summary: 'Cold and lit.' }] })], 'tool_use'),
        end('## Recap\nYou reached the lighthouse and found it lit.\n\n## DM Notes\nThe keeper is the drowned thing.'),
      ],
    });
    await h.controller.sendPlayerMessage('I go to the lighthouse.');
    await h.controller.endSession();

    const s = h.s();
    expect(s.activeSession).toBeNull();
    const ended = s.sessions.find((x) => x.id === 'sess-1');
    expect(ended).toMatchObject({ status: 'ended', recap: 'You reached the lighthouse and found it lit.', dmNotes: 'The keeper is the drowned thing.' });
    expect(s.log.slice(-2)).toMatchObject([
      { kind: 'recap', sessionNumber: 1, text: 'You reached the lighthouse and found it lit.' },
      { kind: 'session', event: 'end', sessionNumber: 1 },
    ]);
    // The private notes never reached the visible log.
    expect(JSON.stringify(s.log)).not.toContain('drowned thing');
    expect(textOfUser(h.client.requests[1].messages.at(-1) as BetaMessageParam, 1)).toBe(WRAP_UP_REQUEST);
  });

  it('finds the recap even when it comes before the last tool call', async () => {
    const h = setupHarness({
      withSession: true,
      steps: [
        end('Hello.'),
        makeMessage(
          [textBlock('## Recap\nYou slept.\n\n## DM Notes\nWolves at dawn.'), toolUseBlock('toolu_q', 'update_quest', { title: 'Survive', status: 'completed' })],
          'tool_use',
        ),
        end('All saved.'),
      ],
    });
    await h.controller.sendPlayerMessage('Hi.');
    await h.controller.endSession();
    expect(h.s().sessions[0]).toMatchObject({ recap: 'You slept.', dmNotes: 'Wolves at dawn.\n\nAll saved.' });
  });

  it('uses the whole text as the recap when the headings are missing', async () => {
    const h = setupHarness({ withSession: true, steps: [end('Hello.'), end('You survived the night.')] });
    await h.controller.sendPlayerMessage('Hi.');
    await h.controller.endSession();
    expect(h.s().sessions[0]).toMatchObject({ recap: 'You survived the night.', dmNotes: null });
  });

  it('closes a session where nothing was played without asking for a recap', async () => {
    const h = setupHarness({ withSession: true });
    await h.controller.endSession();
    expect(h.client.requests).toHaveLength(0);
    expect(h.s().activeSession).toBeNull();
    expect(h.s().log.at(-1)).toMatchObject({ kind: 'session', event: 'end' });
  });
});

describe('player rolls and cancellation', () => {
  it('waits for the roll dialog in prompt mode and reports the result', async () => {
    const h = setupHarness({
      withSession: true,
      campaignSettings: { playerRollMode: 'prompt' },
      steps: [
        makeMessage([toolUseBlock('toolu_p', 'request_player_roll', { roll_type: 'skill', skill: 'stealth', dc: 15, reason: 'Slip past — or be seen' })], 'tool_use'),
        end('You melt into the shadows.'),
      ],
    });
    const statuses: string[] = [];
    const unsubscribe = h.store.subscribe((s) => statuses.push(s.dm.phase));
    answerRolls(h.store, 14);
    await h.controller.sendPlayerMessage('I sneak.');
    unsubscribe();

    expect(statuses).toContain('waiting-player');
    const [result] = toolResults(h.s().transcript[2].param);
    // Mira's Stealth: DEX +2, not proficient → 16 vs DC 15. The DM gets the verdict…
    expect(String(result.content)).toMatch(/16.*DC 15.*success/);
    // …but the DC wasn't revealed, so the player's roll card shows the total without target or verdict.
    const card = h.s().log.find((e) => e.kind === 'roll');
    expect(card).toMatchObject({ actor: 'player', roll: { total: 16, natural: 14 } });
    expect(card?.kind === 'roll' && card.roll).not.toHaveProperty('dc');
    expect(card?.kind === 'roll' && card.roll).not.toHaveProperty('success');
  });

  it('cancel() while the player is rolling cancels the dialog and keeps the transcript valid', async () => {
    const h = setupHarness({
      withSession: true,
      campaignSettings: { playerRollMode: 'prompt' },
      steps: [
        makeMessage(
          [
            toolUseBlock('toolu_w', 'request_player_roll', { roll_type: 'save', ability: 'dex', dc: 13, reason: 'Dodge the falling beam' }),
            toolUseBlock('toolu_after', 'roll_dice', { expression: '2d6', purpose: 'Beam damage' }),
          ],
          'tool_use',
        ),
      ],
    });
    const unsubscribe = h.store.subscribe((s) => {
      if (s.interaction) queueMicrotask(() => h.controller.cancel());
    });
    await h.controller.sendPlayerMessage('I run under the beam.');
    unsubscribe();

    const s = h.s();
    expect(s.interaction).toBeNull();
    expect(s.dm.phase).toBe('idle');
    expect(s.transcript.map((m) => m.param.role)).toEqual(['user', 'assistant', 'user']);
    const results = toolResults(s.transcript[2].param);
    expect(results.map((r) => [r.tool_use_id, r.is_error])).toEqual([
      ['toolu_w', true],
      ['toolu_after', true],
    ]);
    expect(String(results[1].content)).toBe(NOTES.cancelled);
    expect(h.client.requests).toHaveLength(1);

    // The next turn appends cleanly after the cancelled one.
    h.client.push(end('The dust settles.'));
    await h.controller.sendPlayerMessage('I look around.');
    expect(h.s().transcript.map((m) => m.param.role)).toEqual(['user', 'assistant', 'user', 'user', 'assistant']);
  });

  it('a roll the player dismisses comes back as an error result and the DM carries on', async () => {
    const h = setupHarness({
      withSession: true,
      campaignSettings: { playerRollMode: 'physical' },
      steps: [makeMessage([toolUseBlock('toolu_d', 'request_player_roll', { roll_type: 'ability', ability: 'str', reason: 'Lift the gate' })], 'tool_use'), end('Fine — the gate stays shut.')],
    });
    const unsubscribe = h.store.subscribe((s) => {
      const pending = s.interaction;
      if (pending) queueMicrotask(() => h.s().cancelInteraction(pending.id, 'dismissed'));
    });
    await h.controller.sendPlayerMessage('I lift the gate.');
    unsubscribe();
    const [result] = toolResults(h.s().transcript[2].param);
    expect(result).toMatchObject({ is_error: true });
    expect(String(result.content)).toMatch(/dismissed/);
    expect(h.s().transcript.at(-1)?.param.role).toBe('assistant');
  });
});

describe('stopping a turn', () => {
  it('a send right after Stop waits for the stopped run to unwind instead of failing (the X-card mid-stream)', async () => {
    const h = setupHarness({ withSession: true });
    let xCard: Promise<void> | undefined;
    let phaseAfterCancel: string | undefined;
    const idleWhileBusy: string[] = [];
    const unsubscribe = h.store.subscribe((s) => {
      if (s.dm.phase === 'idle' && h.controller.isBusy()) idleWhileBusy.push(s.dm.activity ?? '');
    });
    h.client.push({
      message: end('A hooded figure waits beyond, a knife in one hand and something worse in the other.'),
      stream: {
        chunkSize: 6,
        beforeEvent: (index) => {
          if (index !== 4) return;
          h.controller.cancel();
          phaseAfterCancel = h.s().dm.phase;
          xCard = h.controller.sendPlayerMessage('[X-card] Please steer away from the current content.');
        },
      },
    });
    h.client.push(end('The moment passes. You are back at the bar, the fire crackling.'));
    await h.controller.sendPlayerMessage('I open the door.');
    await xCard;
    unsubscribe();

    // The DM never looked idle while it was still unwinding, and the X-card was not refused.
    expect(phaseAfterCancel).not.toBe('idle');
    expect(idleWhileBusy).toEqual([]);
    expect(h.client.requests).toHaveLength(2);
    const second = h.client.requests[1].messages;
    expect(second.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'system']);
    // The DM sees what was on screen when the player played the X-card.
    expect(JSON.stringify(second[1])).toContain('A hooded fig');
    expect(textOfUser(second[2], 1)).toBe('[X-card] Please steer away from the current content.');
    expect(JSON.stringify(second[3])).toContain('stopped your last reply partway');
    expect(h.s().dm.phase).toBe('idle');
    expect(h.controller.isBusy()).toBe(false);
  });
});

describe('notices at a session start', () => {
  it('delivers notices queued between sessions with the opening request instead of discarding them', async () => {
    const h = setupHarness({ steps: [end('Session two opens on the docks.')] });
    h.s().queueDmNotice('The player vetoed the homebrew "Lantern-Touched". Retire or rework it.');
    await h.controller.beginOrResume();
    const t = h.s().transcript;
    expect(t.map((m) => m.param.role)).toEqual(['user', 'system', 'assistant']);
    expect(textOfUser(t[0].param, 1)).toContain('<app_request type="session_start"');
    expect(JSON.stringify(t[1].param)).toContain('Lantern-Touched');
    expect(JSON.stringify(t[1].param)).toContain('since the last session');
    expect(h.s().pendingDmNotices).toEqual([]);
  });

  it('keeps an unanswered opening (and its notices) when the player speaks first', async () => {
    const h = setupHarness();
    h.s().queueDmNotice('Narration length is now brief.');
    h.client.push({
      message: makeMessage([thinkingBlock('Plan the opening.', 'sig-o'), textBlock('The fog parts.')], 'end_turn'),
      stream: {
        beforeEvent: (index) => {
          if (index === 2) h.controller.cancel();
        },
      },
    });
    await h.controller.beginOrResume();
    expect(h.s().transcript.map((m) => m.param.role)).toEqual(['user', 'system']);

    h.client.push(end('The fog parts, and you step onto the pier.'));
    await h.controller.sendPlayerMessage('I look around.');
    const t = h.s().transcript;
    expect(t.map((m) => m.param.role)).toEqual(['user', 'user', 'system', 'assistant']);
    expect(textOfUser(t[0].param, 1)).toContain('<app_request type="session_start"');
    expect(textOfUser(t[1].param, 1)).toBe('I look around.');
    expect(JSON.stringify(t[2].param)).toContain('Narration length is now brief.');
  });

  it("puts an unanswered opening's notices back ahead of those queued since, so the DM hears them in order", async () => {
    const h = setupHarness({ steps: [{ error: new APIConnectionError({ message: 'offline' }) }, end('The fog parts.')] });
    h.s().queueDmNotice('Player gained Heroic Inspiration');
    await h.controller.beginOrResume();
    expect(h.s().transcript.map((m) => m.param.role)).toEqual(['user', 'system']);
    // While the opening waits, the player spends it from the sheet, then speaks first.
    h.s().queueDmNotice('Player spent Heroic Inspiration');
    await h.controller.sendPlayerMessage('I look around.');
    const t = h.s().transcript;
    expect(t.map((m) => m.param.role)).toEqual(['user', 'user', 'system', 'assistant']);
    expect(notesOf(t[2])).toEqual(['Player gained Heroic Inspiration', 'Player spent Heroic Inspiration']);
    expect(h.s().pendingDmNotices).toEqual([]);
  });

  it("lists the imported books switched on in the player's Library in the prompt", async () => {
    const h = setupHarness({ libraryImports: [{ id: 'lib-phb', name: 'My PHB notes' }], steps: [end('Hello.')] });
    await h.controller.beginOrResume();
    expect(h.s().activeSession?.systemPrompt).toContain('- My PHB notes (imported by the player');
  });
});

describe('unanswered turns', () => {
  it('sets aside a refused turn (and re-sends its notices) when the player sends a new message', async () => {
    const h = setupHarness({
      withSession: true,
      steps: [makeMessage([], 'refusal', { stopDetails: refusal }), end('A better idea.')],
    });
    h.s().queueDmNotice('The player vetoed the homebrew "Blood Pact".');
    await h.controller.sendPlayerMessage('Something refused.');
    expect(h.s().transcript.map((m) => m.param.role)).toEqual(['user', 'system']);

    await h.controller.sendPlayerMessage('Something else.');
    const t = h.s().transcript;
    expect(t.map((m) => m.param.role)).toEqual(['user', 'system', 'assistant']);
    expect(textOfUser(t[0].param, 1)).toBe('Something else.');
    expect(JSON.stringify(t[1].param)).toContain('Blood Pact');
    // The second request no longer carries the refused words.
    expect(JSON.stringify(h.client.requests[1].messages)).not.toContain('Something refused.');
  });

  it("puts a failed turn's notices back ahead of those queued since, so the DM hears them in the order they happened", async () => {
    const h = setupHarness({
      withSession: true,
      steps: [{ error: new APIConnectionError({ message: 'offline' }) }, end('The spark is gone.')],
    });
    h.s().queueDmNotice('Player gained Heroic Inspiration');
    await h.controller.sendPlayerMessage('I steady my breath.');
    expect(h.s().dm.phase).toBe('error');
    // After the failed request, the player spends it from the sheet, then speaks again.
    h.s().queueDmNotice('Player spent Heroic Inspiration');
    await h.controller.sendPlayerMessage('I swing at the ogre.');
    const t = h.s().transcript;
    expect(t.map((m) => m.param.role)).toEqual(['user', 'system', 'assistant']);
    // The DM's last word matches the sheet: spent.
    expect(notesOf(t[1])).toEqual(['Player gained Heroic Inspiration', 'Player spent Heroic Inspiration']);
    expect(h.client.requests[1].messages.at(-1)).toEqual(t[1].param);
    expect(h.s().pendingDmNotices).toEqual([]);
  });

  it('demo mode makes no API calls', async () => {
    const h = setupHarness({ settings: { mockMode: true } });
    await h.controller.beginOrResume();
    expect(h.client.requests).toHaveLength(0);
    expect(h.s().log.some((e) => e.kind === 'dm')).toBe(true);
  });
});

describe('setting changes reach the DM mid-session as one-line notes', () => {
  const systemNotes = (h: ReturnType<typeof setupHarness>) =>
    h.s().transcript.filter((m) => m.param.role === 'system').map((m) => JSON.stringify(m.param));

  it('tells the DM once when illustrations become available, with the prompt and tools frozen', async () => {
    let keyed = false;
    const h = setupHarness({
      images: { available: () => (keyed ? { ok: true } : { ok: false, reason: NO_IMAGE_KEY }) },
      steps: [end('The docks.'), end('Fog rolls in.'), end('Gulls cry.')],
    });
    await h.controller.beginOrResume();
    expect(h.s().activeSession?.systemPrompt).toContain('## Illustrations: Not set up');
    // In Settings → Illustrations the player adds an OpenAI key and picks key moments.
    keyed = true;
    h.settings.images = { ...h.settings.images, openaiApiKey: 'sk-openai-test', frequency: 'moments' };
    await h.controller.sendPlayerMessage('I look around.');
    await h.controller.sendPlayerMessage('I wait for the tide.');

    expectAppendOnly(h.client.requests);
    expect(JSON.stringify(h.client.requests[0].tools)).toMatch(/"name":"transform_character".*"name":"show_image"/);
    const notes = systemNotes(h);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('Setting update — Illustrations: Key moments.');
    expect(notes[0]).toContain('at most about once per scene');
    expect(h.s().activeSession?.systemPrompt).toContain('## Illustrations: Not set up');
  });

  it('tells the DM when the transformations rule changes (the full guidance only after Off)', async () => {
    const h = setupHarness({ campaignSettings: { transformations: 'off' }, steps: [end('Hello.'), end('Onward.'), end('Again.')] });
    await h.controller.beginOrResume();
    const setRule = (transformations: 'off' | 'offered' | 'consequences') =>
      h.s().updateCampaign((c) => ({ ...c, settings: { ...c.settings, transformations } }));

    await setRule('consequences');
    await h.controller.sendPlayerMessage('I go on.');
    const [first] = systemNotes(h);
    expect(first).toContain('Setting update — Transformations: Consequences.');
    expect(first).toContain('Telegraph the danger clearly');
    expect(first).toContain('No quota');

    await setRule('offered');
    await h.controller.sendPlayerMessage('I go on again.');
    const second = systemNotes(h)[1];
    expect(second).toContain('Setting update — Transformations: Offered.');
    expect(second).not.toContain('No quota');
    expectAppendOnly(h.client.requests);
  });

  it('re-sends a note from a set-aside turn only once, as it stands now', async () => {
    let keyed = false;
    const h = setupHarness({
      images: { available: () => (keyed ? { ok: true } : { ok: false, reason: NO_IMAGE_KEY }) },
      steps: [end('The docks.'), makeMessage([], 'refusal', { stopDetails: refusal }), end('A better idea.')],
    });
    await h.controller.beginOrResume();
    keyed = true;
    await h.controller.sendPlayerMessage('Something refused.');
    expect(systemNotes(h)).toHaveLength(1);
    await h.controller.sendPlayerMessage('Something else.');
    const notes = systemNotes(h);
    expect(notes).toHaveLength(1);
    expect(notes[0].match(/Setting update — Illustrations: On request\./g)).toHaveLength(1);
    expect(h.s().pendingDmNotices).toEqual([]);
  });

  it('sends nothing for a session whose prompt predates these sections', async () => {
    const h = setupHarness({ withSession: true, steps: [end('Fine.')], images: { available: () => ({ ok: true }) } });
    h.settings.images = { ...h.settings.images, frequency: 'moments' };
    await h.s().updateCampaign((c) => ({ ...c, settings: { ...c.settings, transformations: 'consequences' } }));
    await h.controller.sendPlayerMessage('Hello.');
    expect(h.s().transcript.map((m) => m.param.role)).toEqual(['user', 'assistant']);
  });
});


describe("the one-time magic weapons note, for a session whose frozen prompt predates the app counting their +N", () => {
  // srd:magic-item:weapon-1-2-or-3: "You have a bonus to attack rolls and damage rolls made with this magic weapon."
  // A session started before the app counted it has a Bonuses rule that leaves the +N to the DM, and attack lines
  // without it.
  const magicNotes = (h: ReturnType<typeof setupHarness>) =>
    h.s().transcript.filter((m) => m.param.role === 'system').flatMap(notesOf).filter(isMagicWeaponsNote);
  // As the DM's inventory_add leaves it, with no magic flag or category: its name's +1 is what counts.
  const armed = () => {
    const c = sampleCharacter();
    return { ...c, inventory: [...c.inventory, { id: 'plus-dagger', name: '+1 Dagger', quantity: 1, equipped: true }] };
  };
  const requestNotes = (m: BetaMessageParam[]) =>
    m.filter((x) => x.role === 'system').flatMap((x) => (typeof x.content === 'string' ? [x.content] : (x.content ?? []).map((b) => (b.type === 'text' ? b.text : '')))).flatMap(parseNotices).filter(isMagicWeaponsNote);
  const equipDagger = (h: ReturnType<typeof setupHarness>) =>
    h.s().updateCharacter((c) => ({ ...c, inventory: [...c.inventory, { id: 'plus-dagger', name: '+1 Dagger', quantity: 1, category: 'weapon' as const, magic: true, equipped: true }] }));

  it('tells a session in progress once, with the attack lines as they are now, keeping the transcript append-only', async () => {
    const h = setupHarness({ withSession: true, character: armed(), steps: [end('The blade gleams.'), end('Onward.'), end('Again.')] });
    await h.controller.sendPlayerMessage('I draw the dagger.');
    await h.controller.sendPlayerMessage('I strike.');
    // Once for the session, not once for the turn after it: the third turn still finds it two turns back.
    await h.controller.sendPlayerMessage('I strike again.');
    const notes = magicNotes(h);
    expect(notes).toHaveLength(1);
    expect(h.client.requests.map((r) => requestNotes(r.messages).length)).toEqual([1, 1, 1]);
    expect(notes[0]).toContain(`${MAGIC_WEAPONS_NOTE} the app now adds a magic weapon's +N to the attack and damage rolls`);
    expect(notes[0]).toContain('Now: Dagger (each includes +1 from +1 Dagger).');
    expect(notes[0]).toContain("Don't fold that +N into the dc");
    expectAppendOnly(h.client.requests);
  });

  it('tells nothing to a session started with the rule in its prompt, or when no sheet attack counts a +N', async () => {
    const fresh = setupHarness({ character: armed(), steps: [end('The docks.'), end('Onward.')] });
    await fresh.controller.beginOrResume();
    expect(fresh.s().activeSession?.systemPrompt).toContain(MAGIC_WEAPON_RULE);
    await fresh.controller.sendPlayerMessage('I strike.');
    expect(magicNotes(fresh)).toEqual([]);
    const unarmed = setupHarness({ withSession: true, steps: [end('Fine.')] });
    await unarmed.controller.sendPlayerMessage('Hello.');
    expect(magicNotes(unarmed)).toEqual([]);
  });

  it('gives it again with the turn that replaces a set-aside one, once', async () => {
    const h = setupHarness({
      withSession: true,
      character: armed(),
      steps: [makeMessage([], 'refusal', { stopDetails: refusal }), end('A better idea.')],
    });
    await h.controller.sendPlayerMessage('Something refused.');
    await h.controller.sendPlayerMessage('Something else.');
    expect(magicNotes(h)).toHaveLength(1);
    expect(h.s().pendingDmNotices).toEqual([]);
  });

  it('gives it with a Retry after a reload, of a turn that went without it, and only once', async () => {
    const h = setupHarness({ withSession: true, steps: [{ error: new APIConnectionError({ message: 'offline' }) }, end('The blade gleams.'), end('Onward.')] });
    // Sent while nothing counted; the request fails, then the player equips the +1 Dagger on the sheet.
    await h.controller.sendPlayerMessage('I draw the dagger.');
    expect(h.s().dm.phase).toBe('error');
    await equipDagger(h);
    // After a reload: no failure in memory, so Retry answers the transcript as it stands.
    await new DmSessionController().retry();
    expect(requestNotes(h.client.requests[1].messages)).toHaveLength(1);
    expect(requestNotes(h.client.requests[1].messages)[0]).toContain('Now: Dagger (each includes +1 from +1 Dagger).');
    await h.controller.sendPlayerMessage('I strike.');
    expect(requestNotes(h.client.requests[2].messages)).toHaveLength(1);
    expectAppendOnly(h.client.requests.slice(1));
  });

  it('gives it with a Retry of a request that failed mid-turn, after the DM called a tool', async () => {
    const h = setupHarness({ withSession: true, steps: [makeMessage([toolUseBlock('toolu_sheet', 'get_character_sheet', {})], 'tool_use'), { error: new APIConnectionError({ message: 'offline' }) }, end('You strike.')] });
    await h.controller.sendPlayerMessage('I draw the dagger.');
    expect(h.s().dm.phase).toBe('error');
    // The +1 Dagger counts from now on; the Retry, with the failure still in memory, answers the tool's result.
    await equipDagger(h);
    await h.controller.retry();
    const messages = h.client.requests[2].messages;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'system']);
    expect(requestNotes(messages)).toHaveLength(1);
  });

  it("gives it with the Retry of a turn that carried notices, folded into them", async () => {
    const h = setupHarness({ withSession: true, steps: [{ error: new APIConnectionError({ message: 'offline' }) }, end('You strike.')] });
    h.s().queueDmNotice('The player renamed the hero’s sword.');
    await h.controller.sendPlayerMessage('I attack the bandit.');
    await equipDagger(h);
    await new DmSessionController().retry();
    const messages = h.client.requests[1].messages;
    // One system message after the turn (appendSystemNote's fold): the turn's notices, then the note.
    expect(messages.map((m) => m.role)).toEqual(['user', 'system']);
    const blocks = typeof messages[1].content === 'string' ? [messages[1].content] : (messages[1].content ?? []).map((b) => (b.type === 'text' ? b.text : ''));
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain('The player renamed the hero’s sword.');
    expect(isMagicWeaponsNote(blocks[1])).toBe(true);
  });

  it('gives it after the results of tool calls left unanswered, never between a call and its result', async () => {
    const h = setupHarness({ withSession: true, steps: [end('Where were we?')] });
    await h.s().appendTranscript([
      { role: 'user', content: [{ type: 'text', text: '<game_state>\n</game_state>' }, { type: 'text', text: 'I draw the dagger.' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_dangling', name: 'get_character_sheet', input: {} }] },
    ]);
    await equipDagger(h);
    // After a reload: the Retry answers the hanging call first, then the note follows its result.
    await new DmSessionController().retry();
    const messages = h.client.requests[0].messages;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'system']);
    expect(toolResults(messages[2])).toMatchObject([{ tool_use_id: 'toolu_dangling' }]);
    expect(requestNotes(messages)).toHaveLength(1);
  });

  it('gives it with a Regenerate, and with a resumed opening an older app sent', async () => {
    const h = setupHarness({ withSession: true, steps: [end('First draft.'), end('Second draft.')] });
    await h.controller.sendPlayerMessage('I look around.');
    await equipDagger(h);
    await h.controller.regenerate();
    expect(requestNotes(h.client.requests[0].messages)).toEqual([]);
    expect(requestNotes(h.client.requests[1].messages)).toHaveLength(1);

    const opening = setupHarness({ withSession: true, character: armed(), steps: [end('The fog parts.')] });
    await opening.s().appendTranscript([{ role: 'user', content: [{ type: 'text', text: '<game_state>…</game_state>' }, { type: 'text', text: openingRequest(1) }] }]);
    await opening.controller.beginOrResume();
    expect(requestNotes(opening.client.requests[0].messages)).toHaveLength(1);
  });

  it('is given only when the prompt lacks the rule, an attack counts a +N, and no earlier note gave it', () => {
    const lines = ['Dagger +5 to hit, 1d4+3 piercing (each includes +1 from +1 Dagger)'];
    expect(magicWeaponsNote('FROZEN SYSTEM PROMPT', [], lines)).toContain(`Now: ${lines[0]}.`);
    const two = [...lines, 'Shortsword +5 to hit, 1d6+3 piercing (each includes +1 from +1 Shortsword)'];
    expect(magicWeaponsNote('FROZEN SYSTEM PROMPT', [], two)).toContain(`Now: ${two.join('; ')}.`);
    expect(magicWeaponsNote(`Bonuses: ${MAGIC_WEAPON_RULE} while it is equipped`, [], lines)).toBeNull();
    expect(magicWeaponsNote('FROZEN SYSTEM PROMPT', [], [])).toBeNull();
    expect(magicWeaponsNote('FROZEN SYSTEM PROMPT', [`${MAGIC_WEAPONS_NOTE} earlier`], lines)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The battle map: what the DM was told of the player's moves (D48), the bubble's note (D51), the request cap (D52)
// ---------------------------------------------------------------------------

/** The hero's turn after the player moved B6 → C7 (5 ft), not yet reported to the DM. */
function heroMovedToC7(): CombatState {
  const base = sampleMappedCombat({ heroTurn: true });
  const move: TurnMove = { by: 'player', kind: 'move', from: { x: 1, y: 5 }, to: { x: 2, y: 6 }, path: [{ x: 2, y: 6 }], costFt: 5, provoked: [], entered: [] };
  return {
    ...base,
    combatants: base.combatants.map((c) => (c.isPlayer ? { ...c, position: { x: 2, y: 6 } } : c)),
    map: { ...(base.map as BattleMap), turn: { combatantId: 'c-1', round: 2, movedFt: 5, dashFt: 0, dashes: 0, disengaged: false, stoodUp: false, moves: [move] } },
  };
}

const gameStateOf = (param: BetaMessageParam) => textOfUser(param, 0);
const lastUserState = (request: MessageCreateParamsBase) => {
  const users = request.messages.filter((m) => m.role === 'user' && blocksOf(m)[0]?.type === 'text');
  return gameStateOf(users.at(-1) as BetaMessageParam);
};

describe("the player's map moves reach the DM once, with the next message (D48, D51)", () => {
  it('reports unseen moves in <game_state>, stamps them with that message, and puts a note on the bubble', async () => {
    const h = setupHarness({ withSession: true, state: { combat: heroMovedToC7() }, steps: [end('You duck behind the crates.'), end('The bandits hesitate.')] });
    await h.controller.sendPlayerMessage('I take cover.');
    const first = h.s().transcript[0];
    expect(gameStateOf(first.param)).toContain('New since your last reply: the player moved Mira Voss B6 → C7 (5 ft).');
    expect(h.s().combat?.map?.turn?.moves[0].toldSeq).toBe(first.seq);
    const bubble = h.s().log.find((e): e is PlayerLogEntry => e.kind === 'player');
    expect(bubble).toMatchObject({ text: 'I take cover.', mapNote: 'Moved B6 → C7 · 5 ft' });

    // Seen now that the DM answered: the next turn shows it in the totals only, and the bubble has no note.
    await h.controller.sendPlayerMessage('I wait.');
    const second = lastUserState(h.client.requests[1]);
    expect(second).not.toContain('New since your last reply');
    expect(second).toContain('Turn: Mira Voss — moved 5 of 30 ft (B6 C7), 25 ft left.');
    expect(h.s().log.filter((e): e is PlayerLogEntry => e.kind === 'player')[1]).not.toHaveProperty('mapNote');
    expect(h.s().combat?.map?.turn?.moves[0].toldSeq).toBe(first.seq);
  });

  it('reports a stop again after a failed request, and it counts as seen once the DM answers', async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: sampleStopCombat() },
      steps: [{ error: new APIConnectionError({ message: 'offline' }) }, end('The ogre swings as you go.')],
    });
    await h.controller.sendPlayerMessage('I keep moving to A7.');
    expect(h.s().dm.phase).toBe('error');
    const stamped = h.s().combat?.map?.stop?.toldSeq;
    expect(stamped).toBe(h.s().transcript[0].seq);

    await h.controller.sendPlayerMessage('I keep moving to A7.');
    const resent = lastUserState(h.client.requests[1]);
    expect(resent).toContain("the move stopped at B6 — leaving Dock Ogre's reach there provokes its Opportunity Attack");
    const stop = h.s().combat?.map?.stop;
    expect(stop?.toldSeq).toBe(h.s().transcript[0].seq);
    expect(isToldAndAnswered(stop ?? {}, (seq) => isSeqAnswered(h.s().transcript, seq))).toBe(true);
  });

  it('a regenerate re-runs on the same message, which still carries the moves', async () => {
    const h = setupHarness({ withSession: true, state: { combat: heroMovedToC7() }, steps: [end('First draft.'), end('Second draft.')] });
    await h.controller.sendPlayerMessage('I take cover.');
    await h.controller.regenerate();
    expect(h.client.requests[1].messages).toEqual(h.client.requests[0].messages);
    expect(lastUserState(h.client.requests[1])).toContain('New since your last reply: the player moved Mira Voss B6 → C7 (5 ft).');
    expect((h.s().log.at(-1) as DmLogEntry).text).toBe('Second draft.');
  });
});

describe('moves made after a failed request or a reply reach the DM with Retry and Regenerate (D6)', () => {
  const C7 = { x: 2, y: 6 };
  const moveToC7 = (h: ReturnType<typeof setupHarness>) => h.s().commitHeroMove({ to: C7, prefer: 'safest', dash: false, disengage: false, standUp: false });
  const systemBlocks = (m: BetaMessageParam | undefined): string[] => {
    if (m?.role !== 'system') return [];
    if (typeof m.content === 'string') return [m.content];
    return (m.content ?? []).map((b) => (b.type === 'text' ? b.text : ''));
  };
  const systemText = (m: BetaMessageParam | undefined) => systemBlocks(m).join('\n');
  const seen = (h: ReturnType<typeof setupHarness>) =>
    (h.s().combat?.map?.turn?.moves ?? []).every((m) => isToldAndAnswered(m, (seq) => isSeqAnswered(h.s().transcript, seq)));

  it('D6: Retry tells the DM about a move made after the failure, even when the DM then ends the turn', async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: sampleMappedCombat({ heroTurn: true }) },
      steps: [
        { error: new APIConnectionError({ message: 'offline' }) },
        makeMessage([toolUseBlock('toolu_next', 'update_combat', { action: 'next_turn' })], 'tool_use'),
        end('You strike; Bandit 1 snarls.'),
      ],
    });
    await h.controller.sendPlayerMessage('I attack the bandit.');
    expect(h.s().dm.phase).toBe('error');
    expect((await moveToC7(h)).ok).toBe(true);
    await h.controller.retry();

    const note = systemText(h.client.requests[1].messages.at(-1));
    expect(note.startsWith(`${LATE_MOVES_NOTE}\nMap: Dockside warehouse 16×12`)).toBe(true);
    expect(note).toContain('\n- Mira Voss (hero) C7 · reach 5 ft');
    expect(note).toContain('\nNew since your last reply: the player moved Mira Voss B6 → C7 (5 ft).');
    expectAppendOnly(h.client.requests);
    // The turn moved on, and the move counts as seen: the next message doesn't report it again.
    expect(h.s().combat?.turnIndex).toBe(1);
    expect(seen(h)).toBe(true);
  });

  it('D6: Regenerate after moving re-runs on the same message plus a note with the move', async () => {
    const h = setupHarness({ withSession: true, state: { combat: sampleMappedCombat({ heroTurn: true }) }, steps: [end('First draft.'), end('Second draft.')] });
    await h.controller.sendPlayerMessage('I look around.');
    expect((await moveToC7(h)).ok).toBe(true);
    await h.controller.regenerate();
    const [first, second] = h.client.requests;
    expect(second.messages.slice(0, -1)).toEqual(first.messages);
    expect(systemText(second.messages.at(-1))).toContain('New since your last reply: the player moved Mira Voss B6 → C7 (5 ft).');
    expect(seen(h)).toBe(true);
    // Nothing new since: a second regenerate adds no note.
    h.client.push(end('Third draft.'));
    await h.controller.regenerate();
    expect(h.client.requests[2].messages).toEqual(second.messages);
  });

  it("D6: folds the note into the turn's unanswered app notes, so a system message only ever follows a user message", async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: sampleMappedCombat({ heroTurn: true }) },
      steps: [{ error: new APIConnectionError({ message: 'offline' }) }, end('You strike.')],
    });
    h.s().queueDmNotice('The player renamed the hero’s sword.');
    await h.controller.sendPlayerMessage('I attack the bandit.');
    const [notices] = systemBlocks(h.client.requests[0].messages[1]);
    expect(notices).toContain('The player renamed the hero’s sword.');
    expect((await moveToC7(h)).ok).toBe(true);
    const truncate = vi.spyOn(h.s(), 'truncateTranscriptAfter');
    const append = vi.spyOn(h.s(), 'appendTranscript');
    await h.controller.retry();
    // One store write folds it in (trimmed and appended together), so a tab closed in between can't lose the notices.
    expect(truncate).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith([expect.objectContaining({ role: 'system' })], { trimAfter: h.s().transcript[0].seq });
    const messages = h.client.requests[1].messages;
    expect(messages.map((m) => m.role)).toEqual(['user', 'system']);
    expect(messages[0]).toEqual(h.client.requests[0].messages[0]);
    const blocks = systemBlocks(messages[1]);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toBe(notices);
    expect(blocks[1].startsWith(LATE_MOVES_NOTE)).toBe(true);
    expect(seen(h)).toBe(true);
  });

  it('D6: adds no note when nothing moved, and leaves the moves the message already carries to it', async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: heroMovedToC7() },
      steps: [{ error: new APIConnectionError({ message: 'offline' }) }, end('You step aside.')],
    });
    await h.controller.sendPlayerMessage('I step aside.');
    await h.controller.retry();
    expect(h.client.requests[1].messages).toEqual(h.client.requests[0].messages);
    expect(seen(h)).toBe(true);
  });

  it('D6: a note whose request fails is set aside with the turn, and the next message reports the move once', async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: sampleMappedCombat({ heroTurn: true }) },
      steps: [{ error: new APIConnectionError({ message: 'offline' }) }, { error: new APIConnectionError({ message: 'offline' }) }, end('You hold.')],
    });
    await h.controller.sendPlayerMessage('I attack the bandit.');
    expect((await moveToC7(h)).ok).toBe(true);
    await h.controller.retry();
    expect(h.s().dm.phase).toBe('error');
    await h.controller.sendPlayerMessage('I hold my ground.');
    const last = h.client.requests[2].messages;
    expect(last.some((m) => systemText(m).startsWith(LATE_MOVES_NOTE))).toBe(false);
    expect(lastUserState(h.client.requests[2])).toContain('New since your last reply: the player moved Mira Voss B6 → C7 (5 ft).');
    expect(h.s().pendingDmNotices).toEqual([]);
    expect(seen(h)).toBe(true);
  });

  it('D6: after a failure mid-turn, a failed note never leaves a user turn following a system message', async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: sampleMappedCombat({ heroTurn: true }) },
      steps: [
        makeMessage([toolUseBlock('toolu_look', 'check_map', { from: 'hero' })], 'tool_use'),
        { error: new APIConnectionError({ message: 'offline' }) },
        { error: new APIConnectionError({ message: 'offline' }) },
        end('You hold.'),
      ],
    });
    await h.controller.sendPlayerMessage('Where is everyone?');
    expect(h.s().dm.phase).toBe('error');
    expect((await moveToC7(h)).ok).toBe(true);
    await h.controller.retry();
    expect(systemText(h.client.requests[2].messages.at(-1))).toContain('the player moved Mira Voss B6 → C7 (5 ft).');
    await h.controller.sendPlayerMessage('I hold my ground.');
    const messages = h.client.requests[3].messages;
    messages.forEach((m, i) => {
      if (m.role === 'system') expect(messages[i + 1]?.role, `after message ${i}`).not.toBe('user');
    });
    expect(lastUserState(h.client.requests[3])).toContain('New since your last reply: the player moved Mira Voss B6 → C7 (5 ft).');
    expect(seen(h)).toBe(true);
  });
});

describe('what the DM saw stays seen in the next session (D3, P2)', () => {
  const RECAP = '## Recap\nYou fought in the warehouse.\n\n## DM Notes\nThe ogre is tired.';
  const openingState = (h: ReturnType<typeof setupHarness>) => lastUserState(h.client.requests.at(-1) as MessageCreateParamsBase);

  it('D3: a stop the DM answered is not reported again when the next session opens, and the map is not blocked', async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: sampleStopCombat() },
      steps: [end('The ogre swings as you go — it misses.'), end(RECAP), end('Previously… the warehouse.')],
    });
    await h.controller.sendPlayerMessage('I keep moving to A7.');
    expect(lastUserState(h.client.requests[0])).toContain('the move stopped at B6');
    await h.controller.endSession();
    expect(h.s().activeSession).toBeNull();
    await h.controller.beginOrResume();
    const opening = openingState(h);
    expect(opening).toContain('Map: Dockside warehouse');
    expect(opening).not.toContain('New since your last reply');
    expect(pendingPlayerStop(h.s().combat as CombatState, h.s().transcript)).toBeNull();
    expect(heroMoveBlock(h.s())).toBeNull();
  });

  it("P2: a hidden creature's Opportunity Attack the DM already handled is not re-issued", async () => {
    const base = heroMovedToC7();
    const map = base.map as BattleMap;
    const turn = map.turn as NonNullable<BattleMap['turn']>;
    const combat: CombatState = {
      ...base,
      map: { ...map, turn: { ...turn, moves: [{ ...turn.moves[0], provoked: [{ reactorId: 'c-5', at: { x: 1, y: 5 }, hidden: true }] }] } },
    };
    const h = setupHarness({
      withSession: true,
      state: { combat },
      steps: [end('The cutthroat lunges from the dark — a miss.'), end(RECAP), end('Previously… the warehouse.')],
    });
    await h.controller.sendPlayerMessage('I step to C7.');
    expect(lastUserState(h.client.requests[0])).toContain('gave the [hidden] Cutthroat an unseen Opportunity Attack');
    await h.controller.endSession();
    await h.controller.beginOrResume();
    expect(openingState(h)).not.toContain('unseen Opportunity Attack');
    expect(openingState(h)).not.toContain('New since your last reply');
  });

  it('D3: a move first reported in the wrap-up (which the DM is told not to act on) is reported again', async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: sampleMappedCombat({ heroTurn: true }) },
      steps: [end('The bandits wait.'), end(RECAP), end('Previously… the warehouse.')],
    });
    await h.controller.sendPlayerMessage('I look around.');
    const moved = await h.s().commitHeroMove({ to: { x: 2, y: 6 }, prefer: 'safest', dash: false, disengage: false, standUp: false });
    expect(moved.ok).toBe(true);
    await h.controller.endSession();
    expect(lastUserState(h.client.requests[1])).toContain('New since your last reply: the player moved Mira Voss B6 → C7 (5 ft).');
    await h.controller.beginOrResume();
    expect(openingState(h)).toContain('New since your last reply: the player moved Mira Voss B6 → C7 (5 ft).');
  });
});

describe('the request cap (D52)', () => {
  const reading = (n: number) => Array.from({ length: n }, (_, i) => makeMessage([toolUseBlock(`toolu_r${i}`, 'get_character_sheet', {})], 'tool_use'));

  it('allows 40 requests a turn while the fight is on a battle map', async () => {
    const h = setupHarness({ withSession: true, state: { combat: sampleMappedCombat({ heroTurn: true }) }, steps: reading(MAX_MAPPED_ITERATIONS) });
    await h.controller.sendPlayerMessage('I wait and watch.');
    expect(MAX_MAPPED_ITERATIONS).toBe(40);
    expect(h.client.requests).toHaveLength(40);
    expect(h.s().log.at(-1)).toMatchObject({ kind: 'system', text: NOTES.iterationLimit });
  });

  it('keeps 24 without a map', async () => {
    const h = setupHarness({ withSession: true, steps: reading(MAX_MAPPED_ITERATIONS) });
    await h.controller.sendPlayerMessage('I wait and watch.');
    expect(h.client.requests).toHaveLength(MAX_ITERATIONS);
    expect(MAX_ITERATIONS).toBe(24);
  });

  it('D4: never drops within a run, so the DM still narrates after end_combat late in a long turn', async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: sampleMappedCombat({ heroTurn: true }) },
      steps: [
        ...reading(25),
        makeMessage([toolUseBlock('toolu_end', 'end_combat', { summary: 'The bandits flee.' })], 'tool_use'),
        end('The last bandit bolts out the loading door.'),
      ],
    });
    await h.controller.sendPlayerMessage('I charge.');
    expect(h.s().combat).toBeNull();
    expect(h.client.requests).toHaveLength(27);
    expect(h.s().log.at(-1)).toMatchObject({ kind: 'dm', text: 'The last bandit bolts out the loading door.' });
    expect(h.s().log.some((e) => e.kind === 'system' && e.text === NOTES.iterationLimit)).toBe(false);
  });

  it('D4: still rises when the fight goes onto a map mid-turn', async () => {
    const START = {
      encounter_name: 'Ambush in the warehouse',
      map: { name: 'Dockside warehouse', width: 16, height: 12 },
      hero_position: 'B6',
      combatants: [{ name: 'Bandit', side: 'enemy', ac: 12, hp_max: 11, initiative_bonus: 1, stat_block: 'Bandit', position: 'F4' }],
    };
    fakeDice.queue(20, 1);
    const h = setupHarness({
      withSession: true,
      campaignSettings: { playerRollMode: 'auto' },
      steps: [makeMessage([toolUseBlock('toolu_start', 'start_combat', START)], 'tool_use'), ...reading(MAX_MAPPED_ITERATIONS)],
    });
    await h.controller.sendPlayerMessage('I draw my dagger.');
    expect(h.s().combat?.map).toBeDefined();
    expect(h.client.requests).toHaveLength(MAX_MAPPED_ITERATIONS);
  });
});

describe('a mapped fight keeps the transcript append-only', () => {
  it('holds system, tools and every earlier message fixed across setup, a player move and the enemy turn', async () => {
    // Mira 20+2 beats the bandit's 1+1.
    fakeDice.queue(20, 1);
    const START = {
      encounter_name: 'Ambush in the warehouse',
      map: {
        name: 'Dockside warehouse',
        width: 16,
        height: 12,
        terrain: [{ kind: 'half-cover', squares: 'E5:F6', label: 'crates' }],
        places: [{ name: 'the loading door', squares: 'A5:B7' }],
      },
      hero_position: 'B6',
      combatants: [{ name: 'Bandit', side: 'enemy', ac: 12, hp_max: 11, initiative_bonus: 1, stat_block: 'Bandit', position: 'F4' }],
    };
    const h = setupHarness({
      withSession: true,
      campaignSettings: { playerRollMode: 'auto' },
      steps: [
        makeMessage([toolUseBlock('toolu_start', 'start_combat', START)], 'tool_use'),
        makeMessage([toolUseBlock('toolu_look', 'check_map', { show: true })], 'tool_use'),
        end('A bandit vaults the crates. Your move.'),
        makeMessage([toolUseBlock('toolu_next', 'update_combat', { action: 'next_turn' })], 'tool_use'),
        makeMessage([toolUseBlock('toolu_move', 'move_tokens', { moves: [{ who: 'Bandit', to: 'hero' }] })], 'tool_use'),
        makeMessage([toolUseBlock('toolu_hit', 'roll_dice', { expression: '1d20+3', purpose: 'Bandit attacks', dc: 12, is_attack: true, attacker: 'Bandit', target: 'hero' })], 'tool_use'),
        end('Steel rings off the crates.'),
      ],
    });
    await h.controller.sendPlayerMessage('I draw my dagger.');
    expect(h.s().combat?.map?.name).toBe('Dockside warehouse');
    const moved = await h.s().commitHeroMove({ to: { x: 2, y: 6 }, prefer: 'safest', dash: false, disengage: false, standUp: false });
    expect(moved.ok).toBe(true);
    await h.controller.sendPlayerMessage('I take cover.');

    expect(h.client.requests).toHaveLength(7);
    expectAppendOnly(h.client.requests);
    expect(lastUserState(h.client.requests[3])).toContain('New since your last reply: the player moved Mira Voss B6 → C7 (5 ft).');
    const results = toolResults(h.s().transcript.at(-2)?.param as BetaMessageParam);
    expect(String(results[0].content)).toContain('Map: in reach (5 ft)');
    expect(h.s().log.some((e) => e.kind === 'player' && e.mapNote === 'Moved B6 → C7 · 5 ft')).toBe(true);
  });
});

describe('the battle-maps table rule mid-session', () => {
  it('tells the DM once when the rule changes, with the prompt frozen', async () => {
    const h = setupHarness({ steps: [end('The docks.'), end('Fog rolls in.'), end('Gulls cry.')] });
    await h.controller.beginOrResume();
    expect(h.s().activeSession?.systemPrompt).toContain('## Battle maps: When it helps');
    await h.s().updateCampaign((c) => ({ ...c, settings: { ...c.settings, battleMaps: 'off' } }));
    await h.controller.sendPlayerMessage('I look around.');
    await h.controller.sendPlayerMessage('I wait for the tide.');
    const notes = h.s().transcript.filter((m) => m.param.role === 'system').map((m) => JSON.stringify(m.param));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('Setting update — Battle maps: Off.');
    expectAppendOnly(h.client.requests);
  });
});

describe('a mapped fight: regenerate and the Opportunity Attack dialog', () => {
  /** Bandit 1's turn with Bandit 1 at C5, next to Mira Voss (B6) and Old Tam (B5), whose Reaction is spent. */
  function bandit1AtC5(): CombatState {
    const base = sampleMappedCombat();
    return {
      ...base,
      combatants: base.combatants.map((c) =>
        c.name === 'Bandit 1' ? { ...c, position: { x: 2, y: 4 } } : c.name === 'Old Tam' ? { ...c, reactionUsed: true } : c,
      ),
    };
  }

  it('can regenerate a response that only asked check_map, not one that moved a token', async () => {
    const look = setupHarness({
      withSession: true,
      state: { combat: sampleMappedCombat() },
      steps: [makeMessage([toolUseBlock('toolu_look', 'check_map', { show: true })], 'tool_use'), end('First draft.'), end('Second draft.')],
    });
    await look.controller.sendPlayerMessage('Where is everyone?');
    expect(look.controller.regenerateProblem()).toBeNull();
    await look.controller.regenerate();
    expect((look.s().log.at(-1) as DmLogEntry).text).toBe('Second draft.');

    const move = setupHarness({
      withSession: true,
      state: { combat: sampleMappedCombat() },
      steps: [makeMessage([toolUseBlock('toolu_move', 'move_tokens', { moves: [{ who: 'Bandit 1', to: 'hero' }] })], 'tool_use'), end('The bandit closes in.')],
    });
    await move.controller.sendPlayerMessage('I wait.');
    await expect(move.controller.regenerate()).rejects.toThrow(/already changed the game.*move_tokens/);
  });

  it('asks the player in the middle of the turn, sends the answer to the DM, and stays append-only', async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: bandit1AtC5() },
      steps: [
        makeMessage([toolUseBlock('toolu_move', 'move_tokens', { moves: [{ who: 'Bandit 1', to: 'F4' }] })], 'tool_use'),
        makeMessage([toolUseBlock('toolu_area', 'resolve_area', { label: 'Smoke Bomb', shape: 'sphere', size_ft: 10, at: 'F4' })], 'tool_use'),
        makeMessage([toolUseBlock('toolu_door', 'update_map', { doors: [{ at: 'office door', state: 'open' }] })], 'tool_use'),
        end('The bandit slips away through the smoke.'),
        end('The office door creaks.'),
      ],
    });
    const asked: string[] = [];
    autoRespond(h.store, (req) => {
      if (req.kind !== 'confirm') return null;
      asked.push(req.title);
      return { kind: 'confirm', confirmed: false };
    });
    await h.controller.sendPlayerMessage('I hold my ground.');
    await h.controller.sendPlayerMessage('I listen.');

    expect(asked).toEqual(['Opportunity Attack']);
    expect(h.client.requests).toHaveLength(5);
    expectAppendOnly(h.client.requests);
    const moveResult = toolResults(h.client.requests[1].messages.at(-1) as BetaMessageParam)[0];
    expect(String(moveResult.content)).toContain("Leaving C5 provoked Mira Voss's Opportunity Attack: the player let it go.");
    expect(h.s().combat?.combatants.find((c) => c.name === 'Bandit 1')?.position).toEqual({ x: 5, y: 3 });
    expect(h.s().dm.phase).toBe('idle');
  });
});

describe('the status bar never names a hidden creature (amendment 8)', () => {
  it("shows a hidden creature's roll as behind the screen even when the DM forgot secret: true", async () => {
    const h = setupHarness({
      withSession: true,
      state: { combat: sampleMappedCombat() },
      steps: [
        makeMessage([toolUseBlock('toolu_sneak', 'roll_dice', { expression: '1d20+7', purpose: 'Cutthroat Stealth' })], 'tool_use'),
        end('Something shifts in the dark.'),
      ],
    });
    const activities: string[] = [];
    h.store.subscribe((s) => {
      if (s.dm.activity) activities.push(s.dm.activity);
    });
    await h.controller.sendPlayerMessage('I listen.');
    expect(activities).toContain('Rolling dice behind the screen…');
    expect(activities.join('\n')).not.toMatch(/cutthroat/i);
    expect(h.s().log.find((e) => e.kind === 'roll')).toMatchObject({ secret: true });
  });
});

describe('two heroes: whose words, whose move (party batch 1)', () => {
  const SEATS = samplePartyCampaign().party!;
  /** Mira Voss and Linnet Corbie at the table (Linnet's player away with `away`). */
  const party = (opts: HarnessOptions & { away?: boolean } = {}) => {
    const { away, ...rest } = opts;
    return setupHarness({ withSession: true, ...rest, campaign: { party: away ? [SEATS[0], { ...SEATS[1], away: true }] : SEATS, ...rest.campaign }, state: { party: sampleParty(), ...rest.state } });
  };
  /** Each player turn's words as sent: the last text block of each user turn message. */
  const turnTexts = (h: Harness) =>
    h.s().transcript.flatMap((m) => {
      const texts = m.param.role === 'user' ? blocksOf(m.param).flatMap((b) => (b.type === 'text' ? [b.text] : [])) : [];
      return texts.length > 1 ? [texts[texts.length - 1]] : [];
    });
  const playerEntries = (h: Harness) => h.s().log.filter((e): e is PlayerLogEntry => e.kind === 'player');

  it("sends each turn as the speaking hero's, OOC inside the tag, and logs the hero with the words", async () => {
    const h = party({ steps: [end('The lantern steadies.'), end('It is locked.')] });
    await h.controller.sendPlayerMessage('I steady the lantern.', 'char-2');
    await h.controller.sendPlayerMessage('OOC: is the door locked?', 'char-1');
    expect(turnTexts(h)).toEqual(['<player hero="Linnet Corbie">I steady the lantern.</player>', '<player hero="Mira Voss"><ooc>is the door locked?</ooc></player>']);
    expect(playerEntries(h).map((e) => ({ text: e.text, characterId: e.characterId }))).toEqual([
      { text: 'I steady the lantern.', characterId: 'char-2' },
      { text: 'OOC: is the door locked?', characterId: 'char-1' },
    ]);
    // Both heroes' status in <game_state>.
    const state = textOfUser(h.s().transcript[0].param, 0);
    expect(state).toContain('Hero: Mira Voss (Wizard 3)');
    expect(state).toContain('Hero: Linnet Corbie (Cleric 3)');
  });

  it('sends the X-card bare, for the whole table, even with a hero id', async () => {
    const h = party({ steps: [end('The scene moves on.')] });
    await h.controller.sendPlayerMessage('[X-card] Skip that scene.', 'char-2');
    expect(turnTexts(h)).toEqual(['[X-card] Skip that scene.']);
    expect(playerEntries(h)[0]).not.toHaveProperty('characterId');
  });

  it("refuses an away hero's words before anything is logged or sent", async () => {
    const h = party({ away: true });
    await expect(h.controller.sendPlayerMessage('I wave.', 'char-2')).rejects.toThrow('Linnet Corbie is away: bring Linnet Corbie back in the Party section first.');
    expect(h.s().log).toHaveLength(0);
    expect(h.s().transcript).toHaveLength(0);
    expect(h.client.requests).toHaveLength(0);
  });

  it('starts a new session with the two-hero instructions, and a closed narration records whose move it is', async () => {
    const h = party({ withSession: false, steps: [end('Two lanterns flicker on the pier.\n\n```choices Linnet Corbie\nClimb the stair\n```')] });
    await h.controller.beginOrResume();
    expect(h.s().activeSession?.systemPrompt.startsWith(PARTY_INSTRUCTIONS)).toBe(true);
    expect(h.s().log.at(-1)).toMatchObject({ kind: 'dm', text: 'Two lanterns flicker on the pier.', choices: ['Climb the stair'], next: 'Linnet Corbie' });
  });

  it('with one hero: a hero id is ignored and a closed narration has no whose-move', async () => {
    const h = setupHarness({ withSession: true, steps: [end('The fog thickens.\n\n```choices Mira Voss\nWait\n```')] });
    await h.controller.sendPlayerMessage('I wait.', 'char-2');
    expect(turnTexts(h)).toEqual(['I wait.']);
    expect(playerEntries(h)[0]).not.toHaveProperty('characterId');
    const dm = h.s().log.at(-1) as DmLogEntry;
    expect(dm).toMatchObject({ kind: 'dm', text: 'The fog thickens.', choices: ['Wait'] });
    expect(dm).not.toHaveProperty('next');
  });
});

// ---------------------------------------------------------------------------
// Two devices (party batch 2): the turn inside a run, recovery on arrival, the heroes played here
// ---------------------------------------------------------------------------

describe('two devices: the turn inside a run (party batch 2, B1 to B4)', () => {
  const SEATS = samplePartyCampaign().party!;
  const MIRA = 'char-1';
  const LINNET = 'char-2';
  const OTHER_TURN: TurnRequest = { kind: 'other', hero: null, words: '' };
  const S8 = 'Add your Anthropic API key in Settings first: in a shared campaign, the device that sends runs the DM with its own key.';
  const offline = () => ({ error: new APIConnectionError({ message: 'offline' }) });

  /** Mira Voss seated on this device, Linnet Corbie on the other; `table` sets the fake's options (read when used). */
  function shared(opts: HarnessOptions & { table?: FakeSharedOptions } = {}) {
    const { table: tableOptions, ...rest } = opts;
    const options: FakeSharedOptions = { seat: MIRA, playsHere: (id) => id === MIRA, ...tableOptions };
    const fake = fakeSharedTable(options);
    const h = setupHarness({
      withSession: true,
      ...rest,
      campaign: { party: SEATS, ...rest.campaign },
      state: { party: sampleParty(), ...rest.state },
      shared: fake.table,
    });
    return { ...h, table: fake.table, calls: fake.calls, options };
  }
  const forget = (calls: { take: TurnRequest[]; finish: (string | null)[] }) => {
    calls.take.length = 0;
    calls.finish.length = 0;
  };
  const errors = (h: Harness) => h.s().log.filter((e) => e.kind === 'error');
  /** The last player turn's words as sent. */
  const lastWords = (h: Harness) => {
    const turn = h.s().transcript.findLast((m) => m.param.role === 'user');
    const texts = turn ? blocksOf(turn.param).flatMap((b) => (b.type === 'text' ? [b.text] : [])) : [];
    return texts.at(-1);
  };

  it("refuses a run this device can't start before anything changes: not busy, no status, no turn taken", async () => {
    const h = shared({ table: { cannotRun: S8 } });
    const before = h.s().dm;
    let busy = false;
    const unsubscribe = h.store.subscribe(() => {
      busy ||= h.controller.isBusy();
    });
    const sending = h.controller.sendPlayerMessage('I wave.', MIRA);
    await expect(sending).rejects.toBeInstanceOf(TurnRefusal);
    await expect(sending).rejects.toThrow(S8);
    await expect(h.controller.retry()).rejects.toThrow(S8);
    await expect(h.controller.endSession()).rejects.toThrow(S8);
    unsubscribe();
    expect(h.s().dm).toBe(before);
    expect(busy).toBe(false);
    expect(h.calls).toEqual({ take: [], finish: [] });
    expect(h.s().log).toEqual([]);
    expect(h.s().transcript).toEqual([]);
    expect(h.client.requests).toEqual([]);
  });

  it('takes the turn once busy, with the status saying so, before anything is written; the X-card asks with xCard', async () => {
    const h = shared({ steps: [end('The lantern steadies.')] });
    const seen: unknown[] = [];
    h.options.take = async () => {
      const s = h.s();
      seen.push({ phase: s.dm.phase, activity: s.dm.activity, busy: h.controller.isBusy(), log: s.log.length, transcript: s.transcript.length });
    };
    const cannotRun = vi.spyOn(h.table, 'cannotRun');
    await h.controller.sendPlayerMessage('I steady the lantern.', MIRA);
    expect(seen).toEqual([{ phase: 'thinking', activity: 'Checking GitHub for the latest move…', busy: true, log: 0, transcript: 0 }]);
    expect(h.calls.take).toEqual([{ kind: 'message', hero: MIRA, words: 'I steady the lantern.' }]);
    expect(cannotRun).toHaveBeenLastCalledWith({ xCard: false });
    expect(h.s().log.map((e) => e.kind)).toEqual(['player', 'dm']);
    expect(h.s().dm).toMatchObject({ phase: 'idle', activity: null });

    // The X-card speaks for the table: no hero, no words in the turn, and its veil (`first`) runs after the take.
    const order: string[] = [];
    h.options.take = async (turn) => {
      order.push(`take ${turn.kind}`);
    };
    h.client.push(end('The scene moves on.'));
    await h.controller.sendPlayerMessage('[X-card] Skip that scene.', LINNET, {
      first: async () => {
        order.push('first');
      },
    });
    expect(order).toEqual(['take xcard', 'first']);
    expect(h.calls.take.at(-1)).toEqual({ kind: 'xcard', hero: null, words: '' });
    expect(cannotRun).toHaveBeenLastCalledWith({ xCard: true });
  });

  it("publishes the move as the run ends, with whose move is next: the log's, the fight's turn first, never an away hero", async () => {
    const h = shared({ steps: [end('The door gives.\n\n```choices Linnet Corbie\nGo in\n```')] });
    await h.controller.sendPlayerMessage('I push the door.', MIRA);
    expect(h.calls.finish).toEqual([LINNET]);

    // Either hero may act: nobody named.
    h.client.push(end('The hall is quiet.\n\n```choices\nListen\n```'));
    await h.controller.sendPlayerMessage('We wait.', MIRA);
    expect(h.calls.finish).toEqual([LINNET, null]);

    // Linnet Corbie's turn in the fight wins over the DM naming Mira Voss.
    const fight = shared({ state: { party: sampleParty(), combat: { ...samplePartyCombat(), turnIndex: 1 } }, steps: [end('Steel rings.\n\n```choices Mira Voss\n```')] });
    await fight.controller.sendPlayerMessage('I parry.', MIRA);
    expect(fight.calls.finish).toEqual([LINNET]);

    // An away hero never has the move.
    const away = shared({ campaign: { party: [SEATS[0], { ...SEATS[1], away: true }] }, steps: [end('The tide turns.\n\n```choices Linnet Corbie\n```')] });
    await away.controller.sendPlayerMessage('I wait for the tide.', MIRA);
    expect(away.calls.finish).toEqual([MIRA]);

    // Nothing loaded: null.
    const empty = shared({ withSession: false, state: { campaign: null } });
    await empty.controller.retry();
    expect(empty.calls).toEqual({ take: [OTHER_TURN], finish: [null] });
  });

  it("publishes after a failure too, its error entry naming whose device failed (S15); this device's status shows the error alone", async () => {
    const h = shared({ steps: [offline()] });
    await h.controller.sendPlayerMessage('I push the door.', MIRA);
    const friendly = describeError(new APIConnectionError({ message: 'offline' }));
    expect(errors(h)).toEqual([expect.objectContaining({ text: `On Mira Voss's device: ${friendly.text}`, retryable: friendly.retryable })]);
    expect(h.s().dm).toMatchObject({ phase: 'error', error: friendly.text, retryable: friendly.retryable });
    // The unanswered words are the move: Mira Voss's.
    expect(h.calls.finish).toEqual([MIRA]);

    // Not shared: the entry is the error alone, as before.
    const solo = setupHarness({ withSession: true, steps: [offline()] });
    await solo.controller.sendPlayerMessage('I push the door.');
    expect(errors(solo)).toEqual([expect.objectContaining({ text: friendly.text })]);
  });

  it('publishes after Stop once the turn was taken, and nothing at all after another device took it', async () => {
    const long = 'A hooded figure waits beyond the door, a knife in one hand and something worse in the other.';
    const stopped = shared();
    stopped.client.push({
      message: end(long),
      stream: {
        chunkSize: 6,
        beforeEvent: (index) => {
          if (index === 4) stopped.controller.cancel();
        },
      },
    });
    await stopped.controller.sendPlayerMessage('I open the door.', MIRA);
    expect(stopped.calls.finish).toHaveLength(1);
    expect(stopped.s().log.some((e) => e.kind === 'system' && e.text === NOTES.stopped)).toBe(true);

    const taken = shared();
    taken.client.push({
      message: end(long),
      stream: {
        chunkSize: 6,
        beforeEvent: (index) => {
          if (index === 4) taken.controller.abandonTurn();
        },
      },
    });
    await taken.controller.sendPlayerMessage('I open the door.', MIRA);
    expect(taken.calls.finish).toEqual([]);
    expect(taken.s().dm).toMatchObject({ phase: 'idle', activity: null, error: null });
    expect(taken.controller.isBusy()).toBe(false);
    // Nothing of the stopped reply is kept for the DM: no text-only answer, no stop note.
    expect(taken.s().transcript.map((m) => m.param.role)).toEqual(['user']);
    expect(taken.s().log.some((e) => e.kind === 'system' && e.text === NOTES.stopped)).toBe(false);
  });

  it("abandonTurn() also closes a dialog waiting for this device's player", async () => {
    const h = shared({
      campaignSettings: { playerRollMode: 'prompt' },
      steps: [makeMessage([toolUseBlock('toolu_roll', 'request_player_roll', { hero: 'Mira Voss', roll_type: 'skill', skill: 'perception', reason: 'Listen' })], 'tool_use')],
    });
    autoRespond(h.store, () => {
      queueMicrotask(() => h.controller.abandonTurn());
      return null;
    });
    await h.controller.sendPlayerMessage('I listen at the door.', MIRA);
    expect(h.s().interaction).toBeNull();
    expect(h.calls.finish).toEqual([]);
    expect(h.s().dm.phase).toBe('idle');
    expect(h.client.requests).toHaveLength(1);
  });

  it('hands a refused take to the caller: no error entry, idle again, nothing published', async () => {
    const HELD = 'The DM is answering right now. Try again when that answer arrives.';
    const h = shared({
      table: {
        take: async () => {
          throw new TurnRefusal(HELD);
        },
      },
    });
    const sending = h.controller.sendPlayerMessage('I wave.', MIRA);
    await expect(sending).rejects.toBeInstanceOf(TurnRefusal);
    await expect(sending).rejects.toThrow(HELD);
    expect(h.s().log).toEqual([]);
    expect(h.s().dm).toMatchObject({ phase: 'idle', activity: null, error: null, retryable: false });
    expect(h.calls.finish).toEqual([]);
    expect(h.client.requests).toEqual([]);
    expect(h.controller.isBusy()).toBe(false);
  });

  it("starts a session with this device's request settings frozen on it, the two-device instructions and pictures off", async () => {
    const other = MODELS.find((m) => m.id !== DEFAULT_SETTINGS.model)!.id;
    const h = shared({
      withSession: false,
      settings: {
        model: other,
        effort: 'high',
        thinkingDisplay: 'updates',
        cacheTtl: '5m',
        useFallbacks: false,
        maxTokens: 9000,
        images: { ...DEFAULT_IMAGE_SETTINGS, openaiApiKey: 'sk-openai-TEST-ONLY', frequency: 'moments' },
      },
      images: { available: () => ({ ok: true }) },
      steps: [end('Two lanterns flicker on the pier.'), end('The tide rises.')],
    });
    await h.controller.beginOrResume();
    const session = h.s().activeSession!;
    expect(session.request).toEqual({ model: other, effort: 'high', thinkingDisplay: 'updates', cacheTtl: '5m', useFallbacks: false });
    expect(session.model).toBe(other);
    expect(session.systemPrompt.startsWith(SHARED_INSTRUCTIONS)).toBe(true);
    expect(session.systemPrompt).toContain(`\n${illustrationsSection('shared')}\n`);
    expect(h.calls.take).toEqual([OTHER_TURN]);

    // This device's settings change; the session's requests don't, except max tokens, and no pictures note is sent.
    Object.assign(h.settings, { model: DEFAULT_SETTINGS.model, effort: 'low', thinkingDisplay: 'omitted', cacheTtl: '1h', useFallbacks: true, maxTokens: 7000 });
    h.settings.images = { ...DEFAULT_IMAGE_SETTINGS, frequency: 'off' };
    await h.controller.sendPlayerMessage('I look around.', MIRA);
    const [first, second] = h.client.requests;
    expect(second.model).toBe(other);
    expect([first.max_tokens, second.max_tokens]).toEqual([9000, 7000]);
    expect({ ...second, messages: [], max_tokens: 0 }).toEqual({ ...first, messages: [], max_tokens: 0 });
    expect(JSON.stringify(h.s().transcript)).not.toContain('Setting update — Illustrations');

    // Not shared: no frozen settings, the one-hero instructions, as before.
    const solo = setupHarness({ steps: [end('The fog parts.')] });
    await solo.controller.beginOrResume();
    expect(solo.s().activeSession).not.toHaveProperty('request');
    expect(solo.s().activeSession?.systemPrompt.startsWith(DM_INSTRUCTIONS)).toBe(true);
  });

  it("refuses a hero played on the other device (S1); the fallbacks speak only as a hero played here", async () => {
    const h = shared({ steps: [end('The fog thickens.')] });
    const sending = h.controller.sendPlayerMessage('I wave.', LINNET);
    await expect(sending).rejects.toBeInstanceOf(TurnRefusal);
    await expect(sending).rejects.toThrow('Linnet Corbie is played on the other device. Speak as Mira Voss, or turn on Both here.');
    expect(h.calls).toEqual({ take: [], finish: [] });
    expect(h.s().log).toEqual([]);

    // No hero named, with Linnet Corbie in focus: Mira Voss speaks.
    h.s().focusHero(LINNET);
    await h.controller.sendPlayerMessage('I wave.');
    expect(h.calls.take).toEqual([{ kind: 'message', hero: MIRA, words: 'I wave.' }]);
    expect(lastWords(h)).toBe('<player hero="Mira Voss">I wave.</player>');

    // Both here: this device plays either hero.
    h.options.playsHere = () => true;
    h.client.push(end('The fog lifts.'));
    await h.controller.sendPlayerMessage('I wave back.', LINNET);
    expect(h.calls.take.at(-1)).toEqual({ kind: 'message', hero: LINNET, words: 'I wave back.' });
    expect(lastWords(h)).toBe('<player hero="Linnet Corbie">I wave back.</player>');
  });

  it('Retry takes the turn first, then removes the failed attempt and answers', async () => {
    const h = shared({ steps: [offline(), end('The door gives.')] });
    await h.controller.sendPlayerMessage('I push the door.', MIRA);
    expect(errors(h)).toHaveLength(1);
    forget(h.calls);
    const atTake: number[] = [];
    h.options.take = async () => {
      atTake.push(errors(h).length);
    };
    await h.controller.retry();
    expect(atTake).toEqual([1]);
    expect(h.calls.take).toEqual([OTHER_TURN]);
    expect(errors(h)).toHaveLength(0);
    expect(h.client.requests).toHaveLength(2);
    expect(h.calls.finish).toHaveLength(1);
    expect(h.s().dm.phase).toBe('idle');
  });

  it('Retry drops a failure that is no longer the newest entry: the other device moved since', async () => {
    const h = shared({ steps: [offline()] });
    await h.controller.sendPlayerMessage('I push the door.', MIRA);
    // As an applied move from the other device leaves it: the reply, and its narration after the error.
    await h.s().appendTranscript([{ role: 'assistant', content: [{ type: 'text', text: 'Linnet Corbie holds the door open.' }] }]);
    await h.s().appendLog({ kind: 'dm', text: 'Linnet Corbie holds the door open.' });
    forget(h.calls);
    await h.controller.retry();
    expect(h.calls.take).toEqual([OTHER_TURN]);
    expect(h.client.requests).toHaveLength(1);
    expect(errors(h)).toHaveLength(1);
    expect(h.s().dm.phase).toBe('idle');
  });

  it('never runs the demo DM at a shared table, even with the demo on: the client is asked for', async () => {
    const h = shared({ settings: { mockMode: true }, steps: [end('The fog parts.')] });
    await h.controller.sendPlayerMessage('I look around.', MIRA);
    expect(h.client.requests).toHaveLength(1);
    // Not shared: the demo DM answers, as before.
    const solo = setupHarness({ withSession: true, settings: { mockMode: true }, campaignSettings: { playerRollMode: 'auto' } });
    await solo.controller.sendPlayerMessage('I look around.');
    expect(solo.client.requests).toHaveLength(0);
    expect(solo.s().log.some((e) => e.kind === 'dm')).toBe(true);
  });

  describe('arriving at the table: beginOrResume({ arrival: true }) (B3)', () => {
    /** A shared table whose last turn failed on this device (as a closed tab leaves it): the DM owes a reply. */
    async function owed(table: FakeSharedOptions = {}) {
      const h = shared({ table, steps: [offline()] });
      await h.controller.sendPlayerMessage('I push the door.', MIRA);
      forget(h.calls);
      return h;
    }

    it("does nothing unless this device holds the turn: no session start, no answer", async () => {
      const h = await owed();
      await new DmSessionController().beginOrResume({ arrival: true });
      expect(h.calls).toEqual({ take: [], finish: [] });
      expect(h.client.requests).toHaveLength(1);

      const fresh = shared({ withSession: false });
      await new DmSessionController().beginOrResume({ arrival: true });
      expect(fresh.s().activeSession).toBeNull();
      expect(fresh.calls).toEqual({ take: [], finish: [] });
    });

    it('answers the reply it owes when it holds the turn, then publishes', async () => {
      const h = await owed({ holds: true });
      h.client.push(end('The door gives.\n\n```choices Linnet Corbie\n```'));
      await new DmSessionController().beginOrResume({ arrival: true });
      expect(h.calls).toEqual({ take: [OTHER_TURN], finish: [LINNET] });
      expect(h.client.requests).toHaveLength(2);
      expect(h.s().transcript.at(-1)?.param.role).toBe('assistant');
    });

    it("only releases the turn when it can't run here or nothing is owed", async () => {
      const blocked = await owed({ holds: true });
      blocked.options.cannotRun = S8;
      await new DmSessionController().beginOrResume({ arrival: true });
      expect(blocked.calls).toEqual({ take: [], finish: [MIRA] });
      expect(blocked.client.requests).toHaveLength(1);

      const answered = shared({ steps: [end('The door gives.')] });
      await answered.controller.sendPlayerMessage('I push the door.', MIRA);
      forget(answered.calls);
      answered.options.holds = true;
      await new DmSessionController().beginOrResume({ arrival: true });
      expect(answered.calls).toEqual({ take: [], finish: [null] });
      expect(answered.client.requests).toHaveLength(1);
    });

    it('without a table, arrival is beginOrResume as before', async () => {
      const h = setupHarness({ steps: [end('The fog parts.')] });
      await h.controller.beginOrResume({ arrival: true });
      expect(h.s().activeSession?.number).toBe(1);
      expect(h.client.requests).toHaveLength(1);
    });
  });
});
