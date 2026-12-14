/**
 * Where a shared table keeps the message being written, so a reload keeps it (C7's useTableDraft); Remove forgets it
 * with the campaign (C12).
 */

export function tableDraftKey(campaignId: string): string {
  return `solo-dm:table-draft:${campaignId}`;
}

/** Forget a shared campaign's kept message (Remove from this device). */
export function forgetTableDraft(campaignId: string): void {
  try {
    localStorage.removeItem(tableDraftKey(campaignId));
  } catch {
    // Storage blocked: nothing was kept there either.
  }
}
