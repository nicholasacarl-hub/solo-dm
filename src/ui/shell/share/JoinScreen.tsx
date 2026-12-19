/**
 * Route #/join?owner=…&repo=…&branch=…: join a campaign shared from another device (C3). The lookup saves the token
 * once it works; Join downloads the shared copy (completeJoin) and takes a seat (claimSeat), or opens the builder in
 * Join mode for a new hero.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { ArrowLeft, Search, Users } from 'lucide-react';
import { cn } from '@/lib/cn';
import { claimSeat } from '@/state/shareStore';
import { useSettings } from '@/state/settingsStore';
import { completeJoin, deviceId, joinPreview, type BookCheck, type JoinPreview } from '@/storage';
import { OptionCards } from '@/ui/components/OptionCards';
import { Button, Card, Dialog, Field, Input } from '@/ui/components/ui';
import { TOUCH } from '@/ui/library/structure/touch';
import { errorMessage } from '../format';
import { Page, PageHeader, useDocumentTitle } from '../Page';
import { joinPartsOf, parseJoinLink, type JoinParts } from './joinLink';
import { repoSwitchFrom, RepoSwitchNote, savedToken, SharedTokenField } from './TokenField';

/** The seat picker's value for "Build a new hero" (no character id has parentheses). */
const BUILD = '(build)';

type Choice = { kind: 'hero'; hero: string; replace: boolean } | { kind: 'build' };

/** Where a hero of the shared campaign is played, from the head's seats. */
type HeroPlace = 'here' | 'other' | 'none';

function placeOf(preview: JoinPreview, heroId: string, me: string): HeroPlace {
  const devices = Object.entries(preview.file.seats)
    .filter(([, hero]) => hero === heroId)
    .map(([device]) => device);
  if (devices.includes(me)) return 'here';
  return devices.length > 0 ? 'other' : 'none';
}

const PLACE_WORDS: Record<HeroPlace, string> = {
  here: 'played on this device',
  other: 'played on the other device',
  none: 'not played on any device yet',
};

/** What Join says about this device's own copy before replacing it (extras E4). */
export function ownCopyNote(name: string): string {
  return (
    `This device already has “${name}” as a campaign of its own. Joining deletes this device's copy (its heroes, ` +
    "sessions, journal and log) and stores the shared copy in its place. This can't be undone: to keep your copy, " +
    "export it or duplicate it on the Home page first. The pictures of your copy stay in this device's Gallery " +
    'until you remove the campaign.'
  );
}

export function bookRow({ book, state }: BookCheck): string {
  if (state === 'here') return `“${book.title}” · on this device`;
  if (state === 'missing') return `“${book.title}” isn't in this device's Library.`;
  return `This device's copy of “${book.title}” isn't the one this campaign uses.`;
}

function BackLink() {
  return (
    <Link to="/" className="inline-flex items-center gap-1 text-sm text-muted hover:text-text">
      <ArrowLeft className="size-4" aria-hidden /> Campaigns
    </Link>
  );
}

export function JoinScreen() {
  useDocumentTitle('Join a shared campaign');
  const [search, setSearch] = useSearchParams();
  // A link pasted on this page (rather than opened): the next field takes the focus.
  const [pasted, setPasted] = useState(false);
  const parts = joinPartsOf(search);
  return (
    <Page width="narrow">
      <PageHeader eyebrow={<BackLink />} title="Join a shared campaign" />
      {parts ? (
        <JoinCampaign key={`${parts.owner}/${parts.repo}/${parts.branch}`} parts={parts} takeFocus={pasted} />
      ) : (
        <JoinLinkField
          onLink={(link) => {
            setPasted(true);
            setSearch({ owner: link.owner, repo: link.repo, branch: link.branch }, { replace: true });
          }}
        />
      )}
    </Page>
  );
}

function JoinLinkField({ onLink }: { onLink: (parts: JoinParts) => void }) {
  const id = useId();
  const [text, setText] = useState('');
  return (
    <Card className="p-4 sm:p-6">
      <Field label="Join link" htmlFor={id} hint="Copied from the Share page on the other device.">
        <Input
          id={id}
          value={text}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-describedby={`${id}-hint`}
          onChange={(e) => {
            setText(e.target.value);
            const parts = parseJoinLink(e.target.value);
            if (parts) onLink(parts);
          }}
        />
      </Field>
    </Card>
  );
}

function JoinCampaign({ parts, takeFocus }: { parts: JoinParts; takeFocus: boolean }) {
  const id = useId();
  const sharedRepo = useSettings((s) => s.sharedRepo);
  const saved = savedToken(parts, sharedRepo);
  const [token, setToken] = useState('');
  // The saved token failed a lookup: the field shows, so a new one can replace it.
  const [askToken, setAskToken] = useState(false);
  const [looking, setLooking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [preview, setPreview] = useState<JoinPreview | null>(null);
  const tokenField = useRef<HTMLDivElement>(null);
  const lookUpButton = useRef<HTMLButtonElement>(null);
  const showToken = !saved || askToken;
  const switchFrom = repoSwitchFrom(parts, sharedRepo);
  const repoName = `${parts.owner}/${parts.repo}`;

  useEffect(() => {
    if (!takeFocus) return;
    const input = tokenField.current?.querySelector('input');
    if (input) input.focus();
    else lookUpButton.current?.focus();
    // On arrival only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lookUp = async () => {
    const typed = token.trim();
    const repo = { owner: parts.owner, repo: parts.repo, token: typed || saved };
    setLooking(true);
    setFailure(null);
    try {
      const next = await joinPreview(repo, parts.branch);
      // The token is kept once it works (this also makes this repository the device's shared one).
      if (typed && typed !== saved) useSettings.getState().setSharedRepo(repo);
      setPreview(next);
      setToken('');
      setAskToken(false);
    } catch (error) {
      setFailure(errorMessage(error, 'Could not look up the campaign.'));
      if (!typed) setAskToken(true);
    } finally {
      setLooking(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Card className="flex flex-col gap-4 p-4 sm:p-6">
        <p className="text-sm">Repository: {repoName}</p>
        {showToken && (
          <div ref={tokenField}>
            <SharedTokenField id={`${id}-token`} owner={parts.owner} repo={parts.repo} value={token} onChange={setToken} />
          </div>
        )}
        {switchFrom && <RepoSwitchNote from={switchFrom} to={parts} verb="Joining" />}
        {failure && (
          <p role="alert" className="text-sm text-danger">
            {failure}
          </p>
        )}
        <div>
          <Button
            ref={lookUpButton}
            icon={<Search className="size-4" aria-hidden />}
            loading={looking}
            disabled={!saved && !token.trim()}
            onClick={() => void lookUp()}
          >
            Look up the campaign
          </Button>
        </div>
      </Card>
      {preview && (
        // A newer head starts the choice afresh (its seats may have changed), and so does an own copy found since.
        <JoinPreviewView
          key={`${preview.commit}:${preview.existing}`}
          preview={preview}
          checking={looking}
          onCheckAgain={() => void lookUp()}
        />
      )}
    </div>
  );
}

function JoinPreviewView({
  preview,
  checking,
  onCheckAgain,
}: {
  preview: JoinPreview;
  checking: boolean;
  onCheckAgain: () => void;
}) {
  const navigate = useNavigate();
  const me = deviceId();
  const noteId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [choice, setChoice] = useState<Choice | null>(null);
  // A hero played on the other device, waiting for "Play … here instead?".
  const [confirming, setConfirming] = useState<{ id: string; name: string } | null>(null);
  const [joining, setJoining] = useState(false);
  const [joinFailure, setJoinFailure] = useState<string | null>(null);
  // The shared copy stored by this page already (a seat that failed after it can be tried again).
  const [joinedId, setJoinedId] = useState<string | null>(null);
  // Consent to replace this device's own copy of the campaign (extras E4).
  const [replaceOwn, setReplaceOwn] = useState(false);
  const { file } = preview;
  const own = preview.existing === 'solo';
  const booksMissing = preview.books.some((check) => check.state !== 'here');
  const seatedHere = Object.keys(file.seats).includes(me);
  const canBuild = file.heroes.length < 2 && !seatedHere;
  const live = file.live !== null;

  useEffect(() => {
    heading.current?.focus();
  }, []);

  const pick = (value: string) => {
    setJoinFailure(null);
    if (value === BUILD) {
      setChoice({ kind: 'build' });
      return;
    }
    const hero = file.heroes.find((h) => h.id === value);
    if (!hero) return;
    if (placeOf(preview, hero.id, me) === 'other') setConfirming(hero);
    else setChoice({ kind: 'hero', hero: hero.id, replace: false });
  };

  const join = async () => {
    if (!choice || joining) return;
    setJoining(true);
    setJoinFailure(null);
    try {
      const campaignId =
        preview.existing === 'shared'
          ? file.campaignId
          : (joinedId ?? (await (own ? completeJoin(preview, { replaceOwn: true }) : completeJoin(preview))));
      setJoinedId(campaignId);
      if (choice.kind === 'build') {
        navigate(`/campaign/${campaignId}/character?seat=2&join=1`);
        return;
      }
      await claimSeat(campaignId, { hero: choice.hero, replace: choice.replace });
      navigate(`/play/${campaignId}`);
    } catch (error) {
      setJoinFailure(errorMessage(error, 'Could not join the campaign.'));
      setJoining(false);
    }
  };

  const value = choice === null ? '' : choice.kind === 'build' ? BUILD : choice.hero;
  const ready = choice !== null && (!own || replaceOwn || joinedId !== null) && !booksMissing && !(choice.kind === 'build' && live);

  return (
    <Card className="flex flex-col gap-5 p-4 sm:p-6">
      <div className="flex flex-col gap-2">
        <h2 ref={heading} tabIndex={-1} className="font-display text-lg font-semibold tracking-wide focus:outline-none">
          {file.name}
        </h2>
        <ul aria-label="Heroes" className="flex flex-col gap-1 text-sm">
          {file.heroes.map((hero) => (
            <li key={hero.id} className="flex items-center gap-2">
              <Users className="size-4 shrink-0 text-muted" aria-hidden />
              <span>
                <span className="font-medium">{hero.name}</span> · {PLACE_WORDS[placeOf(preview, hero.id, me)]}
              </span>
            </li>
          ))}
        </ul>
      </div>

      {preview.books.length > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Books</h3>
          <ul aria-label="Books" className="flex list-disc flex-col gap-1 pl-5 text-sm marker:text-muted">
            {preview.books.map((check) => (
              <li key={check.book.id} className={check.state === 'here' ? undefined : 'text-danger'}>
                {bookRow(check)}
              </li>
            ))}
          </ul>
          {booksMissing && (
            <>
              <p className="text-sm text-muted">
                On the device that has the book: Library → the book → ⋯ → Download book data. Bring the file to this
                device yourself and import it in the Library. Book text never goes to GitHub: each device fills it in
                from its own Library.
              </p>
              <div>
                <Button size="sm" loading={checking} onClick={onCheckAgain}>
                  Check again
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {/* An own copy not yet replaced: Join asks first (extras E4). */}
      {own && joinedId === null && (
        <div className="flex flex-col gap-3 rounded-xl border border-gold/30 bg-gold-soft/40 px-3 py-3 text-sm">
          <p id={noteId}>{ownCopyNote(preview.localName ?? file.name)}</p>
          <label className={cn('flex cursor-pointer items-start gap-2.5 font-medium max-sm:items-center pointer-coarse:items-center', TOUCH)}>
            <input
              type="checkbox"
              checked={replaceOwn}
              // Join reads the consent once, when pressed: unticking couldn't stop a replace that has started.
              disabled={joining}
              onChange={(e) => setReplaceOwn(e.target.checked)}
              aria-describedby={noteId}
              className="mt-0.5 size-4 accent-[var(--accent)]"
            />
            <span>Replace this device's copy</span>
          </label>
        </div>
      )}
      {preview.existing === 'shared' && (
        <p className="text-sm">You've joined this campaign on this device. Pick the hero you play here.</p>
      )}
      <OptionCards
        legend="Which hero do you play on this device?"
        value={value}
        onChange={pick}
        options={[
          ...file.heroes.map((hero) => ({
            value: hero.id,
            label: `Play ${hero.name} here`,
            description: placeOf(preview, hero.id, me) === 'other' ? `${hero.name} is played on the other device.` : undefined,
          })),
          ...(canBuild
            ? [
                {
                  value: BUILD,
                  label: 'Build a new hero',
                  disabled: live,
                  description: live ? 'Wait for the session to end: a new hero joins between sessions.' : undefined,
                },
              ]
            : []),
        ]}
      />

      {joinFailure && (
        <p role="alert" className="text-sm text-danger">
          {joinFailure}
        </p>
      )}
      <div>
        <Button variant="primary" loading={joining} disabled={!ready} onClick={() => void join()}>
          Join
        </Button>
      </div>

      <Dialog
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        size="sm"
        title={confirming ? `Play ${confirming.name} here instead?` : ''}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (confirming) setChoice({ kind: 'hero', hero: confirming.id, replace: true });
                setConfirming(null);
              }}
            >
              {confirming ? `Play ${confirming.name} here` : ''}
            </Button>
          </>
        }
      >
        {confirming && (
          <p className="text-sm">
            The other device stops playing {confirming.name} until its player joins again. (If this device's data was
            cleared, that other device was this one.)
          </p>
        )}
      </Dialog>
    </Card>
  );
}
