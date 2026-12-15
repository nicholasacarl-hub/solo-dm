/**
 * A shared campaign waiting for its second hero (C11): the second player builds that hero on their own device, so
 * this one only waits (no "Start without them"); the page updates when the hero arrives.
 */
import { useId } from 'react';
import { Link } from 'react-router';
import { useGame } from '@/state/gameStore';

export function SharedWaiting() {
  const campaignId = useGame((s) => s.campaign?.id);
  const titleId = useId();
  if (!campaignId) return null;
  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col items-center gap-3 rounded-2xl border border-border bg-surface px-4 py-5 text-center shadow-card"
    >
      <h2 id={titleId} className="text-sm font-medium">
        Waiting for the second player
      </h2>
      <p className="text-sm text-muted">
        The second player joins from their own device and builds their hero there. This page updates when they're done.
      </p>
      <Link to={`/campaign/${campaignId}/share`} className="text-sm text-muted underline hover:text-text">
        Share details
      </Link>
    </section>
  );
}
