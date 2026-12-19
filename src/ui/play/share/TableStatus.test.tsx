/**
 * The shared table's status line (C4) above the composer, with the table's GitHub calls mocked: the live lead, each
 * row's button, "Update the token…" and "Answer here instead…" (C5). This device is 'device-a' (Mira Voss); the other
 * device is 'device-b' (Linnet Corbie). Invented owners and fake keys only.
 */
import '../testing/setup';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialDmStatus, useGame } from '@/state/gameStore';
import { useSettings } from '@/state/settingsStore';
import { closeSharedTable, TurnRefusal, useShare, type ShareView } from '@/state/shareStore';
import type { HeadTurn } from '@/storage/party/format';
import { sampleParty, samplePartyCampaign, sharedHead, shareRecord } from '@/test/fixtures';
import type { DmLogEntry } from '@/types';
import { toast } from '@/ui/components/toast';
import { setTitlePrefix } from '@/ui/shell/Page';
import { renderRoute } from '@/ui/shell/testUtils';
import { Composer } from '../composer/Composer';
import { resetDmMock } from '../testing/dmMock';
import { seedGame, seedShared } from '../testing/seed';
import { TableStatus } from './TableStatus';
import { takeOverBody } from './TakeOverDialog';

const mocks = vi.hoisted(() => ({ takeOver: vi.fn(), pollSoon: vi.fn() }));

vi.mock('@/dm', () => import('../testing/dmMock'));
vi.mock('@/images', () => import('../testing/imagesMock'));
vi.mock('@/ui/sheet/LevelUpDialog', () => ({ LevelUpDialog: () => null }));
vi.mock('@/state/shareStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/state/shareStore')>()),
  takeOver: mocks.takeOver,
  pollSoon: mocks.pollSoon,
}));

const HELD: HeadTurn = { device: 'device-b', kind: 'message', hero: 'char-2', words: 'I pick the lock.', at: 0 };
const MINUTE = 60_000;

/** The table with a session on, the record holding `turn`, seen `ago` ms ago, and the view's overrides. */
function renderTable(opts: { turn?: HeadTurn | null; ago?: number; view?: Partial<ShareView>; game?: Parameters<typeof seedGame>[0] } = {}) {
  const { turn = null, ago = 3 * MINUTE, view = {}, game = {} } = opts;
  const spies = seedGame({ campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty(), combat: null, log: [], ...game });
  seedShared(shareRecord({ file: sharedHead({ turn }), turnSeenAt: turn ? Date.now() - ago : null }), view);
  const utils = renderRoute(
    <>
      <TableStatus />
      <Composer />
    </>,
  );
  return { ...utils, spies, user: userEvent.setup() };
}

/** The lead's live region. */
const lead = () => document.querySelector<HTMLElement>('[aria-live="polite"]');

/** A browser's modal <dialog> (jsdom's moves no focus): close() gives focus back to the control that opened it. */
function emulateModalFocus(): void {
  const opener = new WeakMap<HTMLDialogElement, Element | null>();
  vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
    opener.set(this, document.activeElement);
    this.setAttribute('open', '');
  });
  vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function (this: HTMLDialogElement) {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    const back = opener.get(this);
    if (back instanceof HTMLElement && back.isConnected) back.focus();
    this.dispatchEvent(new Event('close'));
  });
}

beforeEach(() => {
  resetDmMock();
  localStorage.clear();
  localStorage.setItem('solo-dm:device-id', 'device-a');
  useSettings.setState({ apiKey: 'sk-ant-TEST-ONLY', mockMode: false });
  mocks.takeOver.mockReset().mockResolvedValue('done');
  mocks.pollSoon.mockReset();
});

afterEach(() => {
  closeSharedTable();
  localStorage.clear();
  sessionStorage.clear();
  useSettings.getState().reset();
  vi.restoreAllMocks();
});

describe('TableStatus', () => {
  it('shows nothing for a campaign that is not shared', () => {
    seedGame({ campaign: samplePartyCampaign(), party: sampleParty() });
    const { container } = renderRoute(<TableStatus />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says whose move it is in a polite live region, with no button', () => {
    renderTable();
    expect(lead()).toHaveTextContent(/^Either of you$/);
    expect(screen.queryByRole('button', { name: /…$/ })).not.toBeInTheDocument();
  });

  it('shows nothing while this device runs the DM: its activity bar does', () => {
    renderTable({ view: { runningHere: true } });
    expect(lead()).toHaveTextContent(/^$/);
  });

  it('shows the unsent words under a row without its own', () => {
    renderTable({ view: { unsent: true } });
    expect(screen.getByText("Your last move hasn't reached the other device yet: keep Solo DM open.")).toBeInTheDocument();
  });

  it.each([
    ['token', "GitHub refused this device's token: it may have expired."],
    ['noRepo', "Add this device's GitHub token for lantern-keepers/drowned-lantern to play."],
    ['access', "GitHub can't see lantern-keepers/drowned-lantern with this device's token."],
  ] as const)('"Update the token…" on the %s row opens the token dialog', async (kind, words) => {
    const { user } = renderTable({ view: { problem: { kind } } });
    expect(lead()).toHaveTextContent(words);
    await user.click(screen.getByRole('button', { name: 'Update the token…' }));
    const dialog = screen.getByRole('dialog', { name: 'Update your GitHub token' });
    expect(dialog).toHaveAccessibleDescription('Repository: lantern-keepers/drowned-lantern');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Update your GitHub token' })).not.toBeInTheDocument();
  });

  it('Try again polls at once', async () => {
    const { user } = renderTable({ view: { problem: { kind: 'offline' } } });
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mocks.pollSoon).toHaveBeenCalledOnce();
  });

  it('Add key opens Settings; Turn off the demo DM turns it off', async () => {
    useSettings.setState({ apiKey: '', mockMode: true });
    const { user } = renderTable();
    expect(lead()).toHaveTextContent('Add your Anthropic API key to play here.');
    await user.click(screen.getByRole('button', { name: 'Add key' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/settings');

    closeSharedTable();
    // Kept the way Settings keep it: the demo switch saves on top of what is stored.
    useSettings.getState().setApiKey('sk-ant-TEST-ONLY');
    useSettings.setState({ mockMode: true });
    renderTable();
    await user.click(screen.getByRole('button', { name: 'Turn off the demo DM' }));
    expect(useSettings.getState().mockMode).toBe(false);
    await waitFor(() => expect(lead()).toHaveTextContent(/^Either of you$/));
  });

  it("Bring Mira Voss back: the hero played here is back at the table", async () => {
    const campaign = samplePartyCampaign({ sessionCount: 2, party: [{ characterId: 'char-1', away: true }, { characterId: 'char-2' }] });
    const { user, spies } = renderTable({ game: { campaign } });
    expect(lead()).toHaveTextContent('Mira Voss is away.');
    await user.click(screen.getByRole('button', { name: 'Bring Mira Voss back' }));
    expect(spies.setAway).toHaveBeenCalledExactlyOnceWith('char-1', false);
  });

  it('Build your hero and Pick a hero go to the builder and the join page', async () => {
    const one = shareRecord({ seat: null, file: sharedHead({ heroes: [{ id: 'char-2', name: 'Linnet Corbie' }], seats: { 'device-b': 'char-2' } }) });
    const first = renderTable({ view: { problem: { kind: 'noSeat' }, record: one } });
    await first.user.click(screen.getByRole('button', { name: 'Build your hero' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/campaign/camp-1/character');
    first.unmount();

    const second = renderTable({ view: { problem: { kind: 'noSeat' }, record: shareRecord({ seat: null }) } });
    await second.user.click(screen.getByRole('button', { name: 'Pick a hero' }));
    expect(second.router.state.location.pathname).toBe('/join');
    expect(second.router.state.location.search).toBe('?owner=lantern-keepers&repo=drowned-lantern&branch=party-camp-1');
  });

  it('Open the Library, and Remove from this device… opens the Remove dialog', async () => {
    const gone = renderTable({ view: { problem: { kind: 'gone' } } });
    await gone.user.click(screen.getByRole('button', { name: 'Remove from this device…' }));
    expect(screen.getByRole('dialog', { name: 'Remove “The Drowned Lantern” from this device?' })).toBeInTheDocument();
    gone.unmount();

    const { user } = renderTable({ view: { problem: { kind: 'books', books: [] } } });
    await user.click(screen.getByRole('button', { name: 'Open the Library' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/library');
  });
});

describe("the tab's title while the tab is hidden (extras E1)", () => {
  /** The DM's narration that gives Mira Voss (played here) the move. */
  const miraNext: DmLogEntry = {
    id: 'log-dm-1',
    campaignId: 'camp-1',
    sessionId: 'sess-1',
    seq: 1,
    createdAt: 1,
    kind: 'dm',
    text: 'The door creaks.',
    next: 'Mira Voss',
  };

  beforeEach(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  });
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(document, 'visibilityState');
    setTitlePrefix('');
  });

  it('starts with "(Your move) " when the move is a hero played here', () => {
    renderTable({ game: { log: [miraNext] } });
    expect(lead()).toHaveTextContent(/^Your move$/);
    expect(document.title).toMatch(/^\(Your move\) /);
  });

  it('says nothing while either of you can move', () => {
    renderTable();
    expect(lead()).toHaveTextContent(/^Either of you$/);
    expect(document.title).not.toMatch(/^\(Your/);
  });

  it('starts with "(Your move) " while the DM here waits for this player', () => {
    renderTable({ game: { dm: { ...initialDmStatus, phase: 'waiting-player' } } });
    expect(document.title).toMatch(/^\(Your move\) /);
  });
});

describe('Answer here instead…', () => {
  it('confirms first, then takes the turn over and moves the focus to the message box', async () => {
    emulateModalFocus();
    const { user } = renderTable({ turn: HELD });
    expect(lead()).toHaveTextContent('The DM is answering Linnet Corbie: “I pick the lock.”');
    expect(screen.getByText('started 3 minutes ago')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Answer here instead…' }));
    const dialog = screen.getByRole('dialog', { name: 'Answer here instead?' });
    expect(within(dialog).getByText(takeOverBody('Linnet Corbie'))).toBeInTheDocument();
    expect(takeOverBody('Linnet Corbie')).toBe(
      "The DM's unfinished answer to Linnet Corbie, and any rolls in it, will be dropped. Linnet Corbie's words go back " +
        "to the message box on Linnet Corbie's device. Nothing is answered until you send a message here.",
    );
    expect(within(dialog).getByText('“I pick the lock.”')).toBeInTheDocument();
    expect(within(dialog).getByText('started 3 minutes ago')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Keep waiting' }));
    expect(screen.queryByRole('dialog', { name: 'Answer here instead?' })).not.toBeInTheDocument();
    expect(mocks.takeOver).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Answer here instead…' }));
    await user.click(screen.getByRole('button', { name: 'Answer here' }));
    expect(mocks.takeOver).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'What does Mira Voss do?' })).toHaveFocus());
    expect(screen.queryByRole('dialog', { name: 'Answer here instead?' })).not.toBeInTheDocument();
  });

  it('is the primary button after 5 minutes, when the other device may have stopped', () => {
    renderTable({ turn: HELD, ago: 5 * MINUTE });
    expect(screen.getByText("started 5 minutes ago · Linnet Corbie's device may have stopped.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Answer here instead…' }).className).toMatch(/bg-accent/);
  });

  it("names nobody for a turn without a hero, and an 'arrived' answer moves no focus", async () => {
    mocks.takeOver.mockResolvedValue('arrived');
    const { user } = renderTable({ turn: { ...HELD, kind: 'other', hero: null, words: '', device: 'device-c' } });
    expect(lead()).toHaveTextContent('The DM is busy on the other device.');
    await user.click(screen.getByRole('button', { name: 'Answer here instead…' }));
    const dialog = screen.getByRole('dialog', { name: 'Answer here instead?' });
    expect(
      within(dialog).getByText(
        "The DM's unfinished answer on the other device, and any rolls in it, will be dropped. Nothing is answered until " +
          'you send a message here.',
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole('figure')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Answer here' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Answer here instead?' })).not.toBeInTheDocument());
    expect(screen.getByRole('textbox', { name: 'What does Mira Voss do?' })).not.toHaveFocus();
  });

  it.each([
    ['another turn', { kind: 'other' }, "The DM is busy on Linnet Corbie's device."],
    ['an X-card', { kind: 'xcard' }, 'The DM is answering an X-card.'],
  ] as const)("names nobody for %s of the seated device: no hero's words go back", async (_what, turn, words) => {
    const { user } = renderTable({ turn: { ...HELD, ...turn, hero: null, words: '' } });
    expect(lead()).toHaveTextContent(words);
    await user.click(screen.getByRole('button', { name: 'Answer here instead…' }));
    const dialog = screen.getByRole('dialog', { name: 'Answer here instead?' });
    expect(within(dialog).getByText(takeOverBody(null))).toBeInTheDocument();
    expect(within(dialog).queryByText(/Linnet Corbie/)).not.toBeInTheDocument();
  });

  it('toasts a refusal and keeps the dialog open', async () => {
    const errorToast = vi.spyOn(toast, 'error');
    mocks.takeOver.mockRejectedValue(new TurnRefusal("You're offline. You can read; playing needs a connection."));
    const { user } = renderTable({ turn: HELD });
    await user.click(screen.getByRole('button', { name: 'Answer here instead…' }));
    await user.click(screen.getByRole('button', { name: 'Answer here' }));
    await waitFor(() => expect(errorToast).toHaveBeenCalledWith("You're offline. You can read; playing needs a connection."));
    expect(screen.getByRole('dialog', { name: 'Answer here instead?' })).toBeInTheDocument();
  });

  it('goes with its turn: the answer arriving closes it, and a later turn needs a new press', async () => {
    const { user } = renderTable({ turn: HELD });
    await user.click(screen.getByRole('button', { name: 'Answer here instead…' }));
    expect(screen.getByRole('dialog', { name: 'Answer here instead?' })).toBeInTheDocument();

    act(() => useShare.setState({ record: shareRecord() }));
    expect(screen.queryByRole('dialog', { name: 'Answer here instead?' })).not.toBeInTheDocument();
    act(() => useShare.setState({ record: shareRecord({ file: sharedHead({ turn: { ...HELD, at: 1 } }), turnSeenAt: Date.now() }) }));
    expect(screen.queryByRole('dialog', { name: 'Answer here instead?' })).not.toBeInTheDocument();
    expect(useGame.getState().campaignId).toBe('camp-1');
  });
});
