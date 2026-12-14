import './testing/setup';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as engine from '@/engine/whoseMove';
import { useGame } from '@/state/gameStore';
import { closeSharedTable, useShare } from '@/state/shareStore';
import {
  sampleCharacter,
  sampleCombat,
  sampleParty,
  samplePartyCampaign,
  samplePartyCombat,
  sampleSecondHero,
  shareRecord,
} from '@/test/fixtures';
import type { Campaign, DmLogEntry, LogEntry, PlayerLogEntry, SessionLogEntry } from '@/types';
import { usePlayView } from './playView';
import { currentSpeaker, loggedMoveId, speakerFor, turnHeroId, useSpeaker, whoseMove, type Move } from './speaker';
import { seedGame, seedShared } from './testing/seed';

vi.mock('@/dm', () => import('./testing/dmMock'));

let seq = 0;
const at = () => ({ id: `log-${++seq}`, campaignId: 'camp-1', sessionId: 'sess-1', seq, createdAt: 1_700_000_000_000 + seq });
const dmSaid = (text: string, more: Partial<DmLogEntry> = {}): DmLogEntry => ({ ...at(), kind: 'dm', text, ...more });
const playerSaid = (text: string, characterId?: string): PlayerLogEntry => ({
  ...at(),
  kind: 'player',
  text,
  ...(characterId ? { characterId } : {}),
});
const session = (event: 'start' | 'end'): SessionLogEntry => ({ ...at(), kind: 'session', event, sessionNumber: 2 });

const mira = sampleCharacter();
const linnet = sampleSecondHero();
const party = [mira, linnet];
const seats = samplePartyCampaign().party;
const linnetAway: Campaign['party'] = [{ characterId: 'char-1' }, { characterId: 'char-2', away: true }];
const dead = { deathSaves: { successes: 0, failures: 3, stable: false, dead: true } };

beforeEach(() => {
  seq = 0;
});

describe('turnHeroId', () => {
  it('is the id on the hero row whose turn it is', () => {
    expect(turnHeroId({ ...samplePartyCombat(), turnIndex: 0 })).toBe('char-1');
    expect(turnHeroId({ ...samplePartyCombat(), turnIndex: 1 })).toBe('char-2');
  });

  it("is null on a monster's turn, outside a fight and with one hero's rows (no characterId)", () => {
    expect(turnHeroId(samplePartyCombat())).toBeNull();
    expect(turnHeroId(null)).toBeNull();
    expect(turnHeroId({ ...samplePartyCombat(), turnIndex: 0, active: false })).toBeNull();
    expect(turnHeroId({ ...sampleCombat(), turnIndex: 0 })).toBeNull();
  });
});

describe('loggedMoveId', () => {
  it("is the hero the newest finished narration names after the choices, by first or full name", () => {
    expect(loggedMoveId([session('start'), dmSaid('The door groans open.', { next: 'Linnet' })], party)).toBe('char-2');
    expect(loggedMoveId([session('start'), dmSaid('The door groans open.', { next: 'Mira Voss' })], party)).toBe('char-1');
  });

  it('is null when the name fits no hero', () => {
    expect(loggedMoveId([session('start'), dmSaid('Old Tam shrugs.', { next: 'Tam' })], party)).toBeNull();
  });

  it("skips the DM's answer to an out-of-character message, (OOC) included", () => {
    for (const ooc of ['OOC: does the rune glow?', '(OOC) does the rune glow?']) {
      const log = [
        session('start'),
        dmSaid('The rune flickers.', { next: 'Linnet' }),
        playerSaid(ooc, 'char-1'),
        dmSaid('It glows faintly when touched.'),
      ];
      expect(loggedMoveId(log, party)).toBe('char-2');
    }
  });

  it('ignores a narration still streaming', () => {
    const log = [session('start'), dmSaid('The door groans open.', { next: 'Linnet' }), dmSaid('Behind it', { streaming: true })];
    expect(loggedMoveId(log, party)).toBe('char-2');
  });

  it("gives the move to the hero whose words the DM hasn't answered yet", () => {
    const log = [session('start'), dmSaid('The door groans open.', { next: 'Mira' }), playerSaid('I check the lock.', 'char-2')];
    expect(loggedMoveId(log, party)).toBe('char-2');
  });

  it('is null after a reply that said something without naming a hero', () => {
    const log = [
      session('start'),
      dmSaid('The door groans open.', { next: 'Mira' }),
      playerSaid('I check the lock.', 'char-2'),
      dmSaid('The lock is rusted through.'),
    ];
    expect(loggedMoveId(log, party)).toBeNull();
  });

  it('stops at a session entry and is null with nothing logged', () => {
    const log = [playerSaid('I keep watch.', 'char-2'), dmSaid('Night falls.', { next: 'Linnet' }), session('end')];
    expect(loggedMoveId(log, party)).toBeNull();
    expect(loggedMoveId([...log, session('start')], party)).toBeNull();
    expect(loggedMoveId([], party)).toBeNull();
  });
});

describe('whoseMove', () => {
  it("is the hero whose turn it is in a fight, ahead of the log's move", () => {
    expect(whoseMove(party, seats, 'char-1', 'char-2')).toEqual({ hero: mira, kind: 'turn' });
  });

  it("falls back to the log's move on a monster's turn", () => {
    expect(whoseMove(party, seats, turnHeroId(samplePartyCombat()), 'char-2')).toEqual({ hero: linnet, kind: 'move' });
  });

  it('never gives it to an away or dead hero: the only hero who can act has it', () => {
    expect(whoseMove(party, linnetAway, 'char-2', 'char-2')).toEqual({ hero: mira, kind: 'move' });
    const deadLinnet = sampleSecondHero(dead);
    expect(whoseMove([mira, deadLinnet], seats, 'char-2', 'char-2')).toEqual({ hero: mira, kind: 'move' });
  });

  it('is null when either hero may act, and with one hero', () => {
    expect(whoseMove(party, seats, null, null)).toBeNull();
    expect(whoseMove([mira], undefined, null, 'char-1')).toBeNull();
  });
});

describe('speakerFor', () => {
  const miraTurn: Move = { hero: mira, kind: 'turn' };
  const linnetMove: Move = { hero: linnet, kind: 'move' };

  it('is the pick, then the move, then the hero on screen, then the first hero who can act', () => {
    expect(speakerFor(party, seats, 'char-2', miraTurn, 'char-1')).toBe(linnet);
    expect(speakerFor(party, seats, null, linnetMove, 'char-1')).toBe(linnet);
    expect(speakerFor(party, seats, null, null, 'char-2')).toBe(linnet);
    expect(speakerFor(party, seats, null, null, undefined)).toBe(mira);
    const deadMira = sampleCharacter(dead);
    expect(speakerFor([deadMira, linnet], seats, null, null, 'char-1')).toBe(linnet);
  });

  it('is never an away hero, even picked or on screen', () => {
    expect(speakerFor(party, linnetAway, 'char-2', null, 'char-2')).toBe(mira);
  });

  it('is a dead hero only by the pick', () => {
    const deadLinnet = sampleSecondHero(dead);
    expect(speakerFor([mira, deadLinnet], seats, 'char-2', null, undefined)).toBe(deadLinnet);
    expect(speakerFor([mira, deadLinnet], seats, null, null, 'char-2')).toBe(mira);
  });

  it('is null with one hero', () => {
    expect(speakerFor([mira], undefined, 'char-1', null, 'char-1')).toBeNull();
  });
});

describe('useSpeaker', () => {
  it("keeps its result while narration streams and changes when a finished entry's next does", () => {
    const named = dmSaid('The door groans open.', { next: 'Linnet' });
    const streaming = dmSaid('Behind', { streaming: true });
    const start = session('start');
    seedGame({ campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty(), combat: null, log: [start, named, streaming] });
    const { result } = renderHook(() => useSpeaker());
    const first = result.current;
    expect(first.move).toMatchObject({ hero: { id: 'char-2' }, kind: 'move' });
    expect(first.speaker?.id).toBe('char-2');

    act(() => useGame.setState({ log: [start, named, { ...streaming, text: 'Behind it, a stair goes down.' }] }));
    expect(result.current).toBe(first);

    act(() => useGame.setState({ log: [start, { ...named, next: 'Mira' }, streaming] }));
    expect(result.current).not.toBe(first);
    expect(result.current.speaker?.id).toBe('char-1');
  });

  it('follows the hand pick and has no speaker with one hero', () => {
    const log: LogEntry[] = [session('start'), dmSaid('The door groans open.')];
    seedGame({ campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty(), combat: null, log });
    const { result } = renderHook(() => useSpeaker());
    expect(result.current).toMatchObject({ move: null, speaker: { id: 'char-1' } });
    act(() => usePlayView.getState().setSpeaker('char-2'));
    expect(result.current.speaker?.id).toBe('char-2');

    act(() => void seedGame({ combat: null, log }));
    expect(result.current).toEqual({ move: null, speaker: null });
  });
});

describe('a shared campaign (C1)', () => {
  const linnetsMove: Move = { hero: linnet, kind: 'move' };

  afterEach(() => {
    closeSharedTable();
    localStorage.clear();
  });

  it("re-exports the engine's whose-move", () => {
    expect(whoseMove).toBe(engine.whoseMove);
    expect(turnHeroId).toBe(engine.turnHeroId);
    expect(loggedMoveId([session('start'), dmSaid('The door groans open.', { next: 'Linnet' })], party)).toBe(
      engine.loggedMoveId([session('start'), dmSaid('The door groans open.', { next: 'Linnet' })], party, () => false),
    );
  });

  it("speaks only as a hero played here: never the other device's hero, by its move, a pick or the sheet on screen", () => {
    expect(speakerFor(party, seats, null, linnetsMove, 'char-2', ['char-1'])).toBe(mira);
    expect(speakerFor(party, seats, 'char-2', linnetsMove, 'char-2', ['char-1'])).toBe(mira);
    // Both here: the move's hero speaks.
    expect(speakerFor(party, seats, null, linnetsMove, 'char-1', ['char-1', 'char-2'])).toBe(linnet);
    // No hero played here: nobody.
    expect(speakerFor(party, seats, null, linnetsMove, 'char-1', [])).toBeNull();
    // Other campaigns (no table): as before.
    expect(speakerFor(party, seats, null, linnetsMove, 'char-1', null)).toBe(linnet);
    expect(speakerFor(party, seats, null, linnetsMove, 'char-1')).toBe(linnet);
  });

  it("reads the table: on Linnet's move, with Linnet's sheet on screen, Mira Voss speaks here until Both here", () => {
    localStorage.setItem('solo-dm:device-id', 'device-a');
    const log: LogEntry[] = [session('start'), dmSaid('The door groans open.', { next: 'Linnet' })];
    seedGame({ campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty(), character: linnet, combat: null, log });
    seedShared(shareRecord());
    const { result } = renderHook(() => useSpeaker());
    expect(result.current.move).toMatchObject({ hero: { id: 'char-2' }, kind: 'move' });
    expect(result.current.speaker?.id).toBe('char-1');
    expect(currentSpeaker()?.id).toBe('char-1');

    act(() => useShare.setState({ bothHere: true }));
    expect(result.current.speaker?.id).toBe('char-2');
    expect(currentSpeaker()?.id).toBe('char-2');
  });
});
