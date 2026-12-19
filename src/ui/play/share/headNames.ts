/**
 * Hero names from a shared campaign's head.json, for the table's status line and the Home card (extras E1). Pure, and
 * free of the stores, so the Home card names the holder without loading the shared table.
 */
import type { HeadFile, HeadTurn } from '@/storage/party/format';

/** A hero of the head by id, by name; null without one. */
export function headHero(file: Pick<HeadFile, 'heroes'>, id: string | null | undefined): string | null {
  return (id && file.heroes.find((h) => h.id === id)?.name.trim()) || null;
}

/** The hero the waiting rows name: the turn's hero, else the hero seated on the holder's device; null without one. */
export function holderName(file: Pick<HeadFile, 'heroes' | 'seats' | 'turn'>): string | null {
  const turn = file.turn;
  if (!turn) return null;
  return headHero(file, turn.hero) ?? headHero(file, file.seats[turn.device]);
}

/** The lead while another device holds `turn` (C4's held row, the Home card); `quote`: the message's words, cut. */
export function heldLead(file: Pick<HeadFile, 'heroes' | 'seats'>, turn: HeadTurn, quote = ''): string {
  const name = holderName({ ...file, turn });
  if (turn.kind === 'xcard') return 'The DM is answering an X-card.';
  if (!name) return 'The DM is busy on the other device.';
  if (turn.kind === 'message') return quote ? `The DM is answering ${name}: “${quote}”` : `The DM is answering ${name}.`;
  return `The DM is busy on ${name}'s device.`;
}
