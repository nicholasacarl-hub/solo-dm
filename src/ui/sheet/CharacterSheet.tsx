/**
 * Full or compact character sheet. With `editable`, every player edit goes through
 * useGame().updateCharacter and queues a DM notice describing the change; small roll buttons let the
 * player roll checks, saves and attacks unprompted (logged as "(unprompted)" and told to the DM). A d20 test follows
 * the sheet's rules as the DM's roll requests do (engine planUnpromptedRoll): Advantage and Disadvantage, an automatic
 * failure, Halfling Luck and a wider critical range.
 *
 * Built with container queries so it works in a ~360 px rail and in a full-width mobile tab.
 */
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Backpack, BookOpen, NotebookPen, Sparkles, Swords, UserRound } from 'lucide-react';
import { finishUnpromptedRoll, luckRerolls, planUnpromptedRoll, rollsADie, type UnpromptedRollPlan } from '@/engine';
import { useGame } from '@/state/gameStore';
import type { Character, D20TestResult } from '@/types';
import { toast } from '@/ui/components/toast';
import { cn } from '@/lib/cn';
import { Button, Dialog, Input, Tabs } from '@/ui/components/ui';
import { luckRerollInstructions, physicalInstructions } from '@/ui/play/dice/rollRequest';
import { AbilitiesGrid, OverviewPanel } from './AbilitiesPanel';
import { CombatPanel } from './CombatPanel';
import { FeaturesPanel } from './FeaturesPanel';
import { InventoryPanel } from './InventoryPanel';
import { LevelUpDialog } from './LevelUpDialog';
import { NotesPanel } from './NotesPanel';
import { SheetHeader } from './SheetHeader';
import { hasSpellPicks, SpellPicksBadge, SpellPicksNote } from './SpellPicksCues';
import { SpellPicksDialog, type SpellPicksTarget } from './SpellPicksForm';
import { SpellsPanel } from './SpellsPanel';
import { deathSaveRollChange } from './sheetChanges';
import { SheetLockContext, type SheetLock } from './sheetLock';
import {
  manualResult,
  rollNow,
  useAutoFail,
  useLogRoll,
  useSheetEdit,
  type LogRollOptions,
  type SheetChange,
  type SheetRoll,
} from './useSheetActions';
import { VitalsPanel } from './VitalsPanel';

export interface CharacterSheetProps {
  character: Character;
  /** 'full' = tabs for everything (Play right rail / Sheet tab); 'compact' = vitals summary card. */
  variant?: 'full' | 'compact';
  editable?: boolean;
  /**
   * A shared campaign (C6, C8): why this sheet can't change here now (the other device answers, or the hero is played
   * there). The controls that change it then stay in place, disabled, with the words as their description (sheetLock);
   * a dialog already open stays open.
   */
  lock?: string | null;
}

type SheetTab = 'overview' | 'combat' | 'spells' | 'inventory' | 'features' | 'notes';

/** A roll the player makes on physical dice. */
interface ManualRoll {
  roll: SheetRoll;
  /** A d20 test's rules (engine planUnpromptedRoll). */
  plan?: UnpromptedRollPlan;
  /** The natural 1 Halfling Luck rerolls: the dialog asks for the d20 rolled again, and logs nothing until then. */
  luck?: D20TestResult;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * How to roll the d20 on physical dice, or roll it again for Luck: as the DM's roll dialog says it, with the Advantage
 * state the sheet's rules give.
 */
function d20How({ plan, luck }: ManualRoll): string {
  if (!plan) return 'Roll a d20 and enter the number on the die.';
  const request = { ...plan.request, advantage: plan.advantage };
  return luck ? luckRerollInstructions(request) : physicalInstructions(request, null);
}

/** A d20 on physical dice: how to roll it, the sheet's sources of Advantage and Disadvantage, then the modifier. */
function d20Instructions(manual: ManualRoll): string {
  const modifier = manual.roll.modifier ?? 0;
  const sources = (manual.plan?.words ?? []).map((w) => `${w.charAt(0).toUpperCase()}${w.slice(1)}.`);
  return [d20How(manual), ...sources, `Modifier: ${modifier >= 0 ? '+' : '−'}${Math.abs(modifier)}.`].join(' ');
}

/** Physical-dice mode: the player types what they rolled. */
function ManualRollDialog({ manual, onSubmit, onClose }: { manual: ManualRoll | null; onSubmit: (value: number) => string | null; onClose: () => void }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const roll = manual?.roll ?? null;
  const open = roll !== null;
  const d20 = roll?.kind === 'd20';
  const luck = manual?.luck !== undefined;
  // Focus the field once the modal is showing. autoFocus can't: it runs while the shared Dialog is still closed (its
  // children mount before its showModal()), where focus() does nothing, and showModal() then focuses Close. This effect
  // runs after that, in the same task as the click or key press that opened it, so no frame shows Close focused. Keyed
  // on `open` alone: a re-render while it is open (typing, an error line) leaves focus where the player put it.
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);
  // Luck's second entry goes in the same field, which the first one's submit cleared: focus stays there, or goes back
  // there from Log roll.
  useEffect(() => {
    if (luck) inputRef.current?.focus();
  }, [luck]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = Number(value.trim());
    if (!value.trim() || !Number.isInteger(n)) return setError('Enter a whole number.');
    if (d20 && (n < 1 || n > 20)) return setError('A d20 shows a number from 1 to 20.');
    const problem = onSubmit(n);
    if (problem) return setError(problem);
    setValue('');
    setError(null);
  };
  const close = () => {
    setValue('');
    setError(null);
    onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      size="sm"
      title={roll?.label ?? ''}
      description={manual && d20 ? d20Instructions(manual) : `Roll ${roll?.expression ?? ''} and enter the total.`}
    >
      {/* Luck asks again in the same field, where focus stays: the new ask is read out, as the description isn't. */}
      <p role="status" className="sr-only">
        {manual && luck ? d20How(manual) : ''}
      </p>
      <form onSubmit={submit} className="flex items-end gap-2">
        <div className="flex flex-1 flex-col gap-1">
          <label htmlFor={inputId} className="text-sm font-medium">
            {d20 ? 'd20 result' : 'Total'}
          </label>
          {/* A phone's numeric keypad may have no minus key, and a total with a penalty can be below 0 (1d4-3). */}
          <Input ref={inputRef} id={inputId} type="number" inputMode={d20 ? 'numeric' : undefined} value={value} onChange={(e) => setValue(e.target.value)} className="tabular-nums" />
        </div>
        <Button type="submit" variant="primary">
          Log roll
        </Button>
      </form>
      {error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/**
 * Focus left on the page goes back to the sheet: its open tab (the compact sheet's first button). One query per target:
 * a selector list would give the first in the page's order.
 */
function focusSheet(sheet: HTMLElement | null): void {
  if (document.activeElement !== document.body) return;
  (sheet?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? sheet?.querySelector<HTMLElement>('button'))?.focus();
}

export function CharacterSheet({ character, variant = 'full', editable = false, lock = null }: CharacterSheetProps) {
  // Locked, the sheet keeps its controls and dialogs: the controls are disabled, each described by the words (one
  // visually hidden copy, lockId), so the layout doesn't jump when the other device takes or releases a turn.
  const lockId = useId();
  const sheetLock = useMemo<SheetLock | null>(() => (editable && lock ? { words: lock, id: lockId } : null), [editable, lock, lockId]);
  const edit = useSheetEdit(character.id);
  const logRoll = useLogRoll(character.id);
  const autoFail = useAutoFail(character.id);
  const rollMode = useGame((s) => s.campaign?.settings.playerRollMode ?? 'prompt');
  const [tab, setTab] = useState<SheetTab>('overview');
  const [manualRoll, setManualRoll] = useState<ManualRoll | null>(null);
  const [levelingUp, setLevelingUp] = useState(false);
  const [choosing, setChoosing] = useState<SpellPicksTarget | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // The note and the badge read the class data: mounted only while a level's spell choices are marked open.
  const picksOpen = editable && hasSpellPicks(character);
  const closeChoices = () => {
    // Closed now, so the dialog's own close has put focus back on the note that opened it, if that is still there; the
    // note is gone once its choices are made.
    flushSync(() => setChoosing(null));
    focusSheet(root.current);
  };
  // The DM's spells can settle the choices while their dialog is open: it goes with the mark, without a close, so its
  // target goes too (the next open choices mustn't bring it back by themselves) and focus comes back to the sheet.
  useEffect(() => {
    if (picksOpen || choosing === null) return;
    setChoosing(null);
    focusSheet(root.current);
  }, [picksOpen, choosing]);

  const onEdit = (change: (c: Character) => SheetChange) => {
    // The hero played on the other device has no write block of the store's own: nothing goes while locked.
    if (editable && !sheetLock) void edit(change);
  };

  const finishRoll = (roll: SheetRoll, result: D20TestResult, manual: boolean, opts: LogRollOptions = {}) => {
    // The natural after Luck's reroll: the d20 that counts.
    const deathSave = roll.request?.rollType === 'death-save' ? result.natural : undefined;
    // A death save already tells the DM through its sheet change; every other roll queues its own notice.
    void logRoll(roll, result, manual, { ...opts, tellDm: deathSave === undefined });
    if (deathSave !== undefined) void edit((c) => deathSaveRollChange(c, deathSave, result.total));
  };

  const onRoll = editable
    ? (roll: SheetRoll) => {
        if (sheetLock) return;
        // A d20 test follows the sheet's rules (engine planUnpromptedRoll); one they fail automatically isn't rolled.
        const plan = roll.kind === 'd20' && roll.request ? planUnpromptedRoll(character, roll.request) : undefined;
        if (plan?.situation.autoFail) {
          autoFail(roll, plan.situation.autoFail);
          return;
        }
        // Physical dice only for a roll with dice: a fixed amount (a Blowgun's 1) has nothing to roll, so the app gives
        // it, logged as not rolled on physical dice.
        if (rollMode === 'physical' && (roll.kind === 'd20' || rollsADie(roll.expression ?? '1d20'))) {
          setManualRoll({ roll, ...(plan ? { plan } : {}) });
          return;
        }
        try {
          const rolled = rollNow(roll, plan?.advantage);
          if (plan) {
            const { result, words, notes } = finishUnpromptedRoll(plan, rolled);
            finishRoll(roll, result, false, { words, notes });
          } else {
            finishRoll(roll, rolled, false);
          }
        } catch (err) {
          toast.error(`Couldn't roll: ${errorText(err)}`);
        }
      }
    : undefined;

  const submitManual = (value: number): string | null => {
    if (!manualRoll) return null;
    const { roll, plan, luck } = manualRoll;
    try {
      if (!plan) {
        finishRoll(roll, manualResult(roll, value), true);
      } else {
        // Luck's second entry is the d20 rolled again (with Disadvantage, the lower of the player's two d20s).
        const rolled = luck ?? manualResult(roll, value, plan.advantage);
        if (!luck && luckRerolls(plan.situation, rolled)) {
          // Nothing is logged until the d20 is rolled again: the dialog asks for it in the same field.
          setManualRoll({ ...manualRoll, luck: rolled });
          return null;
        }
        const { result, words, notes } = finishUnpromptedRoll(plan, rolled, luck ? { value } : {});
        finishRoll(roll, result, true, { words, notes });
      }
      setManualRoll(null);
      return null;
    } catch (err) {
      return errorText(err);
    }
  };

  const header = (
    <SheetHeader
      character={character}
      editable={editable}
      onLevelUp={editable ? () => setLevelingUp(true) : undefined}
      onShowTransformations={variant === 'full' ? () => setTab('features') : undefined}
      note={picksOpen ? <SpellPicksNote character={character} onOpen={setChoosing} /> : undefined}
    />
  );
  const vitals = <VitalsPanel character={character} editable={editable} onEdit={onEdit} onRoll={onRoll ?? (() => undefined)} />;
  const dialogs = editable && (
    <>
      <ManualRollDialog manual={manualRoll} onSubmit={submitManual} onClose={() => setManualRoll(null)} />
      <LevelUpDialog open={levelingUp} onClose={() => setLevelingUp(false)} />
      {picksOpen && <SpellPicksDialog target={choosing} onClose={closeChoices} />}
    </>
  );

  // Locked: the words once, visually hidden, for every disabled control's description, and those controls dimmed.
  const lockWords = sheetLock && (
    <span id={sheetLock.id} className="sr-only">
      {sheetLock.words}
    </span>
  );
  const lockedLook = sheetLock && '[&_:disabled]:cursor-not-allowed [&_:disabled]:opacity-50';

  if (variant === 'compact') {
    return (
      <SheetLockContext.Provider value={sheetLock}>
        <div ref={root} className={cn('@container flex flex-col gap-3', lockedLook)}>
          {lockWords}
          {header}
          {vitals}
          <AbilitiesGrid character={character} onRoll={onRoll} />
          {dialogs}
        </div>
      </SheetLockContext.Provider>
    );
  }

  const tabs: { value: SheetTab; label: string; icon: ReactNode; badge?: ReactNode }[] = [
    { value: 'overview', label: 'Overview', icon: <UserRound className="size-4" aria-hidden /> },
    { value: 'combat', label: 'Combat', icon: <Swords className="size-4" aria-hidden /> },
    { value: 'spells', label: 'Spells', icon: <Sparkles className="size-4" aria-hidden />, ...(picksOpen ? { badge: <SpellPicksBadge character={character} /> } : {}) },
    { value: 'inventory', label: 'Inventory', icon: <Backpack className="size-4" aria-hidden /> },
    { value: 'features', label: 'Features', icon: <BookOpen className="size-4" aria-hidden /> },
    { value: 'notes', label: 'Notes', icon: <NotebookPen className="size-4" aria-hidden /> },
  ];
  const panelProps = { character, editable, onEdit };
  return (
    <SheetLockContext.Provider value={sheetLock}>
      <div ref={root} className={cn('@container flex flex-col gap-4', lockedLook)}>
        {lockWords}
        {header}
        {vitals}
        <div className="flex flex-col gap-3">
          {/* In a narrow rail only the active tab keeps its text label; the others show their icon. */}
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={tabs.map((t) => ({ ...t, label: <span className={cn(t.value !== tab && '@max-sm:sr-only')}>{t.label}</span> }))}
            className="relative -mx-1 px-1"
          />
          <div role="tabpanel" aria-label={tabs.find((t) => t.value === tab)?.label}>
            {tab === 'overview' && <OverviewPanel character={character} onRoll={onRoll} />}
            {tab === 'combat' && <CombatPanel {...panelProps} onRoll={onRoll} />}
            {tab === 'spells' && <SpellsPanel {...panelProps} />}
            {tab === 'inventory' && <InventoryPanel {...panelProps} />}
            {tab === 'features' && <FeaturesPanel {...panelProps} />}
            {tab === 'notes' && <NotesPanel {...panelProps} />}
          </div>
        </div>
        {dialogs}
      </div>
    </SheetLockContext.Provider>
  );
}
