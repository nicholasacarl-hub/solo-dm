/**
 * "Answer here instead?" (C5): the other device's turn is released, so this device can answer. Nothing runs until the
 * player sends: the held device's words go back to its own message box.
 */
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { takeOver } from '@/state/shareStore';
import type { HeadFile } from '@/storage/party/format';
import { toast } from '@/ui/components/toast';
import { Button, Dialog } from '@/ui/components/ui';
import { errorMessage } from '../format';
import { usePlayView } from '../playView';
import { holderName, timeAgo } from './tableStatus';

/** The dialog's words for the turn the other device holds. */
export function takeOverBody(name: string | null): string {
  if (!name) {
    return "The DM's unfinished answer on the other device, and any rolls in it, will be dropped. Nothing is answered until you send a message here.";
  }
  return (
    `The DM's unfinished answer to ${name}, and any rolls in it, will be dropped. ${name}'s words go back to the message ` +
    `box on ${name}'s device. Nothing is answered until you send a message here.`
  );
}

export function TakeOverDialog({
  file,
  seenAt,
  open,
  onClose,
}: {
  /** The applied head, whose turn the other device holds. */
  file: Pick<HeadFile, 'heroes' | 'seats' | 'turn'>;
  /** When this device first saw the turn (ShareRecord.turnSeenAt). */
  seenAt: number | null;
  open: boolean;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const turn = file.turn;
  // Only a message turn has a hero and words that go back to its box; an X-card or another turn (no hero) names nobody.
  const name = turn?.kind === 'message' && turn.hero ? holderName(file) : null;
  const words = turn?.kind === 'message' ? turn.words.trim() : '';

  const answer = async () => {
    setBusy(true);
    try {
      const outcome = await takeOver();
      // Closed now, so the dialog's own close has put focus back where it was; then the message box takes it.
      flushSync(onClose);
      // 'arrived': the other device's move landed first; the status line says what changed.
      if (outcome === 'done') usePlayView.getState().focusComposer();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissible={!busy}
      size="sm"
      title="Answer here instead?"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Keep waiting
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void answer()}>
            Answer here
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        <p>{takeOverBody(name)}</p>
        {words && (
          <figure className="rounded-xl border border-border bg-surface-2 px-3 py-2">
            <blockquote className="break-words">“{words}”</blockquote>
            <figcaption className="mt-1 text-xs text-muted">started {timeAgo(Date.now() - (seenAt ?? Date.now()))}</figcaption>
          </figure>
        )}
      </div>
    </Dialog>
  );
}
