/**
 * Player edits and unprompted rolls from the character sheet.
 *
 * Every edit goes through useGame().updateCharacter (write-through to storage) and queues a short
 * DM notice ("Player changed HP 12 → 15") so the DM hears about it on the next turn. Each hook takes the sheet's
 * own hero id: with two heroes the store acts on that hero and names that hero's player in the notice (heroArgs);
 * with one hero the calls are as before.
 */
import { useCallback } from 'react';
import { manualD20Result, manualDamageResult, manualRollResult, rollD20Test, rollDamage, rollDice, rollRequestModifier } from '@/engine';
import { formatSigned } from '@/engine/dice';
import { useGame } from '@/state/gameStore';
import { heroArgs } from '@/state/heroes';
import type { AdvantageState, Character, D20TestResult, PlayerRollRequest } from '@/types';
import { toast } from '@/ui/components/toast';

export interface SheetChange {
  character: Character;
  /** What to tell the DM; null when nothing changed. */
  notice: string | null;
  /** Shown to the player instead (e.g. "No level 1 spell slots left"). */
  warning?: string | null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Apply a sheet edit to the hero `characterId` names. Resolves to the saved character, or null if saving failed. */
export function useSheetEdit(characterId?: string): (change: (c: Character) => SheetChange) => Promise<Character | null> {
  const updateCharacter = useGame((s) => s.updateCharacter);
  const queueDmNotice = useGame((s) => s.queueDmNotice);
  return useCallback(
    async (change) => {
      const args = heroArgs(useGame.getState(), characterId);
      // Filled in by the update function, which runs against the store's latest character.
      const outcome: { notice: string | null; warning: string | null } = { notice: null, warning: null };
      try {
        const saved = await updateCharacter((c) => {
          const result = change(c);
          outcome.notice = result.notice;
          outcome.warning = result.warning ?? null;
          return result.character;
        }, ...args);
        if (outcome.warning) toast.info(outcome.warning);
        if (outcome.notice) queueDmNotice(outcome.notice, ...args);
        return saved;
      } catch (err) {
        toast.error(`Couldn't save that change: ${errorText(err)}`);
        return null;
      }
    },
    [updateCharacter, queueDmNotice, characterId],
  );
}

/** What the player asked to roll from the sheet. */
export interface SheetRoll {
  /** e.g. "Stealth check (DEX)" — "(unprompted)" is appended in the log. */
  label: string;
  /** d20 tests use `modifier`; other rolls use `expression`. */
  kind: 'd20' | 'dice';
  modifier?: number;
  expression?: string;
  /** Damage: floored at 0 (SRD 5.2.1 "Damage Rolls"); other dice rolls keep their totals. */
  damage?: boolean;
  /** A d20 test: the request it is, so the sheet's rules apply to it as to the DM's (engine planUnpromptedRoll). */
  request?: PlayerRollRequest;
}

/**
 * A d20 test the player makes from the sheet, unasked (a save, a check, an attack, a death save): its request, and the
 * modifier and label the engine gives it, as for the DM's roll requests.
 */
export function sheetD20Roll(c: Character, test: Omit<PlayerRollRequest, 'revealDc' | 'advantage' | 'reason'>): SheetRoll {
  const request: PlayerRollRequest = { ...test, revealDc: false, advantage: 'normal', reason: 'Unprompted roll' };
  const { modifier, label } = rollRequestModifier(c, request);
  return { kind: 'd20', modifier, label, request };
}

export interface LogRollOptions {
  /** False when the roll's own change already notifies the DM (death saves). */
  tellDm?: boolean;
  /** What the sheet's rules did, for the toast and the DM's notice: "with Disadvantage (Poisoned)". */
  words?: string[];
  /** For the DM's notice alone: what it must judge ("Check: …"). */
  notes?: string[];
}

/**
 * A roll's breakdown in plain words, for a toast (plain text): the engine marks a dropped d20 "~~15~~" (strike-through,
 * which the log and the DM read) and Luck's reroll "~~1~~ → 14"; here they read "15 dropped" and "1 rerolled → 14".
 */
export function plainBreakdown(text: string): string {
  return text.replace(/~~(\d+)~~ → /g, '$1 rerolled → ').replace(/~~(\d+)~~/g, '$1 dropped');
}

/**
 * Log an unprompted player roll, show the result briefly, and tell the DM: the DM reads the
 * transcript, not the story log, so without a notice it never hears about the roll.
 */
export function useLogRoll(characterId?: string): (roll: SheetRoll, result: D20TestResult, manual: boolean, opts?: LogRollOptions) => Promise<void> {
  const appendLog = useGame((s) => s.appendLog);
  const queueDmNotice = useGame((s) => s.queueDmNotice);
  return useCallback(
    async (roll, result, manual, opts = {}) => {
      const args = heroArgs(useGame.getState(), characterId);
      try {
        // The roll card reads its kind: an attack's Critical Hit from a wider range is called one.
        const rollType = roll.request ? { rollType: roll.request.rollType } : {};
        // Two heroes: the card names the hero who rolled.
        const hero = args.length ? { characterId: args[0] } : {};
        await appendLog({ kind: 'roll', actor: 'player', purpose: `${roll.label} (unprompted)`, roll: result, secret: false, ...rollType, ...(manual ? { manual } : {}), ...hero });
        const total = formatSigned(result.total);
        // A fixed amount (a Blowgun's 1) is its own breakdown: the total once.
        const shown = result.breakdown === total ? total : `${total} (${result.breakdown})`;
        const words = opts.words?.length ? opts.words.join('; ') : '';
        if (opts.tellDm !== false) {
          // Physical dice are named once: a total's breakdown says so already, a d20's doesn't.
          const physical = manual && !result.breakdown.includes('physical dice') ? ', on physical dice' : '';
          const notes = opts.notes?.length ? ` ${opts.notes.join(' ')}` : '';
          queueDmNotice(`The player rolled ${roll.label} on their own: ${shown}${physical}${words ? `, ${words}` : ''}.${notes}`, ...args);
        }
        toast.info(`${roll.label}: ${plainBreakdown(shown)}${words ? ` — ${words}` : ''}`);
      } catch (err) {
        toast.error(`Couldn't log the roll: ${errorText(err)}`);
      }
    },
    [appendLog, queueDmNotice, characterId],
  );
}

/**
 * A d20 test the sheet's rules fail without a roll (a Stunned hero's Dexterity save): nothing is rolled or logged; the
 * player sees why, and the DM hears of the try. `why` ends with a full stop.
 */
export function useAutoFail(characterId?: string): (roll: SheetRoll, why: string) => void {
  const queueDmNotice = useGame((s) => s.queueDmNotice);
  return useCallback(
    (roll, why) => {
      toast.error(`${roll.label}: automatic failure — ${why}`);
      queueDmNotice(`The player tried ${roll.label} on their own: automatic failure, not rolled — ${why}`, ...heroArgs(useGame.getState(), characterId));
    },
    [queueDmNotice, characterId],
  );
}

/**
 * Roll with the app's dice (tap modes), a d20 test with the Advantage state given. Throws DiceError for a bad
 * expression.
 */
export function rollNow(roll: SheetRoll, advantage: AdvantageState = 'normal'): D20TestResult {
  if (roll.kind === 'd20') return rollD20Test(roll.modifier ?? 0, { advantage });
  return (roll.damage ? rollDamage : rollDice)(roll.expression ?? '1d20');
}

/** Build the result of a physical roll: the natural d20 (the one kept, with Advantage), or the total for other dice. */
export function manualResult(roll: SheetRoll, value: number, advantage: AdvantageState = 'normal'): D20TestResult {
  if (roll.kind === 'd20') return manualD20Result(value, roll.modifier ?? 0, { advantage });
  return (roll.damage ? manualDamageResult : manualRollResult)(roll.expression ?? '1d20', value);
}
