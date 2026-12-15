import { isAway } from '@/engine/party';
import { cn } from '@/lib/cn';
import { useGame } from '@/state/gameStore';
import { usePlayView } from '../playView';
import { useHereIds } from '../share/table';
import { useSpeaker } from '../speaker';

/** A hero's pill toggle (the composer's "Speaking as" and the sheet's hero switcher): theme tokens, 44px on touch. */
export function heroPill(pressed: boolean): string {
  return cn(
    'inline-flex items-center rounded-full border px-2.5 py-0.5 font-medium transition-colors pointer-coarse:min-h-11',
    'disabled:cursor-not-allowed disabled:opacity-50',
    pressed ? 'border-accent bg-accent-soft text-accent' : 'border-border text-muted hover:bg-surface-2 hover:text-text',
  );
}

/**
 * Two heroes: the composer's "Speaking as" bar (the hero the next words go as, picked by hand for one message) and
 * whose move it is. One hero: nothing. Picking a hero puts the focus back in the textarea; the sheet on screen stays.
 * A shared campaign (C1) lists only the heroes played here (one: no bar), and its line isn't a live region: the
 * table's status line (C4) is the one.
 */
export function SpeakerBar({ busy }: { busy: boolean }) {
  const { speaker, move } = useSpeaker();
  // Stored references, and only with two heroes: one hero's composer never re-renders for these.
  const heroes = useGame((s) => (s.party.length > 1 ? s.party : null));
  const seats = useGame((s) => (s.party.length > 1 ? s.campaign?.party : undefined));
  const here = useHereIds();
  const party = heroes && here ? heroes.filter((h) => here.includes(h.id)) : heroes;
  if (!party || party.length < 2) return null;
  const campaign = { party: seats };
  const { setSpeaker, focusComposer } = usePlayView.getState();
  const status = busy
    ? ''
    : move?.kind === 'turn'
      ? `${move.hero.name}'s turn`
      : move
        ? `${move.hero.name}'s move`
        : 'Either of you';

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 pt-2 text-xs">
      <div role="group" aria-label="Speaking as" className="flex flex-wrap items-center gap-1">
        <span aria-hidden="true" className="text-muted">
          Speaking as
        </span>
        {party.map((h) => (
          <button
            key={h.id}
            type="button"
            aria-pressed={h.id === speaker?.id}
            disabled={isAway(campaign, h.id)}
            onClick={() => {
              setSpeaker(h.id);
              focusComposer();
            }}
            className={heroPill(h.id === speaker?.id)}
          >
            {h.name}
            {isAway(campaign, h.id) ? ' (away)' : ''}
          </button>
        ))}
      </div>
      <p role={here ? undefined : 'status'} className="ml-auto text-muted">
        {status}
      </p>
    </div>
  );
}
