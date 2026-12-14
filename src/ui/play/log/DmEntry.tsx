import { useId } from 'react';
import { Scissors } from 'lucide-react';
import { findHero, heroName } from '@/engine/party';
import { cn } from '@/lib/cn';
import { useGame } from '@/state/gameStore';
import { useSettings } from '@/state/settingsStore';
import type { DmLogEntry } from '@/types';
import { Markdown } from '@/ui/components/Markdown';
import { isBusyPhase, sendToDm } from '../dmStatus';
import { useHereIds } from '../share/table';
import { sendOff, useTableStatus } from '../share/useTableStatus';

/**
 * DM narration in the story style, with suggested actions and (optionally) the DM's notes.
 * `cutOff`: the reply never reached the DM's transcript (a failed request, a reload mid-stream),
 * so the DM doesn't know this text — said under it, in place of a caret that would never finish.
 */
export function DmEntry({
  entry,
  showChoices,
  cutOff = false,
}: {
  entry: DmLogEntry;
  showChoices: boolean;
  cutOff?: boolean;
}) {
  const serif = useSettings((s) => s.narrationFont === 'serif');
  const hasText = entry.text.trim().length > 0;
  const streaming = Boolean(entry.streaming) && !cutOff;
  const choices = showChoices && !streaming ? (entry.choices ?? []) : [];

  if (!hasText && !streaming && !entry.reasoning && choices.length === 0) return null;

  return (
    <article aria-label="The DM" aria-busy={streaming || undefined}>
      {(hasText || streaming) && (
        // While streaming, the last paragraph is made inline so the caret sits at the end of the text.
        <div className={cn(streaming && '[&>.narration]:inline [&>.narration>p:last-child]:inline')}>
          {hasText && (
            <Markdown variant="narration" className={cn(serif && 'narration-serif')}>
              {entry.text}
            </Markdown>
          )}
          {streaming && <StreamingCaret />}
        </div>
      )}
      {cutOff && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-muted">
          <Scissors className="size-3.5 shrink-0" aria-hidden />
          Cut off. The DM never saw this text, so what comes next may not match it.
        </p>
      )}
      {entry.reasoning && (
        <details className="group mt-3 rounded-xl border border-border bg-surface/60 text-sm">
          <summary className="cursor-pointer list-none px-3 py-2 text-muted select-none hover:text-text [&::-webkit-details-marker]:hidden">
            <span className="mr-1.5 inline-block transition-transform group-open:rotate-90" aria-hidden>
              ›
            </span>
            DM&apos;s notes (may contain spoilers)
          </summary>
          <div className="border-t border-border px-3 py-2">
            <Markdown>{entry.reasoning}</Markdown>
          </div>
        </details>
      )}
      {choices.length > 0 && <Choices choices={choices} next={entry.next} />}
    </article>
  );
}

function StreamingCaret() {
  return (
    <span
      aria-hidden
      className="ml-0.5 inline-block h-[1.05em] w-[0.45em] translate-y-[0.18em] animate-pulse rounded-[1px] bg-accent"
    />
  );
}

/**
 * Suggested actions from a ```choices block: one tap sends it as the player's turn. A shared campaign (C5): they
 * follow Send, and choices the DM gave a hero played on the other device are that device's player's.
 */
function Choices({ choices, next }: { choices: string[]; next: string | undefined }) {
  const busy = useGame((s) => isBusyPhase(s.dm.phase));
  // The hero the choices are for (DmLogEntry.next), by name; undefined when unset or naming no hero.
  const hero = useGame((s) => (next ? (findHero(s.party, next) ?? undefined) : undefined));
  const here = useHereIds();
  const off = sendOff(useTableStatus());
  const offId = useId();
  if (here && hero && !here.includes(hero.id)) {
    return <p className="mt-4 text-sm text-muted">{`${heroName(hero)}'s player chooses on the other device.`}</p>;
  }
  return (
    <div role="group" aria-label="Suggested actions" className="mt-4 flex flex-wrap gap-2">
      {off && (
        <span id={offId} className="sr-only">
          {off}
        </span>
      )}
      {choices.map((choice) => (
        <button
          key={choice}
          type="button"
          disabled={busy || off !== null}
          title={off ?? undefined}
          aria-describedby={off ? offId : undefined}
          onClick={() => void sendToDm(choice)}
          className={cn(
            'rounded-full border border-accent/35 bg-accent-soft/50 px-3.5 py-1.5 text-left text-sm text-text transition-colors',
            'hover:border-accent hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-50',
          )}
        >
          {choice}
        </button>
      ))}
    </div>
  );
}
