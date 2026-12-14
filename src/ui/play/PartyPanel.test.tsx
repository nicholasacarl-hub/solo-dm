import './testing/setup';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGame, type GameStoreState } from '@/state/gameStore';
import { closeSharedTable, useShare } from '@/state/shareStore';
import {
  sampleCampaign,
  sampleCharacter,
  sampleCombat,
  sampleCompanions,
  sampleParty,
  samplePartyCampaign,
  samplePartyCombat,
  sampleSecondHero,
  sampleSettings,
  sharedHead,
  shareRecord,
} from '@/test/fixtures';
import type { Combatant, CombatState, Companion, CompendiumEntry } from '@/types';
import { PartyPanel } from './PartyPanel';
import { seedGame, seedShared } from './testing/seed';

/** The rules index the panel reads stat blocks from: null while it builds. */
const mocks = vi.hoisted(() => ({ index: null as { get: (id: string) => CompendiumEntry | undefined } | null, setBothHere: vi.fn() }));

vi.mock('@/engine', () => import('./testing/engineMock'));
vi.mock('@/data', () => ({ useRulesIndex: () => mocks.index }));
vi.mock('@/state/shareStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/state/shareStore')>()),
  setBothHere: mocks.setBothHere,
}));

/** The Mastiff as the rules index holds it: an excerpt of its entry in public/srd/compendium.json (SRD 5.2.1). */
const mastiff: CompendiumEntry = {
  id: 'srd:monster:mastiff',
  sourceId: 'srd-5.2.1',
  sourceName: 'SRD 5.2.1',
  kind: 'monster',
  name: 'Mastiff',
  summary: 'CR 1/8 (25 XP) · Medium Beast',
  text: '_Medium Beast, Unaligned_\n\n- **AC** 12\n- **HP** 5 (1d8 + 1)\n- **Speed** 40 ft.\n\n### Actions\n\n_**Bite.**_ _Melee Attack Roll:_ +3, reach 5 ft. _Hit:_ 4 (1d6 + 1) Piercing damage.',
};
/** The Guard (Sella's stat block) is left out: a book switched off on this device. */
const entries: Record<string, CompendiumEntry> = { [mastiff.id]: mastiff };

/** The fixture table, its campaign with these companions. */
function seedParty(companions: Companion[] = sampleCompanions(), overrides: Partial<GameStoreState> = {}) {
  seedGame({ campaign: sampleCampaign({ sessionCount: 2, companions }), ...overrides });
}

/** The party's own items (each companion's conditions are a nested list). */
function members(): HTMLElement[] {
  const list = screen.getByRole('list', { name: 'Companions' });
  return within(list)
    .getAllByRole('listitem')
    .filter((item) => item.parentElement === list);
}

beforeEach(() => {
  mocks.index = { get: (id: string) => entries[id] };
});

describe('PartyPanel', () => {
  it('renders nothing without companions', () => {
    seedGame();
    const { container, unmount } = render(<PartyPanel />);
    expect(screen.queryByRole('heading', { name: 'Party' })).not.toBeInTheDocument();
    expect(container).toBeEmptyDOMElement();
    unmount();

    seedParty([]);
    expect(render(<PartyPanel />).container).toBeEmptyDOMElement();
  });

  it('lists each companion: its stat block, Armor Class and Hit Points', () => {
    seedParty();
    render(<PartyPanel />);
    expect(screen.getByRole('heading', { name: 'Party' })).toBeInTheDocument();
    const items = members();
    expect(items).toHaveLength(2);
    const [brindle, sella] = items;
    expect(within(brindle).getByRole('button', { name: "Brindle's stat block: Mastiff" })).toBeInTheDocument();
    expect(brindle).toHaveTextContent('Armor Class 12');
    expect(brindle).toHaveTextContent('5/5 hit points');
    expect(within(sella).getByRole('button', { name: "Sella's stat block: Guard" })).toBeInTheDocument();
    expect(sella).toHaveTextContent('Armor Class 16');
    expect(sella).toHaveTextContent('11/11 hit points');
    expect(screen.queryByText('Down')).not.toBeInTheDocument();
    expect(screen.queryByText('Away')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Conditions' })).not.toBeInTheDocument();
  });

  it('shows "Away", the conditions (never the DM\'s source or duration) and "Down" at 0 HP', () => {
    const [brindle, sella] = sampleCompanions();
    seedParty([
      { ...brindle, hp: { max: 5, current: 0, temp: 0 } },
      { ...sella, away: true, conditions: [{ id: 'poisoned', source: 'Giant spider venom', duration: '1 hour' }] },
    ]);
    render(<PartyPanel />);
    const [down, away] = members();
    expect(within(down).getByText('Down')).toBeInTheDocument();
    expect(down).toHaveTextContent('0/5 hit points');
    expect(within(down).queryByText('Away')).not.toBeInTheDocument();
    expect(within(away).getByText('Away')).toBeInTheDocument();
    expect(within(away).queryByText('Down')).not.toBeInTheDocument();
    const conditions = within(away).getByRole('list', { name: 'Conditions' });
    expect(within(conditions).getByText('Poisoned')).toBeInTheDocument();
    expect(away).not.toHaveTextContent('Giant spider venom');
    expect(away).not.toHaveTextContent('1 hour');
  });

  it("shows the fight's row during a fight (live), not the record", () => {
    const row: Combatant = {
      id: 'c-7',
      name: 'Brindle',
      side: 'ally',
      isPlayer: false,
      initiative: 12,
      initiativeBonus: 2,
      ac: 12,
      hp: { max: 5, current: 2, temp: 0 },
      conditions: [{ id: 'prone' }],
      statBlockId: 'srd:monster:mastiff',
      statBlockName: 'Mastiff',
      defeated: false,
      hideHp: false,
      companionId: 'comp-1',
    };
    const combat: CombatState = { ...sampleCombat(), combatants: [...sampleCombat().combatants, row] };
    seedParty(sampleCompanions(), { combat });
    render(<PartyPanel />);
    const [brindle, sella] = members();
    expect(brindle).toHaveTextContent('2/5 hit points');
    expect(within(within(brindle).getByRole('list', { name: 'Conditions' })).getByText('Prone')).toBeInTheDocument();
    // Sella has no row in this fight: the record.
    expect(sella).toHaveTextContent('11/11 hit points');

    // The row changes: so does the panel. The fight ends: the record again.
    const hurt: Combatant = { ...row, hp: { max: 5, current: 1, temp: 0 } };
    act(() => useGame.setState({ combat: { ...combat, combatants: [...sampleCombat().combatants, hurt] } }));
    expect(members()[0]).toHaveTextContent('1/5 hit points');
    act(() => useGame.setState({ combat: { ...combat, active: false } }));
    expect(members()[0]).toHaveTextContent('5/5 hit points');
    expect(within(members()[0]).queryByRole('list', { name: 'Conditions' })).not.toBeInTheDocument();
  });
});

describe('PartyPanel — the stat block dialog', () => {
  it("opens from the button with the entry's text and its source; Done closes it", async () => {
    seedParty();
    const user = userEvent.setup();
    render(<PartyPanel />);
    await user.click(screen.getByRole('button', { name: "Brindle's stat block: Mastiff" }));
    const dialog = screen.getByRole('dialog', { name: 'Mastiff' });
    expect(within(dialog).getByText("Brindle's stat block")).toBeInTheDocument();
    expect(within(dialog).getByText('CR 1/8 (25 XP) · Medium Beast · SRD 5.2.1')).toBeInTheDocument();
    expect(within(dialog).getByText('Medium Beast, Unaligned').tagName).toBe('EM');
    expect(within(dialog).getByRole('heading', { name: 'Actions' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens with Enter on the focused button (keyboard)', async () => {
    seedParty();
    const user = userEvent.setup();
    render(<PartyPanel />);
    await user.tab();
    expect(screen.getByRole('button', { name: "Brindle's stat block: Mastiff" })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Mastiff' })).toBeInTheDocument();
  });

  it('shows a loading status while the rules index builds', async () => {
    mocks.index = null;
    seedParty();
    const user = userEvent.setup();
    render(<PartyPanel />);
    await user.click(screen.getByRole('button', { name: "Brindle's stat block: Mastiff" }));
    const dialog = screen.getByRole('dialog', { name: 'Mastiff' });
    expect(within(dialog).getByRole('status', { name: 'Loading the stat block' })).toBeInTheDocument();
  });

  it("says so when the stat block isn't in the library on this device", async () => {
    seedParty();
    const user = userEvent.setup();
    render(<PartyPanel />);
    await user.click(screen.getByRole('button', { name: "Sella's stat block: Guard" }));
    const dialog = screen.getByRole('dialog', { name: 'Guard' });
    expect(
      within(dialog).getByText("This stat block isn't in your library on this device (its book may be switched off)."),
    ).toBeInTheDocument();
  });

  it('never reopens by itself for a companion who left while it was open, when another joins later', async () => {
    const [brindle] = sampleCompanions();
    seedParty([brindle]);
    const user = userEvent.setup();
    render(<PartyPanel />);
    await user.click(screen.getByRole('button', { name: "Brindle's stat block: Mastiff" }));
    expect(screen.getByRole('dialog', { name: 'Mastiff' })).toBeInTheDocument();

    // Brindle, the last companion, leaves (the list's key goes with it): the section and its dialog go.
    act(() => useGame.setState({ campaign: sampleCampaign({ sessionCount: 2 }) }));
    expect(screen.queryByRole('heading', { name: 'Party' })).not.toBeInTheDocument();
    expect(document.querySelector('dialog[open]')).toBeNull();

    // Tam (built from the SRD's Commoner) joins: the section is back, and no stat block opens unasked.
    const tam: Companion = {
      id: 'comp-3',
      name: 'Tam',
      statBlockId: 'srd:monster:commoner',
      statBlockName: 'Commoner',
      ac: 10,
      initiativeBonus: 0,
      hp: { max: 4, current: 4, temp: 0 },
      conditions: [],
    };
    act(() => useGame.setState({ campaign: sampleCampaign({ sessionCount: 2, companions: [tam] }) }));
    expect(screen.getByRole('heading', { name: 'Party' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Tam's stat block: Commoner" })).toBeInTheDocument();
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('PartyPanel — two heroes', () => {
  const linnetAway = () => samplePartyCampaign({ sessionCount: 2, party: [{ characterId: 'char-1' }, { characterId: 'char-2', away: true }] });

  function seedHeroes(campaign = samplePartyCampaign({ sessionCount: 2 }), overrides: Partial<GameStoreState> = {}) {
    const spies = seedGame({ campaign, party: sampleParty(), combat: null, ...overrides });
    render(<PartyPanel />);
    return spies;
  }

  it('lists the heroes, each with an Away switch described "At the table"', () => {
    seedHeroes();
    expect(screen.getByRole('heading', { name: 'Party' })).toBeInTheDocument();
    const heroes = screen.getByRole('list', { name: 'Heroes' });
    for (const name of ['Mira Voss is away', 'Linnet Corbie is away']) {
      const control = within(heroes).getByRole('switch', { name });
      expect(control).not.toBeChecked();
      expect(control).toBeEnabled();
      expect(control).toHaveAccessibleDescription('At the table');
    }
    expect(screen.queryByRole('list', { name: 'Companions' })).not.toBeInTheDocument();
  });

  it("sends a hero away with the switch; the other hero's switch then waits", async () => {
    const spies = seedHeroes();
    await userEvent.setup().click(screen.getByRole('switch', { name: 'Mira Voss is away' }));
    expect(spies.setAway).toHaveBeenCalledWith('char-1', true);
    const mira = screen.getByRole('switch', { name: 'Mira Voss is away' });
    expect(mira).toBeChecked();
    expect(mira).toHaveAccessibleDescription('Kept off-screen; still gets a share of the XP');
    const linnet = screen.getByRole('switch', { name: 'Linnet Corbie is away' });
    expect(linnet).toBeDisabled();
    expect(linnet).toHaveAccessibleDescription('One hero has to stay at the table');
  });

  it("with Linnet away, Linnet's switch is on and Mira's waits", () => {
    seedHeroes(linnetAway());
    const linnet = screen.getByRole('switch', { name: 'Linnet Corbie is away' });
    expect(linnet).toBeChecked();
    expect(linnet).toBeEnabled();
    expect(linnet).toHaveAccessibleDescription('Kept off-screen; still gets a share of the XP');
    const mira = screen.getByRole('switch', { name: 'Mira Voss is away' });
    expect(mira).toBeDisabled();
    expect(mira).toHaveAccessibleDescription('One hero has to stay at the table');
  });

  it('waits for the end of a fight', () => {
    seedHeroes(linnetAway(), { combat: samplePartyCombat() });
    for (const name of ['Mira Voss is away', 'Linnet Corbie is away']) {
      const control = screen.getByRole('switch', { name });
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription('Finish the fight to change this');
    }
  });

  it('lists the companions under the heroes', () => {
    seedHeroes(samplePartyCampaign({ sessionCount: 2, companions: sampleCompanions() }));
    const heroes = screen.getByRole('list', { name: 'Heroes' });
    const companions = screen.getByRole('list', { name: 'Companions' });
    expect(heroes.compareDocumentPosition(companions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('PartyPanel — a shared campaign (C8)', () => {
  /** This device ('device-a') plays Mira Voss (level 3); 'device-b' plays Linnet Corbie. */
  function seedTable(opts: { campaign?: Partial<Parameters<typeof samplePartyCampaign>[0]>; party?: GameStoreState['party']; seats?: Record<string, string> } = {}) {
    localStorage.setItem('solo-dm:device-id', 'device-a');
    const spies = seedGame({ campaign: samplePartyCampaign({ sessionCount: 2, ...opts.campaign }), party: opts.party ?? sampleParty(), combat: null });
    seedShared(shareRecord({ file: sharedHead(opts.seats ? { seats: opts.seats } : {}) }));
    const view = render(<PartyPanel />);
    return { spies, view, user: userEvent.setup() };
  }
  const row = (name: string) => screen.getByRole('switch', { name: `${name} is away` }).closest('li')!;

  beforeEach(() => mocks.setBothHere.mockReset());
  afterEach(() => {
    closeSharedTable();
    localStorage.clear();
  });

  it('says where each hero is played', () => {
    const { view } = seedTable();
    expect(within(row('Mira Voss')).getByText('Played here')).toBeInTheDocument();
    expect(within(row('Linnet Corbie')).getByText('Played on the other device')).toBeInTheDocument();
    view.unmount();

    seedTable({ seats: { 'device-a': 'char-1' } });
    expect(within(row('Linnet Corbie')).getByText('Not played on any device yet')).toBeInTheDocument();
    // No hero on another device: nothing to play here instead.
    expect(screen.queryByRole('switch', { name: 'Both heroes played here' })).not.toBeInTheDocument();
  });

  it('Both here: a switch while the other hero is played on another device', async () => {
    const { user } = seedTable();
    const both = screen.getByRole('switch', { name: 'Both heroes played here' });
    expect(both).not.toBeChecked();
    expect(both).toHaveAccessibleDescription(
      "Turn this on while the second player sits at this device: Linnet Corbie's rolls, death saving throws and level-ups " +
        'then happen here. It turns off when you leave the table.',
    );
    await user.click(both);
    expect(mocks.setBothHere).toHaveBeenCalledExactlyOnceWith(true);

    act(() => useShare.setState({ bothHere: true }));
    expect(screen.getByRole('switch', { name: 'Both heroes played here' })).toBeChecked();
    expect(within(row('Linnet Corbie')).getByText('Played here')).toBeInTheDocument();
  });

  it('Level up ready on a hero played here: from the DM\'s mark (levelUpAt), or from the XP cue', () => {
    const marked = [
      { characterId: 'char-1', levelUpAt: 3 },
      { characterId: 'char-2', levelUpAt: 3 },
    ];
    const { view } = seedTable({ campaign: { party: marked } });
    expect(within(row('Mira Voss')).getByText('Level up ready')).toBeInTheDocument();
    expect(within(row('Mira Voss')).getByText("Tell the DM you're ready to level up.")).toBeInTheDocument();
    // The other device's hero levels up there.
    expect(within(row('Linnet Corbie')).queryByText('Level up ready')).not.toBeInTheDocument();
    view.unmount();

    // A mark from an earlier level counts for nothing; milestone levelling has no XP cue.
    const old = seedTable({ campaign: { party: [{ characterId: 'char-1', levelUpAt: 2 }, { characterId: 'char-2' }] } });
    expect(screen.queryByText('Level up ready')).not.toBeInTheDocument();
    old.view.unmount();

    seedTable({ campaign: { settings: { ...sampleSettings(), milestoneLeveling: false } }, party: [sampleCharacter({ xp: 2_700 }), sampleSecondHero()] });
    expect(within(row('Mira Voss')).getByText('Level up ready')).toBeInTheDocument();
  });

  it('"Linnet Corbie is dying" on any hero at 0 Hit Points who is neither stable nor dead', () => {
    const down = sampleSecondHero({ hp: { max: 24, current: 0, temp: 0 } });
    const { view } = seedTable({ party: [sampleCharacter(), down] });
    expect(within(row('Linnet Corbie')).getByText('Linnet Corbie is dying')).toBeInTheDocument();
    expect(screen.queryByText('Mira Voss is dying')).not.toBeInTheDocument();
    view.unmount();

    const stable = { ...down, deathSaves: { ...down.deathSaves, stable: true } };
    seedTable({ party: [sampleCharacter(), stable] });
    expect(screen.queryByText('Linnet Corbie is dying')).not.toBeInTheDocument();
  });

  it("asks before marking the other device's hero away; this device's hero, and coming back, ask nothing", async () => {
    const { user, spies } = seedTable();
    await user.click(screen.getByRole('switch', { name: 'Linnet Corbie is away' }));
    const dialog = screen.getByRole('dialog', { name: 'Mark Linnet Corbie away?' });
    expect(within(dialog).getByText("Linnet Corbie's player can bring Linnet Corbie back.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(spies.setAway).not.toHaveBeenCalled();

    await user.click(screen.getByRole('switch', { name: 'Linnet Corbie is away' }));
    await user.click(screen.getByRole('button', { name: 'Mark away' }));
    expect(spies.setAway).toHaveBeenCalledExactlyOnceWith('char-2', true);
    expect(screen.queryByRole('dialog', { name: 'Mark Linnet Corbie away?' })).not.toBeInTheDocument();

    // Back at the table: no question.
    await user.click(screen.getByRole('switch', { name: 'Linnet Corbie is away' }));
    expect(spies.setAway).toHaveBeenLastCalledWith('char-2', false);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it("marks this device's own hero away without asking", async () => {
    const { user, spies } = seedTable();
    await user.click(screen.getByRole('switch', { name: 'Mira Voss is away' }));
    expect(spies.setAway).toHaveBeenCalledExactlyOnceWith('char-1', true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('turns the Away switches off while changes are off, saying why', () => {
    seedTable();
    const words = "Linnet Corbie's device is running the DM; you can change this when it finishes.";
    act(() => useShare.setState({ editsOff: words }));
    for (const name of ['Mira Voss is away', 'Linnet Corbie is away']) {
      const control = screen.getByRole('switch', { name });
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(words);
    }
  });

  it('a campaign that is not shared shows none of it', () => {
    seedGame({ campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty(), combat: null });
    render(<PartyPanel />);
    expect(screen.queryByText(/^Played /)).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Both heroes played here' })).not.toBeInTheDocument();
  });
});
