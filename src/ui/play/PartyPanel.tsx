import { useId, useMemo, useState } from 'react';
import { BookOpen, Shield, Users } from 'lucide-react';
import { useRulesIndex } from '@/data';
import { partyView, readCompanions, type PartyMember } from '@/engine';
import { heroName, isAway } from '@/engine/party';
import { XP_THRESHOLDS } from '@/engine/progression';
import { characterLevel } from '@/engine/rules';
import { cn } from '@/lib/cn';
import { useGame } from '@/state/gameStore';
import { setBothHere, type ShareView } from '@/state/shareStore';
import { deviceId } from '@/storage/party/shareState';
import type { Campaign, Character, Companion } from '@/types';
import { Markdown } from '@/ui/components/Markdown';
import { toast } from '@/ui/components/toast';
import { Badge, Button, Dialog, Spinner, Switch } from '@/ui/components/ui';
import { ConditionChip, HealthLine } from './CombatTracker';
import { errorMessage } from './format';
import { heroPlace, isDying, levelUpMarked, playedHere, useTableView, type HeroPlace } from './share/table';
import { useEditsOff } from './share/useEditsOff';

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

/** C8: where each hero of a shared campaign is played. */
const PLACE_WORDS: Record<HeroPlace, string> = {
  here: 'Played here',
  elsewhere: 'Played on the other device',
  nowhere: 'Not played on any device yet',
};

/** The existing XP cue (the sheet's Level up button): enough XP for the next level, without milestone levelling. */
function xpReady(hero: Character, milestone: boolean): boolean {
  const level = characterLevel(hero);
  return !milestone && level < 20 && hero.xp >= XP_THRESHOLDS[level];
}

/**
 * Two heroes: a switch per hero for the player who steps away (the store refuses one hero, a fight, or both away,
 * in its own words: the toast). The visible label is the switch's name, so speech input and screen readers agree.
 * A shared campaign (C8) adds where each hero is played, "Level up ready" and dying badges, Both here, and asks
 * before marking the other device's hero away; while changes are off (C6), the switches say why.
 */
function HeroList({ party, campaign, inFight }: { party: readonly Character[]; campaign: Pick<Campaign, 'party'>; inFight: boolean }) {
  const { setAway } = useGame.getState();
  const view = useTableView();
  const off = useEditsOff();
  const milestone = useGame((s) => s.campaign?.settings.milestoneLeveling ?? true);
  const [asking, setAsking] = useState<Character | null>(null);
  const me = deviceId();
  const change = (id: string, away: boolean) => void setAway(id, away).catch((e: unknown) => toast.error(errorMessage(e)));
  return (
    <>
      <ul aria-label="Heroes" className="mt-3 space-y-3">
        {party.map((h) => {
          const away = isAway(campaign, h.id);
          // One hero stays at the table: while one is away, the other's switch waits.
          const otherAway = party.some((x) => x.id !== h.id && isAway(campaign, x.id));
          const place = view ? heroPlace(view, h.id, me) : null;
          return (
            <li key={h.id}>
              <Switch
                checked={away}
                onChange={(next) => {
                  // Marking the other device's hero away asks first; bringing a hero back asks nothing.
                  if (next && place === 'elsewhere') setAsking(h);
                  else change(h.id, next);
                }}
                disabled={inFight || (!away && otherAway) || off !== null}
                label={`${h.name} is away`}
                description={
                  inFight
                    ? 'Finish the fight to change this'
                    : off !== null
                      ? off
                      : away
                        ? 'Kept off-screen; still gets a share of the XP'
                        : otherAway
                          ? 'One hero has to stay at the table'
                          : 'At the table'
                }
              />
              {view && place && <SharedHeroLine hero={h} view={view} place={place} seats={campaign.party} milestone={milestone} />}
            </li>
          );
        })}
      </ul>
      {view && <BothHere party={party} view={view} />}
      <Dialog
        open={asking !== null}
        onClose={() => setAsking(null)}
        size="sm"
        title={asking ? `Mark ${heroName(asking)} away?` : ''}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAsking(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (asking) change(asking.id, true);
                setAsking(null);
              }}
            >
              Mark away
            </Button>
          </>
        }
      >
        {asking && <p className="text-sm">{`${heroName(asking)}'s player can bring ${heroName(asking)} back.`}</p>}
      </Dialog>
    </>
  );
}

/** A shared campaign's hero row: where the hero is played, and the dying and "Level up ready" badges (C8). */
function SharedHeroLine({
  hero,
  view,
  place,
  seats,
  milestone,
}: {
  hero: Character;
  view: ShareView;
  place: HeroPlace;
  seats: Campaign['party'];
  milestone: boolean;
}) {
  const name = heroName(hero);
  const ready = playedHere(view, hero.id) && (levelUpMarked(seats, hero) || xpReady(hero, milestone));
  return (
    <div className="mt-1 flex flex-col gap-1">
      <p className="text-xs text-muted">{PLACE_WORDS[place]}</p>
      {(isDying(hero) || ready) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {isDying(hero) && <Badge tone="danger">{`${name} is dying`}</Badge>}
          {ready && (
            <>
              <Badge tone="accent">Level up ready</Badge>
              <span className="text-xs text-muted">Tell the DM you're ready to level up.</span>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Both here (C8): while the second player sits at this device, it plays both heroes. Memory only. */
function BothHere({ party, view }: { party: readonly Character[]; view: ShareView }) {
  const seats = view.record?.file.seats ?? {};
  const me = deviceId();
  // The hero another device plays.
  const other = party.find((h) => Object.entries(seats).some(([device, id]) => device !== me && id === h.id));
  if (!other) return null;
  const name = heroName(other);
  return (
    <div className="mt-4 border-t border-border pt-3">
      <Switch
        checked={view.bothHere}
        onChange={setBothHere}
        label="Both heroes played here"
        description={`Turn this on while the second player sits at this device: ${name}'s rolls, death saving throws and level-ups then happen here. It turns off when you leave the table.`}
      />
    </div>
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
