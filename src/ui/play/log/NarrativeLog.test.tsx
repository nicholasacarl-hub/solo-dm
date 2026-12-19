import '../testing/setup';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dm } from '@/dm';
import { useGame } from '@/state/gameStore';
import { useSettings } from '@/state/settingsStore';
import { closeSharedTable } from '@/state/shareStore';
import type { HeadTurn } from '@/storage/party/format';
import { sampleLog, sampleParty, samplePartyCampaign, sharedHead, shareRecord } from '@/test/fixtures';
import type { LogEntry, TranscriptMessage } from '@/types';
import { usePlayView } from '../playView';
import { useNewSince } from '../share/newSince';
import { sampleHomebrew } from '../testing/fakeGame';
import { resetDmMock } from '../testing/dmMock';
import { seedGame, seedShared } from '../testing/seed';
import { activeChoicesEntryId, latestErrorEntryId, NarrativeLog } from './NarrativeLog';

vi.mock('@/dm', () => import('../testing/dmMock'));
vi.mock('@/images', () => import('../testing/imagesMock'));

const meta = { campaignId: 'camp-1', sessionId: 'sess-1', createdAt: 1 };

const recap: LogEntry = {
  ...meta,
  id: 'log-recap',
  seq: 0.5,
  kind: 'recap',
  sessionNumber: 1,
  text: 'You came home to **Saltmarsh** the night the lantern relit itself.',
};

function renderLog(log: LogEntry[] = sampleLog()) {
  const spies = seedGame({ log });
  render(<NarrativeLog />);
  return { spies, log: screen.getByRole('log', { name: 'Story so far' }) };
}

beforeEach(() => {
  resetDmMock();
  useSettings.setState({ narrationFont: 'serif' });
});

describe('NarrativeLog', () => {
  it('renders every kind of entry in sampleLog()', () => {
    const { log } = renderLog([recap, ...sampleLog()]);

    // session divider
    expect(within(log).getByRole('heading', { name: 'Session 1' })).toBeInTheDocument();
    // recap card
    expect(within(log).getByRole('heading', { name: 'Previously…' })).toBeInTheDocument();
    // DM narration (markdown)
    expect(within(log).getByText(/Fog rolls off the water/)).toBeInTheDocument();
    expect(within(log).getByText('Saltmarsh docks').tagName).toBe('STRONG');
    // player bubble
    expect(within(log).getByText('I sit beside Tam and ask what exactly he saw that night.')).toBeInTheDocument();
    // player roll card with text outcome
    expect(within(log).getByText('Insight check')).toBeInTheDocument();
    expect(within(log).getByText('vs DC 12')).toBeInTheDocument();
    expect(within(log).getByText('Success')).toBeInTheDocument();
    // critical DM attack roll
    expect(within(log).getByText('Bandit 1 attacks Mira')).toBeInTheDocument();
    expect(within(log).getByText('vs AC 12')).toBeInTheDocument();
    expect(within(log).getByText('Critical hit')).toBeInTheDocument();
    // secret DM roll stays behind the screen
    expect(within(log).getByText('The DM rolls behind the screen')).toBeInTheDocument();
    expect(within(log).queryByText('Bandit stealth (secret)')).not.toBeInTheDocument();
    // tool lines
    expect(within(log).getByText('Journal: Old Tam (NPC) added')).toBeInTheDocument();
    expect(within(log).getByText('HP 17 → 12 (5 slashing)')).toBeInTheDocument();
    // suggested actions
    expect(within(log).getByRole('group', { name: 'Suggested actions' })).toBeInTheDocument();
    // system note
    expect(within(log).getByText(/You edited your character sheet/)).toBeInTheDocument();
    // error with Retry (it is the latest thing that happened)
    expect(within(log).getByText('The DM could not be reached (network error).')).toBeInTheDocument();
    expect(within(log).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('renders narration in the serif style when that setting is on', () => {
    const { log } = renderLog();
    const narration = within(log)
      .getByText(/Fog rolls off the water/)
      .closest('.narration');
    expect(narration).toHaveClass('narration-serif');
  });

  it('uses the sans narration style when the setting says so', () => {
    useSettings.setState({ narrationFont: 'sans' });
    const { log } = renderLog();
    expect(
      within(log)
        .getByText(/Fog rolls off the water/)
        .closest('.narration'),
    ).not.toHaveClass('narration-serif');
  });

  it('sends a suggested action to the DM with one tap', async () => {
    const user = userEvent.setup();
    const { log } = renderLog();
    await user.click(within(log).getByRole('button', { name: 'Pull Tam behind the nets' }));
    expect(dm.sendPlayerMessage).toHaveBeenCalledWith('Pull Tam behind the nets');
  });

  it('disables suggested actions while the DM is busy', () => {
    seedGame({ log: sampleLog(), dm: { phase: 'streaming', activity: null, error: null, retryable: false } });
    render(<NarrativeLog />);
    expect(screen.getByRole('button', { name: 'Turn and face them' })).toBeDisabled();
  });

  it('drops stale suggestions once the player has spoken', () => {
    const log = [...sampleLog(), { ...meta, id: 'p-2', seq: 50, kind: 'player', text: 'I run.' } as LogEntry];
    renderLog(log);
    expect(screen.queryByRole('group', { name: 'Suggested actions' })).not.toBeInTheDocument();
  });

  it('reveals a secret DM roll on request', async () => {
    const user = userEvent.setup();
    const { log } = renderLog();
    await user.click(within(log).getByRole('button', { name: 'Reveal' }));
    expect(within(log).getByText('Bandit stealth (secret)')).toBeInTheDocument();
    expect(within(log).getByText('Secret roll')).toBeInTheDocument();
  });

  it('shows secret DM rolls when "Reveal all DM rolls" is on or the campaign shows them', () => {
    const { log } = renderLog();
    act(() => usePlayView.getState().setRevealAllDmRolls(true));
    expect(within(log).getByText('Bandit stealth (secret)')).toBeInTheDocument();

    act(() => usePlayView.getState().setRevealAllDmRolls(false));
    expect(within(log).queryByText('Bandit stealth (secret)')).not.toBeInTheDocument();
    act(() => {
      const campaign = useGame.getState().campaign!;
      useGame.setState({ campaign: { ...campaign, settings: { ...campaign.settings, showDmRolls: true } } });
    });
    expect(within(log).getByText('Bandit stealth (secret)')).toBeInTheDocument();
  });

  it('retries the latest failed request', async () => {
    const user = userEvent.setup();
    const { log } = renderLog();
    await user.click(within(log).getByRole('button', { name: 'Retry' }));
    expect(dm.retry).toHaveBeenCalledTimes(1);
  });

  it('shows advantage dice with the dropped d20 struck through and a physical-dice badge', () => {
    const roll: LogEntry = {
      ...meta,
      id: 'adv',
      seq: 60,
      kind: 'roll',
      actor: 'player',
      purpose: 'Perception check',
      secret: false,
      manual: true,
      roll: {
        expression: '2d20kh1+3',
        total: 20,
        modifier: 3,
        breakdown: 'd20 (17, ~~4~~) + 3 = 20',
        natural: 17,
        advantage: 'advantage',
        dice: [
          { sides: 20, value: 17 },
          { sides: 20, value: 4, dropped: true },
        ],
        dc: 22,
        success: false,
      },
    };
    const { log } = renderLog([roll]);
    expect(within(log).getByText('Advantage')).toBeInTheDocument();
    expect(within(log).getByText('Failure')).toBeInTheDocument();
    expect(within(log).getByText('Physical dice')).toBeInTheDocument();
    const dropped = within(log).getByText('4', { selector: 's' });
    expect(dropped.tagName).toBe('S');
  });

  it('shows a roll against a hidden DC or AC without the target, the verdict or a telling colour', () => {
    const roll = (id: string, patch: Partial<Extract<LogEntry, { kind: 'roll' }>>): LogEntry =>
      ({ ...meta, id, seq: 61, kind: 'roll', actor: 'player', secret: false, ...patch }) as LogEntry;
    const d20 = (natural: number, modifier: number) => ({
      expression: `1d20+${modifier}`,
      total: natural + modifier,
      dice: [{ sides: 20, value: natural }],
      modifier,
      breakdown: `d20 (${natural}) + ${modifier} = ${natural + modifier}`,
      natural,
      isCritical: natural === 20,
      isFumble: natural === 1,
    });
    const { log } = renderLog([
      // The DM side leaves a hidden DC (and so the verdict) out of the logged roll.
      roll('insight', { rollType: 'skill', purpose: 'Insight check — read the stranger', roll: d20(8, 1) }),
      roll('swing', { rollType: 'attack', purpose: 'Greatsword attack', roll: d20(20, 5) }),
      // A verdict that somehow arrives without its target is not shown either.
      roll('save', { rollType: 'save', purpose: 'Wisdom saving throw', roll: { ...d20(14, 2), success: true } }),
    ]);
    expect(within(log).queryByText(/^vs /)).not.toBeInTheDocument();
    expect(within(log).queryByText(/^(Success|Failure|Hit|Miss)$/)).not.toBeInTheDocument();
    // Natural 20s are rules facts, not the DM's verdict.
    expect(within(log).getByText('Critical hit')).toBeInTheDocument();
    expect(within(log).getByText('9')).toHaveClass('text-text');
    expect(within(log).getByText('16')).toHaveClass('text-text');
  });

  it('expands tool details and offers View and Veto on homebrew lines', async () => {
    const user = userEvent.setup();
    const line: LogEntry = {
      ...meta,
      id: 'hb',
      seq: 70,
      kind: 'tool',
      tool: 'create_homebrew',
      icon: 'homebrew',
      summary: "Homebrew created: Tidecaller's Mark (boon)",
      detail: 'Breathe water for **10 minutes**.',
    };
    const spies = seedGame({ log: [line], homebrew: sampleHomebrew() });
    render(<NarrativeLog />);

    await user.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('10 minutes').tagName).toBe('STRONG');

    await user.click(screen.getByRole('button', { name: "View homebrew Tidecaller's Mark" }));
    const viewer = screen.getByRole('heading', { name: "Tidecaller's Mark" }).closest('dialog')!;
    expect(within(viewer).getByText(/Narrower than the 3rd-level spell/)).toBeInTheDocument();
    await user.click(within(viewer).getByRole('button', { name: 'Close' }));

    await user.click(screen.getByRole('button', { name: "Veto homebrew Tidecaller's Mark" }));
    expect(spies.queueDmNotice).toHaveBeenCalledWith(
      'The player vetoed homebrew "Tidecaller\'s Mark". Retire or rework it.',
    );
    expect(screen.getByRole('button', { name: "Vetoed homebrew Tidecaller's Mark" })).toBeDisabled();
  });

  it('gives a transformation a prominent card with what changed, not a one-line note', async () => {
    const user = userEvent.setup();
    const line: LogEntry = {
      ...meta,
      id: 'tf',
      seq: 71,
      kind: 'tool',
      tool: 'transform_character',
      icon: 'transform',
      summary: 'Transformation: Vampiric Curse takes hold (stage 1 of 3, imposed)',
      detail: '- Resistance to **necrotic** damage\n- Sunlight Sensitivity',
    };
    const plain: LogEntry = { ...meta, id: 'hp', seq: 72, kind: 'tool', tool: 'update_character', icon: 'hp', summary: 'HP 12 → 9' };
    seedGame({ log: [line, plain] });
    render(<NarrativeLog />);

    const card = screen.getByRole('region', { name: 'Transformation' });
    // The heading already says "Transformation", so the summary doesn't repeat it.
    expect(within(card).getByText('Vampiric Curse takes hold (stage 1 of 3, imposed)')).toBeInTheDocument();
    expect(card).toHaveClass('border-arcane/40');
    // What changed is shown right away, and can be folded.
    expect(within(card).getByText('necrotic').tagName).toBe('STRONG');
    await user.click(within(card).getByRole('button', { name: 'Hide what changed' }));
    expect(within(card).queryByText('necrotic')).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'What changed' })).toHaveAttribute('aria-expanded', 'false');
    // Ordinary tool lines stay small.
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(screen.getByText('HP 12 → 9').closest('[data-kind]')).toHaveClass('mt-2');
    expect(card.closest('[data-kind]')).toHaveClass('mt-5');
  });

  it('keeps a secret transformation line behind the screen like any secret note', () => {
    const line: LogEntry = {
      ...meta,
      id: 'tf-secret',
      seq: 73,
      kind: 'tool',
      tool: 'transform_character',
      icon: 'transform',
      summary: 'The curse advances to stage 2',
      secret: true,
    };
    seedGame({ log: [line] });
    render(<NarrativeLog />);
    expect(screen.getByText('The DM made a secret note.')).toBeInTheDocument();
    expect(screen.queryByText('The curse advances to stage 2')).not.toBeInTheDocument();
  });

  it('keeps the DM notes collapsed behind a spoiler warning', () => {
    const entry: LogEntry = {
      ...meta,
      id: 'r',
      seq: 80,
      kind: 'dm',
      text: 'The door creaks.',
      reasoning: 'The cult waits inside.',
    };
    renderLog([entry]);
    const summary = screen.getByText(/DM's notes \(may contain spoilers\)/);
    const details = summary.closest('details')!;
    expect(details).not.toHaveAttribute('open');
  });

  it('shows a caret while narration streams and announces it only once finished', () => {
    const streaming: LogEntry = { ...meta, id: 'live', seq: 90, kind: 'dm', text: 'The fog', streaming: true };
    seedGame({ log: [...sampleLog(), streaming] });
    render(<NarrativeLog />);
    const article = screen.getByText('The fog').closest('article')!;
    expect(article).toHaveAttribute('aria-busy', 'true');
    const announcer = document.querySelector('[aria-live="polite"]')!;
    expect(announcer).toHaveTextContent('');

    act(() => {
      useGame.setState({
        log: useGame
          .getState()
          .log.map((e) => (e.id === 'live' ? { ...e, text: 'The fog *parts*.', streaming: false } : e)),
      });
    });
    expect(announcer).toHaveTextContent('The DM: The fog parts.');
    expect(screen.getByText('parts').closest('article')).not.toHaveAttribute('aria-busy');
  });

  it("shows the DM's note under a reply the player stopped as a marker on that reply", () => {
    const stopped: LogEntry = { ...meta, id: 'cut', seq: 91, kind: 'dm', text: 'A hooded figure waits beyond, a kn' };
    const note: LogEntry = {
      ...meta,
      id: 'stop-note',
      seq: 92,
      kind: 'system',
      level: 'info',
      text: 'Stopped. The DM will know its reply was cut off here.',
    };
    const { log } = renderLog([stopped, note]);
    const marker = within(log).getByText('Stopped. The DM will know its reply was cut off here.');
    expect(marker.closest('[data-kind="system"]')).toHaveClass('mt-2');
    expect(marker.closest('p')).not.toHaveClass('justify-center');
  });

  it("marks narration the DM never saw, and the player's words it hasn't answered", () => {
    const at = (createdAt: number) => ({ ...meta, createdAt });
    const transcriptMessage = (role: 'user' | 'assistant', createdAt: number, n: number): TranscriptMessage => ({
      id: `m-${n}`,
      sessionId: 'sess-1',
      seq: n,
      createdAt,
      param: { role, content: [{ type: 'text', text: role }] },
    });
    const log: LogEntry[] = [
      { ...at(110), id: 'open', seq: 1, kind: 'dm', text: 'Fog rolls off the water.' },
      { ...at(200), id: 'p-1', seq: 2, kind: 'player', text: 'I open the door.' },
      // Streamed, then the request failed (or the page reloaded) before the reply was saved.
      {
        ...at(310),
        id: 'partial',
        seq: 3,
        kind: 'dm',
        text: 'A hooded figure waits beyond',
        streaming: true,
        choices: ['Draw steel'],
      },
    ];
    const transcript = [transcriptMessage('user', 100, 1), transcriptMessage('assistant', 150, 2), transcriptMessage('user', 200, 3)];
    seedGame({ log, transcript });
    render(<NarrativeLog />);

    expect(screen.getByText(/Cut off\. The DM never saw this text/)).toBeInTheDocument();
    expect(screen.getAllByText(/Cut off/)).toHaveLength(1);
    expect(screen.getByText('A hooded figure waits beyond').closest('article')).not.toHaveAttribute('aria-busy');
    expect(screen.queryByRole('group', { name: 'Suggested actions' })).not.toBeInTheDocument();
    expect(screen.getByText('Not answered yet. It goes to the DM with your next message.')).toBeInTheDocument();

    // While the DM works on it, nothing is missed yet.
    act(() => useGame.setState({ dm: { phase: 'thinking', activity: null, error: null, retryable: false } }));
    expect(screen.queryByText(/Not answered yet/)).not.toBeInTheDocument();
  });

  it('is a log region that does not live-announce its contents', () => {
    const { log } = renderLog();
    expect(log).toHaveAttribute('aria-live', 'off');
  });

  it('shows an empty state before the story begins', () => {
    renderLog([]);
    expect(screen.getByText('The story is about to begin')).toBeInTheDocument();
  });
});

describe('log helpers', () => {
  it('finds the DM entry whose choices are still current', () => {
    const log = sampleLog();
    const withChoices = log.find((e) => e.kind === 'dm' && e.choices)!;
    expect(activeChoicesEntryId(log)).toBe(withChoices.id);
    const later: LogEntry = { ...meta, id: 'dm-2', seq: 99, kind: 'dm', text: 'Next.' };
    expect(activeChoicesEntryId([...log, later])).toBeNull();
  });

  it('only treats an error as retryable while nothing happened after it', () => {
    const log = sampleLog();
    const error = log.find((e) => e.kind === 'error')!;
    expect(latestErrorEntryId(log)).toBe(error.id);
    const player: LogEntry = { ...meta, id: 'p', seq: 99, kind: 'player', text: 'Hello' };
    expect(latestErrorEntryId([...log, player])).toBeNull();
  });
});

describe('NarrativeLog at a shared table (C5)', () => {
  /** sampleLog() with its choices given to `next` (DmLogEntry.next). */
  const choicesFor = (next?: string): LogEntry[] =>
    sampleLog().map((e) => (e.kind === 'dm' && e.choices ? { ...e, ...(next ? { next } : {}) } : e));

  /** This device ('device-a') plays Mira Voss; 'device-b' plays Linnet Corbie. */
  function renderShared(log: LogEntry[], turn: HeadTurn | null = null) {
    localStorage.setItem('solo-dm:device-id', 'device-a');
    useSettings.setState({ apiKey: 'sk-ant-TEST-ONLY', mockMode: false });
    seedGame({ log, campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty() });
    seedShared(shareRecord({ file: sharedHead({ turn }), turnSeenAt: turn ? Date.now() : null }));
    render(<NarrativeLog />);
  }

  afterEach(() => {
    closeSharedTable();
    localStorage.clear();
    useSettings.getState().reset();
  });

  it("puts a muted line in place of the choices the DM gave the other device's hero", () => {
    renderShared(choicesFor('Linnet Corbie'));
    expect(screen.getByText("Linnet Corbie's player chooses on the other device.")).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Suggested actions' })).not.toBeInTheDocument();
  });

  it('shows the choices of the hero played here, and they go as that hero', async () => {
    const user = userEvent.setup();
    renderShared(choicesFor('Mira'));
    await user.click(screen.getByRole('button', { name: 'Pull Tam behind the nets' }));
    expect(dm.sendPlayerMessage).toHaveBeenCalledWith('Pull Tam behind the nets', 'char-1');
  });

  it("shows choices given to nobody, and they follow Send: off while the other device's DM is busy", () => {
    renderShared(choicesFor(), { device: 'device-b', kind: 'other', hero: null, words: '', at: 0 });
    const choice = screen.getByRole('button', { name: 'Turn and face them' });
    expect(choice).toBeDisabled();
    expect(choice).toHaveAccessibleDescription("The DM is busy on Linnet Corbie's device.");
  });

  it("turns a homebrew line's Veto off, saying why, while changes are off (C6): no note for the DM", async () => {
    const words = "Linnet Corbie's device is running the DM; you can change this when it finishes.";
    const line: LogEntry = {
      ...meta,
      id: 'hb',
      seq: 70,
      kind: 'tool',
      tool: 'create_homebrew',
      icon: 'homebrew',
      summary: "Homebrew created: Tidecaller's Mark (boon)",
    };
    localStorage.setItem('solo-dm:device-id', 'device-a');
    const spies = seedGame({ log: [line], homebrew: sampleHomebrew(), campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty() });
    seedShared(shareRecord(), { editsOff: words });
    render(<NarrativeLog />);
    const user = userEvent.setup();

    const veto = screen.getByRole('button', { name: "Veto homebrew Tidecaller's Mark" });
    expect(veto).toBeDisabled();
    expect(veto).toHaveAccessibleDescription(words);
    await user.click(veto);
    await user.click(screen.getByRole('button', { name: "View homebrew Tidecaller's Mark" }));
    const viewer = screen.getByRole('heading', { name: "Tidecaller's Mark" }).closest('dialog')!;
    const inViewer = within(viewer).getByRole('button', { name: 'Veto' });
    expect(inViewer).toBeDisabled();
    expect(inViewer).toHaveAccessibleDescription(words);
    await user.click(inViewer);
    expect(spies.queueDmNotice).not.toHaveBeenCalled();
  });

  it('a campaign that is not shared shows every choice, as before', () => {
    seedGame({ log: choicesFor('Linnet Corbie'), campaign: samplePartyCampaign({ sessionCount: 2 }), party: sampleParty() });
    render(<NarrativeLog />);
    expect(screen.getByRole('group', { name: 'Suggested actions' })).toBeInTheDocument();
    expect(screen.queryByText(/chooses on the other device/)).not.toBeInTheDocument();
  });
});

describe('"New since you last played" (extras E2)', () => {
  const WORDS = 'I sit beside Tam and ask what exactly he saw that night.';
  const HEADING = { name: 'New since you last played' };
  /** The divider before sampleLog()'s player entry (its third). */
  const atPlayer = () => useNewSince.setState({ campaignId: 'camp-1', entryId: sampleLog()[2].id });

  /** jsdom lays nothing out: the log element is 600 px tall unless a test says otherwise. */
  function size(log: HTMLElement, clientHeight = 600) {
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: clientHeight });
  }

  /** The log element's own scrollTo, recorded. */
  function stubScroll(log: HTMLElement) {
    const scrollTo = vi.fn();
    log.scrollTo = scrollTo as unknown as typeof log.scrollTo;
    return scrollTo;
  }

  afterEach(() => {
    useNewSince.setState({ campaignId: null, entryId: null });
  });

  it('is a heading right before the first new entry', () => {
    atPlayer();
    const { log } = renderLog();
    const heading = within(log).getByRole('heading', HEADING);
    const words = within(log).getByText(WORDS);
    expect(heading.compareDocumentPosition(words) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(heading.closest('[data-new-since]')?.nextElementSibling).toContainElement(words);
    expect(within(log).getAllByRole('heading', HEADING)).toHaveLength(1);
  });

  it('takes the view to a divider that appears, once', () => {
    const { log } = renderLog();
    size(log);
    const scrollTo = stubScroll(log);
    act(atPlayer);
    expect(within(log).getByRole('heading', HEADING)).toBeInTheDocument();
    // jsdom's rectangles are zeros: 16 px above the divider is -16.
    expect(scrollTo).toHaveBeenCalledOnce();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: -16 });

    // The same divider through a re-render and a change of play tab: no second scroll.
    act(() => usePlayView.getState().setMobileTab('sheet'));
    act(() => usePlayView.getState().setMobileTab('story'));
    act(() => useGame.setState({ dm: { phase: 'thinking', activity: null, error: null, retryable: false } }));
    expect(scrollTo).toHaveBeenCalledOnce();
  });

  it("waits for a phone's hidden story panel to have a size, then scrolls once", () => {
    act(() => usePlayView.getState().setMobileTab('sheet'));
    const { log } = renderLog();
    size(log, 0);
    const scrollTo = stubScroll(log);
    act(atPlayer);
    expect(within(log).getByRole('heading', HEADING)).toBeInTheDocument();
    expect(scrollTo).not.toHaveBeenCalled();

    size(log, 600);
    act(() => usePlayView.getState().setMobileTab('story'));
    expect(scrollTo).toHaveBeenCalledOnce();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: -16 });
  });

  it('reaches back to the divider; "Show earlier entries" shows the rest', async () => {
    const user = userEvent.setup();
    const many: LogEntry[] = Array.from({ length: 400 }, (_, i) => ({ ...meta, id: `p-${i}`, seq: i + 1, kind: 'player', text: `Step ${i}.` }));
    useNewSince.setState({ campaignId: 'camp-1', entryId: 'p-100' });
    const { log } = renderLog(many);
    expect(within(log).getByText('Step 100.')).toBeInTheDocument();
    expect(within(log).queryByText('Step 99.')).not.toBeInTheDocument();
    await user.click(within(log).getByRole('button', { name: 'Show earlier entries (100)' }));
    expect(within(log).queryByRole('button', { name: /Show earlier entries/ })).not.toBeInTheDocument();
    expect(within(log).getByText('Step 0.')).toBeInTheDocument();
  });

  it("draws nothing for another campaign's divider: the same log as without one", () => {
    useNewSince.setState({ campaignId: 'camp-9', entryId: sampleLog()[2].id });
    const { log } = renderLog();
    const other = log.innerHTML;
    expect(within(log).queryByRole('heading', HEADING)).not.toBeInTheDocument();

    // The same mounted log, with this campaign's divider and then none (keyed entries keep their ids).
    act(atPlayer);
    expect(within(log).getByRole('heading', HEADING)).toBeInTheDocument();
    act(() => useNewSince.setState({ campaignId: null, entryId: null }));
    expect(within(log).queryByRole('heading', HEADING)).not.toBeInTheDocument();
    expect(log.innerHTML).toBe(other);
  });
});
