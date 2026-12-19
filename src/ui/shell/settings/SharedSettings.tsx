/**
 * Settings → Shared campaigns (extras E3), shown once this device shares: the private repository this device plays
 * its shared campaigns from, this device's token for it, and the shared campaigns on this device. Share and Join set
 * the repository (and switch it, with their note); here only the token changes, as in the table's token dialog.
 */
import { useId, useState } from 'react';
import { CircleCheck, Loader2, TriangleAlert, Users } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useSettings } from '@/state/settingsStore';
import { testSharedRepo } from '@/storage';
import { sharedCampaignIds } from '@/storage/party/shareState';
import type { SharedRepoSettings } from '@/types';
import { ErrorBoundary } from '@/ui/components/ErrorBoundary';
import { Button } from '@/ui/components/ui';
import { errorMessage } from '../format';
import { campaignShare, DAMAGED_RECORD, seatName } from '../share/shareInfo';
import { savedToken, SharedTokenField, type RepoName } from '../share/TokenField';
import { SettingsSection, StatusLine } from './SettingsSection';

/** What Save or Check last said, about `about` ("owner/repo token": memory only, never shown). */
type Answer = { about: string; saved: boolean } & ({ status: 'checking' | 'ok' } | { status: 'failed'; error: string });

/** The section, or nothing while this device holds no shared repository and no shared campaign. */
export function SharedSettingsSection() {
  const sharedRepo = useSettings((s) => s.sharedRepo);
  if (sharedRepo === null && sharedCampaignIds().length === 0) return null;
  return (
    <SettingsSection
      id="shared"
      title="Shared campaigns"
      icon={Users}
      description="The private GitHub repository this device plays its shared campaigns from, and this device's token for it. Sharing a campaign or opening a join link sets the repository."
    >
      <ErrorBoundary label="Shared campaigns">
        <SharedSettings />
      </ErrorBoundary>
    </SettingsSection>
  );
}

/** The repository this device plays from: Settings', else the first readable shared campaign's; null without one. */
function playedRepo(saved: SharedRepoSettings | null): RepoName | null {
  if (saved) return { owner: saved.owner, repo: saved.repo };
  for (const id of sharedCampaignIds()) {
    const share = campaignShare(id);
    if (share.kind === 'shared') return { owner: share.record.owner, repo: share.record.repo };
  }
  return null;
}

function SharedSettings() {
  const id = useId();
  // Field by field: a save of another setting, here or in another tab, leaves the section alone.
  const saved = useSettings(useShallow((s) => s.sharedRepo));
  const repo = playedRepo(saved);
  // What the player typed, or null for the saved token (which then follows a save made elsewhere).
  const [typed, setTyped] = useState<string | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const field = typed ?? (repo ? savedToken(repo, saved) : '');
  const token = field.trim();
  const about = repo ? `${repo.owner}/${repo.repo} ${token}` : '';
  // An answer about other values (the player typed since, or another tab saved) isn't shown.
  const shown = answer?.about === about ? answer : null;

  const run = async (save: boolean) => {
    if (!repo || !token || shown?.status === 'checking') return;
    const value = { owner: repo.owner, repo: repo.repo, token };
    if (save) {
      useSettings.getState().setSharedRepo(value);
      setTyped(null);
    }
    setAnswer({ about, saved: save, status: 'checking' });
    let next: Answer;
    try {
      const checked = await testSharedRepo(value);
      next = checked.ok ? { about, saved: save, status: 'ok' } : { about, saved: save, status: 'failed', error: checked.error };
    } catch (error) {
      next = { about, saved: save, status: 'failed', error: errorMessage(error, 'Could not reach GitHub.') };
    }
    setAnswer((now) => (now?.about === about ? next : now));
  };

  if (!repo) return <SharedList saved={saved} />;
  return (
    <>
      <form
        className="flex flex-col gap-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void run(true);
        }}
      >
        <p className="text-sm [overflow-wrap:anywhere]">
          Repository: {repo.owner}/{repo.repo}
        </p>
        <SharedTokenField id={`${id}-token`} owner={repo.owner} repo={repo.repo} value={field} onChange={setTyped} />
        <div className="flex flex-wrap gap-2">
          {/* Never disabled while checking, so the keyboard focus stays on the button pressed. */}
          <Button type="submit" variant="primary" disabled={!token}>
            Save
          </Button>
          <Button type="button" disabled={!token} onClick={() => void run(false)}>
            Check the repository
          </Button>
        </div>
        <div role="status" aria-live="polite" className="flex flex-col gap-2">
          {shown?.saved && (
            <StatusLine tone="success" icon={<CircleCheck className="size-4" aria-hidden />}>
              Saved on this device.
            </StatusLine>
          )}
          {shown?.status === 'checking' && (
            <StatusLine tone="muted" icon={<Loader2 className="size-4 animate-spin" aria-hidden />}>
              Checking {repo.owner}/{repo.repo}…
            </StatusLine>
          )}
          {shown?.status === 'ok' && (
            <StatusLine tone="success" icon={<CircleCheck className="size-4" aria-hidden />}>
              Private, and this token can write to it.
            </StatusLine>
          )}
          {shown?.status === 'failed' && (
            <StatusLine tone="danger" icon={<TriangleAlert className="size-4" aria-hidden />}>
              {shown.error}
            </StatusLine>
          )}
        </div>
      </form>
      <SharedList saved={saved} />
    </>
  );
}

/** The shared campaigns on this device (by id, as sharedCampaignIds sorts them), named by their records. */
function SharedList({ saved }: { saved: SharedRepoSettings | null }) {
  const ids = sharedCampaignIds();
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">On this device</h3>
      {ids.length === 0 ? (
        <p className="text-sm text-muted">
          No shared campaigns on this device yet. Share one from its card on the Home page, or open a join link.
        </p>
      ) : (
        <ul aria-label="Shared campaigns on this device" className="flex flex-col gap-2 text-sm">
          {ids.map((campaignId) => (
            <SharedRow key={campaignId} campaignId={campaignId} saved={saved} />
          ))}
        </ul>
      )}
    </div>
  );
}

function SharedRow({ campaignId, saved }: { campaignId: string; saved: SharedRepoSettings | null }) {
  const share = campaignShare(campaignId);
  if (share.kind === 'none') return null;
  if (share.kind === 'damaged') {
    return (
      <li className="flex flex-col gap-0.5">
        <span className="font-medium">A shared campaign</span>
        <span className="text-xs text-muted">{DAMAGED_RECORD}</span>
      </li>
    );
  }
  const { record } = share;
  const hero = seatName(record);
  const where = `${record.owner}/${record.repo}`;
  return (
    <li className="flex flex-col gap-0.5">
      <span className="[overflow-wrap:anywhere]">{`${record.file.name} · ${hero ? `you play ${hero}` : 'no hero here yet'} · ${where}`}</span>
      {!savedToken(record, saved) && (
        <span className="text-xs text-muted [overflow-wrap:anywhere]">{`Add this device's GitHub token for ${where} to play.`}</span>
      )}
    </li>
  );
}
