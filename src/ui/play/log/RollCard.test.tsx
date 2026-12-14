import '../testing/setup';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { manualDamageResult, manualRollResult, rollDamage } from '@/engine';
import { useGame } from '@/state/gameStore';
import { sampleLog, sampleParty } from '@/test/fixtures';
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

/** The card's dice line word by word, with the words only a screen reader hears: "rolled 12 +2 = total 14 vs DC 10". */
function diceLine(e: RollLogEntry): string {
  const { unmount } = render(<RollCard entry={e} />);
  const walker = document.createTreeWalker(screen.getByText('total').parentElement!, NodeFilter.SHOW_TEXT);
  const words: string[] = [];
  while (walker.nextNode()) words.push(walker.currentNode.textContent?.trim() ?? '');
  unmount();
  return words.filter(Boolean).join(' ');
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

  it('shows a total entered from physical dice as its expression and the 0, without its −3 again, then the note', () => {
    const entered: RollLogEntry = { ...club(manualDamageResult('1d4-3', -2)), manual: true };
    expect(diceLine(entered)).toBe('1d4-3 = total 0');
    expect(cardText(entered)).toMatch(/total0Damage can't be negative: −2 counts as 0Physical dice$/);
  });

  it('says nothing more for a 0 the dice came to, or for a total below 0 logged before the floor', () => {
    expect(cardText(club({ dice: [{ sides: 4, value: 3 }], breakdown: 'd4 (3) − 3 = 0', clampedFrom: undefined }))).not.toMatch(/negative/);
    // An older save: shown as it was logged, its total with a real minus sign like any total below 0.
    const old = cardText(club({ total: -2, breakdown: 'd4 (1) − 3 = −2', clampedFrom: undefined }));
    expect(old).toMatch(/total−2$/);
    expect(old).not.toMatch(/negative/);
  });

  it('keeps the note behind the screen with the rest of a secret DM roll', () => {
    const hidden = cardText({ ...club(), actor: 'dm', secret: true, purpose: 'Mudfang club damage' });
    expect(hidden).toMatch(/The DM rolls behind the screen/);
    expect(hidden).not.toMatch(/negative|−2/);
  });
});

// A roll with no dice to show: a total entered from physical dice, its modifier already in its expression, or a
// fixed amount with nothing to roll (srd:rule:damage-and-healing-damage-rolls: "you don't add your ability modifier
// to a fixed damage amount that doesn't use a roll, such as the damage of a Blowgun"). The card doesn't add the
// modifier again.
describe('RollCard: a roll with no dice to show', () => {
  it('shows a total entered from physical dice as its expression and the total, without its +3 again', () => {
    const longsword = entry({ actor: 'player', rollType: 'damage', purpose: 'Longsword damage — A cut across the arm', manual: true, roll: manualDamageResult('1d8+3', 11) });
    expect(diceLine(longsword)).toBe('1d8+3 = total 11');
    expect(cardText(longsword)).toMatch(/total11Physical dice$/);
    const hitDie = entry({ actor: 'player', rollType: 'hit-die', purpose: 'Hit Point Die', manual: true, roll: manualRollResult('1d10+2', 9) });
    expect(diceLine(hitDie)).toBe('1d10+2 = total 9');
  });

  it("shows a fixed amount that is its own total as the total alone, like a lone d20's", () => {
    const blowgun = entry({ actor: 'player', rollType: 'damage', purpose: 'Blowgun damage', roll: rollDamage('1') });
    expect(diceLine(blowgun)).toBe('total 1');
    // A fixed amount written as a sum keeps its expression, without its +3 again.
    expect(diceLine({ ...blowgun, roll: rollDamage('1+2') })).toBe('1+2 = total 3');
  });

  it('keeps the line of a card with dice: its expression, dice, modifier and total', () => {
    const greatsword = entry({
      actor: 'player',
      rollType: 'damage',
      purpose: 'Greatsword damage',
      roll: { expression: '2d6+3', total: 12, dice: [{ sides: 6, value: 4 }, { sides: 6, value: 5 }], modifier: 3, breakdown: '2d6 (4, 5) + 3 = 12' },
    });
    expect(diceLine(greatsword)).toBe('2d6+3 4 5 +3 = total 12');
    render(<RollCard entry={greatsword} />);
    expect(screen.getByLabelText('dice 4, 5')).toBeInTheDocument();
  });

  it('keeps the line of a d20 card, and a lone d20 with no modifier as its total alone', () => {
    const insight = sampleLog().find((e): e is RollLogEntry => e.kind === 'roll' && e.purpose === 'Insight check');
    expect(diceLine(insight!)).toBe('rolled 14 +1 = total 15 vs DC 12');
    const d20: RollLogEntry['roll'] = { expression: '1d20', total: 20, dice: [{ sides: 20, value: 20 }], modifier: 0, breakdown: 'd20 (20) = 20', natural: 20, isCritical: true };
    expect(diceLine(entry({ actor: 'player', purpose: 'Rolled 1d20', roll: d20 }))).toBe('total 20');
  });

  it('shows a lone d20 entered from physical dice, which keeps no die, as its total alone too', () => {
    const custom = (expression: string, total: number) =>
      entry({ actor: 'player', rollType: 'custom', purpose: 'Rolled ' + expression, manual: true, roll: manualRollResult(expression, total) });
    expect(diceLine(custom('1d20', 12))).toBe('total 12');
    expect(diceLine(custom('1d20+3', 15))).toBe('rolled 12 +3 = total 15');
  });
});

// A roll not known to be damage keeps a total below 0: a custom roll, a d20 test with a penalty.
describe('RollCard: a total below 0', () => {
  it('shows it with a real minus sign (U+2212), like the modifier beside it, and a screen reader hears "total −2"', () => {
    const omen = entry({
      actor: 'player',
      rollType: 'custom',
      purpose: 'Roll 1d4-3 — A strange omen',
      roll: { expression: '1d4-3', total: -2, dice: [{ sides: 4, value: 1 }], modifier: -3, breakdown: 'd4 (1) − 3 = −2' },
    });
    expect(diceLine(omen)).toBe('1d4-3 1 −3 = total −2');
    expect(cardText(omen)).not.toMatch(/-2/);
    const weak: RollLogEntry['roll'] = { expression: '1d20-3', total: -2, dice: [{ sides: 20, value: 1 }], modifier: -3, breakdown: 'd20 (1) − 3 = −2', natural: 1, isFumble: true };
    expect(diceLine(entry({ actor: 'player', rollType: 'ability', purpose: 'Strength check', roll: weak }))).toBe('rolled 1 −3 = total −2');
  });
});

describe('RollCard: two heroes', () => {
  beforeEach(() => {
    useGame.setState({ party: sampleParty() });
  });
  afterEach(() => {
    useGame.setState({ party: [] });
  });

  it('names the hero who rolled instead of "You"', () => {
    render(<RollCard entry={entry({ actor: 'player', characterId: 'char-2', purpose: 'Insight check' })} />);
    expect(screen.getByText('Linnet Corbie')).toBeInTheDocument();
    expect(screen.queryByText('You')).not.toBeInTheDocument();
  });

  it('keeps "You" for a roll without a hero', () => {
    render(<RollCard entry={entry({ actor: 'player', purpose: 'Insight check' })} />);
    expect(screen.getByText('You')).toBeInTheDocument();
  });
});
