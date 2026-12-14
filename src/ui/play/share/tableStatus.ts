/**
 * The shared table's status line (C4): the first row that applies, in words, with its button. Pure: TableStatus.tsx
 * gathers the input from the stores. The problems' leads are A10's (shareProblemLead), so a refusal and the line agree.
 */
import { heroName, isAway } from '@/engine/party';
import type { Move } from '@/engine/whoseMove';
import { playsHere, shareProblemLead, type ShareView } from '@/state/shareStore';
import type { BookCheck } from '@/storage/party/books';
import type { HeadFile } from '@/storage/party/format';
import type { Campaign, Character } from '@/types';
import { isDying, levelUpMarked } from './table';

/** What a row's button does. */
export type StatusAction =
  /** Try again, Check again: poll GitHub now (pollSoon). */
  | 'poll'
  /** Update the token…: the token dialog. */
  | 'token'
  /** Reload the page. */
  | 'reload'
  /** Remove from this device…: C12's dialog. */
  | 'remove'
  /** Open the Library. */
  | 'library'
  /** Join again, Pick a hero: the join page. */
  | 'join'
  /** Build your hero: the builder in Join mode. */
  | 'build'
  /** Answer here instead…: the take-over dialog. */
  | 'takeOver'
  /** Add key: Settings. */
  | 'settings'
  /** Turn off the demo DM. */
  | 'demoOff'
  /** Bring Ash back: the seat's hero back at the table. */
  | 'back';

export interface TableStatusLine {
  /**
   * 'ready': this device can play now: the ready row (Send), or "No session in progress." (the session card's start
   * button). 'waiting': something under way that ends by itself. 'blocked': the player has something to do.
   */
  tone: 'ready' | 'waiting' | 'blocked';
  lead: string;
  detail: string | null;
  action: { label: string; kind: StatusAction; primary: boolean } | null;
}

export interface TableStatusInput {
  /** This device's id (deviceId). */
  me: string;
  view: Pick<ShareView, 'ready' | 'record' | 'problem' | 'publishing' | 'runningHere' | 'unsent' | 'bothHere'>;
  /** The DM is busy on this device: its activity bar shows what it does. */
  busyHere: boolean;
  /** The heroes' sheets (useGame.party) and the campaign's seats (Campaign.party). */
  party: readonly Character[];
  seats: Campaign['party'];
  /** The campaign waits for its second hero (awaitingSecondHero). */
  awaitingHero: boolean;
  /** A session is in progress. */
  hasSession: boolean;
  /** Whose move it is: tableMove. */
  move: Move | null;
  /** This device has an Anthropic API key; the demo DM is on. */
  hasKey: boolean;
  mockMode: boolean;
  /** The message box holds words. */
  typed: boolean;
  now: number;
}

/** After this long without the other device's answer, "Answer here instead…" is the primary button. */
export const STALE_TURN_MS = 5 * 60_000;
/** The quoted words of a message the other device is answering. */
const QUOTE_POINTS = 80;

export const UNSENT_DETAIL = "Your last move hasn't reached the other device yet: keep Solo DM open.";

/** "just now", "1 minute ago", "N minutes ago", "1 hour ago", "N hours ago", "1 day ago", "N days ago". */
export function timeAgo(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

/** Words on one line, cut to `max` code points with "…" when longer. */
export function cutWords(words: string, max = QUOTE_POINTS): string {
  const points = [...words.replace(/\s+/g, ' ').trim()];
  return points.length > max ? `${points.slice(0, max).join('').trimEnd()}…` : points.join('');
}

/** A hero of the head by id, by name; null without one. */
function headHero(file: Pick<HeadFile, 'heroes'>, id: string | null | undefined): string | null {
  return (id && file.heroes.find((h) => h.id === id)?.name.trim()) || null;
}

/** The hero the waiting rows name: the turn's hero, else the hero seated on the holder's device; null without one. */
export function holderName(file: Pick<HeadFile, 'heroes' | 'seats' | 'turn'>): string | null {
  const turn = file.turn;
  if (!turn) return null;
  return headHero(file, turn.hero) ?? headHero(file, file.seats[turn.device]);
}

/** S6 (missing) or S7 (different) for a book this device doesn't have as the campaign uses it. */
export function bookDetail(check: BookCheck, file: Pick<HeadFile, 'heroes' | 'seats'>, me: string): string {
  const title = `“${check.book.title}”`;
  const first =
    check.state === 'different'
      ? `This device's copy of ${title} isn't the one this campaign uses.`
      : `This device can't run the DM yet: it doesn't have ${title}, a book this campaign uses.`;
  if (check.book.from === me) return `${first} Import ${title} in this device's Library again: it's the copy this device used.`;
  const name = headHero(file, file.seats[check.book.from]);
  const where = name ? `${name}'s device` : 'the other device';
  return `${first} On ${where}, open the Library and use Download book data, then import that file in this device's Library.`;
}

const line = (
  tone: TableStatusLine['tone'],
  lead: string,
  detail: string | null = null,
  action: TableStatusLine['action'] = null,
): TableStatusLine => ({ tone, lead, detail, action });

const button = (label: string, kind: StatusAction, primary = false): TableStatusLine['action'] => ({ label, kind, primary });

/** A problem's row (A10's problems, C4's table). */
function problemRow(input: TableStatusInput): TableStatusLine | null {
  const { view, me, now } = input;
  const { problem, record } = view;
  if (!problem) return null;
  const lead = shareProblemLead(problem, record, now);
  const token = button('Update the token…', 'token');
  switch (problem.kind) {
    case 'offline':
      return line('blocked', lead, null, button('Try again', 'poll'));
    case 'token':
    case 'noRepo':
      return line('blocked', lead, null, token);
    case 'access': {
      const owner = record?.owner ?? 'the organization';
      const repo = record?.repo ?? 'the repository';
      const detail =
        `Check that the token includes ${repo} (Repository access → Only select repositories), that you accepted the ` +
        `invitation to ${owner}, and, if ${owner} asks to approve tokens, that the owner approved it.`;
      return line('blocked', lead, detail, token);
    }
    case 'private':
      return line('blocked', lead, null, button('Check again', 'poll'));
    case 'rate':
      return line('waiting', lead);
    case 'reload':
    case 'refused':
    case 'unreadable':
      return line('blocked', lead, null, button('Reload', 'reload'));
    case 'gone': {
      const where = record ? `${record.owner}/${record.repo}` : 'its repository';
      const detail = `It was deleted or rewritten in ${where}. Remove the campaign from this device; join again if it is shared again.`;
      return line('blocked', lead, detail, button('Remove from this device…', 'remove'));
    }
    case 'books': {
      const first = problem.books?.[0];
      const detail = first && record ? bookDetail(first, record.file, me) : null;
      return line('blocked', lead, detail, button('Open the Library', 'library'));
    }
    case 'seat':
      return line('blocked', lead, null, button('Join again', 'join'));
    case 'noSeat':
      return record && record.file.heroes.length < 2
        ? line('blocked', lead, null, button('Build your hero', 'build'))
        : line('blocked', lead, null, button('Pick a hero', 'join'));
  }
}

/** The row while the other device holds the turn. */
function heldRow(input: TableStatusInput, file: HeadFile): TableStatusLine {
  const turn = file.turn!;
  const name = holderName(file);
  const seen = input.view.record?.turnSeenAt ?? input.now;
  const age = input.now - seen;
  const stale = age >= STALE_TURN_MS;
  // A message that opens with a book passage has no words in the head (A8 cuts them before it): no empty quote then.
  const quote = turn.kind === 'message' ? cutWords(turn.words) : '';
  let lead: string;
  if (turn.kind === 'xcard') lead = 'The DM is answering an X-card.';
  else if (!name) lead = 'The DM is busy on the other device.';
  else if (turn.kind === 'message') lead = quote ? `The DM is answering ${name}: “${quote}”` : `The DM is answering ${name}.`;
  else lead = `The DM is busy on ${name}'s device.`;
  let detail = `started ${timeAgo(age)}`;
  if (input.typed) detail += ' · Your message is kept.';
  if (stale) detail += ` · ${name ? `${name}'s device` : 'The other device'} may have stopped.`;
  return line('waiting', lead, detail, button('Answer here instead…', 'takeOver', stale));
}

/** The ready row's lead: whose move it is, then the dying and level-up words for heroes played here. */
function readyLead(input: TableStatusInput, here: readonly Character[]): string {
  const { move, party } = input;
  const named = here.length > 1;
  const mine = move !== null && here.some((h) => h.id === move.hero.id);
  let lead: string;
  if (!move) lead = party.length < 2 ? 'Your move' : 'Either of you';
  else {
    const what = move.kind === 'turn' ? 'turn' : 'move';
    if (!mine) lead = `${heroName(move.hero)}'s ${what} · you can still write`;
    else lead = named ? `${heroName(move.hero)}'s ${what}` : `Your ${what}`;
  }
  if (move && mine && isDying(move.hero)) {
    const name = heroName(move.hero);
    lead += ` · ${name} is dying: send a message, and the DM asks for ${name}'s death saving throw.`;
  }
  for (const hero of here) {
    if (levelUpMarked(input.seats, hero)) lead += ` · ${heroName(hero)} can level up`;
  }
  return lead;
}

/** The heroes played here (every hero without a readable record: its row stops play anyway). */
export function heroesHere(input: Pick<TableStatusInput, 'me' | 'view' | 'party'>): Character[] {
  const { record, bothHere } = input.view;
  return record ? input.party.filter((h) => playsHere(record, h.id, input.me, bothHere)) : [...input.party];
}

/** The hero "Bring Ash back" brings back: the seat's hero when it is played here, else the first played here. */
export function awayHero(here: readonly Character[], seat: string | null | undefined): Character | undefined {
  return here.find((h) => h.id === seat) ?? here[0];
}

/** The first row of C4's table that applies, below "this device runs the DM". */
function firstRow(input: TableStatusInput): TableStatusLine {
  const { view, me } = input;
  if (view.publishing) return line('waiting', 'Saving for both players…');
  if (!view.ready) return line('waiting', 'Connecting to GitHub…');
  const problem = problemRow(input);
  if (problem) return problem;
  if (input.awaitingHero) return line('waiting', 'Waiting for the second player to build a hero.');
  const record = view.record;
  const turn = record?.file.turn;
  if (record && turn && turn.device !== me) return heldRow(input, record.file);
  if (!input.hasKey) return line('blocked', 'Add your Anthropic API key to play here.', null, button('Add key', 'settings'));
  if (input.mockMode) return line('blocked', "The demo DM can't play a shared campaign.", null, button('Turn off the demo DM', 'demoOff'));
  const here = heroesHere(input);
  if (here.length > 0 && here.every((h) => isAway({ party: input.seats }, h.id))) {
    const name = heroName(awayHero(here, record?.seat)!);
    return line('blocked', `${name} is away.`, null, button(`Bring ${name} back`, 'back'));
  }
  if (!input.hasSession) return line('ready', 'No session in progress.');
  return line('ready', readyLead(input, here));
}

/** The status line of a shared table, or null while this device runs the DM (its activity bar shows that). */
export function tableStatus(input: TableStatusInput): TableStatusLine | null {
  if (input.busyHere || input.view.runningHere) return null;
  const status = firstRow(input);
  // Rows without words of their own say that this device's last move is still on its way.
  return input.view.unsent && status.detail === null ? { ...status, detail: UNSENT_DETAIL } : status;
}

/**
 * The hero whose move it is, for the status line: whoseMove with two heroes; with one, that hero ('turn' in a fight
 * whose current row is the hero's).
 */
export function tableMove(party: readonly Character[], twoHeroMove: Move | null, heroRowsTurn: boolean): Move | null {
  if (party.length === 1) return { hero: party[0], kind: heroRowsTurn ? 'turn' : 'move' };
  return twoHeroMove;
}
