/** C13: the cache numbers of this device's latest move, in the Usage popover and the table menu. */
import { cn } from '@/lib/cn';
import type { MoveCacheReading } from './useMoveCache';

/** Thousands rounded ("78k"); under 1,000 the number. */
export function cacheTokens(n: number): string {
  return n < 1000 ? String(n) : `${Math.round(n / 1000)}k`;
}

export function MoveCache({ reading, className }: { reading: MoveCacheReading | null; className?: string }) {
  if (!reading) return null;
  const quiet = reading.ttl === '5m' ? '5 minutes' : 'an hour';
  return (
    <div className={cn('flex flex-col gap-1 text-xs', className)}>
      <p className="text-text tabular-nums">
        Last move here: {cacheTokens(reading.read)} tokens read from the cache · {cacheTokens(reading.written)} written
      </p>
      <p className="text-muted">
        Right after a move on the other device: when most of it is read from the cache, the two devices share the
        prompt cache; when most is written, they don't. After more than {quiet} without a move, everything is written
        again.
      </p>
    </div>
  );
}
