/**
 * The shared table's status line (C4), above the footer's card or composer: whose move it is, what the table waits
 * for, and the one button that helps. Only the lead is a live region: the table's one (the speaker line isn't).
 */
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { cn } from '@/lib/cn';
import { useGame } from '@/state/gameStore';
import { pollSoon } from '@/state/shareStore';
import { useSettings } from '@/state/settingsStore';
import type { HeadTurn } from '@/storage/party/format';
import { deviceId } from '@/storage/party/shareState';
import { toast } from '@/ui/components/toast';
import { Button } from '@/ui/components/ui';
import { joinLink } from '@/ui/shell/share/joinLink';
import { RemoveSharedDialog, type RemoveTarget } from '@/ui/shell/share/RemoveSharedDialog';
import { errorMessage } from '../format';
import { useTableView } from './table';
import { awayHero, heroesHere, type StatusAction, type TableStatusLine } from './tableStatus';
import { TakeOverDialog } from './TakeOverDialog';
import { TokenDialog } from './TokenDialog';
import { useMoveTitle } from './useMoveTitle';
import { useTableStatus } from './useTableStatus';

const TONES: Record<TableStatusLine['tone'], string> = {
  ready: 'border-success/30 bg-success-soft/40',
  waiting: 'border-border bg-surface-2',
  blocked: 'border-gold/40 bg-gold-soft/40',
};

export function TableStatus() {
  const view = useTableView();
  const status = useTableStatus();
  const campaignId = useGame((s) => s.campaignId);
  const campaignName = useGame((s) => s.campaign?.name ?? '');
  const navigate = useNavigate();
  const [tokenOpen, setTokenOpen] = useState(false);
  // The turn "Answer here instead…" was pressed for: its dialog goes with that turn, so a later turn needs a new press.
  const [takeOverFor, setTakeOverFor] = useState<HeadTurn | null>(null);
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);
  // While this tab is hidden, its title says when the move is this device's or the DM here waits for this player's
  // roll or answer (extras E1).
  const waitsHere = useGame((s) => s.dm.phase === 'waiting-player');
  useMoveTitle(waitsHere ? 'move' : (status?.yours ?? null));
  if (!view || !campaignId) return null;
  const record = view.record;
  const turn = record?.file.turn ?? null;
  const takingOver = takeOverFor !== null && turn !== null && turn.device === takeOverFor.device && turn.at === takeOverFor.at;

  const act = (kind: StatusAction) => {
    switch (kind) {
      case 'poll':
        pollSoon();
        return;
      case 'token':
        setTokenOpen(true);
        return;
      case 'takeOver':
        setTakeOverFor(turn);
        return;
      case 'reload':
        window.location.reload();
        return;
      case 'remove':
        setRemoving({ id: campaignId, name: campaignName });
        return;
      case 'library':
        void navigate('/library');
        return;
      case 'join':
        if (record) void navigate(joinLink({ owner: record.owner, repo: record.repo, branch: record.branch }, '').slice(1));
        return;
      case 'build':
        void navigate(`/campaign/${campaignId}/character?seat=2&join=1`);
        return;
      case 'settings':
        void navigate('/settings');
        return;
      case 'demoOff':
        useSettings.getState().update({ mockMode: false });
        return;
      case 'back': {
        const { party, campaign, setAway } = useGame.getState();
        const hero = awayHero(heroesHere({ me: deviceId(), view, party }), record?.seat);
        if (hero && campaign) void setAway(hero.id, false).catch((e: unknown) => toast.error(errorMessage(e)));
        return;
      }
    }
  };

  return (
    <>
      <div
        className={cn(
          'flex flex-wrap items-center gap-x-3 gap-y-2 text-sm',
          status && 'rounded-xl border px-3 py-2',
          status && TONES[status.tone],
        )}
      >
        <div className="min-w-0 flex-1">
          <p aria-live="polite" className="font-medium break-words">
            {status?.lead ?? ''}
          </p>
          {status?.detail && <p className="mt-0.5 text-xs break-words text-muted">{status.detail}</p>}
        </div>
        {status?.action && (
          <Button size="sm" variant={status.action.primary ? 'primary' : 'secondary'} onClick={() => act(status.action!.kind)}>
            {status.action.label}
          </Button>
        )}
      </div>
      {record && <TokenDialog repo={record} open={tokenOpen} onClose={() => setTokenOpen(false)} />}
      {record && <TakeOverDialog file={record.file} seenAt={record.turnSeenAt} open={takingOver} onClose={() => setTakeOverFor(null)} />}
      <RemoveSharedDialog target={removing} onClose={() => setRemoving(null)} onRemoved={() => void navigate('/')} />
    </>
  );
}
