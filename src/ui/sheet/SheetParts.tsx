/**
 * Small building blocks for the character sheet: stat tiles, toggleable pips, proficiency
 * markers, the optional roll button, and what the panels share about the AC spells (the words for
 * them, the one the hero's Concentration carries, the press that asks first before ending one).
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Dices } from 'lucide-react';
import { AC_SPELLS, acSpellNamed, acSpells, formatModifier } from '@/engine';
import { cn } from '@/lib/cn';
import type { AcSpellName, Character, ProficiencyLevel } from '@/types';
import { lockedProps, useSheetLock } from './sheetLock';

export type PipTone = 'arcane' | 'success' | 'danger' | 'gold' | 'accent' | 'info';

const pipFill: Record<PipTone, string> = {
  arcane: 'bg-arcane border-arcane',
  success: 'bg-success border-success',
  danger: 'bg-danger border-danger',
  gold: 'bg-gold border-gold',
  accent: 'bg-accent border-accent',
  info: 'bg-info border-info',
};

/**
 * A row of pips. `filled` pips are shown solid. With `onToggle`, each pip is a button: activating a
 * filled pip calls onToggle(false) ("use one"), an empty pip onToggle(true) ("restore one").
 */
export function Pips({
  total,
  filled,
  tone = 'arcane',
  label,
  onToggle,
  describe,
  className,
}: {
  total: number;
  filled: number;
  tone?: PipTone;
  /** Accessible group label, e.g. "1st-level spell slots". */
  label: string;
  onToggle?: (fill: boolean) => void;
  /** Accessible label per pip (defaults to "n of total"). */
  describe?: (index: number, isFilled: boolean) => string;
  className?: string;
}) {
  const pips = Array.from({ length: total }, (_, i) => i < filled);
  const lock = useSheetLock();
  return (
    <div role="group" aria-label={`${label}: ${filled} of ${total}`} className={cn('flex flex-wrap items-center gap-1', className)}>
      {pips.map((isFilled, i) => {
        const dot = (
          <span
            aria-hidden
            className={cn(
              'block size-3.5 rounded-full border-2 transition-colors',
              isFilled ? pipFill[tone] : 'border-border bg-transparent',
            )}
          />
        );
        if (!onToggle) return <span key={i}>{dot}</span>;
        const text = describe?.(i, isFilled) ?? `${label} ${i + 1} of ${total}: ${isFilled ? 'available — mark as used' : 'used — restore'}`;
        return (
          <button
            key={i}
            type="button"
            aria-label={text}
            title={text}
            onClick={() => onToggle(!isFilled)}
            className="-m-1 rounded-full p-1 hover:bg-surface-2"
            {...lockedProps(lock)}
          >
            {dot}
          </button>
        );
      })}
    </div>
  );
}

export function StatTile({
  label,
  value,
  sub,
  icon,
  className,
  title,
  border = 'border-border',
  toggle,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  icon?: ReactNode;
  className?: string;
  title?: string;
  /**
   * The border's colour class, in place of the plain one: a tile whose number something changed ("border-danger/50",
   * "border-arcane/50"). In place, not added: two colour classes on one element leave the winner to the stylesheet's order.
   */
  border?: string;
  /**
   * Makes the tile a toggle button for the line elsewhere that explains its number, so touch reaches what the title
   * says: `controls` is that line's id, `expanded` whether it shows this tile's explanation now, `onToggle` the press.
   * Without it the tile is a plain box. A dotted label marks the tile as one to press, without changing its size. On
   * the button the title is its description, which a screen reader reads after the name, once.
   */
  toggle?: { controls: string; expanded: boolean; onToggle: () => void };
}) {
  const content = (
    <>
      <span
        className={cn(
          'flex items-center gap-1 text-[10px] font-semibold tracking-wider text-muted uppercase',
          toggle && 'underline decoration-dotted underline-offset-2',
        )}
      >
        {icon}
        {label}
      </span>
      <span className="text-lg leading-tight font-semibold tabular-nums">{value}</span>
      {sub && <span className="truncate text-[11px] text-faint">{sub}</span>}
    </>
  );
  if (!toggle) {
    return (
      <div title={title} className={cn('flex min-w-0 flex-col items-center rounded-xl border bg-surface-2 px-1.5 py-1.5 text-center', border, className)}>
        {content}
      </div>
    );
  }
  // One background class at a time (see `border`): the open tile's, else the plain one with its hover.
  return (
    <button
      type="button"
      title={title}
      aria-expanded={toggle.expanded}
      aria-controls={toggle.controls}
      onClick={toggle.onToggle}
      className={cn(
        'flex min-w-0 flex-col items-center rounded-xl border px-1.5 py-1.5 text-center transition-colors',
        toggle.expanded ? 'bg-surface-3' : 'bg-surface-2 hover:bg-surface-3',
        border,
        className,
      )}
    >
      {content}
    </button>
  );
}

/** ○ none, ◐ half, ● proficient, ◉ expertise (with screen-reader text). */
export function ProfMarker({ level, className }: { level: ProficiencyLevel | undefined; className?: string }) {
  const lvl = level ?? 0;
  const text = lvl === 2 ? 'Expertise' : lvl === 1 ? 'Proficient' : lvl === 0.5 ? 'Half proficiency' : 'Not proficient';
  return (
    <span title={text} className={cn('inline-flex size-3.5 shrink-0 items-center justify-center', className)}>
      <span
        aria-hidden
        className={cn(
          'block rounded-full',
          lvl === 2 && 'size-3.5 border-2 border-accent bg-accent ring-2 ring-accent-soft ring-offset-1 ring-offset-surface',
          lvl === 1 && 'size-2.5 bg-accent',
          lvl === 0.5 && 'size-2.5 border-2 border-accent',
          lvl === 0 && 'size-2.5 border border-border',
        )}
      />
      <span className="sr-only">{text}</span>
    </span>
  );
}

/** Small, optional "roll it yourself" button (unprompted rolls go to the log). */
export function RollButton({ label, onRoll, className }: { label: string; onRoll: () => void; className?: string }) {
  const lock = useSheetLock();
  return (
    <button
      type="button"
      aria-label={`Roll ${label}`}
      title={`Roll ${label}`}
      onClick={onRoll}
      className={cn('inline-grid size-7 shrink-0 place-items-center rounded-lg text-faint transition-colors hover:bg-surface-3 hover:text-accent', className)}
      {...lockedProps(lock)}
    >
      <Dices className="size-3.5" aria-hidden />
    </button>
  );
}

/**
 * What an AC spell does, short on its chip and in full for a control that ends it (srd:spell:mage-armor: "the target's
 * base AC becomes 13 plus its Dexterity modifier"; srd:spell:shield-of-faith: "a +2 bonus to AC").
 */
export function acSpellWords(name: AcSpellName): { short: string; spoken: string } {
  const { base, bonus = 0 } = AC_SPELLS[name];
  return base !== undefined
    ? { short: `base ${base} + DEX`, spoken: `base Armor Class ${base} plus Dexterity` }
    : { short: formatModifier(bonus), spoken: `${formatModifier(bonus)} Armor Class` };
}

/**
 * The AC spell the hero's Concentration carries: Shield of Faith, recorded while the hero concentrates on it, which ends
 * with that Concentration (srd:spell:shield-of-faith, "Duration: Concentration, up to 10 minutes"), as the engine ends
 * it. Only Shield of Faith: Mage Armor needs no Concentration (srd:spell:mage-armor, "Duration: 8 hours"), so one the
 * DM names as the Concentration stays its own chip and outlasts it.
 */
export function concentrationAcSpell(c: Character): AcSpellName | undefined {
  const spell = c.spellcasting?.concentratingOn;
  return spell && acSpellNamed(spell) === 'Shield of Faith' && acSpells(c).includes('Shield of Faith') ? 'Shield of Faith' : undefined;
}

/**
 * A press that asks first, as the inventory's Remove? does: `ask` makes `asking` true for 3 seconds, and a press within
 * them acts. The question is about `subject` (what the control ends): once that changes under the same control (the DM
 * started another Concentration), the next press asks afresh.
 */
export function useAskFirst(subject: string): { asking: boolean; ask: () => void } {
  const [askedFor, setAskedFor] = useState<string | null>(null);
  // Another subject since the question: it is forgotten at once (state adjusted while rendering, as React allows).
  if (askedFor !== null && askedFor !== subject) setAskedFor(null);
  const asking = askedFor === subject;
  useEffect(() => {
    if (!asking) return;
    const id = window.setTimeout(() => setAskedFor(null), 3000);
    return () => window.clearTimeout(id);
  }, [asking]);
  return { asking, ask: () => setAskedFor(subject) };
}

export function SheetSection({ title, action, children, className }: { title: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section aria-label={title} className={cn('flex flex-col gap-2', className)}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display text-xs font-semibold tracking-[0.14em] text-muted uppercase">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}
