import './testing/setup';
import { StrictMode } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { dm } from '@/dm';
import { initialDmStatus, useGame } from '@/state/gameStore';
import { closeSharedTable, openSharedTable, useShare, type ShareNotice } from '@/state/shareStore';
import { acquireCampaignLock, type CampaignLock } from '@/storage';
import { writeShare } from '@/storage/party/shareState';
import { sampleCampaign, sampleLog, sharedHead, shareRecord } from '@/test/fixtures';
import { toast } from '@/ui/components/toast';
import { PlayScreen } from '@/ui/screens/PlayScreen';
import { useNewSince } from './share/newSince';
import { readSeen, seenKey } from './share/seen';
import { resetDmMock } from './testing/dmMock';
import { fixtureState } from './testing/fakeGame';
import { seedGame, type ActionSpies } from './testing/seed';

vi.mock('@/dm', () => import('./testing/dmMock'));
vi.mock('@/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/storage')>()),
  acquireCampaignLock: vi.fn(),
}));
vi.mock('@/engine', () => import('./testing/engineMock'));
/** The shared table without GitHub: opening it shows a table not yet ready; its listeners are kept for the tests. */
const table = vi.hoisted(() => ({
  lost: new Set<() => Promise<void>>(),
  notices: new Set<(notice: { text: string; wordsBack: boolean }) => void>(),
  wordsBack: null as string | null,
}));
vi.mock('@/state/shareStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/state/shareStore')>();
  const closed = { campaignId: null, ready: false, record: null, problem: null, publishing: false, runningHere: false, unsent: false, bothHere: false, editsOff: null };
  return {
    ...real,
    openSharedTable: vi.fn((id: string) => real.useShare.setState({ ...closed, campaignId: id })),
    closeSharedTable: vi.fn(() => real.useShare.setState(closed)),
    onTurnLost: vi.fn((listener: () => Promise<void>) => {
      table.lost.add(listener);
      return () => void table.lost.delete(listener);
    }),
    onShareNotice: vi.fn((listener: (notice: { text: string; wordsBack: boolean }) => void) => {
      table.notices.add(listener);
      return () => void table.notices.delete(listener);
    }),
    takeWordsBack: vi.fn(() => {
      const words = table.wordsBack;
      table.wordsBack = null;
      return words;
    }),
  };
});
vi.mock('@/images', () => import('./testing/imagesMock'));
vi.mock('@/data', () => ({ useRulesIndex: () => null }));
vi.mock('@/ui/sheet/CharacterSheet', () => ({ CharacterSheet: () => <p>Character sheet</p> }));
vi.mock('@/ui/sheet/ShortRestDialog', () => ({ ShortRestDialog: () => null }));
vi.mock('@/ui/sheet/LevelUpDialog', () => ({ LevelUpDialog: () => null }));
vi.mock('@/ui/shell/CampaignSettingsForm', () => ({ CampaignSettingsForm: () => null }));

/** An empty store whose loadCampaign behaves like the real one (loading → loaded). */
function seedUnloaded(): ActionSpies {
  return seedGame({
    campaignId: null,
    campaign: null,
    character: null,
    sessions: [],
    activeSession: null,
    log: [],
    combat: null,
  });
}

function renderAt(path: string, strict = true) {
  const tree = (
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/play/:id" element={<PlayScreen />} />
        <Route path="/campaign/:id/character" element={<p>Character builder</p>} />
        <Route path="/" element={<p>Save slots</p>} />
      </Routes>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

/** A campaign lock whose loss (another tab stealing it) the test controls. */
function fakeLock(): { lock: CampaignLock & { release: Mock<() => void> }; lose: () => void } {
  let lose!: () => void;
  const lost = new Promise<void>((resolve) => (lose = resolve));
  return { lock: { release: vi.fn<() => void>(), lost }, lose };
}

const acquire = vi.mocked(acquireCampaignLock);

beforeEach(() => {
  resetDmMock();
  acquire.mockReset().mockImplementation(async () => fakeLock().lock);
});

describe('PlayScreen', () => {
  it('loads the campaign, shows the table and begins the session exactly once (StrictMode)', async () => {
    const spies = seedUnloaded();
    renderAt('/play/camp-1');

    expect(await screen.findByRole('heading', { name: 'The Drowned Lantern' })).toBeInTheDocument();
    expect(spies.loadCampaign).toHaveBeenCalledWith('camp-1');
    await waitFor(() => expect(dm.beginOrResume).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('log', { name: 'Story so far' })).toBeInTheDocument();
  });

  it('titles the tab with the campaign and session', async () => {
    seedUnloaded();
    renderAt('/play/camp-1');
    await screen.findByRole('heading', { name: 'The Drowned Lantern' });
    await waitFor(() => expect(document.title).toBe('The Drowned Lantern · Session 2 · Solo DM'));
  });

  it('unloads the campaign and stops a busy DM when leaving the table', async () => {
    const spies = seedUnloaded();
    const view = renderAt('/play/camp-1', false);
    await screen.findByRole('heading', { name: 'The Drowned Lantern' });
    vi.mocked(dm.isBusy).mockReturnValue(true);

    view.unmount();
    expect(dm.cancel).toHaveBeenCalledTimes(1);
    expect(spies.unloadCampaign).toHaveBeenCalledTimes(1);
  });

  it('waits for a busy DM to finish before beginning', async () => {
    const spies = seedUnloaded();
    const load = spies.loadCampaign.getMockImplementation()!;
    spies.loadCampaign.mockImplementation(async (id) => {
      await load(id);
      useGame.setState({ dm: { ...initialDmStatus, phase: 'streaming' } });
    });
    vi.mocked(dm.isBusy).mockReturnValue(true);
    renderAt('/play/camp-1');
    await screen.findByRole('heading', { name: 'The Drowned Lantern' });
    expect(dm.beginOrResume).not.toHaveBeenCalled();

    vi.mocked(dm.isBusy).mockReturnValue(false);
    act(() => useGame.setState({ dm: initialDmStatus }));
    await waitFor(() => expect(dm.beginOrResume).toHaveBeenCalledTimes(1));
  });

  it('sends players without a character to the character builder', async () => {
    const spies = seedUnloaded();
    spies.loadCampaign.mockImplementation(async (id) => {
      useGame.setState({
        ...fixtureState(),
        campaignId: id,
        campaign: sampleCampaign({ characterId: null }),
        character: null,
      });
    });
    renderAt('/play/camp-1');
    expect(await screen.findByText('Character builder')).toBeInTheDocument();
    expect(dm.beginOrResume).not.toHaveBeenCalled();
  });

  it('explains when the campaign cannot be opened', async () => {
    const spies = seedUnloaded();
    spies.loadCampaign.mockImplementation(async (id) => {
      useGame.setState({
        campaignId: id,
        campaign: null,
        loading: false,
        loadError: 'This campaign could not be found.',
      });
    });
    renderAt('/play/missing');
    expect(await screen.findByText("This campaign couldn't be opened")).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('This campaign could not be found.');
    expect(screen.getByRole('link', { name: 'Back to campaigns' })).toHaveAttribute('href', '/');
  });

  it('shows the loading state while the campaign opens', () => {
    const spies = seedUnloaded();
    spies.loadCampaign.mockImplementation(() => new Promise(() => {}));
    renderAt('/play/camp-1');
    expect(screen.getByText('Opening the campaign…')).toBeInTheDocument();
  });
});

describe('PlayScreen — one tab at a time', () => {
  it('claims the campaign before loading it and lets go after leaving the table', async () => {
    const spies = seedUnloaded();
    const { lock } = fakeLock();
    acquire.mockResolvedValue(lock);
    const view = renderAt('/play/camp-1', false);
    await screen.findByRole('heading', { name: 'The Drowned Lantern' });
    expect(acquire).toHaveBeenCalledWith('camp-1', undefined);
    expect(acquire.mock.invocationCallOrder[0]).toBeLessThan(spies.loadCampaign.mock.invocationCallOrder[0]);

    view.unmount();
    await waitFor(() => expect(lock.release).toHaveBeenCalledTimes(1));
  });

  it('stays out of a campaign another tab has open: no load, no DM, a way to take it over', async () => {
    const spies = seedUnloaded();
    // Another tab holds it: asking gets nothing, taking it over (steal) gets the lock.
    acquire.mockImplementation(async (_id, opts) => (opts?.steal ? fakeLock().lock : null));
    renderAt('/play/camp-1');

    expect(await screen.findByRole('heading', { name: 'This campaign is open in another tab' })).toBeInTheDocument();
    await waitFor(() => expect(document.title).toBe('Open in another tab · Solo DM'));
    expect(spies.loadCampaign).not.toHaveBeenCalled();
    expect(dm.beginOrResume).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Back to campaigns' })).toHaveAttribute('href', '/');

    await userEvent.setup().click(screen.getByRole('button', { name: 'Use this tab instead' }));
    expect(await screen.findByRole('heading', { name: 'The Drowned Lantern' })).toBeInTheDocument();
    expect(acquire).toHaveBeenLastCalledWith('camp-1', { steal: true });
    expect(spies.loadCampaign).toHaveBeenCalledWith('camp-1');
    await waitFor(() => expect(dm.beginOrResume).toHaveBeenCalledTimes(1));
  });

  it('stops the DM and steps back when another tab takes the campaign over', async () => {
    const spies = seedUnloaded();
    const taken = fakeLock();
    // Every holder in this tab shares the one lock (StrictMode mounts twice).
    acquire.mockResolvedValue(taken.lock);
    renderAt('/play/camp-1');
    await screen.findByRole('heading', { name: 'The Drowned Lantern' });
    vi.mocked(dm.isBusy).mockReturnValue(true);

    await act(async () => taken.lose());
    expect(await screen.findByRole('heading', { name: 'This campaign moved to another tab' })).toBeInTheDocument();
    expect(dm.cancel).toHaveBeenCalled();
    expect(spies.unloadCampaign).toHaveBeenCalled();
    expect(screen.queryByRole('log', { name: 'Story so far' })).not.toBeInTheDocument();

    // Taking it back reloads the campaign and lets the DM pick up whatever the other tab left. The reload can take
    // over a second on a shared CI runner, so these waits are longer than the 1 s default.
    vi.mocked(dm.isBusy).mockReturnValue(false);
    acquire.mockResolvedValue(fakeLock().lock);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Use this tab instead' }));
    expect(await screen.findByRole('heading', { name: 'The Drowned Lantern' }, { timeout: 3000 })).toBeInTheDocument();
    expect(acquire).toHaveBeenLastCalledWith('camp-1', { steal: true });
    await waitFor(() => expect(dm.beginOrResume).toHaveBeenCalledTimes(2), { timeout: 3000 });
  }, 15_000);

  it('still opens the campaign if locking itself fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    seedUnloaded();
    acquire.mockRejectedValueOnce(new Error('Web Locks broke'));
    renderAt('/play/camp-1', false);
    expect(await screen.findByRole('heading', { name: 'The Drowned Lantern' })).toBeInTheDocument();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('PlayScreen — waiting for the second hero', () => {
  it('starts no session while the second hero is unbuilt; "Start without them" plays on with one hero', async () => {
    const spies = seedUnloaded();
    spies.loadCampaign.mockImplementation(async (id) => {
      useGame.setState({
        ...fixtureState(),
        campaignId: id,
        // A campaign made for two heroes, its first hero built.
        campaign: sampleCampaign({ party: [{ characterId: 'char-1' }], sessionCount: 0, activeSessionId: null }),
        sessions: [],
        activeSession: null,
        log: [],
        combat: null,
      });
    });
    renderAt('/play/camp-1');
    expect(await screen.findByText("The second hero isn't built yet.")).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add the second hero' })).toHaveAttribute('href', '/campaign/camp-1/character?seat=2');
    expect(screen.queryByRole('button', { name: 'Begin the adventure' })).not.toBeInTheDocument();
    expect(dm.beginOrResume).not.toHaveBeenCalled();

    await userEvent.setup().click(screen.getByRole('button', { name: 'Start without them' }));
    expect(spies.updateCampaign).toHaveBeenCalledTimes(1);
    expect(useGame.getState().campaign).not.toHaveProperty('party');
    await waitFor(() => expect(dm.beginOrResume).toHaveBeenCalledTimes(1));
  });
});

describe('PlayScreen — a shared campaign (C11)', () => {
  /** sharedHead() with Mira Voss alone, seated on this device ('device-a'). */
  const record = () => shareRecord({ file: sharedHead({ heroes: [{ id: 'char-1', name: 'Mira Voss' }], seats: { 'device-a': 'char-1' } }) });

  async function arrive(strict = true) {
    localStorage.setItem('solo-dm:device-id', 'device-a');
    writeShare('camp-1', record());
    const spies = seedUnloaded();
    const view = renderAt('/play/camp-1', strict);
    await screen.findByRole('heading', { name: 'The Drowned Lantern' });
    return { spies, view };
  }
  const ready = () => act(() => useShare.setState({ ready: true, record: record() }));

  beforeEach(() => {
    vi.mocked(openSharedTable).mockClear();
    vi.mocked(closeSharedTable).mockClear();
    table.lost.clear();
    table.notices.clear();
    table.wordsBack = null;
  });
  afterEach(() => {
    useShare.setState({ campaignId: null, ready: false, record: null, unsent: false, publishing: false });
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("opens the table once loaded, and arrives with { arrival: true } only after the table's first look", async () => {
    await arrive();
    expect(openSharedTable).toHaveBeenCalledExactlyOnceWith('camp-1');
    await act(async () => {});
    expect(dm.beginOrResume).not.toHaveBeenCalled();

    ready();
    await waitFor(() => expect(dm.beginOrResume).toHaveBeenCalledExactlyOnceWith({ arrival: true }));
  });

  it('closes the table on the way out, before the DM stops and the campaign unloads, and stops listening', async () => {
    const { spies, view } = await arrive(false);
    ready();
    expect(table.lost.size).toBe(1);
    expect(table.notices.size).toBe(1);
    vi.mocked(dm.isBusy).mockReturnValue(true);

    view.unmount();
    expect(closeSharedTable).toHaveBeenCalledOnce();
    const closedAt = vi.mocked(closeSharedTable).mock.invocationCallOrder[0];
    expect(closedAt).toBeLessThan(vi.mocked(dm.cancel).mock.invocationCallOrder[0]);
    expect(closedAt).toBeLessThan(spies.unloadCampaign.mock.invocationCallOrder[0]);
    expect(table.lost.size).toBe(0);
    expect(table.notices.size).toBe(0);
  });

  it('another device taking the turn stops the run here', async () => {
    await arrive();
    ready();
    await act(async () => {
      await [...table.lost][0]();
    });
    expect(dm.abandonTurn).toHaveBeenCalledOnce();
  });

  it("a lost move's notice is toasted, and its words go back in the message box", async () => {
    const errorToast = vi.spyOn(toast, 'error');
    await arrive();
    ready();
    const box = await screen.findByRole('textbox', { name: 'What do you do?' });
    const notice: ShareNotice = { text: "Your message wasn't sent: Linnet Corbie's device took over. It's back in your message box.", wordsBack: true };
    table.wordsBack = 'I pick the lock.';
    act(() => [...table.notices][0](notice));
    expect(errorToast).toHaveBeenCalledWith(notice.text);
    expect(box).toHaveValue('I pick the lock.');

    // A notice without words leaves the box alone.
    act(() => [...table.notices][0]({ text: 'Linnet Corbie took over the turn.', wordsBack: false }));
    expect(box).toHaveValue('I pick the lock.');
  });

  it('asks before the page closes while a move is unsent or being saved', async () => {
    await arrive();
    ready();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    act(() => useShare.setState({ unsent: true }));
    expect(leave()).toBe(true);
    act(() => useShare.setState({ unsent: false, publishing: true }));
    expect(leave()).toBe(true);
    act(() => useShare.setState({ publishing: false }));
    expect(leave()).toBe(false);
  });

  it('a campaign that is not shared opens no table and arrives as before', async () => {
    seedUnloaded();
    renderAt('/play/camp-1');
    await screen.findByRole('heading', { name: 'The Drowned Lantern' });
    await waitFor(() => expect(dm.beginOrResume).toHaveBeenCalledExactlyOnceWith());
    expect(openSharedTable).not.toHaveBeenCalled();
  });

  it("watches what this device's player has seen from the table's opening to the way out (extras E2)", async () => {
    useNewSince.setState({ campaignId: null, entryId: null });
    localStorage.removeItem(seenKey('camp-1'));
    const { view } = await arrive();
    ready();
    expect(useNewSince.getState()).toEqual({ campaignId: 'camp-1', entryId: null });
    // A first visit: what is here counts as seen.
    const last = sampleLog().at(-1)!;
    expect(readSeen('camp-1')).toEqual({ id: last.id, at: last.createdAt });

    view.unmount();
    expect(useNewSince.getState().campaignId).toBeNull();
  });

  it('a campaign that is not shared never watches what was seen (extras E2)', async () => {
    useNewSince.setState({ campaignId: null, entryId: null });
    localStorage.removeItem(seenKey('camp-1'));
    const watched: (string | null)[] = [];
    const stop = useNewSince.subscribe((s) => watched.push(s.campaignId));
    seedUnloaded();
    const view = renderAt('/play/camp-1');
    await screen.findByRole('heading', { name: 'The Drowned Lantern' });
    await waitFor(() => expect(dm.beginOrResume).toHaveBeenCalledExactlyOnceWith());
    view.unmount();
    stop();
    expect(watched).toEqual([]);
    expect(useNewSince.getState().campaignId).toBeNull();
    expect(localStorage.getItem(seenKey('camp-1'))).toBeNull();
  });
});
