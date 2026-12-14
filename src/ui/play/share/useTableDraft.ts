/**
 * The kept draft (C7): a shared table mirrors the message box (usePlayView.draft) in localStorage, 300 ms after the
 * last change and at once when the box empties (a message sent), and puts it back when the table opens with an empty
 * box, so a reload (S10) keeps the message.
 */
import { useEffect, useState } from 'react';
import { usePlayView } from '../playView';
import { forgetTableDraft, tableDraftKey } from './tableDraft';

const KEEP_AFTER_MS = 300;

/** The kept message of a shared campaign ('' without one). */
export function keptDraft(campaignId: string): string {
  try {
    return localStorage.getItem(tableDraftKey(campaignId)) ?? '';
  } catch {
    return '';
  }
}

function keep(campaignId: string, draft: string): void {
  try {
    localStorage.setItem(tableDraftKey(campaignId), draft);
  } catch {
    // Storage full or blocked: the box still holds the message.
  }
}

/** Mirror the message box while `campaignId` (the shared table open here) is set; null for other campaigns. */
export function useTableDraft(campaignId: string | null): void {
  const draft = usePlayView((s) => s.draft);
  // The draft not yet written, and the last one seen: kept across renders without re-rendering.
  const [memory] = useState(() => ({ pending: null as string | null, last: null as string | null }));

  // The table opens: a kept message goes back in an empty box.
  useEffect(() => {
    if (!campaignId) return;
    const view = usePlayView.getState();
    const kept = keptDraft(campaignId);
    if (kept.trim() && !view.draft.trim()) view.setDraft(kept);
  }, [campaignId]);

  useEffect(() => {
    if (!campaignId) return;
    const before = memory.last;
    memory.last = draft;
    if (!draft.trim()) {
      memory.pending = null;
      // Emptied (sent, or cleared by hand): nothing to keep. The box's first, empty value leaves a kept one alone.
      if (before !== null && before.trim()) forgetTableDraft(campaignId);
      return;
    }
    memory.pending = draft;
    const timer = setTimeout(() => {
      memory.pending = null;
      keep(campaignId, draft);
    }, KEEP_AFTER_MS);
    return () => clearTimeout(timer);
  }, [campaignId, draft, memory]);

  // Leaving the table (or the campaign): what wasn't written yet is written now.
  useEffect(
    () => () => {
      if (campaignId && memory.pending !== null) keep(campaignId, memory.pending);
      memory.pending = null;
      memory.last = null;
    },
    [campaignId, memory],
  );
}
