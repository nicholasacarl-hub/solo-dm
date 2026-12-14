/**
 * Route #/campaign/:id/share: share a campaign with a second device through a private GitHub repository (C2), and,
 * once it is shared, its join link and the second player's steps (Share details on the campaign's card).
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { ArrowLeft, CircleCheck, Copy, Share2, TriangleAlert } from 'lucide-react';
import { getSettings, useSettings } from '@/state/settingsStore';
import {
  shareCampaign,
  testSharedRepo,
  useCampaignList,
  useLibrarySources,
  type CampaignSummary,
  type ShareRecord,
} from '@/storage';
import type { GithubSyncSettings, SharedRepoSettings } from '@/types';
import { OptionCards } from '@/ui/components/OptionCards';
import { SecretInput } from '@/ui/components/SecretInput';
import { Button, Card, EmptyState, Field, Input, Spinner } from '@/ui/components/ui';
import { toast } from '@/ui/components/toast';
import { errorMessage } from '../format';
import { Page, PageHeader, useDocumentTitle } from '../Page';
import { parseRepoInput } from '../settings/GithubSettings';
import { StatusLine } from '../settings/SettingsSection';
import { appUrl, joinLink, tokenLink } from './joinLink';
import { campaignShare, DAMAGED_RECORD, type CampaignShare } from './shareInfo';
import { GithubLink, repoSwitchFrom, RepoSwitchNote } from './TokenField';

export const shareTitle = (name: string) => `Share “${name}” with a second device`;

/** The three fields as typed. */
interface RepoFields {
  owner: string;
  repo: string;
  token: string;
}

/** The fields as a repository: "owner/repo" or a GitHub link in Repository fills the organization. */
function repoOf(fields: RepoFields): SharedRepoSettings {
  const parsed = fields.repo.includes('/') ? parseRepoInput(fields.repo) : { repo: fields.repo };
  return { owner: (parsed.owner ?? fields.owner).trim(), repo: parsed.repo.trim(), token: fields.token.trim() };
}

/** Cloud saves are switched on and filled in (Settings → GitHub). */
function cloudSavesSetUp(gh: GithubSyncSettings): boolean {
  return gh.enabled && Boolean(gh.token.trim() && gh.owner.trim() && gh.repo.trim());
}

function BackLink() {
  return (
    <Link to="/" className="inline-flex items-center gap-1 text-sm text-muted hover:text-text">
      <ArrowLeft className="size-4" aria-hidden /> Campaigns
    </Link>
  );
}

export function ShareScreen() {
  const { id } = useParams();
  const list = useCampaignList();
  const summary = list?.find((s) => s.campaign.id === id);
  useDocumentTitle(summary ? shareTitle(summary.campaign.name) : null);

  if (!list) {
    return (
      <div className="flex flex-1 items-center justify-center gap-3 px-4 py-24 text-sm text-muted">
        <Spinner label="Opening the campaign…" />
        <span aria-hidden>Opening the campaign…</span>
      </div>
    );
  }
  if (!summary) {
    return (
      <Page width="narrow">
        <EmptyState
          title="Campaign not found"
          action={
            <Link to="/" className="text-sm font-medium text-accent underline-offset-2 hover:underline">
              Back to your campaigns
            </Link>
          }
        >
          This campaign may have been deleted or moved to another browser.
        </EmptyState>
      </Page>
    );
  }
  return <SharePage key={summary.campaign.id} summary={summary} />;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="font-display text-base font-semibold tracking-wide">
        {title}
      </h2>
      {children}
    </section>
  );
}

const listClass = 'flex list-decimal flex-col gap-2 pl-5 text-sm marker:text-muted';

function SharePage({ summary }: { summary: CampaignSummary }) {
  const { campaign } = summary;
  const sharedRepo = useSettings((s) => s.sharedRepo);
  const sync = useSettings((s) => s.githubSync);
  const sources = useLibrarySources();
  const [share, setShare] = useState<CampaignShare>(() => campaignShare(campaign.id));
  // The page turned to the shared state just now: the link takes the focus.
  const [justShared, setJustShared] = useState(false);
  const [fields, setFields] = useState<RepoFields>(() => ({
    owner: sharedRepo?.owner ?? '',
    repo: sharedRepo?.repo ?? '',
    token: sharedRepo?.token ?? '',
  }));
  const books = (sources ?? []).filter((s) => s.kind === 'import' && s.enabled).map((s) => s.title);
  const owner = share.kind === 'shared' ? share.record.owner : repoOf(fields).owner;
  const heroes = summary.character ? [summary.character, ...(summary.otherHeroes ?? [])] : [];

  return (
    <Page width="narrow">
      <PageHeader
        eyebrow={<BackLink />}
        title={shareTitle(campaign.name)}
        description="Play this campaign with the second player, each on your own device. A private GitHub repository holds the shared copy. Whoever sends a message runs the DM with the API key on their own device."
      />
      <div className="flex flex-col gap-8">
        <Section title="Before you share">
          <ol className={listClass}>
            <li>
              You and the second player each need a free GitHub account. Create a free GitHub organization (on GitHub:
              + → New organization → Free) and invite the second player as a member.
            </li>
            <li>
              In the organization, create a private repository and tick “Add a README file”. Solo DM won't use a public
              or internal repository.
            </li>
            <li>
              Give members Write access: the organization's Settings → Member privileges → Base permissions → Write (or
              give the second player Write on that repository).
            </li>
            <li>
              Make your token: <GithubLink href={tokenLink(owner)}>Create the token on GitHub</GithubLink>. Under
              Repository access, pick Only select repositories → this repository; Contents is already read and write,
              for 366 days. Then Generate token and copy it. If the organization asks to approve tokens, approve the
              second player's token in its Settings → Personal access tokens (yours, as the owner, needs no approval).
            </li>
            <li>
              Each device runs the DM with its own Anthropic API key from your Anthropic workspace, so the two devices
              share the prompt cache. On the second device, sign in to the Anthropic Console, create a key for that
              device, add it in Solo DM's Settings there, then sign out of the Console. A session plays with the model
              and effort of the device that starts it.
            </li>
          </ol>
        </Section>

        <Section title="Books">
          <p className="text-sm">
            Book passages never go to GitHub: the shared copy holds pointers into each device's own Library. Short
            quotes (under 32 characters) and lines the DM or the app reworded are stored as written, in your private
            repository.
          </p>
          {books.length > 0 && (
            <>
              <p className="text-sm">
                Copy each of these to the second device: Library → the book → ⋯ → Download book data, then import that
                file there, and switch on the same books on both devices:
              </p>
              <ul aria-label="Books to copy" className="flex list-disc flex-col gap-1 pl-5 text-sm marker:text-muted">
                {books.map((title, i) => (
                  <li key={`${i}:${title}`}>{title}</li>
                ))}
              </ul>
            </>
          )}
          {cloudSavesSetUp(sync) && (
            <p className="text-sm text-muted">
              Cloud saves leave a shared campaign alone: once shared, Sync stops saving this campaign, and the shared
              copy on GitHub keeps it instead.
            </p>
          )}
        </Section>

        {share.kind === 'shared' ? (
          <SharedLink record={share.record} focus={justShared} />
        ) : share.kind === 'damaged' ? (
          <StatusLine tone="danger" icon={<TriangleAlert className="size-4" aria-hidden />}>
            {DAMAGED_RECORD}
          </StatusLine>
        ) : (
          <ShareForm
            campaignId={campaign.id}
            heroes={heroes}
            fields={fields}
            onFields={setFields}
            onShared={(record) => {
              setShare({ kind: 'shared', record });
              setJustShared(true);
            }}
          />
        )}
      </div>
    </Page>
  );
}

type Check = { status: 'idle' } | { status: 'checking' } | { status: 'ok' } | { status: 'failed'; error: string };

function ShareForm({
  campaignId,
  heroes,
  fields,
  onFields,
  onShared,
}: {
  campaignId: string;
  heroes: readonly { id: string; name: string }[];
  fields: RepoFields;
  onFields: (fields: RepoFields) => void;
  onShared: (record: ShareRecord) => void;
}) {
  const id = useId();
  const sharedRepo = useSettings((s) => s.sharedRepo);
  const [seat, setSeat] = useState(heroes[0]?.id ?? '');
  const [check, setCheck] = useState<Check>({ status: 'idle' });
  const [sharing, setSharing] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const repo = repoOf(fields);
  const switchFrom = repo.owner && repo.repo ? repoSwitchFrom(repo, sharedRepo) : null;

  const edit = (patch: Partial<RepoFields>) => {
    onFields({ ...fields, ...patch });
    setCheck({ status: 'idle' });
  };

  const runCheck = async () => {
    setCheck({ status: 'checking' });
    try {
      const result = await testSharedRepo(repoOf(fields));
      setCheck(result.ok ? { status: 'ok' } : { status: 'failed', error: result.error });
    } catch (error) {
      setCheck({ status: 'failed', error: errorMessage(error, 'Could not reach GitHub.') });
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sharing) return;
    const target = repoOf(fields);
    setSharing(true);
    setRefusal(null);
    try {
      const record = await shareCampaign(campaignId, target, seat, getSettings());
      // Saved once the share worked, as Join saves its token once the lookup works.
      useSettings.getState().setSharedRepo(target);
      onShared(record);
    } catch (error) {
      setRefusal(errorMessage(error, 'Could not share the campaign.'));
      setSharing(false);
    }
  };

  return (
    <Card className="p-4 sm:p-6">
      <form className="flex flex-col gap-5" onSubmit={(e) => void submit(e)} noValidate>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Organization" htmlFor={`${id}-owner`}>
            <Input
              id={`${id}-owner`}
              value={fields.owner}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => edit({ owner: e.target.value })}
            />
          </Field>
          <Field label="Repository" htmlFor={`${id}-repo`}>
            <Input
              id={`${id}-repo`}
              value={fields.repo}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => edit({ repo: e.target.value })}
              onBlur={(e) => {
                // "owner/repo" or a github.com link: split it once the player is done typing.
                if (!e.target.value.includes('/')) return;
                const parsed = parseRepoInput(e.target.value);
                edit(parsed.owner ? { owner: parsed.owner, repo: parsed.repo } : { repo: parsed.repo });
              }}
            />
          </Field>
          <Field className="sm:col-span-2" label="Your GitHub token" htmlFor={`${id}-token`} hint="Kept on this device only. Never exported or shared.">
            <SecretInput
              id={`${id}-token`}
              noun="token"
              value={fields.token}
              placeholder="github_pat_…"
              aria-describedby={`${id}-token-hint`}
              onChange={(e) => edit({ token: e.target.value })}
            />
          </Field>
        </div>
        {switchFrom && <RepoSwitchNote from={switchFrom} to={repo} verb="Sharing" />}
        <div className="flex flex-col gap-2">
          <div>
            <Button type="button" onClick={() => void runCheck()} loading={check.status === 'checking'}>
              Check the repository
            </Button>
          </div>
          <div role="status" aria-live="polite">
            {check.status === 'ok' && (
              <StatusLine tone="success" icon={<CircleCheck className="size-4" aria-hidden />}>
                Private, and this token can write to it.
              </StatusLine>
            )}
            {check.status === 'failed' && (
              <StatusLine tone="danger" icon={<TriangleAlert className="size-4" aria-hidden />}>
                {check.error}
              </StatusLine>
            )}
          </div>
        </div>

        {heroes.length > 1 ? (
          <OptionCards
            legend="Your hero on this device"
            value={seat}
            onChange={setSeat}
            columns={2}
            options={heroes.map((hero) => ({ value: hero.id, label: hero.name }))}
          />
        ) : heroes.length === 1 ? (
          <p className="text-sm">You play {heroes[0].name} on this device.</p>
        ) : null}

        {refusal && (
          <p role="alert" className="text-sm text-danger">
            {refusal}
          </p>
        )}
        <div>
          <Button type="submit" variant="primary" icon={<Share2 className="size-4" aria-hidden />} loading={sharing}>
            Share this campaign
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** The shared state: the join link to send, and the second player's steps. */
function SharedLink({ record, focus }: { record: ShareRecord; focus: boolean }) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const link = joinLink({ owner: record.owner, repo: record.repo, branch: record.branch }, appUrl());

  useEffect(() => {
    if (!focus) return;
    field.current?.focus();
    field.current?.select();
  }, [focus]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      toast.success('Link copied.');
    } catch {
      toast.error('Could not copy the link.');
    }
  };

  return (
    <>
      <Card className="flex flex-col gap-3 p-4 sm:p-6">
        <p className="text-sm font-medium">Shared. Send this link to the second player:</p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            ref={field}
            readOnly
            value={link}
            aria-label="Join link"
            aria-describedby={`${id}-note`}
            className="min-w-0 font-mono text-xs"
            onFocus={(e) => e.currentTarget.select()}
          />
          <Button icon={<Copy className="size-4" aria-hidden />} onClick={() => void copy()}>
            Copy link
          </Button>
        </div>
        <p id={`${id}-note`} className="text-xs text-muted">
          The link names the repository and the campaign. It never holds a token.
        </p>
      </Card>

      <Section title="Steps for the second player">
        <ol className={listClass}>
          <li>Accept the invitation to the organization (GitHub emails it).</li>
          <li>
            Make a token, signed in to GitHub as yourself, with this link:{' '}
            <GithubLink href={tokenLink(record.owner)}>Create the token on GitHub</GithubLink>. Under Repository
            access, pick Only select repositories → {record.repo}, then Generate token. GitHub shows it only once: keep
            it in your password manager. If the organization asks for approval, the owner approves it.
          </li>
          <li>
            Have the Anthropic API key from the first player's workspace in Solo DM's Settings on your device (step 5
            above).
          </li>
          <li>Import any books this campaign uses (the file from Download book data).</li>
          <li>Open the join link and pick or build your hero.</li>
        </ol>
        <p className="text-sm text-muted">
          Keep the join link, your token and your device's API key in a password manager: Safari can clear a site's
          data after 7 days without a visit, and you'd need them to join again.
        </p>
      </Section>
    </>
  );
}
