/**
 * A save-slot card on the Home screen. A shared campaign's card names its repository and says whose move it is
 * (extras E1), and its Delete removes the campaign from this device only.
 */
import { useId, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { Clock, Copy, Download, Loader2, Play, ScrollText, Share2, Trash2, UserPlus, Users } from 'lucide-react';
import { awaitingSecondHero } from '@/engine/party';
import { cn } from '@/lib/cn';
import { useGame } from '@/state/gameStore';
import { downloadCampaign, duplicateCampaign, type CampaignSummary, type ExportReport } from '@/storage';
import { Badge, Button, IconButton } from '@/ui/components/ui';
import { ButtonLink } from '@/ui/components/ButtonLink';
import { portraitDisplay } from '@/ui/components/portrait';
import { toast } from '@/ui/components/toast';
import { DEFAULT_COVER_COLOR, DEFAULT_COVER_EMOJI, coverTint } from './campaignOptions';
import { characterLine, errorMessage, formatRelativeTime, plural } from './format';
import { askToKeepSaves } from './persistentStorage';
import { RemoveSharedDialog } from './share/RemoveSharedDialog';
import { campaignShare } from './share/shareInfo';
import { useCardStatus } from './share/useCardStatus';

/**
 * The toast after an export (spec §7.3): "Saved “The Drowned Lantern”. Text from “The Gloamwood Almanac”
 * was left out (7 passages)." Plain "Exported …" when nothing was left out (or an older caller gave no report).
 */
export function exportMessage(campaignName: string, report: ExportReport | void | undefined): string {
  if (!report || report.passages === 0 || report.books.length === 0) return `Exported “${campaignName}”.`;
  const books = report.books.map((b) => `“${b}”`);
  const list = books.length === 1 ? books[0] : `${books.slice(0, -1).join(', ')} and ${books[books.length - 1]}`;
  return `Saved “${campaignName}”. Text from ${list} was left out (${report.passages} ${report.passages === 1 ? 'passage' : 'passages'}).`;
}

/** Where "Continue" goes: the table if there's a character, otherwise the builder. */
export function continuePath(campaign: CampaignSummary['campaign']): string {
  return campaign.characterId ? `/play/${campaign.id}` : `/campaign/${campaign.id}/character`;
}

function Portrait({ portrait }: { portrait?: string }) {
  // An emoji or an embedded image; never fetch remote URLs from a save file.
  const shown = portraitDisplay(portrait);
  if (!shown) return null;
  if (shown.kind === 'image') {
    return <img src={shown.src} alt="" className="size-5 shrink-0 rounded-full object-cover" />;
  }
  return (
    <span aria-hidden className="shrink-0 text-base leading-none">
      {shown.text}
    </span>
  );
}

/** Drop a removed campaign from memory so the Play screen can't show stale data. */
function unloadIfLoaded(campaignId: string): void {
  try {
    const game = useGame.getState();
    if (game.campaignId === campaignId) game.unloadCampaign();
  } catch {
    // The game store is optional here; nothing to unload.
  }
}

/** The status line's colour by its tone (extras E1). */
const STATUS_TONES = { yours: 'font-medium text-success', attention: 'text-gold', quiet: 'text-muted' } as const;

export function CampaignCard({ summary, onDelete }: { summary: CampaignSummary; onDelete: () => void }) {
  const titleId = useId();
  const navigate = useNavigate();
  const { campaign, character } = summary;
  const [working, setWorking] = useState<'duplicate' | 'export' | null>(null);
  const [removing, setRemoving] = useState(false);
  const color = campaign.coverColor || DEFAULT_COVER_COLOR;
  const others = summary.otherHeroes ?? [];
  // A campaign made for two heroes whose second hero isn't built yet.
  const waiting = awaitingSecondHero(campaign);
  // This device's own record (no request): shared campaigns name their repository; a damaged record says "Shared".
  const share = campaignShare(campaign.id);
  const shared = share.kind !== 'none';
  // A shared campaign's status: this device's record, then a look at GitHub (extras E1); null for any other card.
  const status = useCardStatus(campaign.id, share.kind === 'shared' ? share.record : null);
  const statusId = useId();
  const removeTarget = useMemo(() => (removing ? { id: campaign.id, name: campaign.name } : null), [removing, campaign.id, campaign.name]);

  const run = async (kind: 'duplicate' | 'export') => {
    setWorking(kind);
    try {
      if (kind === 'duplicate') {
        const copy = await duplicateCampaign(campaign.id);
        toast.success(`Duplicated as “${copy.name}”.`);
      } else {
        const report = await downloadCampaign(campaign.id);
        toast.success(exportMessage(campaign.name, report));
      }
    } catch (error) {
      toast.error(errorMessage(error, kind === 'duplicate' ? 'Could not duplicate the campaign.' : 'Could not export the campaign.'));
    } finally {
      setWorking(null);
    }
  };

  const lastPlayed = campaign.lastPlayedAt ? `Last played ${formatRelativeTime(campaign.lastPlayedAt)}` : 'Not played yet';
  const sessions = campaign.sessionCount > 0 ? plural(campaign.sessionCount, 'session') : 'No sessions yet';

  return (
    <article
      aria-labelledby={titleId}
      className="flex h-full flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-card"
    >
      <div aria-hidden className="h-1" style={{ background: color }} />
      <div className="flex flex-1 gap-4 p-4">
        <div
          aria-hidden
          className="grid size-14 shrink-0 place-items-center rounded-xl text-[1.75rem] leading-none"
          style={{ background: coverTint(color) }}
        >
          {campaign.coverEmoji || DEFAULT_COVER_EMOJI}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <h2 id={titleId} className="min-w-0 font-serif text-lg leading-snug font-semibold [overflow-wrap:anywhere]">
              {campaign.name}
            </h2>
            {campaign.status === 'setup' && <Badge tone="accent">Setting up</Badge>}
            {campaign.status === 'archived' && <Badge>Archived</Badge>}
          </div>
          {status && (
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              {/* A live region: a look that changes the line is read out with the campaign's name. */}
              <p role="status" className={cn('min-w-0 [overflow-wrap:anywhere]', STATUS_TONES[status.tone])}>
                <span className="sr-only">{`${campaign.name}: `}</span>
                <span id={statusId}>{status.text}</span>
              </p>
              {status.reload && (
                <Button size="sm" onClick={() => window.location.reload()}>
                  Reload to update
                </Button>
              )}
            </div>
          )}
          <p className="mt-1 flex min-w-0 items-start gap-1.5 text-sm text-muted">
            {character && <Portrait portrait={character.portrait} />}
            <span className="line-clamp-2 min-w-0">{character ? characterLine(character) : 'No character yet'}</span>
          </p>
          {others.map((hero) => (
            <p key={hero.id} className="mt-1 flex min-w-0 items-start gap-1.5 text-sm text-muted">
              <Portrait portrait={hero.portrait} />
              <span className="line-clamp-2 min-w-0">{characterLine(hero)}</span>
            </p>
          ))}
          {character && waiting && !status && (
            <p className="mt-1 flex min-w-0 items-start gap-1.5 text-sm text-muted">
              <span className="line-clamp-2 min-w-0">Second hero not built yet</span>
            </p>
          )}
          {shared && (
            <p className="mt-1 flex min-w-0 items-start gap-1.5 text-sm text-muted">
              <Users className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {share.kind === 'shared' ? `Shared · ${share.record.owner}/${share.record.repo}` : 'Shared'}
              </span>
            </p>
          )}
          <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
            <span className="inline-flex items-center gap-1">
              <Clock className="size-3.5" aria-hidden />
              {lastPlayed}
            </span>
            <span className="inline-flex items-center gap-1">
              <ScrollText className="size-3.5" aria-hidden />
              {sessions}
            </span>
          </p>
        </div>
      </div>
      {/* Wraps at the narrowest phone widths rather than clip the last action. */}
      <div className="flex flex-wrap items-center gap-1 border-t border-border px-3 py-2.5">
        <ButtonLink
          to={continuePath(campaign)}
          variant="primary"
          size="sm"
          aria-label={`Continue ${campaign.name}`}
          aria-describedby={status ? statusId : undefined}
          icon={<Play className="size-3.5" aria-hidden />}
          onClick={askToKeepSaves}
        >
          Continue
        </ButtonLink>
        <div className="ml-auto flex items-center gap-0.5">
          {/* Shown for every one-hero campaign: with a session in progress, the builder says to end it first. A shared
              campaign's second player builds a hero through Join instead. */}
          {character && others.length === 0 && !waiting && !shared && (
            <IconButton
              label={`Add a second hero to ${campaign.name}`}
              size="sm"
              disabled={working !== null}
              onClick={() => navigate(`/campaign/${campaign.id}/character?seat=2`)}
            >
              <UserPlus className="size-4" aria-hidden />
            </IconButton>
          )}
          <IconButton
            label={`Duplicate ${campaign.name}`}
            size="sm"
            disabled={working !== null}
            onClick={() => void run('duplicate')}
          >
            {working === 'duplicate' ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Copy className="size-4" aria-hidden />}
          </IconButton>
          <IconButton
            label={`Export ${campaign.name}`}
            size="sm"
            disabled={working !== null}
            onClick={() => void run('export')}
          >
            {working === 'export' ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Download className="size-4" aria-hidden />}
          </IconButton>
          <IconButton
            label={shared ? `Share details for ${campaign.name}` : `Share ${campaign.name} with a second device`}
            size="sm"
            disabled={working !== null}
            onClick={() => navigate(`/campaign/${campaign.id}/share`)}
          >
            <Share2 className="size-4" aria-hidden />
          </IconButton>
          {shared ? (
            <IconButton
              label={`Remove ${campaign.name} from this device`}
              size="sm"
              disabled={working !== null}
              onClick={() => setRemoving(true)}
            >
              <Trash2 className="size-4" aria-hidden />
            </IconButton>
          ) : (
            <IconButton label={`Delete ${campaign.name}`} size="sm" disabled={working !== null} onClick={onDelete}>
              <Trash2 className="size-4" aria-hidden />
            </IconButton>
          )}
        </div>
      </div>
      {shared && (
        <RemoveSharedDialog
          target={removeTarget}
          onClose={() => setRemoving(false)}
          onRemoved={() => unloadIfLoaded(campaign.id)}
        />
      )}
    </article>
  );
}

export function CampaignCardSkeleton() {
  return (
    <div aria-hidden className="flex h-full flex-col overflow-hidden rounded-2xl border border-border bg-surface">
      <div className="h-1 bg-surface-3" />
      <div className="flex gap-4 p-4">
        <div className="size-14 animate-pulse rounded-xl bg-surface-2" />
        <div className="flex flex-1 flex-col gap-2 pt-1">
          <div className="h-4 w-2/3 animate-pulse rounded bg-surface-2" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-surface-2" />
          <div className="h-3 w-1/3 animate-pulse rounded bg-surface-2" />
        </div>
      </div>
      <div className="h-[53px] border-t border-border" />
    </div>
  );
}
