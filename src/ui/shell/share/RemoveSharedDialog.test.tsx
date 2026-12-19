import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettings } from '@/state/settingsStore';
import { removeSharedCampaign } from '@/storage';
import { writeShare } from '@/storage/party/shareState';
import { shareRecord } from '@/test/fixtures';
import { toast } from '@/ui/components/toast';
import { writeSeen } from '@/ui/play/share/seen';
import { autoCleanup, installDialogPolyfill } from '../testUtils';
import { RemoveSharedDialog } from './RemoveSharedDialog';

vi.mock('@/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/storage')>()),
  removeSharedCampaign: vi.fn().mockResolvedValue(undefined),
}));

const TITLE = 'Remove “The Drowned Lantern” from this device?';

autoCleanup();

describe('Remove from this device: what this device kept (extras E2)', () => {
  beforeEach(() => {
    installDialogPolyfill();
    localStorage.clear();
    useSettings.getState().reset();
    writeShare('camp-1', shareRecord());
    localStorage.setItem('solo-dm:table-draft:camp-1', 'I pick the lock.');
    writeSeen('camp-1', { id: 'log-3-player', at: 3 });
    localStorage.setItem('solo-dm:table-draft:camp-2', 'I wait by the door.');
    writeSeen('camp-2', { id: 'log-1-session', at: 1 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  async function remove() {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<RemoveSharedDialog target={{ id: 'camp-1', name: 'The Drowned Lantern' }} onClose={onClose} />);
    await user.click(within(screen.getByRole('dialog', { name: TITLE })).getByRole('button', { name: 'Remove' }));
    return onClose;
  }

  it('forgets the kept message and what the player had seen, and leaves another campaign’s keys', async () => {
    const onClose = await remove();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(removeSharedCampaign).toHaveBeenCalledWith('camp-1', expect.objectContaining({ sharedRepo: null }));
    expect(localStorage.getItem('solo-dm:log-seen:camp-1')).toBeNull();
    expect(localStorage.getItem('solo-dm:table-draft:camp-1')).toBeNull();
    expect(JSON.parse(localStorage.getItem('solo-dm:log-seen:camp-2') ?? 'null')).toEqual({ id: 'log-1-session', at: 1 });
    expect(localStorage.getItem('solo-dm:table-draft:camp-2')).toBe('I wait by the door.');
  });

  it('keeps them when the removal fails', async () => {
    const error = vi.spyOn(toast, 'error');
    vi.mocked(removeSharedCampaign).mockRejectedValueOnce(new Error('Could not reach GitHub.'));
    await remove();
    await waitFor(() => expect(error).toHaveBeenCalledWith('Could not reach GitHub.'));
    expect(JSON.parse(localStorage.getItem('solo-dm:log-seen:camp-1') ?? 'null')).toEqual({ id: 'log-3-player', at: 3 });
    expect(localStorage.getItem('solo-dm:table-draft:camp-1')).toBe('I pick the lock.');
  });
});
