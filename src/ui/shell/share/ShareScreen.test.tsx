/**
 * The Share page (C2), with storage mocked: the checklist and its token link, the books and cloud-save lines, a pasted
 * repository link, the refusals, and the shared state with its join link. Invented owners and fake tokens only.
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettings } from '@/state/settingsStore';
import type { CampaignSummary } from '@/storage';
import { writeShare } from '@/storage/party/shareState';
import { sampleCampaign, sampleCharacter, sampleSecondHero, shareRecord } from '@/test/fixtures';
import type { LibrarySource } from '@/types';
import { toast } from '@/ui/components/toast';
import { autoCleanup, installDialogPolyfill, renderRoute } from '../testUtils';
import { appUrl, joinLink, tokenLink } from './joinLink';
import { ShareScreen } from './ShareScreen';
import { DAMAGED_RECORD } from './shareInfo';

const mocks = vi.hoisted(() => ({
  list: [] as CampaignSummary[] | undefined,
  sources: [] as LibrarySource[],
  shareCampaign: vi.fn(),
  testSharedRepo: vi.fn(),
}));

vi.mock('@/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/storage')>()),
  useCampaignList: () => mocks.list,
  useLibrarySources: () => mocks.sources,
  shareCampaign: mocks.shareCampaign,
  testSharedRepo: mocks.testSharedRepo,
}));

const TOKEN = 'github_pat_TEST_ONLY';
const REPO = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: TOKEN };

function summary(heroes: 1 | 2 = 1): CampaignSummary {
  const campaign = sampleCampaign();
  return {
    campaign,
    character: sampleCharacter(),
    ...(heroes === 2 ? { otherHeroes: [sampleSecondHero()] } : {}),
    level: 3,
  };
}

function source(overrides: Partial<LibrarySource>): LibrarySource {
  return { id: 'src', title: 'Untitled', kind: 'import', enabled: true, entryCount: 3, createdAt: 1, updatedAt: 1, ...overrides };
}

const renderShare = () => renderRoute(<ShareScreen />, { path: '/campaign/:id/share', at: '/campaign/camp-1/share' });

autoCleanup();
beforeEach(() => {
  installDialogPolyfill();
  localStorage.clear();
  useSettings.getState().reset();
  mocks.list = [summary()];
  mocks.sources = [];
  mocks.shareCampaign.mockReset();
  mocks.testSharedRepo.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('ShareScreen', () => {
  it('shows the checklist, with the token link filled in for the organization typed', async () => {
    const user = userEvent.setup();
    renderShare();
    expect(screen.getByRole('heading', { level: 1, name: 'Share “The Drowned Lantern” with a second device' })).toBeInTheDocument();
    expect(screen.getByText(/Whoever sends a message runs the DM with the API key on their own device\./)).toBeInTheDocument();
    const checklist = screen.getByRole('region', { name: 'Before you share' });
    const steps = within(checklist).getAllByRole('listitem');
    expect(steps).toHaveLength(5);
    expect(steps[0]).toHaveTextContent(
      'You and the second player each need a free GitHub account. Create a free GitHub organization (on GitHub: + → New organization → Free) and invite the second player as a member.',
    );
    expect(steps[1]).toHaveTextContent('tick “Add a README file”. Solo DM won\'t use a public or internal repository.');
    expect(steps[2]).toHaveTextContent('Member privileges → Base permissions → Write (or give the second player Write on that repository).');
    expect(steps[3]).toHaveTextContent(
      'Make your token: Create the token on GitHub. Under Repository access, pick Only select repositories → this repository; Contents is already read and write, for 366 days.',
    );
    expect(steps[4]).toHaveTextContent('A session plays with the model and effort of the device that starts it.');

    const tokenPage = within(steps[3]).getByRole('link', { name: /Create the token on GitHub/ });
    expect(tokenPage).toHaveAttribute('href', tokenLink(''));
    expect(tokenPage).toHaveAttribute('target', '_blank');
    await user.type(screen.getByLabelText('Organization'), 'lantern-keepers');
    expect(tokenPage).toHaveAttribute('href', tokenLink('lantern-keepers'));
  });

  it('prefills the fields from Settings', () => {
    useSettings.getState().setSharedRepo(REPO);
    renderShare();
    expect(screen.getByLabelText('Organization')).toHaveValue('lantern-keepers');
    expect(screen.getByLabelText('Repository')).toHaveValue('drowned-lantern');
    expect(screen.getByLabelText('Your GitHub token')).toHaveValue(TOKEN);
    expect(screen.getByText('Kept on this device only. Never exported or shared.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Create the token on GitHub/ })).toHaveAttribute('href', tokenLink('lantern-keepers'));
  });

  it('lists the switched-on imported books, and says what cloud saves do once they are set up', () => {
    mocks.sources = [
      source({ id: 'a', title: 'The Gloamwood Almanac' }),
      source({ id: 'b', title: 'Tides of the Drowned Coast', enabled: false }),
      source({ id: 'srd', title: 'System Reference Document 5.2.1', kind: 'builtin' }),
    ];
    const { unmount } = renderShare();
    expect(screen.getByText(/Book passages never go to GitHub: the shared copy holds pointers into each device's own Library\./)).toBeInTheDocument();
    expect(screen.getByText(/Copy each of these to the second device: Library → the book → ⋯ → Download book data/)).toBeInTheDocument();
    const books = screen.getByRole('list', { name: 'Books to copy' });
    expect(within(books).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['The Gloamwood Almanac']);
    expect(screen.queryByText(/Cloud saves leave a shared campaign alone/)).toBeNull();
    unmount();

    mocks.sources = [];
    useSettings.getState().updateGithubSync({ enabled: true, token: TOKEN, owner: 'lantern-keepers', repo: 'saves' });
    renderShare();
    expect(screen.queryByText(/Copy each of these to the second device/)).toBeNull();
    expect(
      screen.getByText(
        'Cloud saves leave a shared campaign alone: once shared, Sync stops saving this campaign, and the shared copy on GitHub keeps it instead.',
      ),
    ).toBeInTheDocument();
  });

  it('takes a pasted repository link, then checks the repository', async () => {
    const user = userEvent.setup();
    renderShare();
    await user.type(screen.getByLabelText('Repository'), 'https://github.com/lantern-keepers/drowned-lantern');
    await user.type(screen.getByLabelText('Your GitHub token'), TOKEN);
    expect(screen.getByLabelText('Organization')).toHaveValue('lantern-keepers');
    expect(screen.getByLabelText('Repository')).toHaveValue('drowned-lantern');

    mocks.testSharedRepo.mockResolvedValueOnce({ ok: true });
    await user.click(screen.getByRole('button', { name: 'Check the repository' }));
    expect(mocks.testSharedRepo).toHaveBeenCalledWith(REPO);
    expect(await screen.findByText('Private, and this token can write to it.')).toBeInTheDocument();

    mocks.testSharedRepo.mockResolvedValueOnce({ ok: false, error: 'GitHub refused this token: it may have expired.' });
    await user.click(screen.getByRole('button', { name: 'Check the repository' }));
    expect(await screen.findByText('GitHub refused this token: it may have expired.')).toBeInTheDocument();
    expect(screen.queryByText('Private, and this token can write to it.')).toBeNull();
    // Checking saves nothing.
    expect(useSettings.getState().sharedRepo).toBeNull();
  });

  it('shows a refusal inline and saves no token', async () => {
    const user = userEvent.setup();
    renderShare();
    expect(screen.getByText('You play Mira Voss on this device.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Organization'), 'lantern-keepers');
    await user.type(screen.getByLabelText('Repository'), 'drowned-lantern');
    await user.type(screen.getByLabelText('Your GitHub token'), TOKEN);

    mocks.shareCampaign.mockRejectedValueOnce(new Error('End this session first: a campaign starts playing on two devices with its next session.'));
    await user.click(screen.getByRole('button', { name: 'Share this campaign' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'End this session first: a campaign starts playing on two devices with its next session.',
    );
    expect(mocks.shareCampaign).toHaveBeenCalledWith('camp-1', REPO, 'char-1', expect.objectContaining({ sharedRepo: null }));
    expect(useSettings.getState().sharedRepo).toBeNull();

    mocks.shareCampaign.mockRejectedValueOnce(new Error('This campaign is already shared in lantern-keepers/drowned-lantern.'));
    await user.click(screen.getByRole('button', { name: 'Share this campaign' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('This campaign is already shared in lantern-keepers/drowned-lantern.'));
    expect(screen.getByRole('button', { name: 'Share this campaign' })).toBeEnabled();
  });

  it('shares as the hero picked, then shows the join link, focused, with Copy and the second player\'s steps', async () => {
    mocks.list = [summary(2)];
    const success = vi.spyOn(toast, 'success');
    const user = userEvent.setup();
    useSettings.getState().setSharedRepo(REPO);
    renderShare();
    const heroes = screen.getByRole('group', { name: 'Your hero on this device' });
    expect(within(heroes).getByRole('radio', { name: 'Mira Voss' })).toBeChecked();
    await user.click(within(heroes).getByRole('radio', { name: 'Linnet Corbie' }));

    const record = shareRecord({ seat: 'char-2' });
    mocks.shareCampaign.mockImplementationOnce(async () => {
      writeShare('camp-1', record);
      return record;
    });
    await user.click(screen.getByRole('button', { name: 'Share this campaign' }));
    expect(await screen.findByText('Shared. Send this link to the second player:')).toBeInTheDocument();
    expect(mocks.shareCampaign).toHaveBeenCalledWith('camp-1', REPO, 'char-2', expect.anything());
    expect(useSettings.getState().sharedRepo).toEqual(REPO);
    expect(screen.queryByRole('button', { name: 'Share this campaign' })).toBeNull();

    const link = joinLink({ owner: 'lantern-keepers', repo: 'drowned-lantern', branch: 'party-camp-1' }, appUrl());
    const field = screen.getByRole('textbox', { name: 'Join link' });
    expect(field).toHaveValue(link);
    expect(field).toHaveAttribute('readonly');
    expect(field).toHaveFocus();
    expect(screen.getByText('The link names the repository and the campaign. It never holds a token.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await navigator.clipboard.readText()).toBe(link);
    expect(success).toHaveBeenCalledWith('Link copied.');

    const steps = within(screen.getByRole('region', { name: 'Steps for the second player' })).getAllByRole('listitem');
    expect(steps.map((li) => li.textContent)).toEqual([
      'Accept the invitation to the organization (GitHub emails it).',
      'Make a token, signed in to GitHub as yourself, with this link: Create the token on GitHub. Under Repository access, pick Only select repositories → drowned-lantern, then Generate token. GitHub shows it only once: keep it in your password manager. If the organization asks for approval, the owner approves it.',
      "Have the Anthropic API key from the first player's workspace in Solo DM's Settings on your device (step 5 above).",
      'Import any books this campaign uses (the file from Download book data).',
      'Open the join link and pick or build your hero.',
    ]);
    expect(within(steps[1]).getByRole('link', { name: /Create the token on GitHub/ })).toHaveAttribute('href', tokenLink('lantern-keepers'));
    expect(screen.getByText(/Safari can clear a site's data after 7 days without a visit/)).toBeInTheDocument();
  });

  it("shows an already shared campaign's link without the form, unfocused; a failed copy says so", async () => {
    writeShare('camp-1', shareRecord());
    const failed = vi.spyOn(toast, 'error');
    const user = userEvent.setup();
    renderShare();
    const field = screen.getByRole('textbox', { name: 'Join link' });
    expect(field).not.toHaveFocus();
    expect(screen.queryByLabelText('Your GitHub token')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Share this campaign' })).toBeNull();

    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('denied'));
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(failed).toHaveBeenCalledWith('Could not copy the link.'));
  });

  it('says what to do about a damaged record', () => {
    localStorage.setItem('solo-dm:party:camp-1', '{"owner":');
    renderShare();
    expect(screen.getByText(DAMAGED_RECORD)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Share this campaign' })).toBeNull();
  });

  it('warns before sharing through another repository than the shared campaigns here use', async () => {
    useSettings.getState().setSharedRepo(REPO);
    writeShare('camp-9', shareRecord({ file: { ...shareRecord().file, campaignId: 'camp-9' }, branch: 'party-camp-9' }));
    const user = userEvent.setup();
    renderShare();
    expect(screen.queryByText(/This device plays its shared campaigns from/)).toBeNull();
    await user.clear(screen.getByLabelText('Repository'));
    await user.type(screen.getByLabelText('Repository'), 'salt-roads');
    expect(
      screen.getByText(
        "This device plays its shared campaigns from lantern-keepers/drowned-lantern. Sharing switches it to lantern-keepers/salt-roads, and the campaigns shared through lantern-keepers/drowned-lantern wait until you switch back: open a join link for lantern-keepers/drowned-lantern again (Share details on one of those campaigns' cards shows it).",
      ),
    ).toBeInTheDocument();
  });

  it('waits for the campaigns, and says so when the campaign is gone', () => {
    mocks.list = undefined;
    const { unmount } = renderShare();
    expect(screen.getByRole('status', { name: 'Opening the campaign…' })).toBeInTheDocument();
    unmount();
    mocks.list = [];
    renderShare();
    expect(screen.getByText('Campaign not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to your campaigns' })).toHaveAttribute('href', '/');
  });
});
