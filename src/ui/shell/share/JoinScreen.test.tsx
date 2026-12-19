/**
 * The Join page (C3), with storage and the shared table mocked: the link field, each failure's words, the book rows and
 * the disabled Join, a campaign of this device's own, the repository-switch warning, the seat picker's replace dialog
 * and claimSeat, and Build during a session. This device is 'device-c'; invented owners and fake tokens only.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettings } from '@/state/settingsStore';
import type { BookCheck, HeadFile, JoinPreview } from '@/storage';
import { cantSeeSharedRepo, JOIN_READ_ONLY_ERROR, JOIN_TOKEN_ERROR } from '@/storage/githubSync';
import { ownCopyOpen, ownCopyRefusal } from '@/storage/party/share';
import { writeShare } from '@/storage/party/shareState';
import { sharedHead, shareRecord } from '@/test/fixtures';
import { autoCleanup, installDialogPolyfill, renderRoute } from '../testUtils';
import { JoinScreen, ownCopyNote } from './JoinScreen';
import { tokenLink } from './joinLink';

const mocks = vi.hoisted(() => ({ joinPreview: vi.fn(), completeJoin: vi.fn(), claimSeat: vi.fn() }));

vi.mock('@/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/storage')>()),
  joinPreview: mocks.joinPreview,
  completeJoin: mocks.completeJoin,
}));
vi.mock('@/state/shareStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/state/shareStore')>()),
  claimSeat: mocks.claimSeat,
}));

const TOKEN = 'github_pat_TEST_ONLY';
const REPO = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: TOKEN };
const LINK_QUERY = 'owner=lantern-keepers&repo=drowned-lantern&branch=party-camp-1';

function preview(overrides: Partial<JoinPreview> = {}, head: Partial<HeadFile> = {}): JoinPreview {
  return {
    repo: REPO,
    branch: 'party-camp-1',
    commit: 'c'.repeat(40),
    file: sharedHead({ seats: { 'device-a': 'char-1' }, ...head }),
    books: [],
    existing: 'none',
    localName: null,
    ...overrides,
  };
}

const book = (title: string, state: BookCheck['state']): BookCheck => ({
  book: { id: `copy-${title.length}`, fingerprint: 'f'.repeat(16), title, from: 'device-a' },
  state,
});

const renderJoin = (query = LINK_QUERY) => renderRoute(<JoinScreen />, { path: '/join', at: query ? `/join?${query}` : '/join' });

/** Type the token and look the campaign up (the preview resolves `result`). */
async function lookUp(user: ReturnType<typeof userEvent.setup>, result: JoinPreview) {
  mocks.joinPreview.mockResolvedValueOnce(result);
  await user.type(screen.getByLabelText('Your GitHub token'), TOKEN);
  await user.click(screen.getByRole('button', { name: 'Look up the campaign' }));
  await screen.findByRole('heading', { level: 2, name: result.file.name });
}

autoCleanup();
beforeEach(() => {
  installDialogPolyfill();
  localStorage.clear();
  localStorage.setItem('solo-dm:device-id', 'device-c');
  useSettings.getState().reset();
  mocks.joinPreview.mockReset();
  mocks.completeJoin.mockReset().mockResolvedValue('camp-1');
  mocks.claimSeat.mockReset().mockResolvedValue(undefined);
});

describe('JoinScreen', () => {
  it('takes a pasted join link when the address has none', async () => {
    const user = userEvent.setup();
    const { router } = renderJoin('');
    expect(screen.getByRole('heading', { level: 1, name: 'Join a shared campaign' })).toBeInTheDocument();
    const field = screen.getByLabelText('Join link');
    expect(field).toHaveAccessibleDescription('Copied from the Share page on the other device.');
    await user.type(field, 'https://github.com/lantern-keepers/drowned-lantern');
    expect(screen.queryByText(/^Repository:/)).toBeNull();

    await user.clear(field);
    await user.click(field);
    await user.paste(`https://example.test/solo-dm/#/join?${LINK_QUERY}`);
    expect(await screen.findByText('Repository: lantern-keepers/drowned-lantern')).toBeInTheDocument();
    expect(router.state.location.search).toBe(`?${LINK_QUERY}`);
    expect(screen.queryByLabelText('Join link')).toBeNull();
    expect(screen.getByLabelText('Your GitHub token')).toHaveFocus();
  });

  it('asks for a token with the link to make one, and shows each failure in its words', async () => {
    const user = userEvent.setup();
    renderJoin();
    expect(screen.getByText('Repository: lantern-keepers/drowned-lantern')).toBeInTheDocument();
    const token = screen.getByLabelText('Your GitHub token');
    expect(token).toHaveAccessibleDescription(
      'Signed in to GitHub as yourself, make one with this link: Create the token on GitHub. Under Repository access, pick Only select repositories → drowned-lantern. Kept on this device only.',
    );
    expect(screen.getByRole('link', { name: /Create the token on GitHub/ })).toHaveAttribute('href', tokenLink('lantern-keepers'));
    const lookUpButton = screen.getByRole('button', { name: 'Look up the campaign' });
    expect(lookUpButton).toBeDisabled();
    await user.type(token, `  ${TOKEN} `);

    for (const words of [
      cantSeeSharedRepo(REPO),
      JOIN_READ_ONLY_ERROR,
      JOIN_TOKEN_ERROR,
      'No shared campaign with that link in lantern-keepers/drowned-lantern.',
    ]) {
      mocks.joinPreview.mockRejectedValueOnce(new Error(words));
      await user.click(lookUpButton);
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(words));
    }
    expect(mocks.joinPreview).toHaveBeenLastCalledWith(REPO, 'party-camp-1');
    // The token is saved only once a lookup works.
    expect(useSettings.getState().sharedRepo).toBeNull();
    expect(token).toHaveValue(`  ${TOKEN} `);
  });

  it('saves the token once the lookup works, then lists the heroes and the books, with Join off until every book is here', async () => {
    const user = userEvent.setup();
    renderJoin();
    await lookUp(
      user,
      preview({
        books: [book('Tides of the Drowned Coast', 'here'), book('The Gloamwood Almanac', 'missing'), book('Salt Road Ballads', 'different')],
      }),
    );
    expect(useSettings.getState().sharedRepo).toEqual(REPO);
    expect(screen.queryByLabelText('Your GitHub token')).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'The Drowned Lantern' })).toHaveFocus();

    const heroes = within(screen.getByRole('list', { name: 'Heroes' })).getAllByRole('listitem');
    expect(heroes.map((li) => li.textContent)).toEqual([
      'Mira Voss · played on the other device',
      'Linnet Corbie · not played on any device yet',
    ]);
    const books = within(screen.getByRole('list', { name: 'Books' })).getAllByRole('listitem');
    expect(books.map((li) => li.textContent)).toEqual([
      '“Tides of the Drowned Coast” · on this device',
      "“The Gloamwood Almanac” isn't in this device's Library.",
      "This device's copy of “Salt Road Ballads” isn't the one this campaign uses.",
    ]);
    expect(
      screen.getByText(
        'On the device that has the book: Library → the book → ⋯ → Download book data. Bring the file to this device yourself and import it in the Library. Book text never goes to GitHub: each device fills it in from its own Library.',
      ),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: /Play Linnet Corbie here/ }));
    expect(screen.getByRole('button', { name: 'Join' })).toBeDisabled();

    mocks.joinPreview.mockResolvedValueOnce(preview({ books: [book('Tides of the Drowned Coast', 'here')] }));
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull());
    expect(mocks.joinPreview).toHaveBeenLastCalledWith(REPO, 'party-camp-1');
    expect(screen.getByRole('button', { name: 'Join' })).toBeEnabled();
  });

  it("asks before replacing this device's own copy, then joins over it", async () => {
    const user = userEvent.setup();
    renderJoin();
    const result = preview({ existing: 'solo', localName: 'The Drowned Lantern (my copy)' });
    await lookUp(user, result);
    const note = ownCopyNote('The Drowned Lantern (my copy)');
    expect(note).toBe(
      "This device already has “The Drowned Lantern (my copy)” as a campaign of its own. Joining deletes this device's copy (its heroes, sessions, journal and log) and stores the shared copy in its place. This can't be undone: to keep your copy, export it or duplicate it on the Home page first. The pictures of your copy stay in this device's Gallery until you remove the campaign.",
    );
    expect(screen.getByText(note)).toBeInTheDocument();
    const consent = screen.getByRole('checkbox', { name: "Replace this device's copy" });
    expect(consent).toHaveAccessibleDescription(note);
    expect(consent).not.toBeChecked();
    expect(screen.getByRole('group', { name: 'Which hero do you play on this device?' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();

    await user.click(screen.getByRole('radio', { name: /Play Linnet Corbie here/ }));
    const joinButton = screen.getByRole('button', { name: 'Join' });
    expect(joinButton).toBeDisabled();
    act(() => consent.focus());
    await user.keyboard(' ');
    expect(consent).toBeChecked();
    expect(joinButton).toBeEnabled();
    await user.click(joinButton);
    expect(await screen.findByTestId('location')).toHaveTextContent('/play/camp-1');
    expect(mocks.completeJoin).toHaveBeenCalledWith(result, { replaceOwn: true });
    expect(mocks.claimSeat).toHaveBeenCalledWith('camp-1', { hero: 'char-2', replace: false });
  });

  it('keeps Join on with the words of a replace that failed', async () => {
    const words = ownCopyOpen('The Drowned Lantern (my copy)');
    mocks.completeJoin.mockRejectedValueOnce(new Error(words));
    const user = userEvent.setup();
    renderJoin();
    await lookUp(user, preview({ existing: 'solo', localName: 'The Drowned Lantern (my copy)' }));
    await user.click(screen.getByRole('radio', { name: /Play Linnet Corbie here/ }));
    await user.click(screen.getByRole('checkbox', { name: "Replace this device's copy" }));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(screen.getByRole('button', { name: 'Join' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: "Replace this device's copy" })).toBeChecked();
    expect(mocks.claimSeat).not.toHaveBeenCalled();
  });

  it('holds the consent as it is while Join runs, and frees it, still ticked, when the replace fails', async () => {
    // Unticking can't stop a replace that has started, so the box can't change until Join ends.
    let fail: (error: Error) => void = () => {};
    mocks.completeJoin.mockReturnValueOnce(new Promise<string>((_, reject) => (fail = reject)));
    const user = userEvent.setup();
    renderJoin();
    await lookUp(user, preview({ existing: 'solo', localName: 'The Drowned Lantern (my copy)' }));
    await user.click(screen.getByRole('radio', { name: /Play Linnet Corbie here/ }));
    const consent = screen.getByRole('checkbox', { name: "Replace this device's copy" });
    await user.click(consent);
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(mocks.completeJoin).toHaveBeenCalledTimes(1);
    expect(consent).toBeDisabled();
    act(() => consent.focus());
    await user.keyboard(' ');
    expect(consent).toBeChecked();

    const words = ownCopyOpen('The Drowned Lantern (my copy)');
    await act(async () => fail(new Error(words)));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(consent).toBeEnabled();
    expect(consent).toBeChecked();
    expect(screen.getByRole('button', { name: 'Join' })).toBeEnabled();
  });

  it('drops the consent once the copy is replaced, and a retry takes the seat without joining again', async () => {
    mocks.claimSeat.mockRejectedValueOnce(new Error('The DM is answering right now. Try again when that answer arrives.'));
    const user = userEvent.setup();
    renderJoin();
    await lookUp(user, preview({ existing: 'solo', localName: 'The Drowned Lantern (my copy)' }));
    await user.click(screen.getByRole('radio', { name: /Play Linnet Corbie here/ }));
    await user.click(screen.getByRole('checkbox', { name: "Replace this device's copy" }));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The DM is answering right now. Try again when that answer arrives.');
    expect(screen.queryByRole('checkbox', { name: "Replace this device's copy" })).toBeNull();
    expect(screen.queryByText(ownCopyNote('The Drowned Lantern (my copy)'))).toBeNull();
    expect(screen.getByRole('button', { name: 'Join' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByTestId('location')).toHaveTextContent('/play/camp-1');
    expect(mocks.completeJoin).toHaveBeenCalledTimes(1);
    expect(mocks.claimSeat).toHaveBeenCalledTimes(2);
  });

  it('asks afresh when a new lookup finds an own copy that Join refused', async () => {
    mocks.completeJoin.mockRejectedValueOnce(new Error(ownCopyRefusal('My Lantern')));
    const user = userEvent.setup();
    renderJoin();
    const result = preview();
    await lookUp(user, result);
    await user.click(screen.getByRole('radio', { name: /Play Linnet Corbie here/ }));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(ownCopyRefusal('My Lantern'));
    expect(mocks.completeJoin).toHaveBeenCalledWith(result);

    // The same commit, now with this device's own copy.
    mocks.joinPreview.mockResolvedValueOnce(preview({ existing: 'solo', localName: 'My Lantern' }));
    await user.click(screen.getByRole('button', { name: 'Look up the campaign' }));
    const consent = await screen.findByRole('checkbox', { name: "Replace this device's copy" });
    expect(consent).not.toBeChecked();
    expect(consent).toHaveAccessibleDescription(ownCopyNote('My Lantern'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Join' })).toBeDisabled();
  });

  it('warns that joining switches the repository only while a shared campaign here uses the old one', async () => {
    useSettings.getState().setSharedRepo({ owner: 'lantern-keepers', repo: 'salt-roads', token: TOKEN });
    const { unmount } = renderJoin();
    expect(screen.getByLabelText('Your GitHub token')).toBeInTheDocument();
    expect(screen.queryByText(/This device plays its shared campaigns from/)).toBeNull();
    unmount();

    writeShare('camp-9', shareRecord({ repo: 'salt-roads', branch: 'party-camp-9', file: sharedHead({ campaignId: 'camp-9' }) }));
    const second = renderJoin();
    expect(
      screen.getByText(
        "This device plays its shared campaigns from lantern-keepers/salt-roads. Joining switches it to lantern-keepers/drowned-lantern, and the campaigns shared through lantern-keepers/salt-roads wait until you switch back: open a join link for lantern-keepers/salt-roads again (Share details on one of those campaigns' cards shows it).",
      ),
    ).toBeInTheDocument();
    second.unmount();

    // Settings hold this repository's token: no field, no warning.
    useSettings.getState().setSharedRepo(REPO);
    renderJoin();
    expect(screen.queryByLabelText('Your GitHub token')).toBeNull();
    expect(screen.queryByText(/This device plays its shared campaigns from/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Look up the campaign' })).toBeEnabled();
  });

  it("asks for a new token when this device's saved one fails the lookup", async () => {
    useSettings.getState().setSharedRepo({ ...REPO, token: 'github_pat_TEST_ONLY_OLD' });
    const user = userEvent.setup();
    renderJoin();
    expect(screen.queryByLabelText('Your GitHub token')).toBeNull();
    mocks.joinPreview.mockRejectedValueOnce(new Error(JOIN_TOKEN_ERROR));
    await user.click(screen.getByRole('button', { name: 'Look up the campaign' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(JOIN_TOKEN_ERROR);
    expect(mocks.joinPreview).toHaveBeenLastCalledWith({ ...REPO, token: 'github_pat_TEST_ONLY_OLD' }, 'party-camp-1');

    await lookUp(user, preview());
    expect(mocks.joinPreview).toHaveBeenLastCalledWith(REPO, 'party-camp-1');
    expect(useSettings.getState().sharedRepo).toEqual(REPO);
    expect(screen.queryByLabelText('Your GitHub token')).toBeNull();
  });

  it('asks before playing a hero the other device plays, then joins and takes the seat with replace', async () => {
    const user = userEvent.setup();
    renderJoin();
    const result = preview();
    await lookUp(user, result);
    const picker = screen.getByRole('group', { name: 'Which hero do you play on this device?' });
    const mira = within(picker).getByRole('radio', { name: /Play Mira Voss here/ });
    expect(mira).toHaveAccessibleName(/Mira Voss is played on the other device\./);

    await user.click(mira);
    const dialog = screen.getByRole('dialog', { name: 'Play Mira Voss here instead?' });
    expect(dialog).toHaveTextContent(
      "The other device stops playing Mira Voss until its player joins again. (If this device's data was cleared, that other device was this one.)",
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(mira).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Join' })).toBeDisabled();

    await user.click(mira);
    await user.click(within(screen.getByRole('dialog', { name: 'Play Mira Voss here instead?' })).getByRole('button', { name: 'Play Mira Voss here' }));
    expect(mira).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByTestId('location')).toHaveTextContent('/play/camp-1');
    expect(mocks.completeJoin).toHaveBeenCalledWith(result);
    expect(mocks.claimSeat).toHaveBeenCalledWith('camp-1', { hero: 'char-1', replace: true });
  });

  it("stays on the page with claimSeat's words, and a retry takes the seat without joining again", async () => {
    const user = userEvent.setup();
    renderJoin();
    await lookUp(user, preview());
    await user.click(screen.getByRole('radio', { name: /Play Linnet Corbie here/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    mocks.claimSeat.mockRejectedValueOnce(new Error('The DM is answering right now. Try again when that answer arrives.'));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The DM is answering right now. Try again when that answer arrives.');
    expect(mocks.claimSeat).toHaveBeenCalledWith('camp-1', { hero: 'char-2', replace: false });

    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByTestId('location')).toHaveTextContent('/play/camp-1');
    expect(mocks.completeJoin).toHaveBeenCalledTimes(1);
    expect(mocks.claimSeat).toHaveBeenCalledTimes(2);
  });

  it('goes straight to the seat for a campaign joined here already', async () => {
    const user = userEvent.setup();
    renderJoin();
    await lookUp(user, preview({ existing: 'shared' }, { seats: { 'device-a': 'char-1', 'device-c': 'char-2' } }));
    expect(screen.getByText("You've joined this campaign on this device. Pick the hero you play here.")).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Heroes' })).getAllByRole('listitem')[1]).toHaveTextContent(
      'Linnet Corbie · played on this device',
    );
    await user.click(screen.getByRole('radio', { name: /Play Linnet Corbie here/ }));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByTestId('location')).toHaveTextContent('/play/camp-1');
    expect(mocks.completeJoin).not.toHaveBeenCalled();
    expect(mocks.claimSeat).toHaveBeenCalledWith('camp-1', { hero: 'char-2', replace: false });
  });

  it('offers Build a new hero while the campaign has one hero, disabled during a session', async () => {
    const user = userEvent.setup();
    const { unmount } = renderJoin();
    const oneHero = { heroes: [{ id: 'char-1', name: 'Mira Voss' }], seats: { 'device-a': 'char-1' } };
    await lookUp(user, preview({}, { ...oneHero, live: { sessionId: 'sess-1', turns: [1] } }));
    const build = screen.getByRole('radio', { name: /Build a new hero/ });
    expect(build).toBeDisabled();
    expect(build).toHaveAccessibleName(/Wait for the session to end: a new hero joins between sessions\./);
    unmount();

    // The first lookup saved the token: start again without it.
    useSettings.getState().reset();
    const { router } = renderJoin();
    await lookUp(user, preview({}, oneHero));
    await user.click(screen.getByRole('radio', { name: /Build a new hero/ }));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/campaign/camp-1/character'));
    expect(router.state.location.search).toBe('?seat=2&join=1');
    expect(mocks.completeJoin).toHaveBeenCalledTimes(1);
    expect(mocks.claimSeat).not.toHaveBeenCalled();
  });

  it('offers no Build when the campaign has two heroes', async () => {
    const user = userEvent.setup();
    renderJoin();
    await lookUp(user, preview());
    expect(screen.queryByRole('radio', { name: /Build a new hero/ })).toBeNull();
  });
});
