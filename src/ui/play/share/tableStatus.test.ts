import { describe, expect, it } from 'vitest';
import { characterLevel } from '@/engine/rules';
import type { ShareProblem } from '@/state/shareStore';
import type { BookCheck } from '@/storage/party/books';
import type { HeadTurn } from '@/storage/party/format';
import { samplePartyCampaign, sampleCharacter, sampleParty, sampleSecondHero, sharedHead, shareRecord } from '@/test/fixtures';
import type { Character } from '@/types';
import { heldLead } from './headNames';
import { bookDetail, cutWords, tableMove, tableStatus, timeAgo, UNSENT_DETAIL, type TableStatusInput } from './tableStatus';

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const [mira, linnet] = sampleParty();
const S10 =
  'Solo DM was updated on the other device. Reload to keep playing. Your message is kept. If this shows again, wait a few ' +
  'minutes and reload.';

/** This device ('device-a') plays Mira Voss; 'device-b' plays Linnet Corbie. A session is on, nothing is held. */
function input(overrides: Partial<TableStatusInput> = {}, view: Partial<TableStatusInput['view']> = {}): TableStatusInput {
  return {
    me: 'device-a',
    view: { ready: true, record: shareRecord(), problem: null, publishing: false, runningHere: false, unsent: false, bothHere: false, ...view },
    busyHere: false,
    party: [mira, linnet],
    seats: samplePartyCampaign().party,
    awaitingHero: false,
    hasSession: true,
    move: null,
    hasKey: true,
    mockMode: false,
    typed: false,
    now: NOW,
    ...overrides,
  };
}

const withProblem = (problem: ShareProblem, view: Partial<TableStatusInput['view']> = {}) => tableStatus(input({}, { problem, ...view }));

/** The other device holds the turn, seen here `ago` ms before NOW. */
function held(
  turn: Partial<HeadTurn> = {},
  ago = 3 * MINUTE,
  overrides: Partial<TableStatusInput> = {},
  view: Partial<TableStatusInput['view']> = {},
) {
  const headTurn: HeadTurn = { device: 'device-b', kind: 'message', hero: 'char-2', words: 'I pick the lock.', at: 0, ...turn };
  const record = shareRecord({ file: sharedHead({ turn: headTurn }), turnSeenAt: NOW - ago });
  return tableStatus(input(overrides, { record, ...view }));
}

const book = (state: BookCheck['state'], from: string, title = 'The Lantern Codex'): BookCheck => ({
  book: { id: `copy-${title}`, fingerprint: 'f1', title, from },
  state,
});

describe('tableStatus: this device and the connection', () => {
  it('shows nothing while this device runs the DM: its activity bar does', () => {
    expect(tableStatus(input({ busyHere: true }))).toBeNull();
    expect(tableStatus(input({}, { runningHere: true }))).toBeNull();
    // Even over a problem or the other device's turn.
    expect(tableStatus(input({ busyHere: true }, { problem: { kind: 'offline' } }))).toBeNull();
  });

  it('says a commit of this device is being sent, then that it connects', () => {
    expect(tableStatus(input({}, { publishing: true, problem: { kind: 'offline' } }))).toEqual({
      tone: 'waiting',
      lead: 'Saving for both players…',
      detail: null,
      action: null,
    });
    expect(tableStatus(input({}, { ready: false, problem: { kind: 'offline' } }))?.lead).toBe('Connecting to GitHub…');
  });
});

describe('tableStatus: problems', () => {
  it('offline: playing needs a connection; Try again polls', () => {
    expect(withProblem({ kind: 'offline' })).toEqual({
      tone: 'blocked',
      lead: "You're offline. You can read; playing needs a connection.",
      detail: null,
      action: { label: 'Try again', kind: 'poll', primary: false },
    });
  });

  it('token, noRepo and access: Update the token…, with the access checklist', () => {
    const token = { label: 'Update the token…', kind: 'token', primary: false };
    expect(withProblem({ kind: 'token' })).toMatchObject({ lead: "GitHub refused this device's token: it may have expired.", detail: null, action: token });
    expect(withProblem({ kind: 'noRepo' })).toMatchObject({
      lead: "Add this device's GitHub token for lantern-keepers/drowned-lantern to play.",
      action: token,
    });
    expect(withProblem({ kind: 'access' })).toEqual({
      tone: 'blocked',
      lead: "GitHub can't see lantern-keepers/drowned-lantern with this device's token.",
      detail:
        'Check that the token includes drowned-lantern (Repository access → Only select repositories), that you accepted ' +
        'the invitation to lantern-keepers, and, if lantern-keepers asks to approve tokens, that the owner approved it.',
      action: token,
    });
  });

  it('private: Check again polls', () => {
    expect(withProblem({ kind: 'private' })).toMatchObject({
      lead: "lantern-keepers/drowned-lantern isn't private any more, so Solo DM won't play from it.",
      action: { label: 'Check again', kind: 'poll', primary: false },
    });
  });

  it('rate: how long until playing resumes, in whole minutes', () => {
    expect(withProblem({ kind: 'rate', until: NOW + 90_000 })).toEqual({
      tone: 'waiting',
      lead: 'GitHub asked Solo DM to wait. Playing resumes in about 2 minutes.',
      detail: null,
      action: null,
    });
    expect(withProblem({ kind: 'rate', until: NOW + 30_000 })?.lead).toBe('GitHub asked Solo DM to wait. Playing resumes in about 1 minute.');
  });

  it('reload, refused and unreadable: Reload', () => {
    const reload = { label: 'Reload', kind: 'reload', primary: false };
    expect(withProblem({ kind: 'reload' })).toMatchObject({ lead: S10, action: reload });
    expect(withProblem({ kind: 'refused', detail: '409' })).toMatchObject({
      lead: 'GitHub refused a change from this device (error 409), so nothing more is sent. Reload to try again.',
      action: reload,
    });
    expect(withProblem({ kind: 'unreadable', detail: 'Its files disagree.' })).toMatchObject({
      lead: "This device can't read the shared copy on GitHub: Its files disagree.",
      action: reload,
    });
  });

  it('gone: Remove from this device…, with where it was', () => {
    expect(withProblem({ kind: 'gone' })).toEqual({
      tone: 'blocked',
      lead: 'The shared copy of this campaign is no longer on GitHub.',
      detail:
        'It was deleted or rewritten in lantern-keepers/drowned-lantern. Remove the campaign from this device; join again ' +
        'if it is shared again.',
      action: { label: 'Remove from this device…', kind: 'remove', primary: false },
    });
  });

  it('books: the first book by title, how many more, S6 or S7 for it, and Open the Library', () => {
    const missing = withProblem({ kind: 'books', books: [book('missing', 'device-b')] });
    expect(missing).toEqual({
      tone: 'blocked',
      lead: 'This device can\'t play until it has “The Lantern Codex”.',
      detail:
        'This device can\'t run the DM yet: it doesn\'t have “The Lantern Codex”, a book this campaign uses. On Linnet ' +
        "Corbie's device, open the Library and use Download book data, then import that file in this device's Library.",
      action: { label: 'Open the Library', kind: 'library', primary: false },
    });
    expect(withProblem({ kind: 'books', books: [book('missing', 'device-b'), book('missing', 'device-b', 'Tide Tables')] })?.lead).toBe(
      'This device can\'t play until it has “The Lantern Codex” and 1 more.',
    );
    const three = [book('different', 'device-b'), book('missing', 'device-b', 'Tide Tables'), book('missing', 'device-b', 'Salt Roads')];
    const different = withProblem({ kind: 'books', books: three });
    expect(different?.lead).toBe('This device can\'t play until it has “The Lantern Codex” and 2 more.');
    expect(different?.detail).toBe(
      'This device\'s copy of “The Lantern Codex” isn\'t the one this campaign uses. On Linnet Corbie\'s device, open the ' +
        "Library and use Download book data, then import that file in this device's Library.",
    );
  });

  it("S6 and S7 name the other device without a hero seated there, and this device's own copy as its own", () => {
    const file = sharedHead();
    expect(bookDetail(book('missing', 'device-c'), file, 'device-a')).toBe(
      'This device can\'t run the DM yet: it doesn\'t have “The Lantern Codex”, a book this campaign uses. On the other ' +
        "device, open the Library and use Download book data, then import that file in this device's Library.",
    );
    expect(bookDetail(book('different', 'device-a'), file, 'device-a')).toBe(
      'This device\'s copy of “The Lantern Codex” isn\'t the one this campaign uses. Import “The Lantern Codex” in this ' +
        "device's Library again: it's the copy this device used.",
    );
  });

  it("seat: the seat's hero is played on another device; Join again", () => {
    const record = shareRecord({ file: sharedHead({ seats: { 'device-c': 'char-1', 'device-b': 'char-2' } }) });
    expect(withProblem({ kind: 'seat' }, { record })).toMatchObject({
      lead: 'Mira Voss is now played on another device.',
      action: { label: 'Join again', kind: 'join', primary: false },
    });
  });

  it('noSeat: build a hero while a seat is free, else pick one', () => {
    const one = shareRecord({ seat: null, file: sharedHead({ heroes: [{ id: 'char-1', name: 'Mira Voss' }], seats: { 'device-b': 'char-1' } }) });
    expect(withProblem({ kind: 'noSeat' }, { record: one })).toMatchObject({
      lead: 'Build your hero to play.',
      action: { label: 'Build your hero', kind: 'build', primary: false },
    });
    expect(withProblem({ kind: 'noSeat' }, { record: shareRecord({ seat: null }) })).toMatchObject({
      lead: 'Pick the hero you play on this device.',
      action: { label: 'Pick a hero', kind: 'join', primary: false },
    });
  });
});

describe('tableStatus: the other device and this one', () => {
  it('waits for the second hero', () => {
    expect(tableStatus(input({ awaitingHero: true }))).toEqual({
      tone: 'waiting',
      lead: 'Waiting for the second player to build a hero.',
      detail: null,
      action: null,
    });
  });

  it('the other device answers a message: its words, when it started, and Answer here instead…', () => {
    expect(held()).toEqual({
      tone: 'waiting',
      lead: 'The DM is answering Linnet Corbie: “I pick the lock.”',
      detail: 'started 3 minutes ago',
      action: { label: 'Answer here instead…', kind: 'takeOver', primary: false },
    });
    expect(held({}, 3 * MINUTE, { typed: true })?.detail).toBe('started 3 minutes ago · Your message is kept.');
  });

  it('after 5 minutes from when this device saw the turn, the device may have stopped and Answer here is primary', () => {
    const late = held({ at: NOW }, 5 * MINUTE, { typed: true });
    expect(late?.detail).toBe("started 5 minutes ago · Your message is kept. · Linnet Corbie's device may have stopped.");
    expect(late?.action).toEqual({ label: 'Answer here instead…', kind: 'takeOver', primary: true });
    // The other device's own clock (turn.at) counts for nothing.
    expect(held({ at: NOW - 60 * MINUTE }, 4 * MINUTE)?.action?.primary).toBe(false);
  });

  it('cuts the words to 80 code points, on one line', () => {
    // 84 code points (159 UTF-16 units): the cut keeps 80 of them, astral ones whole.
    expect(held({ words: `${'𝔞'.repeat(75)}bcdefghi` })?.lead).toBe(`The DM is answering Linnet Corbie: “${'𝔞'.repeat(75)}bcdef…”`);
    expect(cutWords(`${'𝔞'.repeat(75)}bcdef`)).toBe(`${'𝔞'.repeat(75)}bcdef`);
    expect(cutWords(`${'x'.repeat(79)} tail`)).toBe(`${'x'.repeat(79)}…`);
    expect(cutWords('Two\nlines.  ')).toBe('Two lines.');
  });

  it('a message with no words in the head (it opened with a book passage) shows no empty quote', () => {
    expect(held({ words: '' })?.lead).toBe('The DM is answering Linnet Corbie.');
    expect(held({ words: ' \n ' })?.lead).toBe('The DM is answering Linnet Corbie.');
  });

  it('an X-card, any other turn, and a turn no hero names', () => {
    expect(held({ kind: 'xcard', hero: null, words: '' })?.lead).toBe('The DM is answering an X-card.');
    expect(held({ kind: 'other', hero: null, words: '' })?.lead).toBe("The DM is busy on Linnet Corbie's device.");
    const nobody = held({ kind: 'other', hero: null, words: '', device: 'device-c' }, 6 * MINUTE);
    expect(nobody?.lead).toBe('The DM is busy on the other device.');
    expect(nobody?.detail).toBe('started 6 minutes ago · The other device may have stopped.');
    expect(held({ hero: null, device: 'device-c' })?.lead).toBe('The DM is busy on the other device.');
  });

  it("puts a problem before the other device's turn, and that turn before the API key", () => {
    const record = shareRecord({ file: sharedHead({ turn: { device: 'device-b', kind: 'message', hero: 'char-2', words: 'Hi.', at: 0 } }) });
    expect(tableStatus(input({ hasKey: false }, { record, problem: { kind: 'offline' } }))?.lead).toBe(
      "You're offline. You can read; playing needs a connection.",
    );
    expect(tableStatus(input({ hasKey: false }, { record }))?.lead).toBe('The DM is answering Linnet Corbie: “Hi.”');
  });

  it('no API key, then the demo DM', () => {
    expect(tableStatus(input({ hasKey: false, mockMode: true }))).toEqual({
      tone: 'blocked',
      lead: 'Add your Anthropic API key to play here.',
      detail: null,
      action: { label: 'Add key', kind: 'settings', primary: false },
    });
    expect(tableStatus(input({ mockMode: true }))).toMatchObject({
      lead: "The demo DM can't play a shared campaign.",
      action: { label: 'Turn off the demo DM', kind: 'demoOff', primary: false },
    });
  });

  it("every hero played here away: the seat's hero, and Bring them back", () => {
    const seats = [{ characterId: 'char-1', away: true as const }, { characterId: 'char-2' }];
    expect(tableStatus(input({ seats }))).toEqual({
      tone: 'blocked',
      lead: 'Mira Voss is away.',
      detail: null,
      action: { label: 'Bring Mira Voss back', kind: 'back', primary: false },
    });
    // Both here, with only one of them away: someone here can still play.
    expect(tableStatus(input({ seats }, { bothHere: true }))?.lead).toBe('Either of you');
  });

  it('no session in progress: the session card starts one', () => {
    expect(tableStatus(input({ hasSession: false }))).toEqual({ tone: 'ready', lead: 'No session in progress.', detail: null, action: null });
  });
});

describe('tableStatus: ready', () => {
  const ready = (overrides: Partial<TableStatusInput> = {}, view: Partial<TableStatusInput['view']> = {}) => tableStatus(input(overrides, view));

  it("says whose move or turn it is: this device's hero, the other device's, or either", () => {
    expect(ready()).toEqual({ tone: 'ready', lead: 'Either of you', detail: null, action: null });
    expect(ready({ move: { hero: mira, kind: 'move' } })?.lead).toBe('Your move');
    expect(ready({ move: { hero: mira, kind: 'turn' } })?.lead).toBe('Your turn');
    expect(ready({ move: { hero: linnet, kind: 'move' } })?.lead).toBe("Linnet Corbie's move · you can still write");
    expect(ready({ move: { hero: linnet, kind: 'turn' } })?.lead).toBe("Linnet Corbie's turn · you can still write");
  });

  it('names the hero while both heroes are played here', () => {
    expect(ready({ move: { hero: mira, kind: 'move' } }, { bothHere: true })?.lead).toBe("Mira Voss's move");
    expect(ready({ move: { hero: linnet, kind: 'turn' } }, { bothHere: true })?.lead).toBe("Linnet Corbie's turn");
  });

  it('one hero: always yours (a fight on the hero row: your turn)', () => {
    const one = { party: [mira], seats: undefined };
    expect(ready({ ...one, move: tableMove([mira], null, false) })?.lead).toBe('Your move');
    expect(ready({ ...one, move: tableMove([mira], null, true) })?.lead).toBe('Your turn');
    expect(tableMove([mira, linnet], null, true)).toBeNull();
  });

  it("adds the dying words for a dying hero played here whose move it is", () => {
    const dying: Character = sampleCharacter({ hp: { ...mira.hp, current: 0 }, deathSaves: { successes: 1, failures: 1, stable: false, dead: false } });
    expect(ready({ party: [dying, linnet], move: { hero: dying, kind: 'turn' } })?.lead).toBe(
      "Your turn · Mira Voss is dying: send a message, and the DM asks for Mira Voss's death saving throw.",
    );
    const stable = { ...dying, deathSaves: { ...dying.deathSaves, stable: true } };
    expect(ready({ party: [stable, linnet], move: { hero: stable, kind: 'turn' } })?.lead).toBe('Your turn');
    // The other device's dying hero is that device's to roll for.
    const down = sampleSecondHero({ hp: { ...linnet.hp, current: 0 } });
    expect(ready({ party: [mira, down], move: { hero: down, kind: 'turn' } })?.lead).toBe("Linnet Corbie's turn · you can still write");
    // With Both here, that hero is played here too.
    expect(ready({ party: [mira, down], move: { hero: down, kind: 'turn' } }, { bothHere: true })?.lead).toBe(
      "Linnet Corbie's turn · Linnet Corbie is dying: send a message, and the DM asks for Linnet Corbie's death saving throw.",
    );
  });

  it('adds "can level up" for a hero played here whose seat marks this level', () => {
    const seats = [
      { characterId: 'char-1', levelUpAt: characterLevel(mira) },
      { characterId: 'char-2', levelUpAt: characterLevel(linnet) },
    ];
    expect(ready({ seats, move: { hero: mira, kind: 'move' } })?.lead).toBe('Your move · Mira Voss can level up');
    expect(ready({ seats }, { bothHere: true })?.lead).toBe('Either of you · Mira Voss can level up · Linnet Corbie can level up');
    // A mark from an earlier level counts for nothing.
    expect(ready({ seats: [{ characterId: 'char-1', levelUpAt: characterLevel(mira) - 1 }, { characterId: 'char-2' }] })?.lead).toBe(
      'Either of you',
    );
  });

  it('while this device has a move unsent, rows without words of their own say so', () => {
    expect(ready({}, { unsent: true })?.detail).toBe(UNSENT_DETAIL);
    expect(UNSENT_DETAIL).toBe("Your last move hasn't reached the other device yet: keep Solo DM open.");
    expect(tableStatus(input({}, { unsent: true, ready: false }))?.detail).toBe(UNSENT_DETAIL);
    expect(withProblem({ kind: 'access' }, { unsent: true })?.detail).toMatch(/^Check that the token/);
    expect(held({}, MINUTE, {}, { unsent: true })?.detail).toBe('started 1 minute ago');
    expect(ready({}, { unsent: false })?.detail).toBeNull();
  });
});

describe("tableStatus: a hero's move played here, for the tab's title (extras E1)", () => {
  const yours = (overrides: Partial<TableStatusInput> = {}, view: Partial<TableStatusInput['view']> = {}) =>
    tableStatus(input(overrides, view))?.yours;

  it("marks Mira Voss's move and turn, and nothing else", () => {
    expect(yours({ move: { hero: mira, kind: 'move' } })).toBe('move');
    expect(yours({ move: { hero: mira, kind: 'turn' } })).toBe('turn');
    expect(yours({ move: { hero: linnet, kind: 'move' } })).toBeUndefined();
    expect(yours({ move: { hero: linnet, kind: 'turn' } })).toBeUndefined();
    expect(yours()).toBeUndefined();
    const none = tableStatus(input({ hasSession: false, move: { hero: mira, kind: 'move' } }));
    expect(none?.lead).toBe('No session in progress.');
    expect(none?.yours).toBeUndefined();
  });

  it("marks Linnet Corbie's turn with Both here, and one hero's move", () => {
    expect(yours({ move: { hero: linnet, kind: 'turn' } }, { bothHere: true })).toBe('turn');
    expect(yours({ party: [mira], seats: undefined, move: tableMove([mira], null, false) })).toBe('move');
  });

  it('keeps the mark with the unsent words', () => {
    expect(tableStatus(input({ move: { hero: mira, kind: 'move' } }, { unsent: true }))).toMatchObject({
      lead: 'Your move',
      detail: UNSENT_DETAIL,
      yours: 'move',
    });
  });
});

describe('heldLead (extras E1)', () => {
  const file = sharedHead();
  const turn = (over: Partial<HeadTurn> = {}): HeadTurn => ({
    device: 'device-b',
    kind: 'message',
    hero: 'char-2',
    words: 'I pick the lock.',
    at: 0,
    ...over,
  });

  it('gives the four leads, and the quote only when given', () => {
    expect(heldLead(file, turn({ kind: 'xcard', hero: null, words: '' }))).toBe('The DM is answering an X-card.');
    expect(heldLead(file, turn({ hero: null, device: 'device-c' }))).toBe('The DM is busy on the other device.');
    expect(heldLead(file, turn())).toBe('The DM is answering Linnet Corbie.');
    expect(heldLead(file, turn(), 'I pick the lock.')).toBe('The DM is answering Linnet Corbie: “I pick the lock.”');
    expect(heldLead(file, turn({ kind: 'other', hero: null, words: '' }))).toBe("The DM is busy on Linnet Corbie's device.");
    // The quote is the message's only: an X-card never quotes.
    expect(heldLead(file, turn({ kind: 'xcard' }), 'I pick the lock.')).toBe('The DM is answering an X-card.');
  });
});

describe('timeAgo', () => {
  it('counts in minutes, hours and days', () => {
    const HOUR = 60 * MINUTE;
    expect(timeAgo(0)).toBe('just now');
    expect(timeAgo(59_000)).toBe('just now');
    expect(timeAgo(MINUTE)).toBe('1 minute ago');
    expect(timeAgo(2 * MINUTE)).toBe('2 minutes ago');
    expect(timeAgo(59 * MINUTE)).toBe('59 minutes ago');
    expect(timeAgo(60 * MINUTE)).toBe('1 hour ago');
    expect(timeAgo(119 * MINUTE)).toBe('1 hour ago');
    expect(timeAgo(2 * HOUR)).toBe('2 hours ago');
    expect(timeAgo(6 * HOUR)).toBe('6 hours ago');
    expect(timeAgo(24 * HOUR)).toBe('1 day ago');
    expect(timeAgo(47 * HOUR)).toBe('1 day ago');
    expect(timeAgo(48 * HOUR)).toBe('2 days ago');
    // A clock that went back reads as now.
    expect(timeAgo(-5 * MINUTE)).toBe('just now');
  });
});
