import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/engine', () => import('./testing/fakeEngine'));
vi.mock('@/data', () => import('./testing/fakeData'));
vi.mock('@/state/gameStore', () => import('./testing/fakeGameStoreModule'));

import type { BetaContentBlockParam, BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { sampleCharacter, sampleParty, samplePartyCampaign } from '@/test/fixtures';
import type { Character, DmLogEntry, LogEntry, RollLogEntry, TranscriptMessage } from '@/types';
import { resetDmDeps } from './deps';
import { fakeDice } from './testing/fakeEngine';
import { answerRolls, setupHarness, type Harness } from './testing/harness';

beforeEach(() => fakeDice.reset());
afterEach(() => resetDmDeps());

function blocks(param: BetaMessageParam): BetaContentBlockParam[] {
  return param.role === 'system' || typeof param.content === 'string' ? [] : param.content;
}

/** Every tool call is answered by the next message, and no message is empty. */
function expectValidTranscript(transcript: TranscriptMessage[]): void {
  transcript.forEach((m, i) => {
    if (m.param.role !== 'system') expect(blocks(m.param).length, `message ${i} has content`).toBeGreaterThan(0);
    const uses = blocks(m.param).filter((b) => b.type === 'tool_use');
    if (m.param.role !== 'assistant' || uses.length === 0) return;
    const next = transcript[i + 1]?.param;
    expect(next?.role, `message ${i + 1} answers the tool calls`).toBe('user');
    const answered = new Set(blocks(next).flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : [])));
    for (const use of uses) if (use.type === 'tool_use') expect(answered.has(use.id)).toBe(true);
    for (const use of uses) if (use.type === 'tool_use') expect(use.id).toMatch(/^[a-zA-Z0-9_-]+$/);
  });
}

const lastDm = (log: LogEntry[]) => log.filter((e): e is DmLogEntry => e.kind === 'dm').at(-1);
const toolNames = (log: LogEntry[]) => log.flatMap((e) => (e.kind === 'tool' ? [e.tool] : []));

/** The demo fight rolled by the app: turn 3's attack d20 shows 15 (a hit on AC 12) and its damage die `face`. */
async function fightWithDamageDie(character: Character, face: number) {
  const h = setupHarness({ settings: { mockMode: true }, campaignSettings: { playerRollMode: 'auto' }, character });
  await h.controller.beginOrResume();
  await h.controller.sendPlayerMessage('I scan the room.');
  await h.controller.sendPlayerMessage('I confront the hooded figure.');
  fakeDice.queue(15, face);
  await h.controller.sendPlayerMessage('I stab with my dagger.');
  expect(fakeDice.remaining()).toBe(0);
  const s = h.s();
  expectValidTranscript(s.transcript);
  expect(s.combat).toBeNull();
  return {
    damage: s.log.filter((e): e is RollLogEntry => e.kind === 'roll').at(-1),
    toolLines: s.log.flatMap((e) => (e.kind === 'tool' ? [`${e.tool}: ${e.summary}`] : [])),
    everything: JSON.stringify([s.log, s.transcript]),
  };
}

describe('the offline demo DM', () => {
  it('fights on a battle map; when the cutpurse wins initiative it circles to E3, legal under the turn guard (D66)', async () => {
    const h = setupHarness({ settings: { mockMode: true }, campaignSettings: { playerRollMode: 'prompt' } });
    // The hero rolls a 2: the cutpurse (10 + 2) acts first.
    answerRolls(h.store, 2);
    await h.controller.beginOrResume();
    await h.controller.sendPlayerMessage('I scan the room.');
    await h.controller.sendPlayerMessage('I confront the hooded figure.');
    let s = h.s();
    expect(s.combat?.map).toMatchObject({ name: 'The Crooked Lantern', width: 10, height: 8 });
    expect(s.combat?.combatants.find((c) => c.isPlayer)?.position).toEqual({ x: 3, y: 2 });
    expect(s.combat?.combatants.find((c) => c.name === 'Cutpurse')?.position).toEqual({ x: 4, y: 2 });
    expect(s.log.some((e) => e.kind === 'tool' && e.tool === 'move_tokens' && e.summary === 'Cutpurse moves to E3')).toBe(true);
    // The turn passed back to the hero: the move was the cutpurse's own, on its own turn.
    expect(s.combat?.combatants[s.combat.turnIndex]?.isPlayer).toBe(true);
    const moveResult = JSON.stringify(s.transcript);
    expect(moveResult).not.toContain('Not moved');
    expectValidTranscript(s.transcript);

    // Turn 3 still goes through the attack script, and ending the fight takes the map with it.
    await h.controller.sendPlayerMessage('I stab with my dagger.');
    s = h.s();
    expect(s.combat).toBeNull();
    expect(toolNames(s.log)).toContain('end_combat');
    expectValidTranscript(s.transcript);
    expect(s.dm.phase).toBe('idle');
  });

  it('plays a whole session through the real handlers without any API call', async () => {
    const h = setupHarness({ settings: { mockMode: true }, campaignSettings: { playerRollMode: 'prompt' } });
    answerRolls(h.store, 15);

    // Opening: set_scene + update_journal, then narration with suggestions.
    await h.controller.beginOrResume();
    let s = h.s();
    expect(s.activeSession?.number).toBe(1);
    expect(s.campaign?.scene.location).toBe('The Crooked Lantern Inn');
    expect(s.journal.some((j) => j.name === 'Wren Hollowell')).toBe(true);
    expect(lastDm(s.log)?.text).toContain('Demo mode');
    expect(lastDm(s.log)?.choices?.length).toBeGreaterThan(1);

    // Turn 1: a skill check through the roll dialog.
    await h.controller.sendPlayerMessage('I scan the room.');
    s = h.s();
    expect(s.log.filter((e) => e.kind === 'roll')).toHaveLength(1);
    expect(lastDm(s.log)?.text).toContain('hooded figure');

    // Turn 2: combat — initiative dialog, a DM attack, damage applied, the turn passes.
    await h.controller.sendPlayerMessage('I confront the hooded figure.');
    s = h.s();
    expect(s.combat?.active).toBe(true);
    expect(s.combat?.combatants.map((c) => c.name)).toContain('Cutpurse');
    expect(toolNames(s.log)).toEqual(expect.arrayContaining(['start_combat', 'update_character']));
    expect(s.character?.hp.current).toBe(8);
    expect(s.log.some((e) => e.kind === 'roll' && e.actor === 'dm' && e.purpose.startsWith('Cutpurse attacks'))).toBe(true);
    // The fight is on the demo's battle map: the hero won initiative, so the cutpurse is still beside the hero at E4.
    expect(s.combat?.map).toMatchObject({ name: 'The Crooked Lantern', width: 10, height: 8 });
    expect(s.combat?.combatants.find((c) => c.isPlayer)?.position).toEqual({ x: 3, y: 2 });
    expect(s.combat?.combatants.find((c) => c.name === 'Cutpurse')?.position).toEqual({ x: 4, y: 3 });
    expect(toolNames(s.log)).not.toContain('move_tokens');

    // Turn 3: the hero strikes back; the fight ends and a quest appears.
    await h.controller.sendPlayerMessage('I stab with my dagger.');
    s = h.s();
    expect(s.combat).toBeNull();
    expect(s.quests.some((q) => q.title === 'Who hired the cutpurse?')).toBe(true);

    // Turn 4: a secret clock, the oracle, homebrew and a boon on the sheet.
    await h.controller.sendPlayerMessage('I ask Wren about the token.');
    s = h.s();
    expect(s.clocks.find((c) => c.name === 'The Lantern Guild closes in')).toMatchObject({ filled: 1, segments: 6, secret: true });
    expect(s.homebrew.map((x) => x.name)).toEqual(['Lantern-Touched']);
    expect(s.character?.features.some((f) => f.name === 'Lantern-Touched')).toBe(true);
    expect(s.character?.heroicInspiration).toBe(true);
    expect(toolNames(s.log)).toEqual(expect.arrayContaining(['update_clocks', 'consult_oracle', 'create_homebrew']));

    // OOC and free play.
    await h.controller.sendPlayerMessage('OOC: what are you?');
    expect(lastDm(h.s().log)?.text).toContain('Out of character');
    await h.controller.sendPlayerMessage('I rest by the fire.');
    expectValidTranscript(h.s().transcript);

    // Ending: a final journal entry, then the recap; the private notes stay private.
    await h.controller.endSession();
    s = h.s();
    expect(s.activeSession).toBeNull();
    expect(s.sessions[0].recap).toContain('Crooked Lantern Inn');
    expect(s.sessions[0].dmNotes).toContain('Lantern Guild hired the cutpurse');
    expect(s.log.at(-2)).toMatchObject({ kind: 'recap', sessionNumber: 1 });
    expect(JSON.stringify(s.log)).not.toContain('Wren knows more than she has said');
    expect(s.journal.find((j) => j.name === 'The Lantern Guild')).toMatchObject({ secret: true });

    expect(h.client.requests).toHaveLength(0);
    expect(s.dm.phase).toBe('idle');
  });

  it('opens a later session with a "previously" from the last recap', async () => {
    const h = setupHarness({ settings: { mockMode: true }, campaignSettings: { playerRollMode: 'auto' } });
    await h.controller.beginOrResume();
    await h.controller.sendPlayerMessage('I look around.');
    await h.controller.endSession();
    await h.controller.beginOrResume();
    const s = h.s();
    expect(s.activeSession?.number).toBe(2);
    expect(lastDm(s.log)?.text).toContain('Previously…');
  });

  it('keeps the transcript valid when the player cancels mid-script', async () => {
    const h = setupHarness({ settings: { mockMode: true }, campaignSettings: { playerRollMode: 'prompt' } });
    await h.controller.beginOrResume();
    const unsubscribe = h.store.subscribe((state) => {
      if (state.interaction) queueMicrotask(() => h.controller.cancel());
    });
    await h.controller.sendPlayerMessage('I scan the room.');
    unsubscribe();
    expectValidTranscript(h.s().transcript);
    answerRolls(h.store, 10);
    await h.controller.sendPlayerMessage('I try again.');
    expectValidTranscript(h.s().transcript);
    expect(h.s().dm.phase).toBe('idle');
  });

  it('never uses the new tools, so it paints nothing even with an OpenAI key', async () => {
    const request = vi.fn(async () => ({ ok: false as const, reason: 'should not be called' }));
    const h = setupHarness({
      settings: { mockMode: true, images: { openaiApiKey: 'sk-openai-test', model: 'gpt-image-2.5-flare', quality: 'medium', frequency: 'moments' } },
      campaignSettings: { playerRollMode: 'auto', transformations: 'consequences' },
      images: { available: () => ({ ok: true }), request },
    });
    await h.controller.beginOrResume();
    for (const words of ['I scan the room.', 'I confront the hooded figure.', 'I stab with my dagger.', 'I ask Wren about the token.']) {
      await h.controller.sendPlayerMessage(words);
    }
    const s = h.s();
    expect(request).not.toHaveBeenCalled();
    expect(toolNames(s.log)).not.toEqual(expect.arrayContaining(['transform_character']));
    expect(s.character?.transformations).toBeUndefined();
    expect(toolNames(s.log)).not.toContain('update_companion');
    expect(s.campaign).not.toHaveProperty('companions');
    expectValidTranscript(s.transcript);
    expect(s.dm.phase).toBe('idle');
  });

  it('ends the fight with no wound after a hit that deals 0 damage (srd:rule:damage-and-healing-damage-rolls)', async () => {
    // STR and DEX 4: the Dagger deals 1d4 − 3, so a 1 on the die comes to −2, which counts as 0 damage.
    const f = await fightWithDamageDie(sampleCharacter({ abilityScores: { str: 4, dex: 4, con: 13, int: 17, wis: 12, cha: 10 } }), 1);
    expect(f.damage).toMatchObject({ actor: 'player', rollType: 'damage', roll: { total: 0, clampedFrom: -2 } });
    expect(f.toolLines).toContain('update_combat: Cutpurse takes 0 damage (unhurt)');
    expect(f.toolLines).toContain('end_combat: Combat ended: The cutpurse broke and ran, unhurt.');
    expect(f.everything).not.toContain('bleeding');
  });

  it('keeps the cutpurse bleeding after a hit that deals damage', async () => {
    // The sample hero's Dagger deals 1d4 + 2: a 1 on the die is 3 damage.
    const f = await fightWithDamageDie(sampleCharacter(), 1);
    expect(f.damage).toMatchObject({ actor: 'player', rollType: 'damage', roll: { total: 3 } });
    expect(f.toolLines).toContain('update_combat: Cutpurse takes 3 damage (scratched)');
    expect(f.toolLines).toContain('end_combat: Combat ended: The cutpurse broke and ran, bleeding.');
  });

  it('leaves the cutpurse down after a hit that drops it to 0 Hit Points (srd:rule:damage-and-healing-dropping-to-0-hit-points)', async () => {
    // "When a creature drops to 0 Hit Points, it either dies outright or falls unconscious". DEX 20: the Dagger deals
    // 1d4 + 5, so a 4 on the die is 9 damage, all of the cutpurse's 9 Hit Points.
    const f = await fightWithDamageDie(sampleCharacter({ abilityScores: { str: 10, dex: 20, con: 13, int: 17, wis: 12, cha: 10 } }), 4);
    expect(f.damage).toMatchObject({ actor: 'player', rollType: 'damage', roll: { total: 9 } });
    expect(f.toolLines).toContain('update_combat: Cutpurse takes 9 damage — down!');
    expect(f.toolLines).toContain('end_combat: Combat ended: The cutpurse crumpled to the floor and lay still.');
    expect(f.everything).not.toContain('broke and ran');
    // The narration after the fight doesn't speak of the cutpurse as gone.
    expect(f.everything).toContain('On the floor, dropped in the scuffle, lies a tin token');
    expect(f.everything).not.toContain('where the cutpurse stood');
  });
});

describe('the offline demo DM with two heroes (party batch 1)', () => {
  /** The inputs of every call the demo DM made to `name`, in order. */
  const inputsOf = (h: Harness, name: string) =>
    h.s().transcript.flatMap((m) => blocks(m.param).flatMap((b) => (b.type === 'tool_use' && b.name === name ? [b.input as Record<string, unknown>] : [])));

  it('names the hero whose player spoke on the hero tools', async () => {
    const h = setupHarness({
      settings: { mockMode: true },
      campaignSettings: { playerRollMode: 'prompt' },
      campaign: { party: samplePartyCampaign().party },
      state: { party: sampleParty() },
    });
    answerRolls(h.store, 15);
    await h.controller.beginOrResume();
    await h.controller.sendPlayerMessage('I scan the room.', 'char-2');
    expect(inputsOf(h, 'request_player_roll')).toEqual([expect.objectContaining({ hero: 'Linnet Corbie' })]);
    expect(h.s().log.filter((e): e is RollLogEntry => e.kind === 'roll').at(-1)?.characterId).toBe('char-2');
    expect(inputsOf(h, 'set_scene')[0]).not.toHaveProperty('hero');
    expectValidTranscript(h.s().transcript);
  });

  it('names no hero with one hero', async () => {
    const h = setupHarness({ settings: { mockMode: true }, campaignSettings: { playerRollMode: 'prompt' } });
    answerRolls(h.store, 15);
    await h.controller.beginOrResume();
    await h.controller.sendPlayerMessage('I scan the room.');
    const [roll] = inputsOf(h, 'request_player_roll');
    expect(roll).toBeDefined();
    expect(roll).not.toHaveProperty('hero');
  });
});
