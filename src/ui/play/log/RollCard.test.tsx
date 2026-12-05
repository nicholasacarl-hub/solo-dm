import '../testing/setup';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RollLogEntry } from '@/types';
import { RollCard } from './RollCard';

/** A visible DM roll: d20 (12) + 2 = 14 against 10, which it beats. */
const entry = (patch: Partial<RollLogEntry> = {}): RollLogEntry => ({
  id: 'log-roll',
  campaignId: 'camp-1',
  sessionId: 'sess-1',
  seq: 30,
  createdAt: 1,
  kind: 'roll',
  actor: 'dm',
  secret: false,
  purpose: "Attack Dog's Constitution save to keep concentration",
  roll: { expression: '1d20+2', total: 14, dice: [{ sides: 20, value: 12 }], modifier: 2, breakdown: 'd20 (12) + 2 = 14', natural: 12, dc: 10, success: true },
  ...patch,
});

/** The same roll with a d20 of 6: 8, short of 10. */
const short: RollLogEntry['roll'] = { ...entry().roll, total: 8, dice: [{ sides: 20, value: 6 }], breakdown: 'd20 (6) + 2 = 8', natural: 6, success: false };

/** The card as the player reads it, its badges included. */
function cardText(e: RollLogEntry): string {
  const { container, unmount } = render(<RollCard entry={e} />);
  const text = container.textContent ?? '';
  unmount();
  return text;
}

// srd:rule:concentration: "If you take damage, you must succeed on a Constitution saving throw to maintain
// Concentration. The DC equals 10 or half the damage taken". D8: a creature named like "Attack Dog" never gets an attack
// card (RX3).
describe('RollCard: saves read as saves', () => {
  it("shows the app's Concentration save card (rollType 'save') against a DC, with Success or Failure", () => {
    render(<RollCard entry={entry({ rollType: 'save' })} />);
    expect(screen.getByText('vs DC 10')).toBeInTheDocument();
    expect(screen.getByText('Success')).toBeInTheDocument();
    expect(screen.queryByText(/^vs AC/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^(Hit|Miss)$/)).not.toBeInTheDocument();
    expect(cardText(entry({ rollType: 'save', roll: short }))).toMatch(/vs DC 10Failure$/);
  });

  it('shows the same save rolled by the DM with roll_dice (logged without its kind) the same way, never Hit or vs AC', () => {
    expect(cardText(entry())).toMatch(/vs DC 10Success$/);
    expect(cardText(entry({ roll: short }))).toMatch(/vs DC 10Failure$/);
    for (const e of [entry(), entry({ roll: short })]) expect(cardText(e)).not.toMatch(/vs AC|Hit|Miss/);
  });

  it('still shows an attack against AC with Hit or Miss, and a check by its kind', () => {
    const goblin = entry({ purpose: 'Goblin attack', roll: { ...entry().roll, dc: 13 } });
    render(<RollCard entry={goblin} />);
    expect(screen.getByText('vs AC 13')).toBeInTheDocument();
    expect(screen.getByText('Hit')).toBeInTheDocument();
    expect(cardText({ ...goblin, roll: { ...short, dc: 13 } })).toMatch(/vs AC 13Miss$/);
    // A check is against a DC whatever its purpose names: its kind decides.
    const shove = entry({ actor: 'player', rollType: 'skill', purpose: "Athletics check to break the Attack Dog's grapple", roll: { ...entry().roll, dc: 13 } });
    expect(cardText(shove)).toMatch(/vs DC 13Success$/);
  });
});

// srd:rule:damage-and-healing-damage-rolls: "If there's a penalty to the damage, it's possible to deal 0 damage but not
// negative damage."
describe('RollCard: a damage total floored at 0 (srd:rule:damage-and-healing-damage-rolls)', () => {
  /** The hero's Club, 1d4 − 3, the d4 showing 1: −2, counted as 0. */
  const club = (roll: Partial<RollLogEntry['roll']> = {}): RollLogEntry =>
    entry({
      actor: 'player',
      rollType: 'damage',
      purpose: 'Club damage — A feeble swing',
      roll: { expression: '1d4-3', total: 0, dice: [{ sides: 4, value: 1 }], modifier: -3, breakdown: "d4 (1) − 3 = −2 → 0 (damage can't be negative)", clampedFrom: -2, ...roll },
    });

  it('shows the 0 and says what the dice came to, after the total', () => {
    render(<RollCard entry={club()} />);
    expect(screen.getByText("Damage can't be negative: −2 counts as 0")).toBeInTheDocument();
    expect(cardText(club())).toMatch(/total0Damage can't be negative: −2 counts as 0$/);
  });

  it('says nothing more for a 0 the dice came to, or for a total below 0 logged before the floor', () => {
    expect(cardText(club({ dice: [{ sides: 4, value: 3 }], breakdown: 'd4 (3) − 3 = 0', clampedFrom: undefined }))).not.toMatch(/negative/);
    // An older save: shown as it was logged.
    const old = cardText(club({ total: -2, breakdown: 'd4 (1) − 3 = −2', clampedFrom: undefined }));
    expect(old).toMatch(/total-2$/);
    expect(old).not.toMatch(/negative/);
  });

  it('keeps the note behind the screen with the rest of a secret DM roll', () => {
    const hidden = cardText({ ...club(), actor: 'dm', secret: true, purpose: 'Mudfang club damage' });
    expect(hidden).toMatch(/The DM rolls behind the screen/);
    expect(hidden).not.toMatch(/negative|−2/);
  });
});
