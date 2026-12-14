/**
 * Edits off while the other device answers (C6): the words that say why a control that writes the campaign outside a
 * DM run is off at the shared table now. The store's write block (A10) holds the same words and refuses anything else.
 */
import { useGame } from '@/state/gameStore';
import { useShare } from '@/state/shareStore';
import { useHereIds } from './table';

/** Why changes are off at the shared table now (useShare.editsOff); null for other campaigns. */
export function useEditsOff(): string | null {
  const loaded = useGame((s) => s.campaignId);
  return useShare((v) => (v.campaignId !== null && v.campaignId === loaded ? v.editsOff : null));
}

/** A hero played on the other device (C8), by name; null when played here or in a campaign that isn't shared. */
export function usePlayedElsewhere(characterId: string | undefined): string | null {
  const here = useHereIds();
  const name = useGame((s) => (characterId === undefined ? undefined : s.party.find((h) => h.id === characterId)?.name.trim()));
  if (!here || characterId === undefined || here.includes(characterId)) return null;
  return name || 'The hero';
}

/** The same, plus a hero played elsewhere: "Rook's player changes this sheet on the other device." */
export function useHeroEditsOff(characterId: string | undefined): string | null {
  const off = useEditsOff();
  const elsewhere = usePlayedElsewhere(characterId);
  return elsewhere ? `${elsewhere}'s player changes this sheet on the other device.` : off;
}
