/**
 * A shared campaign's lock on a sheet (C6, C8): while the sheet can't change here (the other device answers, or the
 * hero is played there), its controls that change the hero stay in place, disabled, with the lock's words as their
 * title and their description (one visually hidden copy of the words, named by its id).
 */
import { createContext, useContext } from 'react';

export interface SheetLock {
  /** Why the sheet can't change here now. */
  words: string;
  /** The id of the visually hidden words. */
  id: string;
}

export const SheetLockContext = createContext<SheetLock | null>(null);

/** The lock on the sheet a control is in; null while it can change (and outside a shared campaign). */
export function useSheetLock(): SheetLock | null {
  return useContext(SheetLockContext);
}

/** A control's props under `lock`: disabled, with the words as its title and description. None without a lock. */
export function lockedProps(lock: SheetLock | null): { disabled?: true; title?: string; 'aria-describedby'?: string } {
  return lock ? { disabled: true, title: lock.words, 'aria-describedby': lock.id } : {};
}
