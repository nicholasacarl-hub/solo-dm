import '../testing/setup';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGame } from '@/state/gameStore';
import { sampleCharacter, sampleParty, sampleSecondHero } from '@/test/fixtures';
import type { PlayerLogEntry } from '@/types';
import { PlayerEntry } from './SimpleEntries';

vi.mock('@/dm', () => import('../testing/dmMock'));
vi.mock('@/engine', () => import('../testing/engineMock'));

const entry = (patch: Partial<PlayerLogEntry> = {}): PlayerLogEntry => ({
  id: 'log-1',
  campaignId: 'camp-1',
  sessionId: 'sess-1',
  seq: 12,
  createdAt: 1,
  kind: 'player',
  text: 'I duck behind the crates.',
  ...patch,
});

describe('PlayerEntry', () => {
  it("shows the hero's battle-map moves under the bubble (D51)", () => {
    const { container } = render(<PlayerEntry entry={entry({ mapNote: 'Moved B6 → C7 → D8 · 10 ft · Disengaged' })} />);
    const chip = screen.getByText('Moved B6 → C7 → D8 · 10 ft · Disengaged').closest('p');
    expect(chip).toHaveTextContent('On the battle map: Moved B6 → C7 → D8 · 10 ft · Disengaged');
    expect(chip?.querySelector('svg.lucide-footprints')).toHaveAttribute('aria-hidden', 'true');
    // The chip sits under the player's words, not inside the bubble.
    expect(screen.getByText('I duck behind the crates.').contains(chip)).toBe(false);
    expect(container).toHaveTextContent('You: I duck behind the crates.');
  });

  it('shows no chip without map moves', () => {
    render(<PlayerEntry entry={entry()} />);
    expect(screen.queryByText(/On the battle map/)).not.toBeInTheDocument();
  });

  it('P4: a damaged row from IndexedDB (a mapNote that is not a string) shows its words without a chip, and does not crash', () => {
    for (const mapNote of [{ text: 'Moved B6 → C7' }, ['Moved B6 → C7'], 0, 42, true, '']) {
      // Rows loaded from IndexedDB aren't validated, so the type can't be trusted.
      const damaged = entry({ mapNote: mapNote as unknown as string });
      const { container, unmount } = render(<PlayerEntry entry={damaged} />);
      // Nothing but the player's words: no chip, and no stray "0" or "42" either.
      expect(container.textContent).toBe('You: I duck behind the crates.');
      expect(screen.queryByText(/On the battle map/)).not.toBeInTheDocument();
      expect(container.querySelector('svg.lucide-footprints')).toBeNull();
      unmount();
    }
  });
});

describe('PlayerEntry (two heroes)', () => {
  beforeEach(() => {
    useGame.setState({ party: sampleParty() });
  });
  afterEach(() => {
    useGame.setState({ party: [] });
  });

  it("names the hero whose player sent the words, by the hero's current name", () => {
    render(<PlayerEntry entry={entry({ characterId: 'char-2' })} pending />);
    expect(screen.getByText('Linnet Corbie')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('Linnet Corbie:').parentElement).toHaveTextContent('Linnet Corbie: I duck behind the crates.');
    expect(screen.getByText('Not answered yet. It goes to the DM with the next message.')).toBeInTheDocument();

    act(() => useGame.setState({ party: [sampleCharacter(), sampleSecondHero({ name: 'Linnet Vale' })] }));
    expect(screen.getByText('Linnet Vale')).toBeInTheDocument();
    expect(screen.queryByText('Linnet Corbie')).not.toBeInTheDocument();
  });

  it('reads "You: " as before for words without a hero', () => {
    const { container } = render(<PlayerEntry entry={entry()} pending />);
    expect(container).toHaveTextContent('You: I duck behind the crates.');
    expect(screen.getByText('Not answered yet. It goes to the DM with your next message.')).toBeInTheDocument();
  });
});
