/**
 * Remove a shared campaign from this device (C12), from its Home card and from the table's "gone" row: the seat is
 * given up when GitHub can be reached, then this device's copy is deleted (its kept message and what its player had
 * seen go too). The shared copy on GitHub stays.
 */
import { useMemo, useState } from 'react';
import { getSettings } from '@/state/settingsStore';
import { removeSharedCampaign } from '@/storage';
import { Button, Dialog } from '@/ui/components/ui';
import { toast } from '@/ui/components/toast';
import { forgetSeen } from '@/ui/play/share/seen';
import { forgetTableDraft } from '@/ui/play/share/tableDraft';
import { errorMessage } from '../format';
import { campaignShare, seatName } from './shareInfo';

export interface RemoveTarget {
  id: string;
  name: string;
}

/** The dialog's words: the hero this device gives up, by name, when it plays one. */
export function removeBody(hero: string | null): string {
  const gives = hero ? `This device gives up ${hero} and deletes its copy` : 'This device deletes its copy';
  return (
    `The shared copy on GitHub stays, and the second player can keep playing. ${gives}; changes not yet saved to ` +
    'GitHub are lost. You can join again with the join link.'
  );
}

export function RemoveSharedDialog({
  target,
  onClose,
  onRemoved,
}: {
  /** The shared campaign to remove, or null while the dialog is closed. */
  target: RemoveTarget | null;
  onClose: () => void;
  /** After the campaign is gone from this device (the table then goes Home). */
  onRemoved?: () => void;
}) {
  const [removing, setRemoving] = useState(false);
  // Read when the dialog opens: the record is gone once the campaign is removed.
  const hero = useMemo(() => {
    const share = target ? campaignShare(target.id) : null;
    return share?.kind === 'shared' ? seatName(share.record) : null;
  }, [target]);

  const confirm = async () => {
    if (!target) return;
    setRemoving(true);
    try {
      await removeSharedCampaign(target.id, getSettings());
      forgetTableDraft(target.id);
      forgetSeen(target.id);
      toast.success(`Removed “${target.name}” from this device.`);
      onRemoved?.();
      onClose();
    } catch (error) {
      toast.error(errorMessage(error, 'Could not remove the campaign.'));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <Dialog
      open={target !== null}
      onClose={() => {
        if (!removing) onClose();
      }}
      dismissible={!removing}
      size="sm"
      title={target ? `Remove “${target.name}” from this device?` : ''}
      footer={
        <>
          <Button variant="ghost" disabled={removing} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" loading={removing} onClick={() => void confirm()}>
            Remove
          </Button>
        </>
      }
    >
      {target && <p className="text-sm">{removeBody(hero)}</p>}
    </Dialog>
  );
}
