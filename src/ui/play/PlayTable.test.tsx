import './testing/setup';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dm } from '@/dm';
import { useGame, type GameStoreState } from '@/state/gameStore';
import { useSettings } from '@/state/settingsStore';
import { closeSharedTable, useShare } from '@/state/shareStore';
import type { HeadTurn } from '@/storage/party/format';
import {
  sampleCampaign,
  sampleCompanions,
  sampleMappedCombat,
  sampleParty,
  samplePartyCampaign,
  sampleSecondHero,
  sharedHead,
  shareRecord,
} from '@/test/fixtures';
import type { CampaignSettings, CombatState } from '@/types';
import { PlayTable } from './PlayTable';
import { resetDmMock } from './testing/dmMock';
import { seedGame, seedShared } from './testing/seed';
import { DESKTOP, setMatchMedia, stubBoundingRect } from './testing/setup';
import { usePlayView } from './playView';
import { resetMediaQueryCache } from './useMediaQuery';

vi.mock('@/dm', () => import('./testing/dmMock'));
vi.mock('@/engine', () => import('./testing/engineMock'));
vi.mock('@/images', () => import('./testing/imagesMock'));
vi.mock('@/data', () => ({ useRulesIndex: () => null }));
vi.mock('@/ui/sheet/CharacterSheet', () => ({
  CharacterSheet: ({ variant, editable, lock }: { variant: string; editable: boolean; lock?: string | null }) => (
    <p>
      Character sheet ({variant}
      {editable ? ', editable' : ''}
      {lock ? ', locked' : ''})
    </p>
  ),
}));
vi.mock('@/ui/sheet/ShortRestDialog', () => ({ ShortRestDialog: () => null }));
vi.mock('@/ui/sheet/LevelUpDialog', () => ({ LevelUpDialog: () => null }));
vi.mock('@/ui/shell/CampaignSettingsForm', () => ({
  CampaignSettingsForm: ({ value, onChange }: { value: CampaignSettings; onChange: (v: CampaignSettings) => void }) => (
    <>
      <button
        type="button"
        onClick={() => onChange({ ...value, difficulty: 'hard', veils: [...value.veils, 'Spiders'] })}
      >
        Make it harder
      </button>
      <button type="button" onClick={() => onChange({ ...value, transformations: 'consequences' })}>
        Let consequences stick
      </button>
    </>
  ),
}));

function renderTable() {
  const spies = seedGame();
  render(
    <MemoryRouter>
      <PlayTable />
    </MemoryRouter>,
  );
  return { spies, user: userEvent.setup() };
}

beforeEach(() => {
  resetDmMock();
  useSettings.setState({ mockMode: false });
});

describe('PlayTable — desktop', () => {
  beforeEach(() => setMatchMedia(DESKTOP));

  it('lays out scene and journal, the story, and the sheet with the combat tracker on top', () => {
    renderTable();
    const left = screen.getByRole('complementary', { name: 'Scene and journal' });
    const right = screen.getByRole('complementary', { name: 'Character' });
    expect(within(left).getByRole('heading', { name: 'Saltmarsh Docks' })).toBeInTheDocument();
    expect(within(left).getByRole('tablist', { name: 'Journal sections' })).toBeInTheDocument();
    expect(within(screen.getByRole('main')).getByRole('log', { name: 'Story so far' })).toBeInTheDocument();
    expect(within(right).getByRole('heading', { name: 'Ambush on the docks' })).toBeInTheDocument();
    expect(within(right).getByText('Character sheet (full, editable)')).toBeInTheDocument();
    expect(screen.queryByRole('tablist', { name: 'Table views' })).not.toBeInTheDocument();
  });

  it('shows the header: campaign, session, scene, usage and model', async () => {
    const { user } = renderTable();
    const header = screen.getByRole('banner');
    expect(within(header).getByRole('heading', { name: 'The Drowned Lantern' })).toBeInTheDocument();
    expect(within(header).getByText('Session 2')).toBeInTheDocument();
    expect(within(header).getByText('Saltmarsh Docks · dusk · fog rolling in')).toBeInTheDocument();
    expect(within(header).getByRole('link', { name: 'Back to campaigns' })).toHaveAttribute('href', '/');
    expect(within(header).getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings');

    await user.click(within(header).getByRole('button', { name: /^Usage:/ }));
    const usage = screen.getByRole('dialog', { name: 'Usage' });
    expect(within(usage).getByRole('meter', { name: 'Context' })).toHaveAttribute(
      'aria-valuetext',
      '18k of 150k tokens',
    );
    expect(within(usage).getByText('Opus 5.5')).toBeInTheDocument();
    expect(
      within(usage).getByText(
        (_, el) => el?.tagName === 'P' && /\$0\.00 session.*\$0\.00 campaign/.test(el.textContent ?? ''),
      ),
    ).toBeInTheDocument();
  });

  it('shows a Demo badge in demo mode', () => {
    useSettings.setState({ mockMode: true });
    renderTable();
    expect(within(screen.getByRole('banner')).getByText('Demo')).toBeInTheDocument();
  });

  it('ends the session after confirming', async () => {
    const { user } = renderTable();
    await user.click(screen.getByRole('button', { name: 'End session' }));
    const dialog = screen.getByRole('heading', { name: 'End session 2?' }).closest('dialog')!;
    await user.click(within(dialog).getByRole('button', { name: 'End session' }));
    expect(dm.endSession).toHaveBeenCalledTimes(1);
  });

  it('saves table rules and tells the DM what changed', async () => {
    const { spies, user } = renderTable();
    await user.click(screen.getByRole('button', { name: 'Table rules' }));
    const dialog = screen.getByRole('heading', { name: 'Table rules' }).closest('dialog')!;
    const save = within(dialog).getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();

    await user.click(within(dialog).getByRole('button', { name: 'Make it harder' }));
    await user.click(save);
    await waitFor(() => expect(spies.updateCampaign).toHaveBeenCalledTimes(1));
    expect(useGame.getState().campaign?.settings.difficulty).toBe('hard');
    expect(spies.queueDmNotice).toHaveBeenCalledWith(
      'The player changed the table rules: difficulty: standard → hard; new veils (keep off-screen): "Spiders". Follow the new rules from now on.',
    );
  });

  it('saves a transformations-only change without a notice of its own (the DM harness tells the DM)', async () => {
    const { spies, user } = renderTable();
    await user.click(screen.getByRole('button', { name: 'Table rules' }));
    const dialog = screen.getByRole('heading', { name: 'Table rules' }).closest('dialog')!;
    const save = within(dialog).getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();

    await user.click(within(dialog).getByRole('button', { name: 'Let consequences stick' }));
    expect(save).toBeEnabled();
    await user.click(save);
    await waitFor(() => expect(spies.updateCampaign).toHaveBeenCalledTimes(1));
    expect(useGame.getState().campaign?.settings.transformations).toBe('consequences');
    expect(spies.queueDmNotice).not.toHaveBeenCalled();
  });

  it('toggles "Reveal all DM rolls"', async () => {
    const { user } = renderTable();
    const toggle = screen.getByRole('button', { name: 'Reveal all DM rolls' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Bandit stealth (secret)')).toBeInTheDocument();
  });

  it('offers to start the next session between sessions', async () => {
    const { user } = renderTable();
    act(() => useGame.setState({ activeSession: null }));
    expect(screen.queryByRole('textbox', { name: 'What do you do?' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start session 3' }));
    expect(dm.beginOrResume).toHaveBeenCalledTimes(1);
  });
});

describe('PlayTable — mobile', () => {
  it('shows the story with a bottom tab bar; Combat has an attention dot', async () => {
    const { user } = renderTable();
    const tabs = screen.getByRole('tablist', { name: 'Table views' });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Story', 'Sheet', 'Combat(combat in progress)', 'Journal', 'Rules']);
    expect(screen.getByRole('textbox', { name: 'What do you do?' })).toBeVisible();

    await user.click(within(tabs).getByRole('tab', { name: /Sheet/ }));
    expect(screen.getByText('Character sheet (full, editable)')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { hidden: true, name: 'What do you do?' })).not.toBeVisible();

    await user.click(within(tabs).getByRole('tab', { name: /Combat/ }));
    expect(screen.getByRole('heading', { name: 'Ambush on the docks' })).toBeInTheDocument();

    await user.click(within(tabs).getByRole('tab', { name: /Journal/ }));
    expect(screen.getByRole('heading', { name: 'Saltmarsh Docks' })).toBeInTheDocument();

    await user.click(within(tabs).getByRole('tab', { name: /Rules/ }));
    expect(screen.getByText('Loading the rules…')).toBeInTheDocument();
  });

  it('keeps the session controls in the header menu', async () => {
    const { user } = renderTable();
    await user.click(screen.getByRole('button', { name: 'Table menu' }));
    const menu = screen.getByRole('dialog', { name: 'Table menu' });
    expect(within(menu).getByRole('meter', { name: 'Context' })).toBeInTheDocument();
    expect(within(menu).getByRole('switch', { name: 'Reveal all DM rolls' })).toBeInTheDocument();
    await user.click(within(menu).getByRole('button', { name: 'End session' }));
    expect(screen.getByRole('heading', { name: 'End session 2?' })).toBeInTheDocument();
  });

  it('marks new story while another tab is open', async () => {
    const { spies, user } = renderTable();
    const tabs = screen.getByRole('tablist', { name: 'Table views' });
    await user.click(within(tabs).getByRole('tab', { name: /Journal/ }));
    await act(async () => {
      await spies.appendLog({ kind: 'dm', text: 'A gull screams.' });
    });
    expect(within(tabs).getByRole('tab', { name: /Story/ })).toHaveTextContent('(new)');
  });
});

/** A matchMedia whose desktop breakpoint can be crossed mid-test (rotating an iPad, resizing). */
function liveBreakpoint(desktop: boolean): (next: boolean) => void {
  let isDesktop = desktop;
  const listeners = new Set<() => void>();
  resetMediaQueryCache();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      get matches() {
        return query.includes('min-width: 1024px') && isDesktop;
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  return (next) => {
    isDesktop = next;
    act(() => listeners.forEach((listener) => listener()));
  };
}

describe('PlayTable — crossing the desktop breakpoint', () => {
  it('keeps the unsent draft and the OOC toggle when the layout switches', async () => {
    const setDesktop = liveBreakpoint(true);
    const { user } = renderTable();
    expect(screen.getByRole('complementary', { name: 'Character' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'OOC' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Out-of-character message to the DM' }),
      'Can I climb the lighthouse in the fog?',
    );

    setDesktop(false);
    expect(screen.queryByRole('complementary', { name: 'Character' })).not.toBeInTheDocument();
    expect(screen.getByRole('tablist', { name: 'Table views' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Out-of-character message to the DM' })).toHaveValue(
      'Can I climb the lighthouse in the fog?',
    );
    expect(screen.getByRole('button', { name: 'OOC' })).toHaveAttribute('aria-pressed', 'true');

    setDesktop(true);
    expect(screen.getByRole('textbox', { name: 'Out-of-character message to the DM' })).toHaveValue(
      'Can I climb the lighthouse in the fog?',
    );
  });
});

// ---------------------------------------------------------------------------
// The battle map's placements (spec §7.1, D58, D59)
// ---------------------------------------------------------------------------

function renderMapped(combat: CombatState = sampleMappedCombat({ heroTurn: true }), overrides: Partial<GameStoreState> = {}) {
  const spies = seedGame({ combat, ...overrides });
  render(
    <MemoryRouter>
      <PlayTable />
    </MemoryRouter>,
  );
  return { spies, user: userEvent.setup() };
}

const dockSection = () => screen.queryByRole('region', { name: 'Battle map' });

describe('PlayTable — the battle map on desktop (D59)', () => {
  beforeEach(() => {
    setMatchMedia(DESKTOP);
    stubBoundingRect(608, 336);
  });

  it('docks the map above the story only while a fight has a map; the composer stays', () => {
    renderTable();
    expect(dockSection()).not.toBeInTheDocument();
    act(() => useGame.setState({ combat: sampleMappedCombat({ heroTurn: true }) }));
    const dock = dockSection() as HTMLElement;
    expect(within(dock).getByRole('application', { name: 'Battle map: Dockside warehouse, 16 by 12 squares' })).toBeInTheDocument();
    expect(dock).toHaveClass('h-[clamp(16rem,42vh,30rem)]');
    const main = screen.getByRole('main');
    expect(main.firstElementChild).toBe(dock);
    expect(within(main).getByRole('textbox', { name: 'What do you do?' })).toBeInTheDocument();
  });

  it('collapses to the 44px bar and opens again', async () => {
    const { user } = renderMapped();
    await user.click(screen.getByRole('button', { name: 'Collapse the map' }));
    expect(dockSection()).not.toBeInTheDocument();
    const main = screen.getByRole('main');
    expect(within(main).getByText('Ambush in the warehouse')).toBeInTheDocument();
    expect(within(main).getByText('· Your turn · 30 ft')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show map' }));
    expect(dockSection()).toBeInTheDocument();
  });

  it('keeps the dock size across the 1024px remount', async () => {
    const setDesktop = liveBreakpoint(true);
    const { user } = renderMapped();
    await user.click(screen.getByRole('button', { name: 'Larger map' }));
    expect(dockSection()).toHaveClass('h-[clamp(20rem,62vh,44rem)]');
    setDesktop(false);
    expect(dockSection()).not.toBeInTheDocument();
    setDesktop(true);
    expect(dockSection()).toHaveClass('h-[clamp(20rem,62vh,44rem)]');
  });

  it('leaks nothing about the hidden Cutthroat during its turn, anywhere on the table, until "Show DM secrets"', async () => {
    const { user } = renderMapped({ ...sampleMappedCombat(), turnIndex: 2 });
    const said = () => [document.body.textContent ?? '', ...[...document.body.querySelectorAll('*')].flatMap((el) => [...el.attributes].map((a) => a.value))].join('\n');
    expect(said()).not.toMatch(/Cutthroat/);
    expect(screen.getAllByText("Bandit 1's turn").length).toBeGreaterThan(0);
    await user.click(screen.getByRole('switch', { name: 'Show DM secrets (spoilers)' }));
    expect(said()).toMatch(/Cutthroat/);
    expect(screen.getByRole('application').querySelector('[data-token-id="c-5"]')).not.toBeNull();
  });
});

describe('PlayTable — the battle map on phones (D58)', () => {
  beforeEach(() => {
    setMatchMedia(() => false);
    stubBoundingRect(366, 366);
  });

  it('shows the BattleChip above the composer on Story; it opens the Combat tab with the map, the bar and the tracker', async () => {
    const { user } = renderMapped();
    const tabs = screen.getByRole('tablist', { name: 'Table views' });
    // The tab labels don't change; the Combat dot says it's your turn.
    expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Story', 'Sheet', 'Combat(your turn)', 'Journal', 'Rules']);
    await user.click(screen.getByRole('button', { name: 'Battle map · your turn · 30 ft' }));
    expect(usePlayView.getState().mobileTab).toBe('combat');
    const panel = screen.getByRole('tabpanel', { name: /Combat/ });
    expect(within(panel).getByRole('application', { name: /Battle map: Dockside warehouse/ })).toBeInTheDocument();
    expect(within(panel).getByRole('heading', { name: 'Ambush in the warehouse' })).toBeInTheDocument();
  });

  it('keeps the old Combat tab without a map', async () => {
    const { user } = renderTable();
    expect(screen.queryByRole('button', { name: /^Battle map/ })).not.toBeInTheDocument();
    await user.click(within(screen.getByRole('tablist', { name: 'Table views' })).getByRole('tab', { name: /Combat/ }));
    expect(screen.getByRole('heading', { name: 'Ambush on the docks' })).toBeInTheDocument();
    expect(screen.queryByRole('application')).not.toBeInTheDocument();
  });

  it('keeps the Combat dot on "your turn" while a hidden creature acts right after the hero (D42)', () => {
    const base = sampleMappedCombat({ heroTurn: true });
    const [mira, bandit1, cutthroat, ...rest] = base.combatants;
    renderMapped({ ...base, combatants: [mira, { ...cutthroat, initiative: 16 }, bandit1, ...rest], turnIndex: 1 });
    const tabs = screen.getByRole('tablist', { name: 'Table views' });
    expect(within(tabs).getByRole('tab', { name: /Combat/ })).toHaveTextContent('Combat(your turn)');
    expect(screen.getByRole('button', { name: 'Battle map · your turn · 30 ft' })).toBeInTheDocument();
  });

  it('drops a plan made on the Combat tab when the DM starts working, even with the map off screen (spec §7.3)', async () => {
    const { user } = renderMapped();
    await user.click(screen.getByRole('button', { name: 'Battle map · your turn · 30 ft' }));
    act(() => usePlayView.getState().setPlan({ to: { x: 3, y: 7 }, prefer: 'safest', dash: false, disengage: false, standUp: false }));
    await user.click(within(screen.getByRole('tablist', { name: 'Table views' })).getByRole('tab', { name: /Story/ }));
    expect(screen.queryByRole('application')).not.toBeInTheDocument();
    act(() => useGame.setState({ dm: { ...useGame.getState().dm, phase: 'thinking' } }));
    expect(usePlayView.getState().plan).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The Party section: the hero's companions, between the scene card and the journal (Decision 17)
// ---------------------------------------------------------------------------

function renderWithCompanions() {
  const spies = seedGame({ campaign: sampleCampaign({ sessionCount: 2, companions: sampleCompanions() }) });
  render(
    <MemoryRouter>
      <PlayTable />
    </MemoryRouter>,
  );
  return { spies, user: userEvent.setup() };
}

/** True when `b` comes after `a` in document order. */
const follows = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe('PlayTable — the Party section', () => {
  it('sits in the left rail on desktop: the scene, then the Party, then the journal', () => {
    setMatchMedia(DESKTOP);
    renderWithCompanions();
    const left = screen.getByRole('complementary', { name: 'Scene and journal' });
    const scene = within(left).getByRole('heading', { name: 'Saltmarsh Docks' });
    const party = within(left).getByRole('heading', { name: 'Party' });
    const journal = within(left).getByRole('tablist', { name: 'Journal sections' });
    expect(follows(scene, party)).toBe(true);
    expect(follows(party, journal)).toBe(true);
    expect(within(screen.getByRole('complementary', { name: 'Character' })).queryByRole('heading', { name: 'Party' })).not.toBeInTheDocument();
  });

  it('sits in the Journal tab on phones; the tab labels stay the same', async () => {
    const { user } = renderWithCompanions();
    const tabs = screen.getByRole('tablist', { name: 'Table views' });
    expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Story', 'Sheet', 'Combat(combat in progress)', 'Journal', 'Rules']);
    expect(screen.queryByRole('heading', { name: 'Party' })).not.toBeInTheDocument();
    await user.click(within(tabs).getByRole('tab', { name: /Journal/ }));
    const panel = screen.getByRole('tabpanel', { name: /Journal/ });
    const party = within(panel).getByRole('heading', { name: 'Party' });
    expect(follows(within(panel).getByRole('heading', { name: 'Saltmarsh Docks' }), party)).toBe(true);
    expect(follows(party, within(panel).getByRole('tablist', { name: 'Journal sections' }))).toBe(true);
  });

  it('is nowhere without companions, on desktop or on phones', async () => {
    const setDesktop = liveBreakpoint(true);
    const { user } = renderTable();
    expect(screen.getByRole('complementary', { name: 'Scene and journal' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Party' })).not.toBeInTheDocument();
    setDesktop(false);
    await user.click(within(screen.getByRole('tablist', { name: 'Table views' })).getByRole('tab', { name: /Journal/ }));
    expect(screen.getByRole('heading', { name: 'Saltmarsh Docks' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Party' })).not.toBeInTheDocument();
  });
});

describe('PlayTable — two heroes', () => {
  beforeEach(() => setMatchMedia(DESKTOP));

  function renderTwo(state: Partial<GameStoreState> = {}) {
    const spies = seedGame({ campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty(), combat: null, ...state });
    render(
      <MemoryRouter>
        <PlayTable />
      </MemoryRouter>,
    );
    return { spies, user: userEvent.setup() };
  }

  it("brings a hero's sheet on screen with the switcher above the sheet", async () => {
    const { spies, user } = renderTwo();
    const right = screen.getByRole('complementary', { name: 'Character' });
    const switcher = within(right).getByRole('group', { name: 'Hero sheets' });
    expect(follows(switcher, within(right).getByText('Character sheet (full, editable)'))).toBe(true);
    const mira = within(switcher).getByRole('button', { name: 'Mira Voss' });
    const linnet = within(switcher).getByRole('button', { name: 'Linnet Corbie' });
    expect(mira).toHaveAttribute('aria-pressed', 'true');
    expect(linnet).toHaveAttribute('aria-pressed', 'false');

    await user.click(linnet);
    expect(spies.focusHero).toHaveBeenCalledWith('char-2');
    expect(useGame.getState().character?.id).toBe('char-2');
    expect(linnet).toHaveAttribute('aria-pressed', 'true');
    expect(mira).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps an away hero selectable: a sheet can always be read', () => {
    renderTwo({ campaign: samplePartyCampaign({ sessionCount: 2, party: [{ characterId: 'char-1' }, { characterId: 'char-2', away: true }] }) });
    const switcher = screen.getByRole('group', { name: 'Hero sheets' });
    expect(within(switcher).getByRole('button', { name: 'Linnet Corbie (away)' })).toBeEnabled();
  });

  it('offers no second-hero link with two heroes', () => {
    renderTwo({ activeSession: null });
    expect(screen.getByRole('button', { name: 'Start session 3' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Add a second hero' })).not.toBeInTheDocument();
  });

  it('one hero: no switcher; between sessions and outside a fight, a link to add a second hero', () => {
    renderTable();
    expect(screen.queryByRole('group', { name: 'Hero sheets' })).not.toBeInTheDocument();
    // A fight is on: no link.
    act(() => useGame.setState({ activeSession: null }));
    expect(screen.queryByRole('link', { name: 'Add a second hero' })).not.toBeInTheDocument();
    act(() => useGame.setState({ combat: null }));
    expect(screen.getByRole('link', { name: 'Add a second hero' })).toHaveAttribute('href', '/campaign/camp-1/character?seat=2');
  });
});

describe('PlayTable — a shared campaign (C4, C5, C8, C11)', () => {
  const HELD: HeadTurn = { device: 'device-b', kind: 'message', hero: 'char-2', words: 'I pick the lock.', at: 0 };

  /** This device ('device-a') plays Mira Voss; 'device-b' plays Linnet Corbie. */
  function renderShared(state: Partial<GameStoreState> = {}, turn: HeadTurn | null = null, file: Parameters<typeof sharedHead>[0] = {}) {
    localStorage.setItem('solo-dm:device-id', 'device-a');
    useSettings.setState({ apiKey: 'sk-ant-TEST-ONLY', mockMode: false });
    const spies = seedGame({ campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty(), combat: null, log: [], ...state });
    seedShared(shareRecord({ file: sharedHead({ turn, ...file }), turnSeenAt: turn ? Date.now() : null }));
    render(
      <MemoryRouter>
        <PlayTable />
      </MemoryRouter>,
    );
    return { spies, user: userEvent.setup() };
  }

  beforeEach(() => setMatchMedia(DESKTOP));
  afterEach(() => {
    closeSharedTable();
    localStorage.clear();
    useSettings.getState().reset();
  });

  it('shows the status line above the composer', () => {
    renderShared();
    const lead = screen.getByText('Either of you');
    expect(lead).toHaveAttribute('aria-live', 'polite');
    expect(follows(lead, screen.getByRole('textbox', { name: 'What does Mira Voss do?' }))).toBe(true);
  });

  it("reads the other device's hero's sheet only, with a note above it", () => {
    renderShared({ character: sampleSecondHero() });
    const right = screen.getByRole('complementary', { name: 'Character' });
    expect(within(right).getByText("Linnet Corbie is played on the other device: you can read Linnet Corbie's sheet here.")).toBeInTheDocument();
    expect(within(right).getByText('Character sheet (full, editable, locked)')).toBeInTheDocument();
  });

  it("this device's hero's sheet is editable, and says why while changes are off", () => {
    renderShared();
    const right = screen.getByRole('complementary', { name: 'Character' });
    expect(within(right).getByText('Character sheet (full, editable)')).toBeInTheDocument();
    expect(within(right).queryByText(/is played on the other device/)).not.toBeInTheDocument();

    const words = "Linnet Corbie's device is running the DM; you can change this when it finishes.";
    act(() => useShare.setState({ editsOff: words }));
    expect(within(right).getByText(words)).toBeInTheDocument();
    expect(within(right).getByText('Character sheet (full, editable, locked)')).toBeInTheDocument();
  });

  it('waits for the second player on their own device: no build or "Start without them" here', () => {
    renderShared({ campaign: samplePartyCampaign({ sessionCount: 0, party: [{ characterId: 'char-1' }] }), party: [sampleParty()[0]], activeSession: null }, null, {
      heroes: [{ id: 'char-1', name: 'Mira Voss' }],
      seats: { 'device-a': 'char-1' },
    });
    const card = screen.getByRole('region', { name: 'Waiting for the second player' });
    expect(within(card).getByText("The second player joins from their own device and builds their hero there. This page updates when they're done.")).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Share details' })).toHaveAttribute('href', '/campaign/camp-1/share');
    expect(screen.queryByRole('button', { name: 'Start without them' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Add the second hero' })).not.toBeInTheDocument();
    expect(screen.getByText('Waiting for the second player to build a hero.')).toBeInTheDocument();
  });

  it("the session card's start button follows its row, and offers no second-hero link", async () => {
    const { user } = renderShared({ activeSession: null, party: [sampleParty()[0]], campaign: sampleCampaign({ sessionCount: 2 }) }, null, {
      heroes: [{ id: 'char-1', name: 'Mira Voss' }],
      seats: { 'device-a': 'char-1' },
    });
    expect(screen.getByText('No session in progress.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Add a second hero' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start session 3' }));
    expect(dm.beginOrResume).toHaveBeenCalledExactlyOnceWith();
  });

  it('the start button waits while the other device holds the turn, saying why', () => {
    renderShared({ activeSession: null }, HELD);
    const start = screen.getByRole('button', { name: 'Start session 3' });
    expect(start).toBeDisabled();
    expect(start).toHaveAccessibleDescription('The DM is answering Linnet Corbie: “I pick the lock.”');
  });

  it('a campaign that is not shared waits for its second hero as before, with the way in to two devices', () => {
    seedGame({ campaign: samplePartyCampaign({ sessionCount: 0, party: [{ characterId: 'char-1' }] }), party: [sampleParty()[0]], activeSession: null, combat: null });
    render(
      <MemoryRouter>
        <PlayTable />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Start without them' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Playing on two devices? Share this campaign' })).toHaveAttribute('href', '/campaign/camp-1/share');
    expect(screen.queryByText(/^Waiting for the second player/)).not.toBeInTheDocument();
  });
});
