/**
 * The table's token dialog (C4), with the repository check and the table's poll mocked: Join's field and help for the
 * record's repository, Save's order (token saved, then checked), a failed check kept in the dialog, the switch note
 * and Cancel. Invented owners and fake tokens only.
 */
import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettings } from '@/state/settingsStore';
import { writeShare } from '@/storage/party/shareState';
import { sharedHead, shareRecord } from '@/test/fixtures';
import type { SharedRepoSettings } from '@/types';
import { tokenLink } from '@/ui/shell/share/joinLink';
import { autoCleanup, installDialogPolyfill } from '@/ui/shell/testUtils';
import { TokenDialog } from './TokenDialog';

const mocks = vi.hoisted(() => ({ testSharedRepo: vi.fn(), pollSoon: vi.fn() }));

vi.mock('@/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/storage')>()),
  testSharedRepo: mocks.testSharedRepo,
}));
vi.mock('@/state/shareStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/state/shareStore')>()),
  pollSoon: mocks.pollSoon,
}));

const TOKEN = 'github_pat_TEST_ONLY';
const REPO = { owner: 'lantern-keepers', repo: 'drowned-lantern' };
const closed = vi.fn();

function Harness() {
  const [open, setOpen] = useState(true);
  return (
    <TokenDialog
      repo={REPO}
      open={open}
      onClose={() => {
        closed();
        setOpen(false);
      }}
    />
  );
}

const dialog = () => screen.queryByRole('dialog', { name: 'Update your GitHub token' });

autoCleanup();
beforeEach(() => {
  installDialogPolyfill();
  localStorage.clear();
  localStorage.setItem('solo-dm:device-id', 'device-a');
  useSettings.getState().reset();
  closed.mockReset();
  mocks.pollSoon.mockReset();
  mocks.testSharedRepo.mockReset().mockResolvedValue({ ok: true });
});

describe('TokenDialog', () => {
  it("shows the repository and Join's token field, with the token link for the record's owner", () => {
    render(<Harness />);
    expect(dialog()).toHaveAccessibleDescription('Repository: lantern-keepers/drowned-lantern');
    const field = screen.getByLabelText('Your GitHub token');
    expect(field).toHaveValue('');
    expect(field).toHaveAccessibleDescription(
      'Signed in to GitHub as yourself, make one with this link: Create the token on GitHub. Under Repository access, pick ' +
        'Only select repositories → drowned-lantern. Kept on this device only.',
    );
    expect(screen.getByRole('link', { name: /Create the token on GitHub/ })).toHaveAttribute('href', tokenLink('lantern-keepers'));
    expect(screen.queryByText(/This device plays its shared campaigns from/)).toBeNull();
  });

  it('saves the trimmed token for the repository, then checks it; a pass closes the dialog and polls at once', async () => {
    const user = userEvent.setup();
    let savedFirst: SharedRepoSettings | null = null;
    mocks.testSharedRepo.mockImplementation(async () => {
      savedFirst = useSettings.getState().sharedRepo;
      return { ok: true };
    });
    render(<Harness />);
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await user.type(screen.getByLabelText('Your GitHub token'), '   ');
    expect(save).toBeDisabled();
    await user.type(screen.getByLabelText('Your GitHub token'), `${TOKEN} `);
    await user.click(save);

    await waitFor(() => expect(dialog()).toBeNull());
    const value = { ...REPO, token: TOKEN };
    expect(useSettings.getState().sharedRepo).toEqual(value);
    expect(mocks.testSharedRepo).toHaveBeenCalledExactlyOnceWith(value);
    expect(savedFirst).toEqual(value);
    expect(closed).toHaveBeenCalledOnce();
    expect(mocks.pollSoon).toHaveBeenCalledOnce();
  });

  it("keeps a failed check's words in the dialog, with the token, and doesn't poll", async () => {
    const user = userEvent.setup();
    mocks.testSharedRepo.mockResolvedValue({ ok: false, error: "GitHub can't see lantern-keepers/drowned-lantern with this token." });
    render(<Harness />);
    await user.type(screen.getByLabelText('Your GitHub token'), TOKEN);
    await user.keyboard('{Enter}');

    expect(await screen.findByRole('alert')).toHaveTextContent("GitHub can't see lantern-keepers/drowned-lantern with this token.");
    expect(dialog()).not.toBeNull();
    expect(screen.getByLabelText('Your GitHub token')).toHaveValue(TOKEN);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(closed).not.toHaveBeenCalled();
    expect(mocks.pollSoon).not.toHaveBeenCalled();
  });

  it('notes the switch only while Settings hold another repository that a shared campaign here uses', () => {
    useSettings.getState().setSharedRepo({ owner: 'lantern-keepers', repo: 'salt-roads', token: TOKEN });
    const first = render(<Harness />);
    expect(screen.queryByText(/This device plays its shared campaigns from/)).toBeNull();
    first.unmount();

    writeShare('camp-9', shareRecord({ repo: 'salt-roads', branch: 'party-camp-9', file: sharedHead({ campaignId: 'camp-9' }) }));
    const second = render(<Harness />);
    expect(
      screen.getByText(
        'This device plays its shared campaigns from lantern-keepers/salt-roads. Saving switches it to ' +
          'lantern-keepers/drowned-lantern, and the campaigns shared through lantern-keepers/salt-roads wait until you ' +
          "switch back: open a join link for lantern-keepers/salt-roads again (Share details on one of those campaigns' " +
          'cards shows it).',
      ),
    ).toBeInTheDocument();
    second.unmount();

    // Settings hold this repository: saving switches nothing.
    useSettings.getState().setSharedRepo({ ...REPO, token: 'github_pat_TEST_ONLY_OLD' });
    render(<Harness />);
    expect(screen.queryByText(/This device plays its shared campaigns from/)).toBeNull();
  });

  it('Cancel saves nothing', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(screen.getByLabelText('Your GitHub token'), TOKEN);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(dialog()).toBeNull();
    expect(closed).toHaveBeenCalledOnce();
    expect(useSettings.getState().sharedRepo).toBeNull();
    expect(mocks.testSharedRepo).not.toHaveBeenCalled();
    expect(mocks.pollSoon).not.toHaveBeenCalled();
  });
});
