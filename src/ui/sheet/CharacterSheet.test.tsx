import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBuilderData } from '@/data';
import { addAcSpell, endAcSpell, setConcentration } from '@/engine/character';
import { generatePortrait } from '@/images';
import { useGame } from '@/state/gameStore';
import { closeSharedTable, useShare } from '@/state/shareStore';
import { importedPlaceholder } from '@/lib/importedContent';
import { sampleCampaign, sampleCharacter, samplePartyCampaign, sampleSecondHero, shareRecord } from '@/test/fixtures';
import { GLOAMWOOD_TITLE, SRD_BUILDER_DATA, importedRef } from '@/test/structuredFixtures';
import type { BuilderData, Character, Feature, InventoryItem, KnownSpell, Transformation } from '@/types';
import { Toaster } from '@/ui/components/toast';
import { builderFixture } from '@/ui/builder/testing/builderFixture';
import { clearRolls, queueRolls } from '@/ui/builder/testing/fakeEngine';
import { installDialogPolyfill, resetFakeGame } from '@/ui/builder/testing/fakeGameStore';
import { PAINTED_PORTRAIT, resetImagesMock, withImages } from '@/ui/play/testing/imagesMock';
import { CharacterSheet } from './CharacterSheet';
import { LevelUpDialog } from './LevelUpDialog';
import type { SheetChange } from './useSheetActions';
import { VitalsPanel } from './VitalsPanel';

vi.mock('@/engine', async () => (await import('@/ui/builder/testing/fakeEngine')).fakeEngine);
vi.mock('@/images', () => import('@/ui/play/testing/imagesMock'));
vi.mock('@/state/gameStore', async () => (await import('@/ui/builder/testing/fakeGameStore')).fakeGameStoreModule());
const mocks = vi.hoisted(() => ({ builder: null as BuilderData | null }));
vi.mock('@/data', async () => {
  const { builderFixture, spellFixture } = await import('@/ui/builder/testing/builderFixture');
  const spells = spellFixture();
  const index = {
    get: (id: string) => spells.find((s) => s.id === id),
    findByName: (name: string) => spells.find((s) => s.name === name),
    // The spell choices' lists (useSpellOptions).
    list: (q: { kind?: string }) => spells.filter((s) => !q.kind || s.kind === q.kind),
  };
  return {
    loadBuilderData: async () => builderFixture(),
    // Counted: a sheet without open spell choices loads no class data.
    useBuilderData: vi.fn(() => ({ data: mocks.builder ?? builderFixture(), error: null, loading: false })),
    getRulesIndex: async () => index,
    useRulesIndex: () => index,
    useRulesIndexState: () => ({ index, loading: false, error: null }),
  };
});

function Harness({
  editable = true,
  variant = 'full' as const,
  lock = null,
}: {
  editable?: boolean;
  variant?: 'full' | 'compact';
  lock?: string | null;
}) {
  const character = useGame((s) => s.character);
  return character ? <CharacterSheet character={character} editable={editable} variant={variant} lock={lock} /> : null;
}

const notices = () => vi.mocked(useGame.getState().queueDmNotice).mock.calls.map(([text]) => text);

beforeAll(() => installDialogPolyfill());
afterEach(cleanup);

beforeEach(() => {
  clearRolls();
  resetImagesMock();
  mocks.builder = null;
  resetFakeGame({ campaign: sampleCampaign(), character: sampleCharacter() });
});

describe('CharacterSheet', () => {
  it('applies quick damage through updateCharacter and tells the DM', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(screen.getByLabelText('Amount of damage or healing'), '5');
    await user.click(screen.getByRole('button', { name: 'Damage' }));
    expect(useGame.getState().updateCharacter).toHaveBeenCalledTimes(1);
    expect(useGame.getState().character?.hp.current).toBe(7);
    expect(notices()).toEqual(['Player changed HP 12 → 7 (5 damage)']);
    expect(screen.getByLabelText('7 of 17 hit points')).toBeInTheDocument();
  });

  it('heals, capped at the maximum', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(screen.getByLabelText('Amount of damage or healing'), '9');
    await user.click(screen.getByRole('button', { name: 'Heal' }));
    expect(useGame.getState().character?.hp.current).toBe(17);
    expect(notices()).toEqual(['Player changed HP 12 → 17 (healed 9)']);
  });

  it('marks a spell slot as used from the Spells tab', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    await user.click(screen.getByRole('button', { name: '1st level slots 1 of 4: available — mark as used' }));
    expect(useGame.getState().character?.spellcasting?.slots[1]).toEqual({ max: 4, used: 2 });
    expect(notices()).toEqual(['Player marked a 1st-level slot as used (2/4 left)']);
  });

  it('toggles prepared spells and opens a spell entry', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    await user.click(screen.getByRole('checkbox', { name: 'Prepared: Magic Missile' }));
    expect(notices()).toEqual(['Player unprepared Magic Missile']);
    await user.click(screen.getByRole('button', { name: 'Shield' }));
    expect(await screen.findByText(/an imperceptible barrier of magical force/i)).toBeInTheDocument();
  });

  it("shows a spell's notes under its row and above its rules text, as the DM sees them", async () => {
    const user = userEvent.setup();
    const hero = sampleCharacter();
    const notes = 'Granted by the moth shrine: cast once at dusk without a slot.';
    const pulled = { notes: importedPlaceholder(GLOAMWOOD_TITLE), ref: { ...importedRef({ kind: 'spell', entryName: 'Sleep', part: undefined, level: undefined }), redacted: true as const } };
    const spells = hero.spellcasting!.spells.map((s) => (s.name === 'Shield' ? { ...s, notes: `  ${notes}\n` } : s.name === 'Sleep' ? { ...s, ...pulled } : s));
    resetFakeGame({ campaign: sampleCampaign(), character: { ...hero, spellcasting: { ...hero.spellcasting!, spells } } });
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    const row = screen.getByRole('button', { name: 'Shield' }).closest('li')!;
    expect(within(row).getByText(notes)).toBeInTheDocument();
    // A spell without notes gets no notes line.
    expect(screen.getByRole('button', { name: 'Magic Missile' }).closest('li')!.querySelectorAll('p')).toHaveLength(0);
    // Notes a save left out (they quoted a book) read plainly, not as the DM's placeholder sentence.
    expect(within(screen.getByRole('button', { name: 'Sleep' }).closest('li')!).getByText('Notes left out of this save (they quoted “The Gloamwood Almanac”).')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Shield' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(notes)).toBeInTheDocument();
    expect(within(dialog).getByText('Notes:')).toBeInTheDocument();
    const rules = await within(dialog).findByText(/an imperceptible barrier of magical force/i);
    // Above the rules text.
    expect(within(dialog).getByText('Notes:').compareDocumentPosition(rules) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('spends Heroic Inspiration and sets exhaustion', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Inspiration' }));
    await user.click(screen.getByRole('button', { name: 'Set exhaustion to 2' }));
    expect(useGame.getState().character).toMatchObject({ heroicInspiration: false, exhaustion: 2 });
    expect(notices()).toEqual(['Player spent Heroic Inspiration', 'Player changed exhaustion 0 → 2']);
  });

  it('logs unprompted rolls and tells the DM the result', async () => {
    const user = userEvent.setup();
    queueRolls(15);
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll Arcana check' }));
    const appendLog = vi.mocked(useGame.getState().appendLog);
    expect(appendLog).toHaveBeenCalledTimes(1);
    const entry = appendLog.mock.calls[0][0];
    expect(entry).toMatchObject({ kind: 'roll', actor: 'player', secret: false });
    expect(entry.kind === 'roll' && entry.purpose).toMatch(/\(unprompted\)$/);
    expect(entry.kind === 'roll' && entry.roll.total).toBe(15 + 5);
    // The DM reads the transcript, not the log, so the roll reaches it as a notice.
    expect(notices()).toEqual(['The player rolled arcana check on their own: 20 (d20 (15) + 5 = 20).']);
  });

  it('shows a total below 0 in the toast with a real minus sign (U+2212)', async () => {
    const user = userEvent.setup();
    const base = sampleCharacter();
    // STR 4 (−3), no Strength save proficiency: a natural 1 totals −2.
    resetFakeGame({ campaign: sampleCampaign(), character: { ...base, abilityScores: { ...base.abilityScores, str: 4 } } });
    queueRolls(1);
    render(
      <>
        <Harness />
        <Toaster />
      </>,
    );
    await user.click(screen.getByRole('button', { name: 'Roll Strength saving throw' }));
    const entry = vi.mocked(useGame.getState().appendLog).mock.calls[0][0];
    expect(entry.kind === 'roll' && entry.roll.total).toBe(-2);
    expect(screen.getByText(/^STR save: −2 \(/)).toBeInTheDocument();
    expect(screen.queryByText(/^STR save: -2/)).toBeNull();
  });

  it('asks for the die face in physical-dice mode', async () => {
    const user = userEvent.setup();
    const campaign = sampleCampaign();
    resetFakeGame({ campaign: { ...campaign, settings: { ...campaign.settings, playerRollMode: 'physical' } }, character: sampleCharacter() });
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll Intelligence saving throw' }));
    await user.type(screen.getByLabelText('d20 result'), '11');
    await user.click(screen.getByRole('button', { name: 'Log roll' }));
    const entry = vi.mocked(useGame.getState().appendLog).mock.calls[0][0];
    expect(entry).toMatchObject({ kind: 'roll', manual: true });
    expect(entry.kind === 'roll' && entry.roll.total).toBe(11 + 5);
    expect(notices()).toEqual(['The player rolled INT save on their own: 16 (d20 (11) + 5 = 16), on physical dice. Check: Fey Ancestry: Advantage on saving throws to avoid or end the Charmed condition.']);
  });

  // srd:rule:damage-and-healing-damage-rolls: "it's possible to deal 0 damage but not negative damage."
  describe("an attack's damage button with a penalty (srd:rule:damage-and-healing-damage-rolls)", () => {
    const club = { id: 'atk-club', name: 'Club', ability: 'str' as const, proficient: true, damage: '1d4', damageType: 'bludgeoning' };
    /** STR 4 (−3): the Club deals 1d4 − 3. */
    const weakHero = () => {
      const base = sampleCharacter();
      return { ...base, abilityScores: { ...base.abilityScores, str: 4 }, attacks: [...base.attacks, club] };
    };
    const FLOORED = "1d4-3 = -2 → 0 (damage can't be negative)";

    it('counts a total below 0 as 0 in the log, the toast and the DM notice, and says what it came to', async () => {
      const user = userEvent.setup();
      resetFakeGame({ campaign: sampleCampaign(), character: weakHero() });
      queueRolls(1);
      render(
        <>
          <Harness />
          <Toaster />
        </>,
      );
      await user.click(screen.getByRole('tab', { name: /Combat/ }));
      await user.click(screen.getByRole('button', { name: 'Roll Club damage, 1d4-3' }));
      const entry = vi.mocked(useGame.getState().appendLog).mock.calls[0][0];
      expect(entry.kind === 'roll' && entry.roll).toMatchObject({ total: 0, clampedFrom: -2, breakdown: FLOORED });
      expect(notices()).toEqual([`The player rolled Club damage on their own: 0 (${FLOORED}).`]);
      expect(screen.getByText(`Club damage: 0 (${FLOORED})`)).toBeInTheDocument();
    });

    it('takes a physical-dice total below 0 (a keypad with a minus sign) and counts it as 0', async () => {
      const user = userEvent.setup();
      const campaign = sampleCampaign();
      resetFakeGame({ campaign: { ...campaign, settings: { ...campaign.settings, playerRollMode: 'physical' } }, character: weakHero() });
      render(<Harness />);
      await user.click(screen.getByRole('tab', { name: /Combat/ }));
      await user.click(screen.getByRole('button', { name: 'Roll Club damage, 1d4-3' }));
      const total = screen.getByLabelText('Total');
      expect(total).not.toHaveAttribute('inputmode');
      await user.type(total, '-2');
      await user.click(screen.getByRole('button', { name: 'Log roll' }));
      const entry = vi.mocked(useGame.getState().appendLog).mock.calls[0][0];
      expect(entry).toMatchObject({ kind: 'roll', manual: true });
      expect(entry.kind === 'roll' && entry.roll).toMatchObject({ total: 0, clampedFrom: -2 });
      // "physical dice" once: the total's breakdown says it, so the notice adds nothing.
      expect(notices()).toEqual([`The player rolled Club damage on their own: 0 (1d4-3 = -2 (physical dice) → 0 (damage can't be negative)).`]);
    });
  });

  it('tells the DM about a death save once, through the death-save change', async () => {
    const user = userEvent.setup();
    queueRolls(12);
    resetFakeGame({ campaign: sampleCampaign(), character: sampleCharacter({ hp: { max: 17, current: 0, temp: 0 } }) });
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll death save' }));
    expect(vi.mocked(useGame.getState().appendLog)).toHaveBeenCalledTimes(1);
    expect(notices()).toEqual(['Player rolled a death saving throw: 12 — success (1 successes, 0 failures)']);
  });

  it('removes inventory items after confirming', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Inventory/ }));
    await user.click(screen.getByRole('button', { name: 'Remove Robe' }));
    await user.click(screen.getByRole('button', { name: 'Confirm removing Robe' }));
    expect(useGame.getState().character?.inventory.some((i) => i.name === 'Robe')).toBe(false);
    expect(notices()).toEqual(['Player removed Robe from their inventory']);
  });

  it('never removes the last of an item with the minus button', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Inventory/ }));
    await user.click(screen.getByRole('button', { name: 'One fewer Dagger' }));
    expect(useGame.getState().character?.inventory.find((i) => i.name === 'Dagger')?.quantity).toBe(1);
    // At 1 the minus button is off; only Remove (with its confirmation) takes the item away.
    expect(screen.getByRole('button', { name: 'One fewer Dagger' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'One fewer Robe' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'One fewer Robe' }));
    expect(useGame.getState().character?.inventory.some((i) => i.name === 'Robe')).toBe(true);
    expect(notices()).toEqual(['Player changed Dagger quantity 2 → 1']);
  });

  it('lists the hero’s damage resistances with the proficiencies', () => {
    resetFakeGame({ campaign: sampleCampaign(), character: sampleCharacter({ damageResistances: ['poison'] }) });
    render(<Harness />);
    expect(screen.getByText('Damage resistances').nextSibling).toHaveTextContent('Poison');
  });

  it('is read-only without editable', () => {
    render(<Harness editable={false} />);
    expect(screen.queryByRole('button', { name: 'Damage' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Roll / })).toBeNull();
    expect(screen.getByText('Mira Voss')).toBeInTheDocument();
  });

  it('renders the compact variant without tabs', () => {
    render(<Harness variant="compact" />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('list', { name: 'Ability scores' })).toBeInTheDocument();
  });
});

/**
 * What a browser's modal <dialog> does with focus and jsdom's doesn't (jsdom has no showModal() or close(), and the
 * shared polyfills move no focus): showModal() focuses an [autofocus] control, else the first focusable one (React
 * renders no autofocus attribute); close() gives focus back to the control that had it when showModal() ran. jsdom
 * itself already refuses focus inside a closed dialog (display: none), so focus() needs no stand-in.
 */
function emulateModalFocus(): () => void {
  const opener = new WeakMap<HTMLDialogElement, Element | null>();
  const focusable = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])';
  const spies = [
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
      opener.set(this, document.activeElement);
      this.setAttribute('open', '');
      (this.querySelector<HTMLElement>('[autofocus]') ?? this.querySelector<HTMLElement>(focusable))?.focus();
    }),
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function (this: HTMLDialogElement) {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      const back = opener.get(this);
      if (back instanceof HTMLElement && back.isConnected) back.focus();
      this.dispatchEvent(new Event('close'));
    }),
  ];
  return () => spies.forEach((spy) => spy.mockRestore());
}

describe('CharacterSheet — manual-roll dialog (physical dice)', () => {
  let restoreFocus = () => {};
  beforeEach(() => {
    const campaign = sampleCampaign();
    resetFakeGame({ campaign: { ...campaign, settings: { ...campaign.settings, playerRollMode: 'physical' } }, character: sampleCharacter() });
    restoreFocus = emulateModalFocus();
  });
  afterEach(() => restoreFocus());

  it('opens with focus on its number field, by mouse or keyboard, and gives focus back to the roll button on close', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const save = screen.getByRole('button', { name: 'Roll Intelligence saving throw' });
    await user.click(save);
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByLabelText('d20 result')).toHaveFocus());

    // Escape (the dialog's cancel event) closes it, and focus goes back to the roll button.
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(save).toHaveFocus();

    // Opened again from the keyboard: the field again; Close gives focus back too.
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByLabelText('d20 result')).toHaveFocus());
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(save).toHaveFocus();

    // A damage roll asks for its total, in the same way.
    await user.click(screen.getByRole('tab', { name: /Combat/ }));
    const damage = screen.getByRole('button', { name: /^Roll Dagger damage, / });
    await user.click(damage);
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByLabelText('Total')).toHaveFocus());
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(damage).toHaveFocus();
    expect(vi.mocked(useGame.getState().appendLog)).not.toHaveBeenCalled();
  });

  it('moves focus to the field as it opens, not a task later, so no frame shows Close focused', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('tab', { name: /Combat/ }));
    const attack = screen.getByRole('button', { name: /^Roll Dagger attack, / });
    attack.focus();
    // fireEvent runs inside act(), which runs the effects before it returns, as React does after a click or a key press
    // in a browser; a timer set then would not have fired yet.
    fireEvent.click(attack);
    expect(within(screen.getByRole('dialog')).getByLabelText('d20 result')).toHaveFocus();
  });

  it('keeps its checks: a number a d20 cannot show, or none, keeps it open with the error line, and focus stays put', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const save = screen.getByRole('button', { name: 'Roll Intelligence saving throw' });
    await user.click(save);
    const dialog = screen.getByRole('dialog');
    const field = within(dialog).getByLabelText('d20 result');
    await user.type(field, '21{Enter}');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('A d20 shows a number from 1 to 20.');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(field).toHaveFocus();

    // The error line re-renders the dialog: focus stays on the button pressed, not pulled back into the field.
    await user.clear(field);
    const logRoll = within(dialog).getByRole('button', { name: 'Log roll' });
    await user.click(logRoll);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Enter a whole number.');
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(logRoll).toHaveFocus();
    expect(vi.mocked(useGame.getState().appendLog)).not.toHaveBeenCalled();

    await user.type(field, '11');
    await user.click(logRoll);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(save).toHaveFocus();
    expect(notices()).toEqual(['The player rolled INT save on their own: 16 (d20 (11) + 5 = 16), on physical dice. Check: Fey Ancestry: Advantage on saving throws to avoid or end the Charmed condition.']);
  });

  it('refuses a total the dice cannot roll, says what they can total, and stays open for one they can', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Combat/ }));
    await user.click(screen.getByRole('button', { name: 'Roll Dagger damage, 1d4+2' }));
    const dialog = screen.getByRole('dialog');
    const field = within(dialog).getByLabelText('Total');
    await user.type(field, '99{Enter}');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('1d4+2 can total 3 to 6.');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(field).toHaveFocus();
    expect(vi.mocked(useGame.getState().appendLog)).not.toHaveBeenCalled();

    await user.clear(field);
    await user.type(field, '6{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(vi.mocked(useGame.getState().appendLog).mock.calls[0][0]).toMatchObject({ kind: 'roll', manual: true });
    // "physical dice" once, in the total's breakdown (a d20's breakdown doesn't say it, so its notice adds it).
    expect(notices()).toEqual(['The player rolled Dagger damage on their own: 6 (1d4+2 = 6 (physical dice)).']);
  });

  // srd:rule:damage-and-healing-damage-rolls: "you don't add your ability modifier to a fixed damage amount that
  // doesn't use a roll, such as the damage of a Blowgun."
  it('gives a fixed amount at once, not as physical dice, and still asks for a roll with dice (srd:rule:damage-and-healing-damage-rolls)', async () => {
    const user = userEvent.setup();
    const blowgun = { id: 'atk-bg', name: 'Blowgun', ability: 'dex' as const, proficient: true, damage: '1', damageType: 'piercing' };
    const fist = { id: 'atk-us', name: 'Unarmed Strike', ability: 'str' as const, proficient: true, damage: '1', damageType: 'bludgeoning' };
    const base = sampleCharacter();
    const campaign = sampleCampaign();
    resetFakeGame({
      campaign: { ...campaign, settings: { ...campaign.settings, playerRollMode: 'physical' } },
      character: { ...base, abilityScores: { ...base.abilityScores, str: 14 }, attacks: [...base.attacks, blowgun, fist] },
    });
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Combat/ }));
    const appendLog = vi.mocked(useGame.getState().appendLog);

    // A Blowgun's 1, and an Unarmed Strike's 1 + Strength: nothing to roll, so no dialog asks for a total.
    await user.click(screen.getByRole('button', { name: 'Roll Blowgun damage, 1' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Roll Unarmed Strike damage, 1+2' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(appendLog.mock.calls.map(([entry]) => entry)).toEqual([
      expect.objectContaining({ kind: 'roll', purpose: 'Blowgun damage (unprompted)', roll: expect.objectContaining({ total: 1 }) }),
      expect.objectContaining({ kind: 'roll', purpose: 'Unarmed Strike damage (unprompted)', roll: expect.objectContaining({ total: 3 }) }),
    ]);
    expect(appendLog.mock.calls.some(([entry]) => 'manual' in entry)).toBe(false);
    expect(notices()).toEqual([
      'The player rolled Blowgun damage on their own: 1 (1 = 1).',
      'The player rolled Unarmed Strike damage on their own: 3 (1+2 = 3).',
    ]);

    // The Dagger's damage has a die: the dialog asks for its total.
    await user.click(screen.getByRole('button', { name: 'Roll Dagger damage, 1d4+2' }));
    expect(within(screen.getByRole('dialog')).getByLabelText('Total')).toBeInTheDocument();
    expect(appendLog).toHaveBeenCalledTimes(2);
  });
});

describe("CharacterSheet — the sheet's own d20 tests follow its rules", () => {
  const physical = () => {
    const campaign = sampleCampaign();
    return { ...campaign, settings: { ...campaign.settings, playerRollMode: 'physical' as const } };
  };
  const luck: Feature = { id: 'luck', name: 'Luck', source: 'species', sourceName: 'Halfling', description: '' };
  const halfling = (overrides: Partial<Character> = {}) => sampleCharacter({ species: 'Halfling', features: [luck], ...overrides });
  const champion = () => sampleCharacter({ classes: [{ classId: 'srd:class:fighter', name: 'Fighter', level: 3, hitDie: 10, casterType: 'none', subclass: 'Champion' }] });
  const gnomishCunning: Feature = { id: 'gnomish-cunning', name: 'Gnomish Cunning', source: 'species', sourceName: 'Gnome', description: '' };
  const gnome = () => sampleCharacter({ species: 'Gnome (Rock Gnome lineage)', speciesId: 'srd:species:gnome', features: [gnomishCunning] });
  const entries = () => vi.mocked(useGame.getState().appendLog).mock.calls.map(([entry]) => entry);
  const withToasts = () =>
    render(
      <>
        <Harness />
        <Toaster />
      </>,
    );
  let restoreFocus = () => {};
  afterEach(() => {
    restoreFocus();
    restoreFocus = () => {};
  });

  it("a Poisoned hero's check keeps the lower of two d20s, and the toast and the DM hear why (srd:condition:poisoned)", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: sampleCharacter({ conditions: [{ id: 'poisoned' }] }) });
    queueRolls(15, 6);
    withToasts();
    await user.click(screen.getByRole('button', { name: 'Roll Arcana check' }));
    expect(entries()).toEqual([
      expect.objectContaining({
        kind: 'roll',
        purpose: 'arcana check (unprompted)',
        rollType: 'skill',
        roll: expect.objectContaining({ natural: 6, total: 11, advantage: 'disadvantage' }),
      }),
    ]);
    expect(notices()).toEqual(['The player rolled arcana check on their own: 11 (d20 (~~15~~, 6) + 5 = 11), with Disadvantage (Poisoned).']);
    // The toast is plain text: the dropped die in words, not strike-through marks.
    expect(screen.getByText('arcana check: 11 (d20 (15 dropped, 6) + 5 = 11) — with Disadvantage (Poisoned)')).toBeInTheDocument();
  });

  it("Advantage and Disadvantage cancel out in words, and what the DM must judge reaches the DM alone (srd:rule:d20-tests-advantage-disadvantage-they-don-t-stack)", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: sampleCharacter({ conditions: [{ id: 'invisible' }, { id: 'poisoned' }] }) });
    queueRolls(13, 2);
    withToasts();
    await user.click(screen.getByRole('tab', { name: /Combat/ }));
    await user.click(screen.getByRole('button', { name: /^Roll Dagger attack, / }));
    const [entry] = entries();
    expect(entry).toMatchObject({ rollType: 'attack', roll: { natural: 13, total: 17, advantage: 'normal' } });
    expect(entry.kind === 'roll' && entry.roll.dice).toHaveLength(1);
    expect(notices()).toEqual([
      'The player rolled Dagger attack on their own: 17 (d20 (13) + 4 = 17), Advantage (Invisible) and Disadvantage (Poisoned) cancel out. ' +
        'Check: Invisible: no Advantage against a creature that can see the hero.',
    ]);
    expect(screen.getByText('Dagger attack: 17 (d20 (13) + 4 = 17) — Advantage (Invisible) and Disadvantage (Poisoned) cancel out')).toBeInTheDocument();
  });

  it("a Stunned hero's Dexterity save fails without a roll: nothing logged, the player told why, the DM told of the try (srd:condition:stunned)", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: sampleCharacter({ conditions: [{ id: 'stunned' }] }) });
    queueRolls(20);
    withToasts();
    await user.click(screen.getByRole('button', { name: 'Roll Dexterity saving throw' }));
    const why = 'Stunned: automatically fails Strength and Dexterity saving throws.';
    expect(useGame.getState().appendLog).not.toHaveBeenCalled();
    expect(notices()).toEqual([`The player tried DEX save on their own: automatic failure, not rolled — ${why}`]);
    expect(screen.getByText(`DEX save: automatic failure — ${why}`)).toBeInTheDocument();
    // No d20 was rolled: the next roll gets the queued 20.
    await user.click(screen.getByRole('button', { name: 'Roll Wisdom saving throw' }));
    expect(entries()).toEqual([expect.objectContaining({ purpose: 'WIS save (unprompted)', rollType: 'save', roll: expect.objectContaining({ natural: 20 }) })]);
  });

  it('on physical dice too, an automatic failure opens no dialog and logs nothing (srd:condition:stunned)', async () => {
    const user = userEvent.setup();
    restoreFocus = emulateModalFocus();
    resetFakeGame({ campaign: physical(), character: sampleCharacter({ conditions: [{ id: 'stunned' }] }) });
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll Strength saving throw' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useGame.getState().appendLog).not.toHaveBeenCalled();
    expect(notices()).toEqual(['The player tried STR save on their own: automatic failure, not rolled — Stunned: automatically fails Strength and Dexterity saving throws.']);
  });

  it("a Champion's natural 19 with a weapon is logged as an attack and a Critical Hit, on the app's dice or the player's (srd:rule:fighter-champion-improved-critical)", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: champion() });
    queueRolls(19);
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Combat/ }));
    await user.click(screen.getByRole('button', { name: /^Roll Dagger attack, / }));
    expect(entries()).toEqual([
      expect.objectContaining({ purpose: 'Dagger attack (unprompted)', rollType: 'attack', roll: expect.objectContaining({ natural: 19, total: 23, isCritical: true }) }),
    ]);
    expect(notices()).toEqual(['The player rolled Dagger attack on their own: 23 (d20 (19) + 4 = 23), a natural 19 is a Critical Hit (wider critical range).']);
    cleanup();

    restoreFocus = emulateModalFocus();
    resetFakeGame({ campaign: physical(), character: champion() });
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Combat/ }));
    await user.click(screen.getByRole('button', { name: /^Roll Dagger attack, / }));
    await user.type(within(screen.getByRole('dialog')).getByLabelText('d20 result'), '19{Enter}');
    expect(entries()).toEqual([expect.objectContaining({ manual: true, rollType: 'attack', roll: expect.objectContaining({ natural: 19, isCritical: true }) })]);
    expect(notices()).toEqual([
      'The player rolled Dagger attack on their own: 23 (d20 (19) + 4 = 23), on physical dice, a natural 19 is a Critical Hit (wider critical range).',
    ]);
  });

  it("a Halfling's natural 1 is rolled again once, and the new roll stands, a second 1 included (srd:species:halfling)", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: halfling() });
    queueRolls(1, 14);
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll Arcana check' }));
    expect(entries()[0]).toMatchObject({ rollType: 'skill', roll: { natural: 14, total: 19 } });
    expect(notices()).toEqual(['The player rolled arcana check on their own: 19 (d20 (~~1~~ → 14, Luck) + 5 = 19), Luck rerolled a natural 1.']);
    queueRolls(1, 1);
    await user.click(screen.getByRole('button', { name: 'Roll Arcana check' }));
    expect(entries()[1]).toMatchObject({ roll: { natural: 1, total: 6, isFumble: true } });
    expect(notices()[1]).toBe('The player rolled arcana check on their own: 6 (d20 (~~1~~ → 1, Luck) + 5 = 6), Luck rerolled a natural 1.');
  });

  it("on physical dice, a Halfling's 1 asks for the d20 again in the same field, and Close at either step logs nothing (srd:species:halfling)", async () => {
    const user = userEvent.setup();
    restoreFocus = emulateModalFocus();
    resetFakeGame({ campaign: physical(), character: halfling() });
    render(<Harness />);
    const arcana = screen.getByRole('button', { name: 'Roll Arcana check' });
    await user.click(arcana);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAccessibleDescription('Roll a d20 and enter the number it shows. Modifier: +5.');
    const field = within(dialog).getByLabelText('d20 result');
    await user.type(field, '1');
    await user.click(within(dialog).getByRole('button', { name: 'Log roll' }));
    // Still open and asking again, read out as it changes: the field cleared, focus back in it, nothing logged yet.
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog).toHaveAccessibleDescription('Luck: roll your d20 again and enter the new number. Modifier: +5.');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Luck: roll your d20 again and enter the new number.');
    expect(field).toHaveValue(null);
    expect(field).toHaveFocus();
    expect(useGame.getState().appendLog).not.toHaveBeenCalled();
    await user.type(field, '14{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(entries()).toEqual([expect.objectContaining({ manual: true, rollType: 'skill', roll: expect.objectContaining({ natural: 14, total: 19 }) })]);
    expect(notices()).toEqual(['The player rolled arcana check on their own: 19 (d20 (~~1~~ → 14, Luck) + 5 = 19), on physical dice, Luck rerolled a natural 1.']);

    // Closed at Luck's step: nothing logged, and the next roll starts at the first step.
    await user.click(arcana);
    await user.type(within(screen.getByRole('dialog')).getByLabelText('d20 result'), '1{Enter}');
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Luck: roll your d20 again and enter the new number. Modifier: +5.');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(arcana);
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Roll a d20 and enter the number it shows. Modifier: +5.');
    expect(within(screen.getByRole('dialog')).getByRole('status')).toHaveTextContent('');
    // Closed at the first step: nothing logged either.
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    expect(useGame.getState().appendLog).toHaveBeenCalledTimes(1);
    expect(notices()).toHaveLength(1);
  });

  it('physical dice with Disadvantage: roll two d20s and enter the lower, with the sheet saying why (srd:condition:poisoned)', async () => {
    const user = userEvent.setup();
    restoreFocus = emulateModalFocus();
    resetFakeGame({ campaign: physical(), character: sampleCharacter({ conditions: [{ id: 'poisoned' }] }) });
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll Arcana check' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAccessibleDescription('Disadvantage: roll two d20s and enter the lower. With Disadvantage (Poisoned). Modifier: +5.');
    await user.type(within(dialog).getByLabelText('d20 result'), '6{Enter}');
    expect(entries()).toEqual([
      expect.objectContaining({ manual: true, rollType: 'skill', roll: expect.objectContaining({ natural: 6, total: 11, advantage: 'disadvantage' }) }),
    ]);
    expect(notices()).toEqual(['The player rolled arcana check on their own: 11 (d20 (6) + 5 = 11), on physical dice, with Disadvantage (Poisoned).']);
  });

  it("Luck with Disadvantage on physical dice: the d20 that showed 1 rolled again, then the lower of the two (srd:rule:d20-tests-advantage-disadvantage-interactions-with-rerolls)", async () => {
    const user = userEvent.setup();
    restoreFocus = emulateModalFocus();
    resetFakeGame({ campaign: physical(), character: halfling({ conditions: [{ id: 'poisoned' }] }) });
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll Arcana check' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('d20 result'), '1{Enter}');
    expect(dialog).toHaveAccessibleDescription(
      'Luck: roll the d20 that showed 1 again, then enter the lower of your two d20s. With Disadvantage (Poisoned). Modifier: +5.',
    );
    await user.type(within(dialog).getByLabelText('d20 result'), '4{Enter}');
    expect(entries()).toEqual([expect.objectContaining({ manual: true, roll: expect.objectContaining({ natural: 4, total: 9, advantage: 'disadvantage' }) })]);
    expect(notices()).toEqual([
      'The player rolled arcana check on their own: 9 (d20 (~~1~~ → 4, Luck) + 5 = 9), on physical dice, with Disadvantage (Poisoned); Luck rerolled a natural 1.',
    ]);
  });

  it('a death save counts Exhaustion: −2 at level 1, in its total, its toast and its sheet change (srd:condition:exhaustion)', async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: sampleCharacter({ exhaustion: 1, hp: { max: 17, current: 0, temp: 0 } }) });
    queueRolls(12);
    withToasts();
    await user.click(screen.getByRole('button', { name: 'Roll death save' }));
    expect(entries()).toEqual([
      expect.objectContaining({
        purpose: 'Death saving throw (unprompted)',
        rollType: 'death-save',
        roll: expect.objectContaining({ natural: 12, modifier: -2, total: 10 }),
      }),
    ]);
    expect(notices()).toEqual(['Player rolled a death saving throw: 10 — success (1 successes, 0 failures)']);
    expect(screen.getByText('Death saving throw: 10 (d20 (12) − 2 = 10)')).toBeInTheDocument();
  });

  it("a Halfling's death save rolls a 1 again, and the new roll is the one the sheet records (srd:species:halfling)", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: halfling({ hp: { max: 17, current: 0, temp: 0 } }) });
    queueRolls(1, 15);
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll death save' }));
    expect(entries()).toEqual([expect.objectContaining({ rollType: 'death-save', roll: expect.objectContaining({ natural: 15, total: 15 }) })]);
    expect(useGame.getState().character?.deathSaves).toMatchObject({ successes: 1, failures: 0 });
    expect(notices()).toEqual(['Player rolled a death saving throw: 15 — success (1 successes, 0 failures)']);
  });

  it("a Gnome's Intelligence save keeps the higher of two d20s, and the toast and the DM hear why (srd:species:gnome)", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: gnome() });
    queueRolls(4, 16);
    withToasts();
    await user.click(screen.getByRole('button', { name: 'Roll Intelligence saving throw' }));
    expect(entries()).toEqual([
      expect.objectContaining({ purpose: 'INT save (unprompted)', rollType: 'save', roll: expect.objectContaining({ natural: 16, total: 21, advantage: 'advantage' }) }),
    ]);
    expect(notices()).toEqual(['The player rolled INT save on their own: 21 (d20 (~~4~~, 16) + 5 = 21), with Advantage (Gnomish Cunning).']);
    expect(screen.getByText('INT save: 21 (d20 (4 dropped, 16) + 5 = 21) — with Advantage (Gnomish Cunning)')).toBeInTheDocument();
  });

  it("on physical dice, a Gnome's save asks for the higher of two d20s and says why (srd:species:gnome)", async () => {
    const user = userEvent.setup();
    restoreFocus = emulateModalFocus();
    resetFakeGame({ campaign: physical(), character: gnome() });
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll Intelligence saving throw' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAccessibleDescription('Advantage: roll two d20s and enter the higher. With Advantage (Gnomish Cunning). Modifier: +5.');
    await user.type(within(dialog).getByLabelText('d20 result'), '16{Enter}');
    expect(entries()).toEqual([expect.objectContaining({ manual: true, roll: expect.objectContaining({ natural: 16, total: 21, advantage: 'advantage' }) })]);
    expect(notices()).toEqual(['The player rolled INT save on their own: 21 (d20 (16) + 5 = 21), on physical dice, with Advantage (Gnomish Cunning).']);
  });

  it("a Champion's Athletics check has Advantage, an Arcana check none (srd:rule:fighter-champion-remarkable-athlete)", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: champion() });
    queueRolls(7, 12);
    withToasts();
    await user.click(screen.getByRole('button', { name: 'Roll Athletics check' }));
    expect(entries()[0]).toMatchObject({ roll: { natural: 12, total: 11, advantage: 'advantage' } });
    expect(notices()[0]).toBe('The player rolled athletics check on their own: 11 (d20 (~~7~~, 12) − 1 = 11), with Advantage (Remarkable Athlete).');
    expect(screen.getByText('athletics check: 11 (d20 (7 dropped, 12) − 1 = 11) — with Advantage (Remarkable Athlete)')).toBeInTheDocument();
    queueRolls(9);
    await user.click(screen.getByRole('button', { name: 'Roll Arcana check' }));
    expect(notices()[1]).toBe('The player rolled arcana check on their own: 14 (d20 (9) + 5 = 14).');
  });
});

describe('CharacterSheet — names in the narrow rail (E1)', () => {
  // Invented names; the item is worn and attuned, so its row shows both badges and every control.
  const mantle: InventoryItem = { id: 'item-mantle', name: 'Mantle of the Starless Tide', quantity: 1, category: 'magic-item', magic: true, requiresAttunement: true, equipped: true, attuned: true };
  const ward: KnownSpell = { id: 'spell-gloam-ward', name: 'Gloam Ward', level: 1, prepared: true, alwaysPrepared: true, concentration: true, ritual: true, source: 'Ember Warden 3', ref: importedRef({ kind: 'spell', entryName: 'Gloam Ward', part: undefined, level: undefined }) };
  beforeEach(() => {
    const hero = sampleCharacter();
    resetFakeGame({
      campaign: sampleCampaign(),
      character: { ...hero, inventory: [...hero.inventory, mantle], spellcasting: { ...hero.spellcasting!, spells: [...hero.spellcasting!.spells, ward] } },
    });
  });
  const openTab = async (name: RegExp) => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name }));
    return user;
  };
  /** A spell's line: the row's first child, holding its name, badges, source and toggle. */
  const spellLine = (name: string) => screen.getByRole('button', { name }).closest('li')!.firstElementChild as HTMLElement;

  it("keeps an item's name readable beside Equipped and Attuned: a badge that doesn't fit goes under it, and a long name wraps instead of being cut", async () => {
    await openTab(/Inventory/);
    const name = screen.getByText('Mantle of the Starless Tide');
    const line = name.parentElement as HTMLElement;
    expect(line).toHaveClass('flex-wrap');
    expect(name).not.toHaveClass('truncate');
    expect(name).toHaveClass('min-w-0', '[overflow-wrap:anywhere]');
    expect(within(line).getByText('Equipped')).toHaveClass('shrink-0');
    expect(within(line).getByText('Attuned')).toHaveClass('shrink-0');
  });

  it("keeps the item row's controls named, beside the name and out of its line, top-aligned so pressing Remove leaves them in place", async () => {
    const user = await openTab(/Inventory/);
    const name = screen.getByText('Mantle of the Starless Tide');
    const line = name.parentElement as HTMLElement;
    const row = name.closest('li') as HTMLElement;
    const remove = within(row).getByRole('button', { name: 'Remove Mantle of the Starless Tide' });
    const controls = [
      within(row).getByRole('group', { name: 'Mantle of the Starless Tide quantity' }),
      within(row).getByRole('button', { name: 'Unequip Mantle of the Starless Tide', pressed: true }),
      within(row).getByRole('button', { name: 'End attunement to Mantle of the Starless Tide', pressed: true }),
      remove,
    ];
    for (const control of controls) {
      expect(line.contains(control)).toBe(false);
      expect(control).toHaveClass('shrink-0');
    }
    // "Remove?" is wider than the bin, so the name column narrows and can gain a line: top-aligned, the buttons don't
    // slide down from under the pointer before the second press.
    const buttons = remove.parentElement as HTMLElement;
    expect(buttons).toHaveClass('items-start');
    expect(buttons).not.toHaveClass('items-center');
    await user.click(remove);
    expect(within(buttons).getByRole('button', { name: 'Confirm removing Mantle of the Starless Tide' })).toBe(remove);
    // The category line stays under the name's line, and the badges keep their words on one line.
    expect(line.contains(within(row).getByText('Magic item'))).toBe(false);
    for (const badge of ['Equipped', 'Attuned']) expect(within(line).getByText(badge)).toHaveClass('whitespace-nowrap');
  });

  it("wraps a book spell's badges under its name instead of squeezing it; the name stays beside its dot and is cut only past a line of its own", async () => {
    await openTab(/Spells/);
    const name = screen.getByRole('button', { name: 'Gloam Ward' });
    const line = spellLine('Gloam Ward');
    expect(line).toHaveClass('flex-wrap');
    expect(name).toHaveClass('min-w-0', 'truncate');
    // The dot (a checkbox for a spell the player prepares) and the name are one item of the line, so a long name never
    // leaves the dot alone on the line above it.
    const lead = name.parentElement as HTMLElement;
    expect(lead.parentElement).toBe(line);
    expect(lead).toHaveClass('min-w-0');
    expect(within(lead).getByLabelText('Always prepared')).toBeInTheDocument();
    for (const badge of ['C', 'R', 'Always']) expect(within(line).getByText(badge)).toHaveClass('shrink-0');
    expect(within(line).getByText(`From ${GLOAMWOOD_TITLE}`)).toBeInTheDocument();
  });

  it('keeps the source and the Concentrate toggle together at the right of the line they wrap to', async () => {
    await openTab(/Spells/);
    const line = spellLine('Gloam Ward');
    const source = within(line).getByText('Ember Warden 3');
    const end = source.parentElement as HTMLElement;
    expect(end.parentElement).toBe(line);
    expect(end).toHaveClass('ml-auto', 'min-w-0');
    expect(source).toHaveClass('truncate');
    expect(within(end).getByRole('button', { name: 'Concentrate on Gloam Ward', pressed: false })).toHaveClass('shrink-0');
    // A spell without Concentration keeps its source at the right as well.
    const missile = spellLine('Magic Missile');
    expect(within(missile).getByText('Wizard').parentElement).toHaveClass('ml-auto');
    expect(within(missile).queryByRole('button', { name: /Concentrat/ })).toBeNull();
  });
});

describe('CharacterSheet — Hit Point maximum', () => {
  const openDialog = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: 'Adjust hit point maximum' }));
    return screen.getByRole('dialog', { name: 'Hit point maximum' });
  };

  it('raises it for Aid with a preview, shows a chip, tells the DM, and the × ends it (srd:spell:aid)', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const dialog = await openDialog(user);
    const apply = within(dialog).getByRole('button', { name: 'Apply' });
    expect(apply).toBeDisabled();
    await user.type(within(dialog).getByLabelText('By'), '5');
    await user.type(within(dialog).getByLabelText('Name'), 'Aid');
    await user.click(within(dialog).getByRole('radio', { name: /At the end of a Long Rest/ }));
    expect(within(dialog).getByText('Maximum 17 → 22 · HP 12 → 17')).toBeInTheDocument();
    await user.click(apply);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('17 of 22 hit points')).toBeInTheDocument();
    const chips = screen.getByRole('list', { name: 'Hit point maximum adjustments' });
    expect(within(chips).getByText('Aid +5')).toBeInTheDocument();
    expect(notices()).toEqual(['Player changed their Hit Point maximum: HP maximum 17 → 22, HP 12 → 17 (Aid +5, until a Long Rest)']);
    await user.click(within(chips).getByRole('button', { name: 'End Aid (+5 hit point maximum)' }));
    expect(screen.getByLabelText('17 of 17 hit points')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Hit point maximum adjustments' })).toBeNull();
    expect(notices().at(-1)).toBe('Player ended a Hit Point maximum adjustment: Aid +5 ends: HP maximum 22 → 17');
  });

  it('warns before a reduction that kills (srd:rule:...-instant-death: "A creature dies if its Hit Point maximum reaches 0.")', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole('radio', { name: 'Lower' }));
    await user.type(within(dialog).getByLabelText('By'), '20');
    await user.type(within(dialog).getByLabelText('Name'), 'Life Drain');
    await user.click(within(dialog).getByRole('radio', { name: /At the end of a Long Rest/ }));
    expect(within(dialog).getByText('Your hero dies: a maximum of 0 is death.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Apply — your hero dies' })).toBeEnabled();
    // Cancel changes nothing.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('12 of 17 hit points')).toBeInTheDocument();
    expect(notices()).toEqual([]);
  });

  it("shows a refusal in the preview and keeps Apply off (the same spell doesn't combine)", async () => {
    resetFakeGame({ campaign: sampleCampaign(), character: sampleCharacter({ hp: { max: 22, current: 17, temp: 0 }, hpMaxAdjustments: [{ name: 'Aid', amount: 5, ends: 'long-rest' }] }) });
    const user = userEvent.setup();
    render(<Harness />);
    const dialog = await openDialog(user);
    await user.type(within(dialog).getByLabelText('By'), '5');
    await user.type(within(dialog).getByLabelText('Name'), 'Aid');
    await user.click(within(dialog).getByRole('radio', { name: /When it's ended/ }));
    expect(within(dialog).getByText(/Aid \+5 already applies/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Apply' })).toBeDisabled();
  });

  it('keeps the preview by Apply, outside the form a phone scrolls, with a hint until the change is complete', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const dialog = await openDialog(user);
    const hint = within(dialog).getByText('Give an amount, a name and when it ends.');
    expect(dialog.querySelector('form')?.contains(hint)).toBe(false);
    // Held sideways the description is only read out (sr-only), so it stays the dialog's description.
    expect(dialog).toHaveAccessibleDescription('For an effect such as Aid or Life Drain, or a lasting change your DM agreed to. Your DM is told.');
    expect(hint.parentElement?.contains(within(dialog).getByRole('button', { name: 'Apply' }))).toBe(true);
  });

  it('after an × ends its chip, focus goes to the × now in its place, else the pencil, never the page', async () => {
    resetFakeGame({
      campaign: sampleCampaign(),
      character: sampleCharacter({
        hp: { max: 19, current: 12, temp: 0 },
        hpMaxAdjustments: [
          { name: 'Aid', amount: 5, ends: 'long-rest' },
          { name: 'Life Drain', amount: -3, ends: 'long-rest' },
        ],
      }),
    });
    const user = userEvent.setup();
    render(<Harness />);
    const chips = () => screen.getByRole('list', { name: 'Hit point maximum adjustments' });
    await user.click(within(chips()).getByRole('button', { name: 'End Aid (+5 hit point maximum)' }));
    expect(screen.getByLabelText('12 of 14 hit points')).toBeInTheDocument();
    expect(document.activeElement).toBe(within(chips()).getByRole('button', { name: 'End Life Drain (\u22123 hit point maximum)' }));
    await user.keyboard('{Enter}');
    expect(screen.getByLabelText('12 of 17 hit points')).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Adjust hit point maximum' }));
  });

  it("after the last chip's × ends it, focus goes to the one before", async () => {
    resetFakeGame({
      campaign: sampleCampaign(),
      character: sampleCharacter({
        hp: { max: 19, current: 12, temp: 0 },
        hpMaxAdjustments: [
          { name: 'Aid', amount: 5, ends: 'long-rest' },
          { name: 'Life Drain', amount: -3, ends: 'long-rest' },
        ],
      }),
    });
    const user = userEvent.setup();
    render(<Harness />);
    const chips = () => screen.getByRole('list', { name: 'Hit point maximum adjustments' });
    await user.click(within(chips()).getByRole('button', { name: 'End Life Drain (−3 hit point maximum)' }));
    expect(screen.getByLabelText('12 of 22 hit points')).toBeInTheDocument();
    expect(document.activeElement).toBe(within(chips()).getByRole('button', { name: 'End Aid (+5 hit point maximum)' }));
  });

  it("keeps focus on a chip's × when the DM ends an earlier chip", () => {
    const hero = sampleCharacter({
      hp: { max: 17, current: 12, temp: 0 },
      hpMaxAdjustments: [
        { name: 'Aid', amount: 5, ends: 'long-rest' },
        { name: 'Life Drain', amount: -3, ends: 'long-rest' },
        { name: 'Mummy Rot', amount: -2, ends: 'when-ended' },
      ],
    });
    resetFakeGame({ campaign: sampleCampaign(), character: hero });
    render(<Harness />);
    const mummy = screen.getByRole('button', { name: 'End Mummy Rot (−2 hit point maximum)' });
    mummy.focus();
    // The DM's hp_max_end ["Aid"]: the store's character changes from outside the sheet.
    act(() => useGame.setState({ character: { ...hero, hp: { max: 12, current: 12, temp: 0 }, hpMaxAdjustments: hero.hpMaxAdjustments!.slice(1) } }));
    expect(screen.getByLabelText('12 of 12 hit points')).toBeInTheDocument();
    expect(document.activeElement).toBe(mummy);
  });

  it('says why an amount given is no use, and keeps Apply off', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const dialog = await openDialog(user);
    await user.type(within(dialog).getByLabelText('Name'), 'Aid');
    await user.click(within(dialog).getByRole('radio', { name: /At the end of a Long Rest/ }));
    const by = within(dialog).getByLabelText('By');
    for (const [typed, said] of [
      ['1000', 'Use a whole number from 1 to 999.'],
      ['2.5', 'Use a whole number from 1 to 999.'],
      ['0', 'Use a whole number from 1 to 999.'],
      ['-5', 'No minus sign: use Lower to lower it.'],
    ]) {
      await user.clear(by);
      await user.type(by, typed);
      expect(within(dialog).getByText(said), typed).toBeInTheDocument();
      expect(by).toHaveAttribute('aria-invalid', 'true');
      // The reason is By's description, so it's heard again on coming back to the field.
      expect(by).toHaveAccessibleDescription(said);
      expect(within(dialog).getByRole('button', { name: 'Apply' })).toBeDisabled();
    }
    await user.clear(by);
    await user.type(by, '5');
    expect(by).not.toHaveAttribute('aria-invalid');
    expect(by).not.toHaveAttribute('aria-describedby');
    expect(within(dialog).getByText('Maximum 17 → 22 · HP 12 → 17')).toBeInTheDocument();
  });

  it("says why when the field holds text it can't read as a number (\"5e\", \"--5\")", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const dialog = await openDialog(user);
    await user.type(within(dialog).getByLabelText('Name'), 'Aid');
    await user.click(within(dialog).getByRole('radio', { name: /At the end of a Long Rest/ }));
    const by = within(dialog).getByLabelText('By');
    // A browser's number field reports such text as no value, with validity.badInput set (jsdom never sets it).
    const typed = (badInput: boolean) => {
      Object.defineProperty(by, 'validity', { configurable: true, get: () => ({ badInput }) });
      fireEvent.input(by, { target: { value: '' } });
    };
    typed(true);
    expect(within(dialog).getByText('Use a whole number from 1 to 999.')).toBeInTheDocument();
    expect(by).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByRole('button', { name: 'Apply' })).toBeDisabled();
    // Cleared: no amount, no problem.
    typed(false);
    expect(within(dialog).getByText('Give an amount, a name and when it ends.')).toBeInTheDocument();
    expect(by).not.toHaveAttribute('aria-invalid');
    // Cancel forgets it: the dialog opens again with no problem.
    typed(true);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    const again = await openDialog(user);
    expect(within(again).getByText('Give an amount, a name and when it ends.')).toBeInTheDocument();
    expect(within(again).getByLabelText('By')).not.toHaveAttribute('aria-invalid');
  });

  it('shows chips on a read-only sheet, with no pencil and no ×; a lasting chip never has one', () => {
    resetFakeGame({
      campaign: sampleCampaign(),
      character: sampleCharacter({
        hp: { max: 27, current: 22, temp: 0 },
        hpMaxAdjustments: [
          { name: 'Aid', amount: 5, ends: 'long-rest' },
          { name: 'Tough (missed at 1st level)', amount: 5, ends: 'never' },
        ],
      }),
    });
    render(<Harness editable={false} />);
    expect(screen.queryByRole('button', { name: 'Adjust hit point maximum' })).toBeNull();
    const chips = screen.getByRole('list', { name: 'Hit point maximum adjustments' });
    expect(within(chips).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Aid +5, until a Long Rest', 'Tough (missed at 1st level) +5, lasting']);
    // When each ends is shown, not only told to a screen reader or a mouse's tooltip.
    expect(chips.querySelector('.sr-only')).toBeNull();
    expect(within(chips).queryByRole('button')).toBeNull();
    cleanup();
    render(<Harness />);
    expect(within(screen.getByRole('list', { name: 'Hit point maximum adjustments' })).getAllByRole('button')).toHaveLength(1);
  });
});

// srd:spell:mage-armor: "the target's base AC becomes 13 plus its Dexterity modifier"; srd:spell:shield-of-faith: "a +2
// bonus to AC for the duration" (Duration: Concentration, up to 10 minutes). The AC follows the real engine.
describe('CharacterSheet — AC from spells and Concentration', () => {
  /** Mira Voss (DEX 14, AC 12) with spells recorded as the DM records them, concentrating first when asked. */
  const hero = (opts: { spells?: string[]; concentrating?: string; overrides?: Partial<Character> } = {}) => {
    let c = sampleCharacter(opts.overrides);
    if (opts.concentrating) c = setConcentration(c, opts.concentrating).character;
    for (const name of opts.spells ?? []) c = addAcSpell(c, name).character;
    return c;
  };
  const seed = (c: Character) => resetFakeGame({ campaign: sampleCampaign(), character: c });
  const chips = () => screen.getByRole('list', { name: 'Armor Class from spells' });
  const button = (name: string) => screen.getByRole('button', { name });
  const MAGE_ARMOR = 'End Mage Armor (base Armor Class 13 plus Dexterity)';
  const SHIELD_OF_FAITH = 'End Shield of Faith (+2 Armor Class)';

  it('lists the AC spells in a row under the stat tiles, and the AC tile says spells are in it, as a changed Speed does', () => {
    seed(hero({ spells: ['Mage Armor', 'Shield of Faith'] }));
    render(<Harness />);
    expect(within(chips()).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Mage Armor · base 13 + DEX', "Shield of Faith +2 · another caster's"]);
    // What each does and whose it is are shown, not only told to a mouse's tooltip.
    expect(chips().querySelector('.sr-only')).toBeNull();
    const tile = screen.getByTitle('Mage Armor: 13 + DEX 2 + Shield of Faith 2');
    expect(tile).toHaveTextContent('AC17with spells');
    // In place of the plain border, not beside it (two colour classes leave the winner to the stylesheet's order).
    expect(tile).toHaveClass('border-arcane/50');
    expect(tile).not.toHaveClass('border-border');
    cleanup();
    seed(sampleCharacter());
    render(<Harness />);
    expect(screen.queryByRole('list', { name: 'Armor Class from spells' })).toBeNull();
    expect(screen.getByTitle('10 + DEX')).not.toHaveTextContent('with spells');
    expect(screen.getByTitle('10 + DEX')).toHaveClass('border-border');
    expect(screen.getByTitle('10 + DEX')).not.toHaveClass('border-arcane/50');
  });

  // srd:rule:armor-class: "If a rule gives you another base AC calculation, you choose which calculation to use; you
  // can't use more than one."
  it('mutes a spell the AC does not count, saying why in its title (armor worn, a higher base, an AC set by hand)', () => {
    const leather = { id: 'leather', name: 'Leather Armor', quantity: 1, category: 'armor' as const, equipped: true };
    const cases: [Partial<Character> & { acFormula: string }, string][] = [
      [{ inventory: [leather], armorClass: 13, acFormula: 'Leather Armor 11 + DEX 2' }, 'Not counted while you wear armor'],
      [{ armorClass: 15, acFormula: 'Unarmored Defense: 10 + DEX 2 + CON 3' }, 'Not counted: another base AC is as high or higher'],
      [{ armorClass: 18, acFormula: 'set by the DM: Haste' }, 'Not counted: your AC was set by hand'],
    ];
    for (const [overrides, why] of cases) {
      seed(sampleCharacter({ ...overrides, acSpells: ['Mage Armor'] }));
      render(<Harness />);
      const chip = within(chips()).getByRole('listitem');
      expect(chip, why).toHaveTextContent('Mage Armor · base 13 + DEX · not counted');
      expect(chip).toHaveClass('text-muted');
      expect(within(chip).getByTitle(why)).toBeInTheDocument();
      expect(screen.getByTitle(overrides.acFormula)).not.toHaveTextContent('with spells');
      cleanup();
    }
  });

  it('ends an AC spell on a second press of its × ("End?", as Remove? does), and tells the DM', async () => {
    seed(hero({ spells: ['Mage Armor'] }));
    const user = userEvent.setup();
    render(<Harness />);
    const end = within(chips()).getByRole('button', { name: MAGE_ARMOR });
    await user.click(end);
    expect(end).toHaveTextContent('End?');
    expect(end).toHaveAccessibleName('Confirm ending Mage Armor (base Armor Class 13 plus Dexterity)');
    expect(useGame.getState().updateCharacter).not.toHaveBeenCalled();
    await user.click(end);
    expect(screen.queryByRole('list', { name: 'Armor Class from spells' })).toBeNull();
    expect(useGame.getState().character).toMatchObject({ armorClass: 12, acFormula: '10 + DEX 2' });
    expect(notices()).toEqual(['Player ended Mage Armor (AC 15 → 12)']);
  });

  it('forgets a first press after 3 seconds: the next press asks again', () => {
    vi.useFakeTimers();
    try {
      seed(hero({ spells: ['Mage Armor'] }));
      render(<Harness />);
      const end = button(MAGE_ARMOR);
      fireEvent.click(end);
      expect(end).toHaveTextContent('End?');
      act(() => vi.advanceTimersByTime(3000));
      expect(end).toHaveAccessibleName(MAGE_ARMOR);
      fireEvent.click(end);
      expect(end).toHaveTextContent('End?');
      expect(useGame.getState().updateCharacter).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('after an × ends its chip, focus goes to the × now in its place, else the one before, else the Inspiration toggle', async () => {
    seed(hero({ concentrating: 'Detect Magic', spells: ['Mage Armor', 'Shield of Faith'] }));
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(button(MAGE_ARMOR));
    await user.click(button('Confirm ending Mage Armor (base Armor Class 13 plus Dexterity)'));
    // In its place: another caster's Shield of Faith.
    expect(document.activeElement).toBe(button(SHIELD_OF_FAITH));
    // The concentration chip's × (one press: it carries no AC spell), last: the one before.
    await user.click(button('End concentration on Detect Magic'));
    expect(useGame.getState().character?.spellcasting?.concentratingOn).toBeNull();
    expect(document.activeElement).toBe(button(SHIELD_OF_FAITH));
    // The last one: the Inspiration toggle, never the page.
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('list', { name: 'Armor Class from spells' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Inspiration' }));
    expect(useGame.getState().character?.armorClass).toBe(12);
    expect(notices()).toEqual([
      'Player ended Mage Armor (AC 17 → 14)',
      'Player ended concentration on Detect Magic; if it left an area on the map, end it with update_map effects_end ["Detect Magic"] (it ends every area of that name)',
      'Player ended Shield of Faith (AC 14 → 12)',
    ]);
  });

  it('folds the Shield of Faith the hero concentrates on into her concentration chip: one ×, two presses, one notice', async () => {
    seed(hero({ concentrating: 'Shield of Faith', spells: ['Shield of Faith'] }));
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.queryByRole('list', { name: 'Armor Class from spells' })).toBeNull();
    expect(screen.getByText(/^Concentrating: Shield of Faith/)).toHaveTextContent('Concentrating: Shield of Faith · +2 AC');
    expect(screen.getByTitle('10 + DEX 2 + Shield of Faith 2')).toHaveTextContent('AC14with spells');
    const end = button('End concentration on Shield of Faith (+2 Armor Class)');
    await user.click(end);
    expect(end).toHaveTextContent('End?');
    expect(end).toHaveAccessibleName('Confirm ending concentration on Shield of Faith (+2 Armor Class)');
    expect(notices()).toEqual([]);
    await user.click(end);
    expect(screen.queryByText(/^Concentrating:/)).toBeNull();
    expect(useGame.getState().character).toMatchObject({ armorClass: 12, spellcasting: { concentratingOn: null } });
    expect(useGame.getState().character).not.toHaveProperty('acSpells');
    expect(notices()).toEqual([
      'Player ended concentration on Shield of Faith; Shield of Faith ends: AC 14 → 12; if Shield of Faith still protects the hero, record it again with ac_spells_add',
    ]);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Inspiration' }));
  });

  it("shows another caster's Shield of Faith as an AC chip while the hero concentrates on something else", () => {
    seed(hero({ concentrating: 'Detect Magic', spells: ['Shield of Faith'] }));
    render(<Harness />);
    expect(within(chips()).getByRole('listitem')).toHaveTextContent("Shield of Faith +2 · another caster's");
    expect(screen.getByText(/^Concentrating:/)).toHaveTextContent(/^Concentrating: Detect Magic$/);
  });

  it('shows the chips on a read-only sheet, with no × on them or on the concentration chip', () => {
    seed(hero({ concentrating: 'Shield of Faith', spells: ['Mage Armor', 'Shield of Faith'] }));
    render(<Harness editable={false} />);
    expect(within(chips()).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Mage Armor · base 13 + DEX']);
    expect(within(chips()).queryByRole('button')).toBeNull();
    expect(screen.getByText(/^Concentrating:/)).toHaveTextContent('Concentrating: Shield of Faith · +2 AC');
    expect(screen.queryByRole('button', { name: /^End / })).toBeNull();
    expect(screen.getByTitle('Mage Armor: 13 + DEX 2 + Shield of Faith 2')).toHaveTextContent('AC17with spells');
  });

  // Sheet note 6: a title reaches a mouse alone; the reason is also visually hidden text, read in the chip.
  it("says why a muted chip isn't counted in visually hidden text too, not only its title", () => {
    const leather = { id: 'leather', name: 'Leather Armor', quantity: 1, category: 'armor' as const, equipped: true };
    const cases: [Partial<Character>, string][] = [
      [{ inventory: [leather], armorClass: 13, acFormula: 'Leather Armor 11 + DEX 2' }, ' while you wear armor'],
      [{ armorClass: 15, acFormula: 'Unarmored Defense: 10 + DEX 2 + CON 3' }, ': another base AC is as high or higher'],
      [{ armorClass: 18, acFormula: 'set by the DM: Haste' }, ': your AC was set by hand'],
    ];
    for (const [overrides, why] of cases) {
      seed(sampleCharacter({ ...overrides, acSpells: ['Mage Armor'] }));
      render(<Harness />);
      const chip = within(chips()).getByRole('listitem');
      expect(chip.textContent, why).toBe(`Mage Armor · base 13 + DEX · not counted${why}`);
      expect(within(chip).getByText(why, { normalizer: (t) => t })).toHaveClass('sr-only');
      expect(within(chip).getByTitle(`Not counted${why}`)).toBeInTheDocument();
      cleanup();
    }
    // The folded Shield of Faith under an AC set by hand that doesn't count it (an older app version's save).
    const base = sampleCharacter();
    seed(sampleCharacter({ armorClass: 18, acFormula: 'set by the DM: Haste', acSpells: ['Shield of Faith'], spellcasting: { ...base.spellcasting!, concentratingOn: 'Shield of Faith' } }));
    render(<Harness />);
    const held = screen.getByText(/^Concentrating:/);
    expect(held.textContent).toBe('Concentrating: Shield of Faith · +2 AC · not counted: your AC was set by hand');
    expect(within(held).getByText(': your AC was set by hand')).toHaveClass('sr-only');
    // A counted chip has nothing hidden: what it shows is all there is.
    cleanup();
    seed(hero({ spells: ['Mage Armor'] }));
    render(<Harness />);
    expect(chips().querySelector('.sr-only')).toBeNull();
  });

  // srd:spell:mage-armor: "Duration: 8 hours", no Concentration; srd:spell:shield-of-faith: "Duration: Concentration, up
  // to 10 minutes". Only Shield of Faith ends with the hero's Concentration, so only it folds into its chip (sheet note 3).
  it('folds only Shield of Faith into the concentration chip: a Concentration the DM names Mage Armor leaves its chip', async () => {
    seed(hero({ concentrating: 'Mage Armor', spells: ['Mage Armor'] }));
    const user = userEvent.setup();
    render(<Harness />);
    expect(within(chips()).getByRole('listitem')).toHaveTextContent(/^Mage Armor · base 13 \+ DEX$/);
    expect(screen.getByText(/^Concentrating:/)).toHaveTextContent(/^Concentrating: Mage Armor$/);
    // One press ends the Concentration; Mage Armor and its AC outlast it.
    await user.click(button('End concentration on Mage Armor'));
    expect(useGame.getState().character).toMatchObject({ armorClass: 15, acSpells: ['Mage Armor'], spellcasting: { concentratingOn: null } });
    expect(within(chips()).getByRole('listitem')).toHaveTextContent(/^Mage Armor · base 13 \+ DEX$/);
    expect(notices()).toEqual(['Player ended concentration on Mage Armor']);
  });

  // S5: the "End?" a press left on the folded Shield of Faith is about that spell, not the next one under the same ×.
  it('gives a new Concentration a fresh ×: a first press is forgotten when the DM changes the spell, and focus stays', async () => {
    seed(hero({ concentrating: 'Shield of Faith', spells: ['Shield of Faith'] }));
    const user = userEvent.setup();
    render(<Harness />);
    const end = button('End concentration on Shield of Faith (+2 Armor Class)');
    await user.click(end);
    expect(end).toHaveTextContent('End?');
    // Within 3 seconds the DM's update_character concentration starts Detect Magic (the record ends with Shield of Faith).
    act(() => useGame.setState({ character: setConcentration(useGame.getState().character!, 'Detect Magic').character }));
    expect(end).toHaveAccessibleName('End concentration on Detect Magic');
    expect(end).not.toHaveTextContent('End?');
    expect(document.activeElement).toBe(end);
    // And back to the hero's own Shield of Faith, recorded again: two presses again.
    act(() => useGame.setState({ character: addAcSpell(setConcentration(useGame.getState().character!, 'Shield of Faith').character, 'Shield of Faith').character }));
    expect(end).toHaveAccessibleName('End concentration on Shield of Faith (+2 Armor Class)');
    await user.click(end);
    expect(end).toHaveTextContent('End?');
    expect(useGame.getState().character?.spellcasting?.concentratingOn).toBe('Shield of Faith');
    expect(notices()).toEqual([]);
  });

  // S4: the Spells tab's toggle is the other way to end the hero's Concentration, so it guards the +2 as the chip does.
  it("asks twice on the Spells tab's Stop toggle while the Concentration carries Shield of Faith's +2, and says so", async () => {
    const shieldOfFaith: KnownSpell = { id: 'srd:spell:shield-of-faith', name: 'Shield of Faith', level: 1, prepared: true, source: 'Wizard', concentration: true };
    const base = sampleCharacter();
    const spellcasting = { ...base.spellcasting!, spells: [...base.spellcasting!.spells, shieldOfFaith] };
    seed(hero({ concentrating: 'Shield of Faith', spells: ['Shield of Faith'], overrides: { spellcasting } }));
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    const stop = button('Stop concentrating on Shield of Faith (+2 Armor Class)');
    expect(stop).toHaveAttribute('aria-pressed', 'true');
    await user.click(stop);
    expect(stop).toHaveTextContent('End?');
    expect(stop).toHaveAccessibleName('Confirm ending concentration on Shield of Faith (+2 Armor Class)');
    expect(useGame.getState().updateCharacter).not.toHaveBeenCalled();
    await user.click(stop);
    expect(useGame.getState().character).toMatchObject({ armorClass: 12, spellcasting: { concentratingOn: null } });
    expect(useGame.getState().character).not.toHaveProperty('acSpells');
    expect(notices()).toEqual([
      'Player ended concentration on Shield of Faith; Shield of Faith ends: AC 14 → 12; if Shield of Faith still protects the hero, record it again with ac_spells_add',
    ]);
    cleanup();
    // Cast on an ally (no record on the hero): one press, as any Concentration.
    seed(hero({ concentrating: 'Shield of Faith', overrides: { spellcasting } }));
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    await user.click(button('Stop concentrating on Shield of Faith'));
    expect(useGame.getState().character?.spellcasting?.concentratingOn).toBeNull();
  });

  // Docs-lens note (U4): srd:spell:shield-of-faith ("a +2 bonus to AC for the duration") under an AC set by hand that
  // doesn't count it (an older app version's save). The Stop toggle says "not counted", as the chip does, and still asks
  // twice: the record ends with the Concentration either way.
  it("says on the Spells tab's Stop toggle when the carried Shield of Faith isn't counted, and still asks twice", async () => {
    const shieldOfFaith: KnownSpell = { id: 'srd:spell:shield-of-faith', name: 'Shield of Faith', level: 1, prepared: true, source: 'Wizard', concentration: true };
    const base = sampleCharacter();
    const spellcasting = { ...base.spellcasting!, spells: [...base.spellcasting!.spells, shieldOfFaith], concentratingOn: 'Shield of Faith' };
    seed(sampleCharacter({ armorClass: 18, acFormula: 'set by the DM: Haste', acSpells: ['Shield of Faith'], spellcasting }));
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.getByText(/^Concentrating:/).textContent).toBe('Concentrating: Shield of Faith · +2 AC · not counted: your AC was set by hand');
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    const stop = button('Stop concentrating on Shield of Faith (+2 Armor Class, not counted)');
    expect(stop).toHaveAttribute('aria-pressed', 'true');
    await user.click(stop);
    expect(stop).toHaveTextContent('End?');
    expect(stop).toHaveAccessibleName('Confirm ending concentration on Shield of Faith (+2 Armor Class, not counted)');
    expect(useGame.getState().updateCharacter).not.toHaveBeenCalled();
    await user.click(stop);
    expect(useGame.getState().character).toMatchObject({ armorClass: 18, acFormula: 'set by the DM: Haste', spellcasting: { concentratingOn: null } });
    expect(useGame.getState().character).not.toHaveProperty('acSpells');
    expect(notices()).toEqual([
      "Player ended concentration on Shield of Faith; Shield of Faith ends: AC stays 18; if Shield of Faith still protects the hero, record it again with ac_spells_add — AC kept at 18: it differs from the 14 that gear and features gave, so it may include an effect the app doesn't count or a manual change. Gear and features now give AC 12 (10 + DEX 2); update the AC if that is right.",
    ]);
  });

  // Sheet note 5: a press whose edit is refused ends nothing, so it mustn't steer focus when the spells change later.
  it('forgets an × press whose edit is refused: a later change from elsewhere leaves focus where it is', async () => {
    const shown = hero({ concentrating: 'Detect Magic', spells: ['Mage Armor', 'Shield of Faith'] });
    // The DM ended Mage Armor before the press reached the sheet: the edit runs on that character, and is refused.
    const latest = endAcSpell(shown, 'Mage Armor').character;
    const results: SheetChange[] = [];
    const onEdit = (change: (c: Character) => SheetChange) => void results.push(change(latest));
    const user = userEvent.setup();
    const { rerender } = render(<VitalsPanel character={shown} editable onEdit={onEdit} onRoll={() => undefined} />);
    await user.click(button(MAGE_ARMOR));
    await user.click(button('Confirm ending Mage Armor (base Armor Class 13 plus Dexterity)'));
    expect(results).toEqual([{ character: latest, notice: null, warning: "Mage Armor isn't recorded." }]);
    // The player taps outside the controls; then the DM's change comes in (Shield of Faith ends too).
    (document.activeElement as HTMLElement).blur();
    rerender(<VitalsPanel character={endAcSpell(latest, 'Shield of Faith').character} editable onEdit={onEdit} onRoll={() => undefined} />);
    expect(document.activeElement).toBe(document.body);
  });
});

const curse = (overrides: Partial<Transformation> = {}): Transformation => ({
  id: 'tf-curse',
  name: 'Vampiric Curse',
  summary: 'The Drowned Lord’s bite is changing you: stronger by night, hungrier by day.',
  stage: 'Stage 1 of 3',
  origin: 'imposed',
  status: 'active',
  howItEnds: 'Greater Restoration before the third stage, or the Drowned Lord’s death.',
  featureIds: ['f-bite'],
  startedSession: 2,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const blessing: Transformation = {
  id: 'tf-blessing',
  name: 'Blessing of the Tide',
  summary: 'The sea goddess marked you for a season.',
  origin: 'accepted',
  status: 'ended',
  featureIds: [],
  startedSession: 1,
  endedSession: 2,
  createdAt: 1,
  updatedAt: 1,
};

const bite: Feature = {
  id: 'f-bite',
  name: 'Vampiric Bite',
  source: 'transformation',
  sourceName: 'Vampiric Curse',
  description: 'Bite a grappled creature: 1d6 piercing plus 1d6 necrotic, and you regain that much HP.',
  uses: { max: 1, used: 0, recharge: 'long' },
};

const leftover: Feature = { id: 'f-chill', name: 'Grave Chill', source: 'transformation', sourceName: 'An old curse', description: 'You feel no cold.' };

function transformed(transformations: Transformation[] = [curse(), blessing]) {
  const base = sampleCharacter();
  resetFakeGame({ campaign: sampleCampaign(), character: { ...base, features: [...base.features, bite, leftover], transformations } });
}

describe('CharacterSheet — transformations', () => {
  it('shows active transformations with stage, origin, what they mean and how they could end', async () => {
    const user = userEvent.setup();
    transformed();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Features/ }));

    const section = screen.getByRole('region', { name: 'Transformations' });
    const card = within(section).getByRole('article', { name: 'Transformation: Vampiric Curse' });
    expect(within(card).getByText('Stage 1 of 3')).toBeInTheDocument();
    expect(within(card).getByText('Imposed')).toBeInTheDocument();
    expect(within(card).getByText(/stronger by night, hungrier by day/)).toBeInTheDocument();
    expect(within(card).getByText('How it could end:').parentElement).toHaveTextContent(/Greater Restoration before the third stage/);
    // Its features sit with it, in the arcane style, and aren't listed twice.
    const features = within(card).getByRole('list', { name: 'Features from Vampiric Curse' });
    expect(within(features).getByText('Vampiric Bite').closest('li')).toHaveClass('border-arcane/40');
    expect(screen.getAllByText('Vampiric Bite')).toHaveLength(1);
    // A transformation feature without its record still shows, styled the same.
    const others = screen.getByRole('region', { name: 'Transformation features' });
    expect(within(others).getByText('Grave Chill').closest('li')).toHaveAttribute('data-source', 'transformation');
  });

  it('folds ended transformations away', async () => {
    const user = userEvent.setup();
    transformed();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Features/ }));
    const ended = screen.getByText('Ended (1)');
    expect(screen.getByText('Blessing of the Tide')).not.toBeVisible();
    await user.click(ended);
    expect(screen.getByText('Blessing of the Tide')).toBeVisible();
    expect(screen.getByText('Accepted')).toBeVisible();
    expect(screen.getByText('Ended in session 2')).toBeVisible();
  });

  it('says so when every transformation has ended', async () => {
    const user = userEvent.setup();
    transformed([blessing]);
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Features/ }));
    expect(screen.getByText('No transformation is active right now.')).toBeInTheDocument();
  });

  it('spends a transformation feature like any other (the DM is told)', async () => {
    const user = userEvent.setup();
    transformed();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Features/ }));
    await user.click(screen.getByRole('button', { name: 'Vampiric Bite uses 1 of 1: available — mark as used' }));
    expect(useGame.getState().character?.features.find((f) => f.id === 'f-bite')?.uses?.used).toBe(1);
    expect(notices()).toHaveLength(1);
  });

  it('names what the hero is becoming in the header, which opens the Features tab', async () => {
    const user = userEvent.setup();
    transformed();
    render(<Harness />);
    const note = screen.getByRole('button', { name: 'Transformed: Vampiric Curse (Stage 1 of 3)' });
    await user.click(note);
    expect(screen.getByRole('tab', { name: /Features/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Transformations' })).toBeInTheDocument();
  });

  it('has no transformations section for a hero who is as built', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.queryByText(/Transformed:/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /Features/ }));
    expect(screen.queryByRole('region', { name: 'Transformations' })).not.toBeInTheDocument();
  });
});

describe('CharacterSheet — paint portrait', () => {
  it('is only offered when illustrations are available', () => {
    render(<Harness />);
    expect(screen.queryByRole('button', { name: 'Paint portrait' })).not.toBeInTheDocument();
    cleanup();
    withImages();
    render(<Harness editable={false} />);
    expect(screen.queryByRole('button', { name: 'Paint portrait' })).not.toBeInTheDocument();
  });

  it('paints a portrait from the sheet and uses it only when the player says so (no DM notice)', async () => {
    const user = userEvent.setup();
    withImages();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Paint portrait' }));
    const dialog = screen.getByRole('dialog', { name: 'Paint a portrait' });
    await user.click(within(dialog).getByRole('button', { name: 'Paint portrait' }));

    expect(generatePortrait).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'char-1', name: 'Mira Voss' }),
      expect.objectContaining({ id: 'camp-1' }),
      expect.any(AbortSignal),
    );
    expect(await within(dialog).findByRole('img', { name: 'New portrait of Mira Voss' })).toHaveAttribute('src', PAINTED_PORTRAIT);
    expect(useGame.getState().character?.portrait).toBe('🧝‍♀️');

    await user.click(within(dialog).getByRole('button', { name: 'Use this portrait' }));
    expect(useGame.getState().updateCharacter).toHaveBeenCalledTimes(1);
    expect(useGame.getState().character?.portrait).toBe(PAINTED_PORTRAIT);
    expect(notices()).toEqual([]);
    expect(screen.queryByRole('dialog', { name: 'Paint a portrait' })).not.toBeInTheDocument();
  });

  it('shows progress while painting, and Stop abandons it', async () => {
    const user = userEvent.setup();
    let signal: AbortSignal | undefined;
    vi.mocked(generatePortrait).mockImplementation(
      (_c, _campaign, s) =>
        new Promise((_resolve, reject) => {
          signal = s;
          s?.addEventListener('abort', () => reject(new DOMException('The portrait was cancelled.', 'AbortError')));
        }),
    );
    withImages();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Paint portrait' }));
    const dialog = screen.getByRole('dialog', { name: 'Paint a portrait' });
    await user.click(within(dialog).getByRole('button', { name: 'Paint portrait' }));
    expect(within(dialog).getByRole('status')).toHaveTextContent('Painting your portrait…');

    await user.click(within(dialog).getByRole('button', { name: 'Stop' }));
    expect(signal?.aborted).toBe(true);
    expect(within(dialog).queryByRole('status')).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Paint portrait' })).toBeEnabled();
  });

  it('says why a portrait could not be painted and can try again', async () => {
    const user = userEvent.setup();
    vi.mocked(generatePortrait).mockRejectedValueOnce(new Error('The image service declined this picture.'));
    withImages();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Paint portrait' }));
    const dialog = screen.getByRole('dialog', { name: 'Paint a portrait' });
    await user.click(within(dialog).getByRole('button', { name: 'Paint portrait' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The image service declined this picture.');

    await user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByRole('img', { name: 'New portrait of Mira Voss' })).toBeInTheDocument();
    expect(generatePortrait).toHaveBeenCalledTimes(2);
  });

  it('abandons the painting when the dialog closes', async () => {
    const user = userEvent.setup();
    let signal: AbortSignal | undefined;
    vi.mocked(generatePortrait).mockImplementation((_c, _campaign, s) => {
      signal = s;
      return new Promise(() => {});
    });
    withImages();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Paint portrait' }));
    const dialog = screen.getByRole('dialog', { name: 'Paint a portrait' });
    await user.click(within(dialog).getByRole('button', { name: 'Paint portrait' }));
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(signal?.aborted).toBe(true);
    expect(useGame.getState().updateCharacter).not.toHaveBeenCalled();
  });
});

describe('LevelUpDialog', () => {
  it('levels the current class with average HP and tells the DM', async () => {
    const user = userEvent.setup();
    render(<LevelUpDialog open onClose={() => undefined} />);
    expect(screen.getByRole('radio', { name: /Wizard 3 → 4/ })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('button', { name: 'Level up' }));
    // d6 average 4 + CON 13 (+1)
    expect(useGame.getState().character?.hp.max).toBe(17 + 5);
    expect(useGame.getState().character?.classes[0].level).toBe(4);
    expect(notices()[0]).toMatch(/^Player leveled up to Wizard 4 \(character level 4\): \+5 HP/);
    expect(await screen.findByText('Level 4!')).toBeInTheDocument();
  });

  it('grows the uses of existing features from the class table and tells the DM', async () => {
    const user = userEvent.setup();
    const fighter = builderFixture().classes.find((c) => c.name === 'Fighter')!;
    const secondWind = fighter.features.find((f) => f.name === 'Second Wind')!;
    resetFakeGame({
      campaign: sampleCampaign(),
      character: sampleCharacter({
        classes: [{ classId: fighter.id, name: 'Fighter', level: 3, hitDie: 10, subclass: 'Champion', casterType: 'none' }],
        spellcasting: undefined,
        features: [
          // Built before uses had a scale: the refresh both grows it and attaches the table.
          { id: 'f-sw', name: 'Second Wind', source: 'class', sourceName: 'Fighter 1', description: secondWind.description, uses: { max: 2, used: 1, recharge: 'long' } },
        ],
      }),
    });
    render(<LevelUpDialog open onClose={() => undefined} />);
    await user.click(screen.getByRole('button', { name: 'Level up' }));
    // SRD 5.2.1 Fighter table: Second Wind 2 at levels 1-3, 3 at level 4.
    expect(useGame.getState().character?.features.find((f) => f.id === 'f-sw')?.uses).toEqual({
      max: 3,
      used: 1,
      recharge: 'long',
      scale: { by: 'table', className: 'Fighter', values: [2, 2, 2, 3] },
    });
    expect(notices()[0]).toContain('feature uses now: Second Wind 2 → 3');
    expect(await screen.findByText('Second Wind 2 → 3')).toBeInTheDocument();
  });

  it("names the kept-ruling call for a ruled boon alone in a counted name the class's entry has grown past, which the fake engine works out with the real rules (srd:rule:fighter-indomitable)", async () => {
    // srd:rule:fighter-indomitable: "You can use this feature twice before a Long Rest starting at level 13 and three times
    // before a Long Rest starting at level 17." A boon the DM ruled to 1, beside the class's grown entry.
    const user = userEvent.setup();
    resetFakeGame({
      campaign: sampleCampaign(),
      character: sampleCharacter({
        classes: [{ classId: 'srd:class:fighter', name: 'Fighter', level: 17, hitDie: 10, subclass: 'Champion', casterType: 'none' }],
        hitDice: [{ die: 10, total: 17, spent: 0 }],
        spellcasting: undefined,
        features: [
          { id: 'ind', name: 'Indomitable (three uses)', source: 'class', sourceName: 'Fighter 9', description: 'Reroll a failed saving throw.', uses: { max: 3, used: 0, recharge: 'long' } },
          { id: 'boon', name: 'Indomitable (two uses)', source: 'boon', sourceName: 'Granted in play', description: 'A gift of the Lantern-Saint.', uses: { max: 1, used: 0, recharge: 'long', ruled: true } },
        ],
      }),
    });
    render(<LevelUpDialog open onClose={() => undefined} />);
    await user.click(screen.getByRole('button', { name: 'Level up' }));
    expect(notices()[0]).toContain('kept your ruling: Indomitable (two uses) 1 use (a new uses_max in features_add changes it: name "Indomitable (two uses)", source "boon")');
  });

  it('shows multiclass prerequisites', async () => {
    const user = userEvent.setup();
    render(<LevelUpDialog open onClose={() => undefined} />);
    const multiclass = screen.getByLabelText('Or multiclass into');
    await user.selectOptions(multiclass, 'Fighter (d10)');
    expect(screen.getByText(/Fighter needs Strength or Dexterity 13\+/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Level up' })).toBeEnabled();
    await user.selectOptions(multiclass, 'Cleric (d8)');
    expect(screen.getByRole('button', { name: 'Level up' })).toBeDisabled();
    await user.click(screen.getByLabelText('My DM allows it anyway'));
    expect(screen.getByRole('button', { name: 'Level up' })).toBeEnabled();
  });
});

// The builder fixture's Wizard: 3 cantrips (4 from level 4), 4/5/6/7 prepared and a book of six (its abridged text has no
// "add two Wizard spells" per level), so the sample Wizard at Wizard 4 owes 1 cantrip and 2 prepared spells.
describe('spell choices on the sheet', () => {
  const wizard4 = (): Character => {
    const base = sampleCharacter();
    return { ...base, classes: base.classes.map((cl) => ({ ...cl, level: 4 })), spellcasting: { ...base.spellcasting!, spellPicks: [{ classId: 'srd:class:wizard' }] } };
  };

  it('notes open choices in the header and on the Spells tab, and opens the form from the note', async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: wizard4() });
    render(<Harness />);
    expect(screen.getByRole('tab', { name: /Spells/ })).toHaveAccessibleName(/spells to choose/);
    await user.click(screen.getByRole('button', { name: 'Spells to choose: Wizard 4' }));
    const dialog = screen.getByRole('dialog', { name: 'Choose spells' });
    await user.click(within(within(dialog).getByRole('group', { name: /^Cantrips/ })).getByRole('checkbox', { name: /^Ray of Frost/ }));
    await user.click(within(within(dialog).getByRole('group', { name: /^Prepare from your spellbook/ })).getByRole('checkbox', { name: /^Sleep/ }));
    expect(within(dialog).getByText('Still to choose: 1 to prepare')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    expect(notices()).toEqual(['Player chose spells for Wizard 4: cantrip Ray of Frost; prepared Sleep; still to choose: 1 prepared spell']);
    // Still one to prepare: the note stays, live.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Spells to choose: Wizard 4' })).toBeInTheDocument();
  });

  it("shows a banner per open class on the Spells tab; skipping ends the note and the badge", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: wizard4() });
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    expect(screen.getByText('Wizard 4: choose 1 cantrip and 2 prepared spells')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Choose spells for Wizard 4' }));
    await user.click(within(screen.getByRole('dialog', { name: 'Choose spells' })).getByRole('button', { name: 'Skip these choices' }));
    expect(notices()).toEqual(['Player skipped their spell choices for Wizard 4 (not chosen: 1 cantrip and 2 prepared spells)']);
    expect(screen.queryByText(/Wizard 4: choose/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Spells to choose/ })).toBeNull();
    expect(screen.getByRole('tab', { name: /Spells/ })).not.toHaveAccessibleName(/spells to choose/);
  });

  it('settles on its own when the sheet catches up (the DM recorded the spells), and shows nothing on a read-only sheet', () => {
    const caughtUp = wizard4();
    const spells = [...caughtUp.spellcasting!.spells, { id: 'dm-1', name: 'Ray of Frost', level: 0, prepared: true, source: 'Wizard' }];
    const prepared = spells.map((s) => (s.name === 'Sleep' ? { ...s, prepared: true } : s));
    const settled: Character = { ...caughtUp, spellcasting: { ...caughtUp.spellcasting!, spells: [...prepared, { id: 'dm-2', name: 'Feather Fall', level: 1, prepared: true, source: 'Wizard' }] } };
    resetFakeGame({ campaign: sampleCampaign(), character: settled });
    render(<Harness />);
    expect(screen.queryByRole('button', { name: /Spells to choose/ })).toBeNull();
    cleanup();
    resetFakeGame({ campaign: sampleCampaign(), character: wizard4() });
    render(<Harness editable={false} />);
    expect(screen.queryByRole('button', { name: /Spells to choose/ })).toBeNull();
  });

  it("says on the Spells tab when a class marked open has no details on this device; the choices stay open", async () => {
    const user = userEvent.setup();
    const fixture = builderFixture();
    mocks.builder = { ...fixture, classes: fixture.classes.filter((c) => c.name !== 'Wizard') };
    resetFakeGame({ campaign: sampleCampaign(), character: wizard4() });
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    expect(screen.getByText("Wizard 4: its spell choices are open, but its details aren't on this device. Your DM can add spells.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Choose spells/ })).toBeNull();
    expect(useGame.getState().character?.spellcasting?.spellPicks).toEqual([{ classId: 'srd:class:wizard' }]);
  });

  it('loads no class data for a sheet without open choices', () => {
    const calls = vi.mocked(useBuilderData).mock.calls.length;
    render(<Harness />);
    expect(vi.mocked(useBuilderData).mock.calls.length).toBe(calls);
    expect(screen.queryByRole('button', { name: /Spells to choose/ })).toBeNull();
  });

  it("offers a Long Rest's change on the Spells tab where the class's rules allow it (srd:rule:wizard-spellcasting)", async () => {
    const user = userEvent.setup();
    // The SRD's own Wizard: "Whenever you finish a Long Rest, you can replace one of your cantrips from this feature with
    // another Wizard cantrip of your choice." Its prepared spells change with the checkboxes: here it only replaces a cantrip.
    mocks.builder = SRD_BUILDER_DATA;
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    expect(screen.queryByRole('button', { name: /prepared spells/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Replace a cantrip' }));
    const dialog = screen.getByRole('dialog', { name: 'Replace a cantrip' });
    expect(within(dialog).getByText('Wizards replace one cantrip after a Long Rest. Your DM is told.')).toBeInTheDocument();
    await user.selectOptions(within(dialog).getByLabelText('Cantrip to replace'), 'Light');
    await user.click(within(within(dialog).getByRole('group', { name: /^Replacement cantrip/ })).getByRole('checkbox', { name: /^Ray of Frost/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    expect(notices()).toEqual(['Player changed their Wizard cantrips (allowed after a Long Rest): Light → Ray of Frost']);
  });

  it("names each class's Long Rest change beside another's: a Wizard cantrip, Cleric prepared spells (srd:rule:wizard-spellcasting, srd:rule:cleric-spellcasting)", async () => {
    const user = userEvent.setup();
    mocks.builder = SRD_BUILDER_DATA;
    const base = sampleCharacter();
    const cleric = { classId: 'srd:class:cleric', name: 'Cleric', level: 1, hitDie: 8 as const, casterType: 'full' as const, spellcastingAbility: 'wis' as const };
    resetFakeGame({ campaign: sampleCampaign(), character: { ...base, classes: [...base.classes, cleric] } });
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    await user.click(screen.getByRole('button', { name: 'Replace a Wizard cantrip' }));
    expect(screen.getByRole('dialog', { name: 'Replace a cantrip' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Change Cleric prepared spells' }));
    expect(screen.getByRole('dialog', { name: 'Change prepared spells' })).toBeInTheDocument();
  });

  it('puts focus on the open tab once a Skip from the header note closes the form, not on the page or Level up', async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: wizard4() });
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Spells to choose: Wizard 4' }));
    // A browser keeps focus out of a page behind an open modal: the tab must be focused once the dialog is closed.
    const tab = screen.getByRole('tab', { name: /Overview/ });
    const focus = HTMLElement.prototype.focus;
    let behindOpenDialog: boolean | null = null;
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (this === tab) behindOpenDialog = document.querySelector('dialog[open]') !== null;
      focus.call(this, options);
    });
    try {
      await user.click(within(screen.getByRole('dialog', { name: 'Choose spells' })).getByRole('button', { name: 'Skip these choices' }));
    } finally {
      spy.mockRestore();
    }
    // Closed by then, not a frame later, and the note that opened it is gone.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /Spells to choose/ })).toBeNull();
    expect(tab).toHaveFocus();
    expect(behindOpenDialog).toBe(false);
  });

  it('puts focus on the Spells tab once a Skip from its banner closes the form, not on a slot pip (srd:rule:sorcerer-spellcasting)', async () => {
    const user = userEvent.setup();
    // A Sorcerer has no Long Rest change, so the panel's first control left would be a 1st-level slot's pip, which Enter
    // would mark used.
    mocks.builder = SRD_BUILDER_DATA;
    const base = sampleCharacter();
    const sorcerer = { classId: 'srd:class:sorcerer', name: 'Sorcerer', level: 2, hitDie: 6 as const, casterType: 'full' as const, spellcastingAbility: 'cha' as const };
    const spells = [0, 0, 0, 0, 1, 1].map((level, i) => ({ id: `s-${i}`, name: `Sorcerer spell ${i}`, level, prepared: true, source: 'Sorcerer' }));
    const character: Character = {
      ...base,
      classes: [sorcerer],
      spellcasting: { ability: 'cha', slots: { 1: { max: 3, used: 0 } }, spells, concentratingOn: null, spellPicks: [{ classId: 'srd:class:sorcerer', replaceSpell: true, replaceCantrip: true }] },
    };
    resetFakeGame({ campaign: sampleCampaign(), character });
    render(<Harness />);
    const tab = screen.getByRole('tab', { name: /Spells/ });
    await user.click(tab);
    await user.click(screen.getByRole('button', { name: 'Choose spells for Sorcerer 2' }));
    await user.click(within(screen.getByRole('dialog', { name: 'Choose spells' })).getByRole('button', { name: 'Skip these choices' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Choose spells for Sorcerer 2' })).toBeNull();
    expect(tab).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(useGame.getState().character?.spellcasting?.slots[1]).toEqual({ max: 3, used: 0 });
  });

  it("closes the note's form when the DM's spells settle the choices, and doesn't bring it back with the next ones", async () => {
    const user = userEvent.setup();
    resetFakeGame({ campaign: sampleCampaign(), character: wizard4() });
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Spells to choose: Wizard 4' }));
    expect(screen.getByRole('dialog', { name: 'Choose spells' })).toBeInTheDocument();
    // update_character's settle removes the mark while the form is open: it goes, and focus comes back to the sheet.
    const c = useGame.getState().character!;
    const { spellPicks: _settled, ...rest } = c.spellcasting!;
    act(() => useGame.setState({ character: { ...c, spellcasting: rest } }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('tab', { name: /Overview/ })).toHaveFocus();
    // A later level marks choices open again: the note returns, and nothing opens by itself.
    act(() => useGame.setState({ character: wizard4() }));
    expect(screen.getByRole('button', { name: 'Spells to choose: Wizard 4' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('CharacterSheet — two heroes', () => {
  /** Linnet Corbie's sheet on screen, Mira Voss's beside it. */
  function linnetInFocus() {
    const linnet = sampleSecondHero();
    resetFakeGame({ campaign: samplePartyCampaign(), character: linnet, party: [sampleCharacter(), linnet] });
  }

  it("edits the hero on screen: Linnet Corbie's damage changes Linnet's sheet, and the notice names Linnet's player", async () => {
    linnetInFocus();
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(screen.getByLabelText('Amount of damage or healing'), '5');
    await user.click(screen.getByRole('button', { name: 'Damage' }));
    expect(useGame.getState().updateCharacter).toHaveBeenCalledWith(expect.any(Function), 'char-2');
    expect(useGame.getState().party.map((h) => h.hp.current)).toEqual([12, 16]);
    expect(useGame.getState().queueDmNotice).toHaveBeenCalledWith('Player changed HP 21 → 16 (5 damage)', 'char-2');
    expect(useGame.getState().pendingDmNotices).toEqual(["Linnet Corbie's player changed HP 21 → 16 (5 damage)"]);
  });

  it("logs Linnet Corbie's unprompted roll as Linnet's", async () => {
    linnetInFocus();
    const user = userEvent.setup();
    queueRolls(15);
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Roll Insight check' }));
    expect(vi.mocked(useGame.getState().appendLog).mock.calls[0][0]).toMatchObject({ kind: 'roll', actor: 'player', characterId: 'char-2' });
    expect(useGame.getState().pendingDmNotices).toEqual(["Linnet Corbie's player rolled insight check on their own: 20 (d20 (15) + 5 = 20)."]);
  });

  it("levels up the hero on screen, named in the dialog's title", async () => {
    linnetInFocus();
    const user = userEvent.setup();
    render(<LevelUpDialog open onClose={() => undefined} />);
    expect(screen.getByRole('heading', { name: 'Level up Linnet Corbie' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Cleric 3 → 4/ })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('button', { name: 'Level up' }));
    expect(useGame.getState().updateCharacter).toHaveBeenCalledWith(expect.any(Function), 'char-2');
    expect(useGame.getState().party.map((h) => h.classes[0].level)).toEqual([3, 4]);
    expect(useGame.getState().pendingDmNotices[0]).toMatch(/^Linnet Corbie's player leveled up to Cleric 4 \(character level 4\)/);
  });

  it('one hero: updateCharacter and the notice get no hero id, as before', async () => {
    const user = userEvent.setup();
    queueRolls(15);
    render(<Harness />);
    await user.type(screen.getByLabelText('Amount of damage or healing'), '5');
    await user.click(screen.getByRole('button', { name: 'Damage' }));
    expect(vi.mocked(useGame.getState().updateCharacter).mock.calls[0]).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Roll Arcana check' }));
    expect(vi.mocked(useGame.getState().queueDmNotice).mock.calls).toEqual([
      ['Player changed HP 12 → 7 (5 damage)'],
      ['The player rolled arcana check on their own: 20 (d20 (15) + 5 = 20).'],
    ]);
    expect(vi.mocked(useGame.getState().appendLog).mock.calls[0][0]).not.toHaveProperty('characterId');
  });
});

describe('CharacterSheet — a shared campaign (C6, C8)', () => {
  const OTHER = "Linnet Corbie's player changes this sheet on the other device.";

  /** This device ('device-a') plays Mira Voss; 'device-b' plays Linnet Corbie. */
  function seedTable(character = sampleCharacter(), campaign = samplePartyCampaign(), editsOff: string | null = null) {
    localStorage.setItem('solo-dm:device-id', 'device-a');
    resetFakeGame({ campaign, character, party: [sampleCharacter(), sampleSecondHero()] });
    useShare.setState({ campaignId: 'camp-1', ready: true, record: shareRecord(), editsOff });
  }

  afterEach(() => {
    closeSharedTable();
    localStorage.clear();
  });

  it('keeps its controls while locked, disabled, and a dialog already open stays open', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Level up' }));
    expect(screen.getByRole('radio', { name: /Wizard 3 → 4/ })).toBeInTheDocument();

    rerender(<Harness lock={OTHER} />);
    expect(screen.getByRole('button', { name: 'Damage' })).toBeDisabled();
    expect(screen.getAllByRole('button', { name: /^Roll / })[0]).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Inspiration' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: /Wizard 3 → 4/ })).toBeInTheDocument();
  });

  it('shows the same controls locked as ready, on every tab, each disabled with the words as its description', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Harness />);
    const buttons = () => screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
    const ready = buttons();
    rerender(<Harness lock={OTHER} />);
    // Nothing comes or goes when the other device takes or releases a turn: the layout stays.
    expect(buttons()).toEqual(ready);
    const off = (control: HTMLElement) => {
      expect(control).toBeDisabled();
      expect(control).toHaveAccessibleDescription(OTHER);
    };
    for (const name of ['Level up', 'Adjust hit point maximum', 'Damage', 'Heal', 'Temp', 'Inspiration']) off(screen.getByRole('button', { name }));
    off(screen.getByRole('spinbutton', { name: 'Amount of damage or healing' }));
    screen.getAllByRole('button', { name: /^(Roll|Set exhaustion) / }).forEach(off);

    await user.click(screen.getByRole('tab', { name: /Combat/ }));
    screen.getAllByRole('button', { name: /^Roll Dagger / }).forEach(off);
    off(screen.getByRole('combobox', { name: 'Add a condition' }));
    await user.click(screen.getByRole('tab', { name: /Spells/ }));
    off(screen.getByRole('button', { name: '1st level slots 1 of 4: available — mark as used' }));
    off(screen.getByRole('checkbox', { name: 'Prepared: Magic Missile' }));
    await user.click(screen.getByRole('checkbox', { name: 'Prepared: Magic Missile' }));
    await user.click(screen.getByRole('tab', { name: /Inventory/ }));
    off(screen.getByRole('button', { name: 'One more Dagger' }));
    off(screen.getByRole('spinbutton', { name: 'Gold pieces' }));
    off(screen.getByRole('textbox', { name: 'Item name' }));
    await user.click(screen.getByRole('tab', { name: /Features/ }));
    screen.getAllByRole('button', { name: /^Arcane Recovery uses / }).forEach(off);
    // The Notes tab's fields: NotesPanel.test.tsx (it needs the real engine).
    expect(useGame.getState().updateCharacter).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  it("keeps an open dialog's values while locked: Apply waits, saying why", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Adjust hit point maximum' }));
    const dialog = screen.getByRole('dialog', { name: 'Hit point maximum' });
    await user.type(within(dialog).getByLabelText('By'), '5');
    await user.type(within(dialog).getByLabelText('Name'), 'Aid');
    await user.click(within(dialog).getByRole('radio', { name: /At the end of a Long Rest/ }));

    rerender(<Harness lock={OTHER} />);
    const apply = within(dialog).getByRole('button', { name: 'Apply' });
    expect(apply).toBeDisabled();
    expect(apply).toHaveAccessibleDescription(OTHER);
    await user.click(apply);
    expect(useGame.getState().updateCharacter).not.toHaveBeenCalled();
    expect(within(dialog).getByLabelText('By')).toHaveValue(5);
  });

  it("turns Level up off with the words while the other device answers, and for the other device's hero", () => {
    const words = "Linnet Corbie's device is running the DM; you can change this when it finishes.";
    seedTable(sampleCharacter(), samplePartyCampaign(), words);
    const { unmount } = render(<LevelUpDialog open onClose={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Level up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Level up' })).toHaveAccessibleDescription(words);
    unmount();

    seedTable(sampleSecondHero());
    render(<LevelUpDialog open onClose={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Level up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Level up' })).toHaveAccessibleDescription(OTHER);
  });

  it("makes Level up the primary button once the DM marks this level ready (levelUpAt)", () => {
    seedTable(sampleCharacter(), samplePartyCampaign({ party: [{ characterId: 'char-1', levelUpAt: 3 }, { characterId: 'char-2' }] }));
    const { unmount } = render(<Harness />);
    const button = screen.getByRole('button', { name: 'Level up' });
    expect(button).toHaveAttribute('title', 'Level up ready');
    expect(button.className).toMatch(/bg-accent/);
    unmount();

    // A mark from an earlier level counts for nothing (milestone levelling: no XP cue either).
    seedTable(sampleCharacter(), samplePartyCampaign({ party: [{ characterId: 'char-1', levelUpAt: 2 }, { characterId: 'char-2' }] }));
    render(<Harness />);
    expect(screen.getByRole('button', { name: 'Level up' })).toHaveAttribute('title', 'Level up');
  });
});
