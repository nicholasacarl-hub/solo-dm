import { useId, useMemo, useState } from 'react';
import { BookOpen, Shield, Users } from 'lucide-react';
import { useRulesIndex } from '@/data';
import { partyView, readCompanions, type PartyMember } from '@/engine';
import { isAway } from '@/engine/party';
import { cn } from '@/lib/cn';
import { useGame } from '@/state/gameStore';
import type { Campaign, Character, Companion } from '@/types';
import { Markdown } from '@/ui/components/Markdown';
import { toast } from '@/ui/components/toast';
import { Badge, Button, Dialog, Spinner, Switch } from '@/ui/components/ui';
import { ConditionChip, HealthLine } from './CombatTracker';
import { errorMessage } from './format';

/**
 * The party: with two heroes, each hero's Away switch; and the hero's companions (the DM runs them): name, stat
 * block, AC, Hit Points and conditions, live in a fight. Nothing with one hero and no companions.
 */
export function PartyPanel({ className }: { className?: string }) {
  // Raw store values (stable references): a selector that built a new array each call would loop.
  const stored = useGame((s) => s.campaign?.companions);
  const combat = useGame((s) => s.combat);
  // Two heroes: the heroes in seat order and their seats (stored references); one hero: none.
  const party = useGame((s) => (s.party.length > 1 ? s.party : null));
  const seats = useGame((s) => (s.party.length > 1 ? s.campaign?.party : undefined));
  const members = useMemo(() => partyView(readCompanions({ companions: stored }), combat), [stored, combat]);
  const titleId = useId();
  if (members.length === 0 && !party) return null;
  return (
    <section aria-labelledby={titleId} className={cn('rounded-2xl border border-border bg-surface p-4 shadow-card', className)}>
      <h2
        id={titleId}
        className="flex items-center gap-1.5 font-display text-[0.6875rem] font-semibold tracking-[0.16em] text-muted uppercase"
      >
        <Users className="size-3.5 text-info" aria-hidden />
        Party
      </h2>
      {party && <HeroList party={party} campaign={{ party: seats }} inFight={combat?.active === true} />}
      {members.length > 0 && <CompanionList members={members} />}
    </section>
  );
}

/**
 * Two heroes: a switch per hero for the player who steps away (the store refuses one hero, a fight, or both away,
 * in its own words: the toast). The visible label is the switch's name, so speech input and screen readers agree.
 */
function HeroList({ party, campaign, inFight }: { party: readonly Character[]; campaign: Pick<Campaign, 'party'>; inFight: boolean }) {
  const { setAway } = useGame.getState();
  return (
    <ul aria-label="Heroes" className="mt-3 space-y-3">
      {party.map((h) => {
        const away = isAway(campaign, h.id);
        // One hero stays at the table: while one is away, the other's switch waits.
        const otherAway = party.some((x) => x.id !== h.id && isAway(campaign, x.id));
        return (
          <li key={h.id}>
            <Switch
              checked={away}
              onChange={(next) => void setAway(h.id, next).catch((e: unknown) => toast.error(errorMessage(e)))}
              disabled={inFight || (!away && otherAway)}
              label={`${h.name} is away`}
              description={
                inFight
                  ? 'Finish the fight to change this'
                  : away
                    ? 'Kept off-screen; still gets a share of the XP'
                    : otherAway
                      ? 'One hero has to stay at the table'
                      : 'At the table'
              }
            />
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The companions, mounted only while there are any: an open stat block goes with the list when the last one leaves,
 * so one who joins later never reopens the dialog of one who left.
 */
function CompanionList({ members }: { members: PartyMember[] }) {
  const [shown, setShown] = useState<Companion | null>(null);

  return (
    <>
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
    </>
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
