import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettings } from '@/state/settingsStore';
import type { CampaignSummary } from '@/storage';
import { isSharedCampaign, writeShare } from '@/storage/party/shareState';
import { sampleCampaign, sampleCharacter, shareRecord } from '@/test/fixtures';
import { toast } from '@/ui/components/toast';
import { tableDraftKey } from '@/ui/play/share/tableDraft';
import { CampaignCard, exportMessage } from './CampaignCard';
import { autoCleanup, installDialogPolyfill, renderRoute } from './testUtils';

const mocks = vi.hoisted(() => ({ removeSharedCampaign: vi.fn() }));

/** What Remove says while the campaign is at the table in another tab (the storage lock's words). */
const OPEN_ELSEWHERE =
  'This campaign is open at the table in another tab or window, so it can’t be changed here. Continue there, or close that tab and try again.';

vi.mock('@/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/storage')>()),
  removeSharedCampaign: mocks.removeSharedCampaign,
}));

describe('the export toast (spec §7.3)', () => {
  it('says which books\' text was left out', () => {
    expect(exportMessage('The Drowned Lantern', { books: ['The Gloamwood Almanac'], passages: 7 })).toBe(
      'Saved “The Drowned Lantern”. Text from “The Gloamwood Almanac” was left out (7 passages).',
    );
    expect(exportMessage('Salt Roads', { books: ['Book A', 'Book B', 'Book C'], passages: 1 })).toBe(
      'Saved “Salt Roads”. Text from “Book A”, “Book B” and “Book C” was left out (1 passage).',
    );
  });

  it('stays as before when nothing was left out', () => {
    expect(exportMessage('Salt Roads', { books: [], passages: 0 })).toBe('Exported “Salt Roads”.');
    expect(exportMessage('Salt Roads', undefined)).toBe('Exported “Salt Roads”.');
  });
});

describe('the card of a shared campaign (C10, C12)', () => {
  const summary = (): CampaignSummary => ({ campaign: sampleCampaign(), character: sampleCharacter(), level: 3 });
  const renderCard = (onDelete = vi.fn()) => renderRoute(<CampaignCard summary={summary()} onDelete={onDelete} />, { path: '/' });

  autoCleanup();
  beforeEach(() => {
    installDialogPolyfill();
    localStorage.clear();
    useSettings.getState().reset();
    mocks.removeSharedCampaign.mockReset().mockImplementation(async (id: string) => {
      localStorage.removeItem(`solo-dm:party:${id}`);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('offers Share after Export on a campaign that is not shared, and keeps Delete and Add a second hero', async () => {
    const onDelete = vi.fn();
    const user = userEvent.setup();
    const { router } = renderCard(onDelete);
    const actions = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'));
    expect(actions).toEqual([
      'Add a second hero to The Drowned Lantern',
      'Duplicate The Drowned Lantern',
      'Export The Drowned Lantern',
      'Share The Drowned Lantern with a second device',
      'Delete The Drowned Lantern',
    ]);
    expect(screen.queryByText(/^Shared/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Delete The Drowned Lantern' }));
    expect(onDelete).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Share The Drowned Lantern with a second device' }));
    expect(router.state.location.pathname).toBe('/campaign/camp-1/share');
  });

  it('names the repository, opens Share details, and hides Add a second hero', async () => {
    writeShare('camp-1', shareRecord());
    const user = userEvent.setup();
    const { router } = renderCard();
    expect(screen.getByText('Shared · lantern-keepers/drowned-lantern')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add a second hero/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete The Drowned Lantern' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Share details for The Drowned Lantern' }));
    expect(router.state.location.pathname).toBe('/campaign/camp-1/share');
  });

  it('removes the campaign from this device after asking, forgetting its kept message', async () => {
    writeShare('camp-1', shareRecord());
    localStorage.setItem(tableDraftKey('camp-1'), 'I lift the lantern.');
    const success = vi.spyOn(toast, 'success');
    const onDelete = vi.fn();
    const user = userEvent.setup();
    renderCard(onDelete);

    await user.click(screen.getByRole('button', { name: 'Remove The Drowned Lantern from this device' }));
    let dialog = screen.getByRole('dialog', { name: 'Remove “The Drowned Lantern” from this device?' });
    expect(dialog).toHaveTextContent(
      'The shared copy on GitHub stays, and the second player can keep playing. This device gives up Mira Voss and deletes its copy; changes not yet saved to GitHub are lost. You can join again with the join link.',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.removeSharedCampaign).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Remove The Drowned Lantern from this device' }));
    dialog = screen.getByRole('dialog', { name: 'Remove “The Drowned Lantern” from this device?' });
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(success).toHaveBeenCalledWith('Removed “The Drowned Lantern” from this device.'));
    expect(mocks.removeSharedCampaign).toHaveBeenCalledWith('camp-1', expect.objectContaining({ sharedRepo: null }));
    expect(isSharedCampaign('camp-1')).toBe(false);
    expect(localStorage.getItem(tableDraftKey('camp-1'))).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('gives a damaged record the same dialog, and keeps it open with the words of a failure', async () => {
    localStorage.setItem('solo-dm:party:camp-1', '{"owner":');
    const failed = vi.spyOn(toast, 'error');
    mocks.removeSharedCampaign.mockRejectedValueOnce(new Error(OPEN_ELSEWHERE));
    const user = userEvent.setup();
    renderCard();
    expect(screen.getByText('Shared')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Share details for The Drowned Lantern' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Remove The Drowned Lantern from this device' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove “The Drowned Lantern” from this device?' });
    expect(dialog).toHaveTextContent('The shared copy on GitHub stays, and the second player can keep playing. This device deletes its copy;');
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(failed).toHaveBeenCalledWith(OPEN_ELSEWHERE));
    expect(screen.getByRole('dialog', { name: 'Remove “The Drowned Lantern” from this device?' })).toBeInTheDocument();
  });
});
