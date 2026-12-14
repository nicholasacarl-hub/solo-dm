import { beforeEach, describe, expect, it } from 'vitest';
import { sampleCharacter, sampleCombat, samplePartyCampaign, samplePartyCombat, sampleSecondHero } from '@/test/fixtures';
import type { Campaign, DmLogEntry, PlayerLogEntry, SessionLogEntry } from '@/types';
import { loggedMoveId, turnHeroId, whoseMove } from './whoseMove';

// The DM's reading of an out-of-character message lives in @/dm; a stub with the same prefixes stands in for it.
const isOoc = (text: string) => /^\s*\(?\s*ooc\s*[:)]\s*/i.test(text);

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
  it('is the hero the newest finished narration names after the choices, by first or full name', () => {
    expect(loggedMoveId([session('start'), dmSaid('The door groans open.', { next: 'Linnet' })], party, isOoc)).toBe('char-2');
    expect(loggedMoveId([session('start'), dmSaid('The door groans open.', { next: 'Mira Voss' })], party, isOoc)).toBe('char-1');
  });

  it('is null when the name fits no hero', () => {
    expect(loggedMoveId([session('start'), dmSaid('Old Tam shrugs.', { next: 'Tam' })], party, isOoc)).toBeNull();
  });

  it("skips the DM's answer to an out-of-character message, (OOC) included", () => {
    for (const ooc of ['OOC: does the rune glow?', '(OOC) does the rune glow?']) {
      const log = [
        session('start'),
        dmSaid('The rune flickers.', { next: 'Linnet' }),
        playerSaid(ooc, 'char-1'),
        dmSaid('It glows faintly when touched.'),
      ];
      expect(loggedMoveId(log, party, isOoc)).toBe('char-2');
    }
  });

  it('reads out-of-character messages with the isOoc it is given', () => {
    const log = [session('start'), dmSaid('The rune flickers.', { next: 'Linnet' }), playerSaid('OOC: a question', 'char-1')];
    expect(loggedMoveId(log, party, () => false)).toBe('char-1');
    expect(loggedMoveId(log, party, isOoc)).toBe('char-2');
  });

  it('ignores a narration still streaming', () => {
    const log = [session('start'), dmSaid('The door groans open.', { next: 'Linnet' }), dmSaid('Behind it', { streaming: true })];
    expect(loggedMoveId(log, party, isOoc)).toBe('char-2');
  });

  it("gives the move to the hero whose words the DM hasn't answered yet", () => {
    const log = [session('start'), dmSaid('The door groans open.', { next: 'Mira' }), playerSaid('I check the lock.', 'char-2')];
    expect(loggedMoveId(log, party, isOoc)).toBe('char-2');
  });

  it('is null after a reply that said something without naming a hero', () => {
    const log = [
      session('start'),
      dmSaid('The door groans open.', { next: 'Mira' }),
      playerSaid('I check the lock.', 'char-2'),
      dmSaid('The lock is rusted through.'),
    ];
    expect(loggedMoveId(log, party, isOoc)).toBeNull();
  });

  it('stops at a session entry and is null with nothing logged', () => {
    const log = [playerSaid('I keep watch.', 'char-2'), dmSaid('Night falls.', { next: 'Linnet' }), session('end')];
    expect(loggedMoveId(log, party, isOoc)).toBeNull();
    expect(loggedMoveId([...log, session('start')], party, isOoc)).toBeNull();
    expect(loggedMoveId([], party, isOoc)).toBeNull();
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
