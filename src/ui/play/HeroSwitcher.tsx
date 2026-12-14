import { isAway } from '@/engine/party';
import { cn } from '@/lib/cn';
import { useGame } from '@/state/gameStore';
import { heroPill } from './composer/SpeakerBar';

/**
 * Two heroes: pills above the sheet that bring a hero's sheet on screen (focusHero). An away hero stays selectable:
 * a sheet can always be read. One hero: nothing.
 */
export function HeroSwitcher() {
  // Stored references, and only with two heroes: one hero's sheet panel never re-renders for these.
  const party = useGame((s) => (s.party.length > 1 ? s.party : null));
  const seats = useGame((s) => (s.party.length > 1 ? s.campaign?.party : undefined));
  const focusedId = useGame((s) => (s.party.length > 1 ? s.character?.id : undefined));
  if (!party) return null;
  const campaign = { party: seats };
  const { focusHero } = useGame.getState();
  return (
    <div role="group" aria-label="Hero sheets" className="mb-3 flex flex-wrap gap-1.5">
      {party.map((h) => (
        <button
          key={h.id}
          type="button"
          aria-pressed={h.id === focusedId}
          onClick={() => focusHero(h.id)}
          className={cn(heroPill(h.id === focusedId), 'text-sm')}
        >
          {h.name}
          {isAway(campaign, h.id) ? ' (away)' : ''}
        </button>
      ))}
    </div>
  );
}
