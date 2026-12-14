import { Link } from 'react-router';
import { awaitingSecondHero, withoutParty } from '@/engine/party';
import { useGame } from '@/state/gameStore';
import { ButtonLink } from '@/ui/components/ButtonLink';
import { toast } from '@/ui/components/toast';
import { Button } from '@/ui/components/ui';
import { errorMessage } from './format';

/** A campaign made for two heroes whose second hero isn't built yet: build it, or play with one. */
export function WaitingForSecondHero() {
  const campaignId = useGame((s) => s.campaign?.id);
  if (!campaignId) return null;
  return (
    <div className="flex flex-col items-center gap-3 rounded-2xl border border-border bg-surface px-4 py-5 text-center shadow-card">
      <p className="text-sm font-medium">The second hero isn't built yet.</p>
      <p className="text-sm text-muted">
        The second player builds a hero on this device. Or start with one hero now and add the second between sessions.
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <ButtonLink to={`/campaign/${campaignId}/character?seat=2`} variant="primary">
          Add the second hero
        </ButtonLink>
        <Button
          onClick={() =>
            void useGame
              .getState()
              .updateCampaign((c) => withoutParty(c))
              .catch((e: unknown) => toast.error(errorMessage(e)))
          }
        >
          Start without them
        </Button>
      </div>
      {/* The way in to two devices (C11): the share page. */}
      <Link to={`/campaign/${campaignId}/share`} className="text-sm text-muted underline hover:text-text">
        Playing on two devices? Share this campaign
      </Link>
    </div>
  );
}

/** Between sessions, outside a fight, with one hero: a link to build a second. */
export function AddSecondHeroLink() {
  const campaignId = useGame((s) => s.campaign?.id);
  const can = useGame((s) => s.party.length === 1 && !s.combat?.active && !awaitingSecondHero(s.campaign));
  if (!campaignId || !can) return null;
  return (
    <Link to={`/campaign/${campaignId}/character?seat=2`} className="text-sm text-muted underline hover:text-text">
      Add a second hero
    </Link>
  );
}
