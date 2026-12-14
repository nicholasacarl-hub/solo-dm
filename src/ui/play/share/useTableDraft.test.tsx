/**
 * The kept draft (C7): a shared table mirrors the message box in localStorage 300 ms after the last change, forgets it
 * when the box empties, writes what is pending when the table closes, and puts a kept message back in an empty box.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePlayView } from '../playView';
import { tableDraftKey } from './tableDraft';
import { keptDraft, useTableDraft } from './useTableDraft';

const KEY = 'solo-dm:table-draft:camp-1';
const type = (text: string) => act(() => usePlayView.getState().setDraft(text));
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  usePlayView.getState().reset();
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  usePlayView.getState().reset();
});

describe('useTableDraft', () => {
  it("keeps the box under C7's key, 300 ms after the last change", () => {
    expect(tableDraftKey('camp-1')).toBe(KEY);
    renderHook(() => useTableDraft('camp-1'));
    type('I pick');
    wait(299);
    type('I pick the lock.');
    wait(299);
    expect(localStorage.getItem(KEY)).toBeNull();
    wait(1);
    expect(localStorage.getItem(KEY)).toBe('I pick the lock.');
    expect(keptDraft('camp-1')).toBe('I pick the lock.');
  });

  it('forgets the kept message as soon as the box empties (a message sent)', () => {
    renderHook(() => useTableDraft('camp-1'));
    type('I pick the lock.');
    wait(300);
    type('');
    expect(localStorage.getItem(KEY)).toBeNull();
    wait(300);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('puts a kept message back when the table opens with an empty box, and leaves a box with words alone', () => {
    localStorage.setItem(KEY, 'I pick the lock.');
    const first = renderHook(() => useTableDraft('camp-1'));
    expect(usePlayView.getState().draft).toBe('I pick the lock.');
    // The box's first, empty value forgets nothing.
    expect(localStorage.getItem(KEY)).toBe('I pick the lock.');
    first.unmount();

    usePlayView.getState().setDraft('I wait.');
    renderHook(() => useTableDraft('camp-1'));
    expect(usePlayView.getState().draft).toBe('I wait.');
  });

  it('writes what is still pending when the table closes', () => {
    const { rerender } = renderHook(({ id }: { id: string | null }) => useTableDraft(id), { initialProps: { id: 'camp-1' as string | null } });
    type('I pick the lock.');
    wait(100);
    rerender({ id: null });
    expect(localStorage.getItem(KEY)).toBe('I pick the lock.');
  });

  it('keeps nothing for a campaign that is not shared', () => {
    renderHook(() => useTableDraft(null));
    type('I pick the lock.');
    wait(1_000);
    expect(localStorage.length).toBe(0);
    expect(keptDraft('camp-1')).toBe('');
  });
});
