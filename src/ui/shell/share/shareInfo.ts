/**
 * This device's share record of a campaign, as the Home cards, Share details and Remove read it (C10, C12): local
 * only, no request. The cards sit beside every save slot, so this reads the record module itself rather than the
 * whole storage API.
 */
import { UnreadableShare } from '@/storage/party/bookRuns';
import { isSharedCampaign, readShare, type ShareRecord } from '@/storage/party/shareState';

export type CampaignShare =
  | { kind: 'none' }
  | { kind: 'shared'; record: ShareRecord }
  /** The record is damaged: the campaign stays shared (and blocked) until it is removed from this device. */
  | { kind: 'damaged' };

export function campaignShare(campaignId: string): CampaignShare {
  if (!isSharedCampaign(campaignId)) return { kind: 'none' };
  try {
    const record = readShare(campaignId);
    return record ? { kind: 'shared', record } : { kind: 'none' };
  } catch (error) {
    if (error instanceof UnreadableShare) return { kind: 'damaged' };
    throw error;
  }
}

/** The name of the hero this device plays (the record's seat, as the head names it), or null. */
export function seatName(record: ShareRecord): string | null {
  return (record.seat && record.file.heroes.find((hero) => hero.id === record.seat)?.name) || null;
}

/** What the table and Share details say about a damaged record (the shared table's own words). */
export const DAMAGED_RECORD =
  "This device's record of the shared campaign is damaged. Remove the campaign from this device, then join again.";
