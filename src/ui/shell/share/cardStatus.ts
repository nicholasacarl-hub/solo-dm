/**
 * The status line on a shared campaign's Home card (extras E1): what the newest head this device knows of says, in
 * the table's own words where the table has them. Pure: useCardStatus gathers the input.
 */
import type { ForeignHead, HeadFile } from '@/storage/party/format';
import { needsReload } from '@/storage/party/share';
import type { ShareRecord } from '@/storage/party/shareState';
import { headHero, heldLead } from '@/ui/play/share/headNames';

export interface CardStatus {
  text: string;
  /** 'yours': this device can move now (green). 'attention': something for this player to do or know (gold). */
  tone: 'yours' | 'attention' | 'quiet';
  /** Offer "Reload to update". */
  reload: boolean;
}

export interface CardStatusInput {
  /** The newer of this device's applied head (record.file) and the head a look found (another format always wins). */
  head: HeadFile | ForeignHead;
  record: Pick<ShareRecord, 'pending' | 'dirty' | 'trimFrom'>;
  /** This device's id (deviceId). */
  me: string;
  /** No token here for the repository, or the last look found no branch, was refused or found an unreadable head. */
  failed: boolean;
}

export const CARD_UPDATE = 'Solo DM was updated on the other device. If this shows again, wait a few minutes and reload.';
export const CARD_FAILED = "Can't see the latest move: Continue to see why.";
export const CARD_UNSENT = "Your last move hasn't reached the other device yet: Continue to send it.";

const line = (text: string, tone: CardStatus['tone'] = 'quiet', reload = false): CardStatus => ({ text, tone, reload });

/** The table's playsHere with Both here off: this device's seat, or a hero no device has taken. */
function playedHere(file: Pick<HeadFile, 'seats'>, hero: string, me: string): boolean {
  return file.seats[me] === hero || !Object.values(file.seats).includes(hero);
}

/** The first row that applies (P1.3's table). Every shared card has a line. */
export function cardStatus({ head, record, me, failed }: CardStatusInput): CardStatus {
  if (needsReload(head)) return line(CARD_UPDATE, 'attention', true);
  if (failed) return line(CARD_FAILED, 'attention');
  const file = head as HeadFile;
  if (file.seats[me] === undefined) {
    return line(`No hero here yet: Continue to ${file.heroes.length < 2 ? 'build' : 'pick'} one.`, 'attention');
  }
  if (file.heroes.length < 2) return line('Waiting for the second player to build a hero.');
  const { turn, next } = file;
  if (turn && turn.device !== me) return line(heldLead(file, turn));
  if (turn || record.pending !== null || record.dirty > 0 || record.trimFrom !== null) return line(CARD_UNSENT, 'attention');
  if (file.live === null) return line('No session in progress: either of you can start the next one.');
  const name = headHero(file, next);
  if (next === null || name === null) return line('Either of you can move');
  return playedHere(file, next, me) ? line('Your move', 'yours') : line(`${name}'s move`);
}
