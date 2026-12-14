/**
 * Pictures in a shared campaign (C14): availability says S17 while the loaded campaign is shared, whatever the
 * Illustrations settings, and the gallery's empty state then offers no Settings button. Others are unchanged.
 */
import { act, render, renderHook, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useGame } from '@/state/gameStore';
import { writeShare } from '@/storage/party/shareState';
import { shareRecord } from '@/test/fixtures';
import { resetImagesMock, withImages } from '@/ui/play/testing/imagesMock';
import { GalleryTab } from '../journal/GalleryTab';
import { SHARED_PICTURES_OFF, useImagesAvailability } from './availability';

vi.mock('@/images', () => import('@/ui/play/testing/imagesMock'));

beforeEach(() => {
  localStorage.clear();
  resetImagesMock();
  useGame.setState({ campaignId: 'camp-1' });
});

describe('useImagesAvailability in a shared campaign', () => {
  it("is off with S17's words while the loaded campaign is shared, even with pictures set up", () => {
    withImages();
    const { result, rerender } = renderHook(() => useImagesAvailability());
    expect(result.current).toEqual({ ok: true });

    writeShare('camp-1', shareRecord());
    act(() => useGame.setState({ campaignId: null }));
    act(() => useGame.setState({ campaignId: 'camp-1' }));
    rerender();
    expect(result.current).toEqual({ ok: false, reason: 'Pictures are off in a shared campaign.' });
    expect(SHARED_PICTURES_OFF).toBe('Pictures are off in a shared campaign.');

    // Another campaign loaded: the settings decide again.
    act(() => useGame.setState({ campaignId: 'camp-2' }));
    expect(result.current).toEqual({ ok: true });
  });

  it("keeps the settings' reasons for a campaign that isn't shared", () => {
    const { result } = renderHook(() => useImagesAvailability());
    expect(result.current).toEqual({ ok: false, reason: 'Illustrations need your own OpenAI API key, added in Settings.' });
  });
});

describe('the gallery of a shared campaign', () => {
  const renderGallery = () => {
    const router = createMemoryRouter([{ path: '/', element: <GalleryTab /> }]);
    return render(<RouterProvider router={router} />);
  };

  it('says pictures are off, with no Settings button', async () => {
    writeShare('camp-1', shareRecord());
    renderGallery();
    expect(await screen.findByText('Pictures are off in a shared campaign.')).toBeInTheDocument();
    expect(screen.getByText('The DM can paint scenes, people and creatures for you.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open Settings/ })).toBeNull();
  });

  it("still offers Settings for a campaign that isn't shared", async () => {
    renderGallery();
    expect(await screen.findByText('Illustrations need your own OpenAI API key, added in Settings.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Settings/ })).toBeInTheDocument();
  });
});
