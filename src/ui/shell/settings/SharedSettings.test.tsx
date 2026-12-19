import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettings } from '@/state/settingsStore';
import { testSharedRepo } from '@/storage';
import { writeShare } from '@/storage/party/shareState';
import { sharedHead, shareRecord } from '@/test/fixtures';
import { DAMAGED_RECORD } from '../share/shareInfo';
import { autoCleanup, renderRoute } from '../testUtils';
import { SharedSettingsSection } from './SharedSettings';

vi.mock('@/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/storage')>()),
  testSharedRepo: vi.fn(),
}));

type Checked = Awaited<ReturnType<typeof testSharedRepo>>;

const REPO = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: 'github_pat_TEST_ONLY' };
const NEW_TOKEN = 'github_pat_NEW_TEST_ONLY';
const OK = 'Private, and this token can write to it.';
const READ_ONLY =
  'Your GitHub account can only read this repository. Ask the player who sent you the link to give you Write access.';

/** A promise the test settles. */
function deferred(): { promise: Promise<Checked>; resolve: (value: Checked) => void } {
  let resolve: (value: Checked) => void = () => {};
  const promise = new Promise<Checked>((settle) => (resolve = settle));
  return { promise, resolve };
}

const renderSection = () => renderRoute(<SharedSettingsSection />, { path: '/settings' });
const region = () => screen.getByRole('region', { name: 'Shared campaigns' });
const tokenField = () => screen.getByLabelText('Your GitHub token');
const saveButton = () => screen.getByRole('button', { name: 'Save' });
const checkButton = () => screen.getByRole('button', { name: 'Check the repository' });
const status = () => screen.getByRole('status');
/** The second shared campaign: another repository, no hero here yet. */
const saltRoads = () =>
  shareRecord({ repo: 'salt-roads', branch: 'party-camp-2', seat: null, file: sharedHead({ campaignId: 'camp-2', name: 'Salt Roads' }) });

autoCleanup();

beforeEach(() => {
  localStorage.clear();
  useSettings.getState().reset();
  vi.mocked(testSharedRepo).mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  localStorage.clear();
  useSettings.getState().reset();
});

describe('Settings → Shared campaigns (extras E3)', () => {
  it('renders nothing while this device holds no shared repository and no shared campaign', () => {
    renderSection();
    expect(screen.queryByRole('region', { name: 'Shared campaigns' })).not.toBeInTheDocument();
    expect(document.body.textContent).toBe('');
  });

  it('shows the repository and the saved token; typing saves nothing; Save and Check need a token', async () => {
    useSettings.getState().setSharedRepo(REPO);
    const user = userEvent.setup();
    renderSection();
    expect(within(region()).getByText('Repository: lantern-keepers/drowned-lantern')).toBeInTheDocument();
    expect(tokenField()).toHaveValue('github_pat_TEST_ONLY');
    expect(tokenField()).toHaveAttribute('type', 'password');
    expect(saveButton()).toBeEnabled();

    await user.clear(tokenField());
    expect(saveButton()).toBeDisabled();
    expect(checkButton()).toBeDisabled();
    await user.type(tokenField(), NEW_TOKEN);
    expect(useSettings.getState().sharedRepo).toEqual(REPO);
    expect(saveButton()).toBeEnabled();
    expect(checkButton()).toBeEnabled();
    expect(testSharedRepo).not.toHaveBeenCalled();
  });

  it('Save stores the trimmed token, says so, then checks the repository; Save keeps the focus', async () => {
    useSettings.getState().setSharedRepo(REPO);
    const check = deferred();
    vi.mocked(testSharedRepo).mockReturnValueOnce(check.promise);
    const user = userEvent.setup();
    renderSection();
    await user.clear(tokenField());
    await user.type(tokenField(), `  ${NEW_TOKEN}  `);
    await user.click(saveButton());

    const saved = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: NEW_TOKEN };
    expect(useSettings.getState().sharedRepo).toEqual(saved);
    expect(testSharedRepo).toHaveBeenCalledExactlyOnceWith(saved);
    expect(status()).toHaveTextContent('Saved on this device.');
    expect(status()).toHaveTextContent('Checking lantern-keepers/drowned-lantern…');
    expect(saveButton()).toBeEnabled();
    expect(saveButton()).toHaveFocus();
    // A press while the check runs is ignored.
    await user.click(saveButton());
    expect(testSharedRepo).toHaveBeenCalledOnce();

    await act(async () => check.resolve({ ok: true }));
    expect(status()).toHaveTextContent('Saved on this device.');
    expect(status()).toHaveTextContent(OK);
    expect(status()).not.toHaveTextContent('Checking');
    expect(saveButton()).toBeEnabled();
    expect(saveButton()).toHaveFocus();
    expect(tokenField()).toHaveValue(NEW_TOKEN);
  });

  it("a failing check after Save (Enter in the field) says it was saved, and gives the check's words", async () => {
    useSettings.getState().setSharedRepo(REPO);
    vi.mocked(testSharedRepo).mockResolvedValueOnce({ ok: false, error: READ_ONLY });
    const user = userEvent.setup();
    renderSection();
    await user.clear(tokenField());
    await user.type(tokenField(), `${NEW_TOKEN}{Enter}`);

    expect(useSettings.getState().sharedRepo).toEqual({ ...REPO, token: NEW_TOKEN });
    expect(await within(status()).findByText(READ_ONLY)).toBeInTheDocument();
    expect(status()).toHaveTextContent('Saved on this device.');
    expect(status()).not.toHaveTextContent(OK);
  });

  it('Check tests the typed token without saving it; an answer that arrives after more typing is not shown', async () => {
    useSettings.getState().setSharedRepo(REPO);
    const first = deferred();
    vi.mocked(testSharedRepo).mockReturnValueOnce(first.promise);
    const user = userEvent.setup();
    renderSection();
    await user.clear(tokenField());
    await user.type(tokenField(), NEW_TOKEN);
    await user.click(checkButton());
    expect(testSharedRepo).toHaveBeenCalledExactlyOnceWith({ ...REPO, token: NEW_TOKEN });
    expect(status()).toHaveTextContent('Checking lantern-keepers/drowned-lantern…');
    expect(status()).not.toHaveTextContent('Saved on this device.');
    expect(checkButton()).toHaveFocus();

    await user.type(tokenField(), 'X');
    await act(async () => first.resolve({ ok: true }));
    expect(status()).toBeEmptyDOMElement();

    await user.click(checkButton());
    expect(testSharedRepo).toHaveBeenLastCalledWith({ ...REPO, token: `${NEW_TOKEN}X` });
    expect(await within(status()).findByText(OK)).toBeInTheDocument();
    expect(status()).not.toHaveTextContent('Saved on this device.');
    expect(useSettings.getState().sharedRepo).toEqual(REPO);
  });

  it('follows a token saved elsewhere while the field is untouched, and drops an answer about the old one', async () => {
    useSettings.getState().setSharedRepo(REPO);
    const user = userEvent.setup();
    renderSection();
    await user.click(checkButton());
    expect(testSharedRepo).toHaveBeenCalledExactlyOnceWith(REPO);
    expect(await within(status()).findByText(OK)).toBeInTheDocument();

    // The table's token dialog, Join or another tab saves a new token.
    act(() => useSettings.getState().setSharedRepo({ ...REPO, token: NEW_TOKEN }));
    expect(tokenField()).toHaveValue(NEW_TOKEN);
    expect(status()).toBeEmptyDOMElement();
  });

  it("with shared campaigns and no saved token: the first readable record's repository, an empty field, waiting rows", () => {
    localStorage.setItem('solo-dm:party:camp-0', '{"owner":');
    writeShare('camp-1', shareRecord());
    writeShare('camp-2', saltRoads());
    renderSection();
    expect(within(region()).getByText('Repository: lantern-keepers/drowned-lantern')).toBeInTheDocument();
    expect(tokenField()).toHaveValue('');
    expect(saveButton()).toBeDisabled();
    expect(checkButton()).toBeDisabled();
    const rows = within(screen.getByRole('list', { name: 'Shared campaigns on this device' })).getAllByRole('listitem');
    expect(within(rows[1]).getByText("Add this device's GitHub token for lantern-keepers/drowned-lantern to play.")).toBeInTheDocument();
    expect(within(rows[2]).getByText("Add this device's GitHub token for lantern-keepers/salt-roads to play.")).toBeInTheDocument();
  });

  it('names each shared campaign by its record, says which need a token here, and marks a damaged record', () => {
    useSettings.getState().setSharedRepo(REPO);
    writeShare('camp-1', shareRecord());
    writeShare('camp-2', saltRoads());
    localStorage.setItem('solo-dm:party:camp-3', 'not a record');
    renderSection();
    const rows = within(screen.getByRole('list', { name: 'Shared campaigns on this device' })).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText('The Drowned Lantern · you play Mira Voss · lantern-keepers/drowned-lantern')).toBeInTheDocument();
    expect(within(rows[0]).queryByText(/GitHub token/)).not.toBeInTheDocument();
    expect(within(rows[1]).getByText('Salt Roads · no hero here yet · lantern-keepers/salt-roads')).toBeInTheDocument();
    expect(within(rows[1]).getByText("Add this device's GitHub token for lantern-keepers/salt-roads to play.")).toBeInTheDocument();
    expect(within(rows[2]).getByText('A shared campaign')).toBeInTheDocument();
    expect(within(rows[2]).getByText(DAMAGED_RECORD)).toBeInTheDocument();
    // The list has no buttons: each campaign's Home card has them.
    expect(within(screen.getByRole('list', { name: 'Shared campaigns on this device' })).queryByRole('button')).toBeNull();
  });

  it('says so when no shared campaign is on this device yet', () => {
    useSettings.getState().setSharedRepo(REPO);
    renderSection();
    expect(
      within(region()).getByText('No shared campaigns on this device yet. Share one from its card on the Home page, or open a join link.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('only a damaged record and no saved token: the list, with no repository and no token field', () => {
    localStorage.setItem('solo-dm:party:camp-3', 'not a record');
    renderSection();
    expect(within(region()).getByText('A shared campaign')).toBeInTheDocument();
    expect(within(region()).getByText(DAMAGED_RECORD)).toBeInTheDocument();
    expect(screen.queryByText(/^Repository:/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Your GitHub token')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('never shows the token: after Save and its check, no text node or attribute holds it but the token input', async () => {
    useSettings.getState().setSharedRepo(REPO);
    const user = userEvent.setup();
    renderSection();
    await user.clear(tokenField());
    await user.type(tokenField(), NEW_TOKEN);
    await user.click(saveButton());
    expect(await within(status()).findByText(OK)).toBeInTheDocument();

    expect(document.body.textContent).not.toContain(NEW_TOKEN);
    const input = tokenField();
    for (const element of document.body.querySelectorAll('*')) {
      if (element === input) continue;
      for (const attribute of element.attributes) expect(attribute.value).not.toContain(NEW_TOKEN);
    }
  });
});
