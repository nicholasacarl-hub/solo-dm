/**
 * What this device's player last saw of a shared campaign's story (extras E2): the newest log entry when they last
 * played or looked away, in localStorage under `solo-dm:log-seen:<campaignId>` (not under solo-dm:party:, so it is
 * never taken for a share record). Device-local: never exported, synced or published; Remove forgets it and Delete
 * everything clears it with every solo-dm: key.
 */

/** A log entry by id, with its createdAt for when the entry is gone (trimmed, or a rolled-back move). */
export interface Seen {
  id: string;
  at: number;
}

export function seenKey(campaignId: string): string {
  return `solo-dm:log-seen:${campaignId}`;
}

/** The kept entry, or null (none, unreadable, or storage blocked). */
export function readSeen(campaignId: string): Seen | null {
  try {
    const raw = localStorage.getItem(seenKey(campaignId));
    if (raw === null) return null;
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const { id, at } = value as Record<string, unknown>;
    const ok = typeof id === 'string' && id !== '' && id.length <= 200 && typeof at === 'number' && Number.isFinite(at);
    return ok ? { id, at } : null;
  } catch {
    return null;
  }
}

export function writeSeen(campaignId: string, seen: Seen): void {
  try {
    localStorage.setItem(seenKey(campaignId), JSON.stringify({ id: seen.id, at: seen.at }));
  } catch {
    // Storage full or blocked: this visit still knows it.
  }
}

/** Forget it (Remove from this device). */
export function forgetSeen(campaignId: string): void {
  try {
    localStorage.removeItem(seenKey(campaignId));
  } catch {
    // Blocked storage: nothing was kept there either.
  }
}
