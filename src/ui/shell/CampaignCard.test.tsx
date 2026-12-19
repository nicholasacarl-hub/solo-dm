import { StrictMode } from 'react';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_BUILD } from '@/lib/build';
import { useSettings } from '@/state/settingsStore';
import type { CampaignSummary } from '@/storage';
import type { HeadFile } from '@/storage/party/format';
import { resetGithubLog } from '@/storage/party/githubLog';
import { DEVICE_ID_KEY, isSharedCampaign, writeShare } from '@/storage/party/shareState';
import { createFakeGithub, type FakeGithub } from '@/test/fakeGithub';
import { sampleCampaign, sampleCharacter, sharedHead, shareRecord } from '@/test/fixtures';
import type { Campaign } from '@/types';
import { toast } from '@/ui/components/toast';
import { tableDraftKey } from '@/ui/play/share/tableDraft';
import { CampaignCard, exportMessage } from './CampaignCard';
import { CARD_FAILED, CARD_UPDATE } from './share/cardStatus';
import { forgetLooks, LOOK_GAP_MS } from './share/useCardStatus';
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

describe('the status of a shared campaign (extras E1)', () => {
  const live = { sessionId: 'sess-1', turns: [] };
  const BRANCH = 'party-camp-1';
  const POLL = '/repos/lantern-keepers/drowned-lantern/commits/party-camp-1';
  let fake: FakeGithub;

  const renderCard = (campaign: Partial<Campaign> = {}, strict = false) => {
    const card = <CampaignCard summary={{ campaign: sampleCampaign(campaign), character: sampleCharacter(), level: 3 }} onDelete={vi.fn()} />;
    return renderRoute(strict ? <StrictMode>{card}</StrictMode> : card, { path: '/' });
  };
  /** A head on the branch, as the other device pushes it; returns its commit. */
  const pushHead = (head: Partial<HeadFile> = {}) =>
    fake.push(BRANCH, { 'party/head.json': JSON.stringify(sharedHead({ live, ...head })) });
  /** This device's record of the branch's first head. */
  const share = (head: Partial<HeadFile> = {}) => {
    const first = pushHead(head);
    writeShare('camp-1', shareRecord({ head: first, file: sharedHead({ live, ...head }) }));
    return first;
  };
  const sent = () => fake.requests.map((r) => `${r.method} ${r.path}`);
  const continueLink = () => screen.getByRole('link', { name: 'Continue The Drowned Lantern' });

  beforeEach(() => {
    installDialogPolyfill();
    localStorage.clear();
    useSettings.getState().reset();
    fake = createFakeGithub('lantern-keepers', 'drowned-lantern');
    vi.stubGlobal('fetch', fake.fetch);
    resetGithubLog();
    forgetLooks();
    localStorage.setItem(DEVICE_ID_KEY, 'device-a');
    useSettings.getState().setSharedRepo({ owner: 'lantern-keepers', repo: 'drowned-lantern', token: 'github_pat_TEST_ONLY' });
  });
  afterEach(() => {
    // Unmount (which aborts a look) before the real fetch comes back.
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shows the record's move at once, then the newer move a look finds on GitHub", async () => {
    const first = share({ next: 'char-2' });
    const second = pushHead({ seq: 2, by: 'device-b', next: 'char-1' });
    renderCard();
    expect(screen.getByRole('status')).toHaveTextContent("Linnet Corbie's move");
    expect(await screen.findByText('Your move')).toBeInTheDocument();
    expect(screen.getByRole('status').textContent).toBe('The Drowned Lantern: Your move');
    expect(continueLink()).toHaveAccessibleDescription('Your move');
    expect(sent()).toEqual([`GET ${POLL}`, `GET /repos/lantern-keepers/drowned-lantern/contents/party/head.json?ref=${second}`]);
    expect(fake.requests[0].headers['if-none-match']).toBe(`"${first}"`);
  });

  it('polls once in StrictMode', async () => {
    share({ next: 'char-2' });
    pushHead({ seq: 2, by: 'device-b', next: 'char-1' });
    renderCard({}, true);
    expect(await screen.findByText('Your move')).toBeInTheDocument();
    expect(sent().filter((r) => r === `GET ${POLL}`)).toHaveLength(1);
  });

  it('looks no more for a save of another setting or a focus within 30 s, and again after', async () => {
    share({ next: 'char-2' });
    const second = pushHead({ seq: 2, by: 'device-b', next: 'char-1' });
    renderCard();
    act(() => useSettings.getState().update({ theme: 'dark' }));
    expect(await screen.findByText('Your move')).toBeInTheDocument();
    expect(fake.requests).toHaveLength(2);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => {});
    expect(fake.requests).toHaveLength(2);

    // 30 s on, focus looks again, against the newer head this tab saw.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + LOOK_GAP_MS);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(fake.requests).toHaveLength(3));
    expect(fake.requests[2]).toMatchObject({ method: 'GET', path: POLL, headers: { 'if-none-match': `"${second}"` } });
    await act(async () => {});
    expect(screen.getByRole('status')).toHaveTextContent('Your move');
  });

  it("can't see the latest move when GitHub finds no branch for the token", async () => {
    share({ next: 'char-2' });
    fake.failNext(/commits\/party-camp-1$/, { status: 404 });
    renderCard();
    expect(await screen.findByText(CARD_FAILED)).toBeInTheDocument();
    expect(CARD_FAILED).toBe("Can't see the latest move: Continue to see why.");
  });

  it('offers a reload for a head from a newer build', async () => {
    share({ next: 'char-2' });
    pushHead({ seq: 2, by: 'device-b', app: { run: (APP_BUILD.run ?? 0) + 1, sha: 'newer' } });
    renderCard();
    expect(await screen.findByText(CARD_UPDATE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload to update' })).toBeInTheDocument();
  });

  it("can't see the latest move at once without a token, and sends nothing", async () => {
    share({ next: 'char-2' });
    useSettings.getState().setSharedRepo(null);
    renderCard();
    expect(screen.getByRole('status')).toHaveTextContent(CARD_FAILED);
    await act(async () => {});
    expect(fake.requests).toEqual([]);
  });

  it('waits for the second hero in the status, not in the line from the campaign row', async () => {
    share({ heroes: [{ id: 'char-1', name: 'Mira Voss' }], seats: { 'device-a': 'char-1' } });
    renderCard({ party: [{ characterId: 'char-1' }] });
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for the second player to build a hero.');
    expect(screen.queryByText('Second hero not built yet')).toBeNull();
    await waitFor(() => expect(fake.requests).toHaveLength(1));
    await act(async () => {});
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for the second player to build a hero.');
  });

  it('gives a campaign that is not shared no status and sends nothing', async () => {
    renderCard();
    expect(screen.queryByRole('status')).toBeNull();
    expect(continueLink()).not.toHaveAttribute('aria-describedby');
    await act(async () => {});
    expect(fake.requests).toEqual([]);
  });
});
