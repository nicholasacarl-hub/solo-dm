/**
 * Whether the DM can paint pictures right now, for the controls that offer it (the "Show me the
 * scene" quick action, the gallery's empty state, the sheet's "Paint portrait"). Never in a shared campaign: pictures
 * stay on the device that made them, so the DM paints none there (C14).
 */
import { useMemo } from 'react';
import type { To } from 'react-router';
import { imagesAvailable } from '@/images';
import { useGame } from '@/state/gameStore';
import { useSettings } from '@/state/settingsStore';
import { isSharedCampaign } from '@/storage';
import type { ImageSettings } from '@/types';

export type ImagesAvailability = { ok: true } | { ok: false; reason: string };

/** Why there are no pictures, in the player's words (imagesAvailable's reason is also what the DM is told). */
export function playerReason(images: ImageSettings, reason: string): string {
  if (images.frequency === 'off') return 'Illustrations are turned off in Settings.';
  if (!images.openaiApiKey.trim()) return 'Illustrations need your own OpenAI API key, added in Settings.';
  return reason;
}

/** S17: why a shared campaign has no pictures. */
export const SHARED_PICTURES_OFF = 'Pictures are off in a shared campaign.';

/** The campaign loaded in this tab is shared (this device's own record says so; no request). */
export function useLoadedCampaignShared(): boolean {
  return useGame((s) => s.campaignId !== null && isSharedCampaign(s.campaignId));
}

/** Live: re-renders when the settings change whether pictures can be made (a key added, images off). */
export function useImagesAvailability(): ImagesAvailability {
  const shared = useLoadedCampaignShared();
  // A primitive from the selector, so the component only re-renders when the answer changes.
  const reason = useSettings((s) => {
    const result = imagesAvailable(s);
    return result.ok ? null : playerReason(s.images, result.reason);
  });
  return useMemo<ImagesAvailability>(
    () => (shared ? { ok: false, reason: SHARED_PICTURES_OFF } : reason === null ? { ok: true } : { ok: false, reason }),
    [shared, reason],
  );
}

/** Settings → Illustrations. The router scrolls to the section (SettingsSection id "images"). */
export const IMAGE_SETTINGS_LINK: To = { pathname: '/settings', hash: '#settings-section-images' };
