import { useId, useMemo, useState } from 'react';
import { BookOpen, Shield, Users } from 'lucide-react';
import { useRulesIndex } from '@/data';
import { partyView, readCompanions, type PartyMember } from '@/engine';
import { cn } from '@/lib/cn';
import { useGame } from '@/state/gameStore';
import type { Companion } from '@/types';
import { Markdown } from '@/ui/components/Markdown';
import { Badge, Button, Dialog, Spinner } from '@/ui/components/ui';
import { ConditionChip, HealthLine } from './CombatTracker';

/** The hero's companions (the DM runs them): name, stat block, AC, Hit Points and conditions, live in a fight. */
export function PartyPanel({ className }: { className?: string }) {
  // Raw store values (stable references): a selector that built a new array each call would loop.
  const stored = useGame((s) => s.campaign?.companions);
  const combat = useGame((s) => s.combat);
  const members = useMemo(() => partyView(readCompanions({ companions: stored }), combat), [stored, combat]);
  if (members.length === 0) return null;
  return <PartyList members={members} className={className} />;
}

/**
 * The section, mounted only while there are companions: an open stat block goes with it when the last one leaves,
 * so one who joins later never reopens the dialog of one who left.
 */
function PartyList({ members, className }: { members: PartyMember[]; className?: string }) {
  const [shown, setShown] = useState<Companion | null>(null);
  const titleId = useId();

  return (
    <section aria-labelledby={titleId} className={cn('rounded-2xl border border-border bg-surface p-4 shadow-card', className)}>
      <h2
        id={titleId}
        className="flex items-center gap-1.5 font-display text-[0.6875rem] font-semibold tracking-[0.16em] text-muted uppercase"
      >
        <Users className="size-3.5 text-info" aria-hidden />
        Party
      </h2>
      <ul aria-label="Companions" className="mt-3 space-y-3">
        {members.map(({ companion: c, hp, conditions }) => (
          <li key={c.id} className="flex items-start gap-2">
            <span className="mt-1.5 size-2 shrink-0 rounded-full bg-info" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm font-medium">
                <span className="min-w-0 truncate">{c.name}</span>
                {c.away && <Badge className="shrink-0">Away</Badge>}
                {hp.current <= 0 && (
                  <Badge tone="danger" className="shrink-0">
                    Down
                  </Badge>
                )}
              </p>
              <button
                type="button"
                onClick={() => setShown(c)}
                className="mt-0.5 flex max-w-full min-w-0 items-center gap-1 rounded-md text-left text-xs text-muted hover:underline pointer-coarse:min-h-11"
              >
                <BookOpen className="size-3.5 shrink-0" aria-hidden />
                {/* The space is a text node of its own: accessible-name computation can trim each span's text. */}
                <span className="sr-only">{`${c.name}'s stat block:`}</span>{' '}
                <span className="truncate">{c.statBlockName}</span>
              </button>
              <HealthLine hp={hp} hidden={false} />
              {conditions.length > 0 && (
                <ul aria-label="Conditions" className="mt-1.5 flex flex-wrap gap-1">
                  {conditions.map((cond) => (
                    <li key={cond.id}>
                      <ConditionChip condition={cond} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <span className="mt-0.5 flex shrink-0 items-center gap-1 text-xs text-muted" title="Armor Class">
              <Shield className="size-3.5" aria-hidden />
              <span className="sr-only">Armor Class </span>
              {c.ac}
            </span>
          </li>
        ))}
      </ul>
      <Dialog
        open={shown !== null}
        onClose={() => setShown(null)}
        size="lg"
        title={shown?.statBlockName ?? ''}
        description={shown ? `${shown.name}'s stat block` : undefined}
        footer={
          <Button variant="primary" onClick={() => setShown(null)}>
            Done
          </Button>
        }
      >
        {shown && <StatBlockText id={shown.statBlockId} />}
      </Dialog>
    </section>
  );
}

/** The stat block's text from the rules index (built on first use, only once the dialog opens). */
function StatBlockText({ id }: { id: string }) {
  const index = useRulesIndex();
  if (!index) return <Spinner label="Loading the stat block" />;
  const entry = index.get(id);
  if (!entry) {
    return <p className="text-sm text-muted">This stat block isn't in your library on this device (its book may be switched off).</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-faint">{[entry.summary, entry.sourceName].filter(Boolean).join(' · ')}</p>
      <Markdown>{entry.text}</Markdown>
    </div>
  );
}
