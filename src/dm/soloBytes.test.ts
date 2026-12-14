/**
 * One hero, no change: a one-hero campaign's DM instructions, system prompt and <game_state> keep their bytes from
 * before two heroes (87a5250), with or without `heroes: [character]`. A deliberate prompt change updates these.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sampleCampaign, sampleCharacter, sampleClocks, sampleCombat, sampleJournal, sampleQuests } from '@/test/fixtures';
import { buildSystemPrompt, DM_INSTRUCTIONS, type PromptInput } from './prompts';
import { buildGameState, type GameStateInput } from './state';

/** sha256 of buildSystemPrompt(promptInput()) on 87a5250. */
const PROMPT_SHA = 'e75889ca57ed089cb18619e96d9631415292f24e7465a3a9ebf50e8ef89a22b5';
/** sha256 of buildGameState(stateInput()) on 87a5250. */
const STATE_SHA = 'df153240e43b429967cd603a8ce16af2b0d7fce6dea9a2f81d24132543572991';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const promptInput = (): PromptInput => ({
  campaign: sampleCampaign(),
  character: sampleCharacter(),
  sessions: [],
  sessionNumber: 1,
  quests: sampleQuests(),
  journal: sampleJournal(),
  clocks: sampleClocks(),
  homebrew: [],
  combat: sampleCombat(),
  librarySources: [],
});

const stateInput = (): GameStateInput => ({
  campaign: sampleCampaign(),
  character: sampleCharacter(),
  combat: sampleCombat(),
  clocks: sampleClocks(),
  journal: sampleJournal(),
  playerText: 'I search the lantern room.',
  previousNarration: '',
});

describe('one hero, no change', () => {
  it('keeps the DM instructions', () => {
    expect(DM_INSTRUCTIONS.length).toBe(28_557);
    expect(sha(DM_INSTRUCTIONS)).toBe('f54cdee169d1cc4c9830eef6a4b2eb3268aebbc324be1cf4ef7d0c3ad23b3f9f');
  });
  it('keeps the system prompt', () => {
    expect(sha(buildSystemPrompt(promptInput()))).toBe(PROMPT_SHA);
    expect(sha(buildSystemPrompt({ ...promptInput(), heroes: [sampleCharacter()] }))).toBe(PROMPT_SHA);
  });
  it('keeps <game_state>', () => {
    expect(sha(buildGameState(stateInput()))).toBe(STATE_SHA);
    expect(sha(buildGameState({ ...stateInput(), heroes: [sampleCharacter()] }))).toBe(STATE_SHA);
  });
});
