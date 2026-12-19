/**
 * The shared table's tab title (extras E1): while this tab is hidden and the move or turn is this device's, the
 * title starts with "(Your move) " or "(Your turn) ", so the tab strip says so. Cleared when the tab is shown, when
 * the move stops being this device's, and when the table goes.
 */
import { useEffect, useState } from 'react';
import { setTitlePrefix } from '@/ui/shell/Page';

export function useMoveTitle(yours: 'move' | 'turn' | null): void {
  const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  useEffect(() => {
    const update = () => setHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  useEffect(() => {
    if (!hidden || yours === null) return;
    setTitlePrefix(`(Your ${yours}) `);
    return () => setTitlePrefix('');
  }, [hidden, yours]);
}
