/**
 * The token field for a shared repository, and the note about switching this device's repository: Join shows both
 * (C3), and so does the table's token dialog (C4).
 */
import { ExternalLink } from 'lucide-react';
import type { SharedRepoSettings } from '@/types';
import { SecretInput } from '@/ui/components/SecretInput';
import { Field } from '@/ui/components/ui';
import { sharedCampaignIds } from '@/storage/party/shareState';
import { tokenLink } from './joinLink';
import { campaignShare } from './shareInfo';

export interface RepoName {
  owner: string;
  repo: string;
}

/** GitHub names are case-insensitive. */
export function sameRepo(a: RepoName, b: RepoName): boolean {
  const key = (r: RepoName) => `${r.owner.trim()}/${r.repo.trim()}`.toLowerCase();
  return key(a) === key(b);
}

/** This device's token for `target`, or '' when Settings hold another repository or no token. */
export function savedToken(target: RepoName, sharedRepo: SharedRepoSettings | null): string {
  return sharedRepo && sameRepo(sharedRepo, target) ? sharedRepo.token.trim() : '';
}

/**
 * The repository this device plays its shared campaigns from, when saving a token for `target` would switch away
 * from it: Settings hold another repository, and a shared campaign on this device uses it. Else null.
 */
export function repoSwitchFrom(target: RepoName, sharedRepo: SharedRepoSettings | null): RepoName | null {
  if (!sharedRepo || sameRepo(sharedRepo, target)) return null;
  const used = sharedCampaignIds().some((id) => {
    const share = campaignShare(id);
    return share.kind === 'shared' && sameRepo(share.record, sharedRepo);
  });
  return used ? { owner: sharedRepo.owner, repo: sharedRepo.repo } : null;
}

/**
 * C3's and C4's note: "Joining switches it…" (Join), "Saving switches it…" (the token dialog), and Share's own
 * "Sharing switches it…", since sharing saves the token for its repository too.
 */
export function RepoSwitchNote({ from, to, verb }: { from: RepoName; to: RepoName; verb: 'Joining' | 'Saving' | 'Sharing' }) {
  const old = `${from.owner}/${from.repo}`;
  return (
    <p className="rounded-xl border border-gold/30 bg-gold-soft/40 px-3 py-2 text-sm">
      This device plays its shared campaigns from {old}. {verb} switches it to {to.owner}/{to.repo}, and the campaigns
      shared through {old} wait until you switch back: open a join link for {old} again (Share details on one of those
      campaigns' cards shows it).
    </p>
  );
}

/** A link that opens on GitHub, in a new tab. */
export function GithubLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="inline-flex items-center gap-1 font-medium text-accent underline-offset-2 hover:underline"
    >
      {children}
      <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

/** "Your GitHub token" for the shared repository `owner`/`repo`, with the link to GitHub's token page. */
export function SharedTokenField({
  id,
  owner,
  repo,
  value,
  onChange,
  disabled,
}: {
  id: string;
  owner: string;
  repo: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <Field
      label="Your GitHub token"
      htmlFor={id}
      hint={
        <>
          Signed in to GitHub as yourself, make one with this link:{' '}
          <GithubLink href={tokenLink(owner)}>Create the token on GitHub</GithubLink>. Under Repository access, pick Only
          select repositories → {repo}. Kept on this device only.
        </>
      }
    >
      <SecretInput
        id={id}
        noun="token"
        value={value}
        placeholder="github_pat_…"
        aria-describedby={`${id}-hint`}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}
