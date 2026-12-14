import { describe, expect, it } from 'vitest';
import {
  sampleCharacter,
  sampleClocks,
  sampleJournal,
  sampleLog,
  samplePartyCampaign,
  sampleQuests,
  sampleSecondHero,
  sampleSession,
  sharedHead,
} from '@/test/fixtures';
import type { TranscriptMessage } from '@/types';
import {
  branchFor,
  HEAD_PATH,
  MAX_FILE_CHARS,
  parseHead,
  sessionPath,
  STATE_PATH,
  turnsPath,
  UnreadableShare,
  validateScope,
  validateSessionFile,
  validateTurns,
} from './format';

const headText = (overrides: Record<string, unknown> = {}) => JSON.stringify({ ...sharedHead(), ...overrides });

describe('paths', () => {
  it('names the branch and the files', () => {
    expect(branchFor('camp-1')).toBe('party-camp-1');
    expect(() => branchFor('camp/1')).toThrow(UnreadableShare);
    expect(() => branchFor('-camp')).toThrow(UnreadableShare);
    expect(() => branchFor('')).toThrow(UnreadableShare);
    expect(HEAD_PATH).toBe('party/head.json');
    expect(STATE_PATH).toBe('party/state.json');
    expect(turnsPath('sess-1', 12)).toBe('party/turns/sess-1/12.json');
    expect(sessionPath(3, 'sess-1')).toBe('party/sessions/0003-sess-1.json');
    expect(sessionPath(12345, 'sess-9')).toBe('party/sessions/12345-sess-9.json');
  });
});

describe('parseHead', () => {
  it('accepts the fixture and returns what it read, unknown fields included', () => {
    expect(parseHead(headText())).toEqual(sharedHead());
    expect(parseHead(headText({ later: { kept: true } }))).toMatchObject({ later: { kept: true } });
    const turn = { device: 'device-a', kind: 'message', hero: 'char-1', words: '🏮'.repeat(120), at: 5 };
    expect(parseHead(headText({ turn, live: { sessionId: 'sess-1', turns: [2, 5] } }))).toMatchObject({ turn });
  });

  it('refuses over-long words, bad ids, three heroes and other damage', () => {
    const bad = [
      headText({ turn: { device: 'device-a', kind: 'message', hero: null, words: 'x'.repeat(121), at: 5 } }),
      headText({ campaignId: 'camp 1' }),
      headText({ seats: { 'device a': 'char-1' } }),
      headText({ by: 'x'.repeat(101) }),
      headText({ heroes: [...sharedHead().heroes, { id: 'char-3', name: 'Ash' }] }),
      headText({ seats: { a: 'char-1', b: 'char-2', c: 'char-1', d: 'char-2', e: 'char-1' } }),
      headText({ name: 'n'.repeat(201) }),
      headText({ seq: 1.5 }),
      headText({ live: { sessionId: 'sess-1', turns: [5, 2] } }),
      headText({ sessions: ['../escape.json'] }),
      headText({ books: [{ id: 'not-hex', fingerprint: '', title: 'Book', from: 'device-a' }] }),
      headText({ turn: { device: 'device-a', kind: 'steal', hero: null, words: '', at: 5 } }),
      JSON.stringify({ ...sharedHead(), format: '1' }),
      '{ not json',
      '[1]',
    ];
    for (const text of bad) expect(() => parseHead(text), text.slice(0, 80)).toThrow(UnreadableShare);
    expect(() => parseHead(' '.repeat(MAX_FILE_CHARS + 1))).toThrow(UnreadableShare);
  });

  it('reads a head of another format leniently, as a ForeignHead with its turn', () => {
    const later = JSON.stringify({ format: 2, by: 'device-b', turn: { device: 'device-b', kind: 'xcard', more: 1 }, other: [] });
    expect(parseHead(later)).toEqual({ format: 2, by: 'device-b', turn: { device: 'device-b', kind: 'xcard' } });
    expect(parseHead(JSON.stringify({ format: 3, by: 7, turn: { device: 'device-b' } }))).toEqual({ format: 3, by: null, turn: null });
  });
});

/** A live scope that passes: the two heroes, the active session, its log and the campaign's records. */
function scope(): Record<string, unknown> {
  return {
    campaign: samplePartyCampaign(),
    heroes: [sampleCharacter(), sampleSecondHero()],
    session: sampleSession(),
    log: sampleLog(),
    combat: null,
    journal: sampleJournal(),
    quests: sampleQuests(),
    clocks: sampleClocks(),
    homebrew: [],
  };
}

describe('validateScope', () => {
  it('returns the data itself when it holds this campaign, its rows and its seats', () => {
    const data = scope();
    expect(validateScope(data, 'camp-1')).toBe(data);
    expect(validateScope({ ...data, session: null, log: [{ ...sampleLog()[0], sessionId: null }] }, 'camp-1')).toBeTruthy();
  });

  it('refuses another campaign, a row of another campaign, sheets out of seat order, a stray log row and damage', () => {
    const data = scope();
    const bad: Record<string, unknown>[] = [
      { ...data, campaign: { ...samplePartyCampaign(), id: 'camp-2' } },
      { ...data, heroes: [sampleCharacter(), sampleSecondHero({ campaignId: 'camp-2' })] },
      { ...data, journal: [{ ...sampleJournal()[0], campaignId: 'camp-2' }] },
      { ...data, session: sampleSession({ campaignId: 'camp-2' }) },
      { ...data, heroes: [sampleSecondHero(), sampleCharacter()] },
      { ...data, heroes: [sampleCharacter()] },
      { ...data, log: [{ ...sampleLog()[0], sessionId: 'sess-0' }] },
      { ...data, campaign: { ...samplePartyCampaign(), name: 7 } },
      { ...data, journal: undefined },
      { ...data, combat: 'none' },
    ];
    for (const value of bad) expect(() => validateScope(value, 'camp-1')).toThrow(UnreadableShare);
    expect(() => validateScope(data, 'camp-2')).toThrow(UnreadableShare);
    expect(() => validateScope([], 'camp-1')).toThrow(UnreadableShare);
  });
});

const row = (seq: number, sessionId = 'sess-1'): TranscriptMessage => ({
  id: `t-${seq}`,
  sessionId,
  seq,
  param: { role: seq % 2 ? 'user' : 'assistant', content: `Message ${seq}` },
  createdAt: seq,
});

describe('validateTurns', () => {
  it('returns rows of the session with seqs fromSeq, fromSeq + 1, …', () => {
    const data = { sessionId: 'sess-1', fromSeq: 4, rows: [row(4), row(5), row(6)] };
    expect(validateTurns(data, 'sess-1')).toBe(data);
    expect(validateTurns({ sessionId: 'sess-1', fromSeq: 1, rows: [] }, 'sess-1')).toBeTruthy();
  });

  it('refuses gaps, repeats, rows of another session and damage', () => {
    const bad = [
      { sessionId: 'sess-1', fromSeq: 4, rows: [row(4), row(6)] },
      { sessionId: 'sess-1', fromSeq: 4, rows: [row(4), row(4)] },
      { sessionId: 'sess-1', fromSeq: 4, rows: [row(5)] },
      { sessionId: 'sess-1', fromSeq: 4, rows: [row(4, 'sess-2')] },
      { sessionId: 'sess-2', fromSeq: 4, rows: [row(4, 'sess-2')] },
      { sessionId: 'sess-1', fromSeq: 0, rows: [] },
      { sessionId: 'sess-1', fromSeq: 4, rows: [{ ...row(4), param: null }] },
      { sessionId: 'sess-1', fromSeq: 4 },
    ];
    for (const value of bad) expect(() => validateTurns(value, 'sess-1')).toThrow(UnreadableShare);
  });
});

describe('validateSessionFile', () => {
  const ended = () => sampleSession({ status: 'ended', endedAt: 1_700_000_100_000, systemPrompt: '' });
  const log = () => sampleLog().slice(0, 3);

  it('returns an ended session of this campaign with its log', () => {
    const data = { session: ended(), log: log(), turns: [2, 4] };
    expect(validateSessionFile(data, 'camp-1')).toBe(data);
  });

  it('refuses a session that has not ended, another campaign, a log of another session and damage', () => {
    const bad = [
      { session: sampleSession(), log: log(), turns: [] },
      { session: { ...ended(), campaignId: 'camp-2' }, log: log(), turns: [] },
      { session: ended(), log: [{ ...log()[0], sessionId: 'sess-2' }], turns: [] },
      { session: ended(), log: [{ ...log()[0], campaignId: 'camp-2' }], turns: [] },
      { session: { ...ended(), number: -1 }, log: [], turns: [] },
      { session: ended(), log: [], turns: ['2'] },
      { session: ended(), log: [] },
    ];
    for (const value of bad) expect(() => validateSessionFile(value, 'camp-1')).toThrow(UnreadableShare);
  });
});
