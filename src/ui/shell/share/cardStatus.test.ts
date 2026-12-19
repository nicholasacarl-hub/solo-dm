import { describe, expect, it } from 'vitest';
import { APP_BUILD } from '@/lib/build';
import type { ForeignHead, HeadFile, HeadTurn } from '@/storage/party/format';
import type { PendingCommit } from '@/storage/party/shareState';
import { sharedHead, shareRecord } from '@/test/fixtures';
import { CARD_FAILED, CARD_UNSENT, CARD_UPDATE, cardStatus, type CardStatus, type CardStatusInput } from './cardStatus';

const live = { sessionId: 'sess-1', turns: [] };
const mira = { id: 'char-1', name: 'Mira Voss' };
const newer = { run: (APP_BUILD.run ?? 0) + 1, sha: 'newer' };
const foreign: ForeignHead = { format: 2, by: 'device-b', turn: null };
/** Linnet Corbie's message, held on device B. */
const held: HeadTurn = { device: 'device-b', kind: 'message', hero: 'char-2', words: 'Linnet opens the gate.', at: 1 };
const mine: HeadTurn = { ...held, device: 'device-a', hero: 'char-1' };
const pending: PendingCommit = {
  commit: 'c'.repeat(40),
  tree: 'd'.repeat(40),
  parent: 'a'.repeat(40),
  intent: { kind: 'edit' },
  file: sharedHead({ live }),
  sharedSeq: 1,
  dirtyAt: 0,
};

/** The card's input on device A: the head (a live session unless given), the record's unsent state, and a look. */
function input(head: Partial<HeadFile> = {}, record: Partial<CardStatusInput['record']> = {}, failed = false): CardStatusInput {
  return { head: sharedHead({ live, ...head }), record: { ...shareRecord(), ...record }, me: 'device-a', failed };
}

const attention = (text: string, reload = false): CardStatus => ({ text, tone: 'attention', reload });
const quiet = (text: string): CardStatus => ({ text, tone: 'quiet', reload: false });
const yours: CardStatus = { text: 'Your move', tone: 'yours', reload: false };

describe('cardStatus (extras E1)', () => {
  it.each<[string, CardStatusInput, CardStatus]>([
    // 1: a newer build or another format.
    ['a newer build', input({ app: newer }), attention(CARD_UPDATE, true)],
    ['a head of another format', { ...input(), head: foreign }, attention(CARD_UPDATE, true)],
    ['a newer build over a failed look', input({ app: newer }, {}, true), attention(CARD_UPDATE, true)],
    // 2: no token, or the look failed.
    ['a failed look', input({}, {}, true), attention(CARD_FAILED)],
    ['a failed look over no seat', input({ seats: { 'device-b': 'char-2' } }, {}, true), attention(CARD_FAILED)],
    // 3: no seat here.
    ['no seat, two heroes', input({ seats: { 'device-b': 'char-2' } }), attention('No hero here yet: Continue to pick one.')],
    ['no seat, one hero', input({ heroes: [mira], seats: {} }), attention('No hero here yet: Continue to build one.')],
    // 4: one hero.
    [
      'one hero',
      input({ heroes: [mira], seats: { 'device-a': 'char-1' } }),
      quiet('Waiting for the second player to build a hero.'),
    ],
    [
      'one hero over a held turn',
      input({ heroes: [mira], seats: { 'device-a': 'char-1' }, turn: held }),
      quiet('Waiting for the second player to build a hero.'),
    ],
    // 5: a turn held on the other device (the card never quotes).
    ['a held message', input({ turn: held }), quiet('The DM is answering Linnet Corbie.')],
    ['a held turn over unsent changes', input({ turn: held }, { dirty: 1 }), quiet('The DM is answering Linnet Corbie.')],
    // 6: unsent changes.
    ["this device's turn", input({ turn: mine }), attention(CARD_UNSENT)],
    ['a pending commit', input({}, { pending }), attention(CARD_UNSENT)],
    ['dirty', input({}, { dirty: 1 }), attention(CARD_UNSENT)],
    ['a trimmed transcript', input({}, { trimFrom: 3 }), attention(CARD_UNSENT)],
    ['unsent changes over no session', input({ live: null }, { dirty: 1 }), attention(CARD_UNSENT)],
    // 7: between sessions.
    ['no session', input({ live: null, next: 'char-1' }), quiet('No session in progress: either of you can start the next one.')],
    // 8 to 10: whose move.
    ["this device's hero", input({ next: 'char-1' }), yours],
    ['a hero no device has taken', input({ next: 'char-2', seats: { 'device-a': 'char-1' } }), yours],
    ["the other device's hero", input({ next: 'char-2' }), quiet("Linnet Corbie's move")],
    ['no next hero', input({ next: null }), quiet('Either of you can move')],
    ['an unknown hero', input({ next: 'char-9' }), quiet('Either of you can move')],
  ])('%s', (_name, given, expected) => {
    expect(cardStatus(given)).toEqual(expected);
  });
});
