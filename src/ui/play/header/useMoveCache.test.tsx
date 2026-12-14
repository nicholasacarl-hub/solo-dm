/**
 * The cache readout (C13): useMoveCache arms when this device starts running the DM for the shared table and keeps
 * the cache numbers of the move's first request; MoveCache words them in the Usage popover.
 */
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { useGame } from '@/state/gameStore';
import { useShare } from '@/state/shareStore';
import { sampleCampaign, sampleSession } from '@/test/fixtures';
import { DEFAULT_SETTINGS, type Session, type UsageTotals } from '@/types';
import { cacheTokens, MoveCache } from './MoveCache';
import { UsagePill } from './UsageMeters';
import { useMoveCache } from './useMoveCache';

const usage = (requests: number, cacheReadTokens: number, cacheWriteTokens: number): UsageTotals => ({
  requests,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens,
  cacheWriteTokens,
  estimatedCostUsd: 0,
});

/** The session's usage after a request (the store replaces the session with each addUsage). */
function setUsage(requests: number, read: number, written: number, id = 'sess-1') {
  act(() => useGame.setState({ activeSession: sampleSession({ id, usage: usage(requests, read, written) }) }));
}

const running = (runningHere: boolean) => act(() => useShare.setState({ runningHere }));

beforeEach(() => {
  useShare.setState({ campaignId: 'camp-1', ready: true, runningHere: false });
  useGame.setState({ campaignId: 'camp-1', campaign: sampleCampaign(), activeSession: sampleSession({ usage: usage(3, 40_000, 9_000) }) });
});

describe('useMoveCache', () => {
  it("shows nothing before this device's first run in the session", () => {
    const { result } = renderHook(() => useMoveCache());
    expect(result.current).toBeNull();
    // The other device's move arrives (its usage lands in the session): still nothing.
    setUsage(5, 120_000, 20_000);
    expect(result.current).toBeNull();
  });

  it("keeps the first request's cache numbers of each move run here", () => {
    const { result } = renderHook(() => useMoveCache());
    running(true);
    setUsage(4, 40_000 + 78_400, 9_000 + 1_200);
    expect(result.current).toEqual({ read: 78_400, written: 1_200, ttl: '1h' });
    // Later requests of the same move don't change it, nor does the run ending.
    setUsage(5, 200_000, 30_000);
    running(false);
    expect(result.current).toEqual({ read: 78_400, written: 1_200, ttl: '1h' });

    // The other device's move, then a move here that writes it all.
    setUsage(7, 300_000, 31_000);
    running(true);
    setUsage(8, 300_000, 31_000 + 95_000);
    expect(result.current).toEqual({ read: 0, written: 95_000, ttl: '1h' });
  });

  it('counts a session the move started from zero, and hides a reading from another session', () => {
    act(() => useGame.setState({ activeSession: null }));
    const { result } = renderHook(() => useMoveCache());
    running(true);
    setUsage(1, 0, 64_000, 'sess-2');
    expect(result.current).toEqual({ read: 0, written: 64_000, ttl: '1h' });
    running(false);
    setUsage(1, 0, 0, 'sess-3');
    expect(result.current).toBeNull();
  });

  it("follows the session's cache lifetime, and forgets the reading when the table changes campaign", () => {
    const request: Session['request'] = {
      model: DEFAULT_SETTINGS.model,
      effort: DEFAULT_SETTINGS.effort,
      thinkingDisplay: DEFAULT_SETTINGS.thinkingDisplay,
      cacheTtl: '5m',
      useFallbacks: DEFAULT_SETTINGS.useFallbacks,
    };
    act(() => useGame.setState({ activeSession: sampleSession({ request, usage: usage(0, 0, 0) }) }));
    const { result } = renderHook(() => useMoveCache());
    running(true);
    act(() => useGame.setState({ activeSession: sampleSession({ request, usage: usage(1, 900, 999) }) }));
    expect(result.current).toEqual({ read: 900, written: 999, ttl: '5m' });
    act(() => useShare.setState({ campaignId: 'camp-2' }));
    expect(result.current).toBeNull();
  });
});

describe('MoveCache', () => {
  it('rounds to thousands, and gives smaller numbers as they are', () => {
    expect(cacheTokens(0)).toBe('0');
    expect(cacheTokens(999)).toBe('999');
    expect(cacheTokens(1_000)).toBe('1k');
    expect(cacheTokens(1_499)).toBe('1k');
    expect(cacheTokens(78_432)).toBe('78k');
  });

  it('words the reading, with the five-minute lifetime when the session has it', () => {
    const { rerender, container } = render(<MoveCache reading={{ read: 78_432, written: 1_200, ttl: '1h' }} />);
    expect(screen.getByText('Last move here: 78k tokens read from the cache · 1k written')).toBeInTheDocument();
    expect(
      screen.getByText(
        "Right after a move on the other device: when most of it is read from the cache, the two devices share the prompt cache; when most is written, they don't. After more than an hour without a move, everything is written again.",
      ),
    ).toBeInTheDocument();
    rerender(<MoveCache reading={{ read: 12, written: 640, ttl: '5m' }} />);
    expect(screen.getByText('Last move here: 12 tokens read from the cache · 640 written')).toBeInTheDocument();
    expect(screen.getByText(/After more than 5 minutes without a move, everything is written again\./)).toBeInTheDocument();
    rerender(<MoveCache reading={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows in the Usage popover after the cost readout', async () => {
    const user = userEvent.setup();
    render(<UsagePill moveCache={{ read: 78_000, written: 1_000, ttl: '1h' }} />);
    await user.click(screen.getByRole('button', { name: /^Usage:/ }));
    const readout = screen.getByText('Last move here: 78k tokens read from the cache · 1k written');
    const cost = screen.getByText(/campaign$/);
    expect(cost.compareDocumentPosition(readout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
