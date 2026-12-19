/**
 * Route #/play/:id — the table. Claims the campaign for this tab (one tab at a time may play a
 * campaign), loads it (and unloads it on the way out), sends players without a character to the
 * builder, and asks the DM to begin or resume the session once. A shared campaign (C11) also opens its shared table,
 * and its arrival only finishes this device's own unfinished turn, once the table's first look at GitHub is done.
 */
import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { AppWindow, BookX } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { dm } from '@/dm';
import { awaitingSecondHero } from '@/engine/party';
import { useGame, whenPersisted } from '@/state/gameStore';
import { closeSharedTable, onShareNotice, onTurnLost, openSharedTable, takeWordsBack, useShare } from '@/state/shareStore';
import { acquireCampaignLock, type CampaignLock } from '@/storage';
import { isSharedCampaign } from '@/storage/party/shareState';
import { toast } from '@/ui/components/toast';
import { Button, EmptyState, Spinner } from '@/ui/components/ui';
import { runDm, waitForDmIdle } from '@/ui/play/dmStatus';
import { errorMessage } from '@/ui/play/format';
import { PlayTable } from '@/ui/play/PlayTable';
import { usePlayView } from '@/ui/play/playView';
import { watchSeen } from '@/ui/play/share/newSince';
import { useDocumentTitle } from '@/ui/shell/Page';

/** dm.isBusy() as a safe boolean for effects (an effect has nowhere useful to throw to). */
function dmIsBusy(): boolean {
  try {
    return dm.isBusy();
  } catch {
    return false;
  }
}

/** Leaving the table mid-turn: stop the DM so it doesn't keep writing to an unloaded campaign. */
function stopDm(): void {
  try {
    if (dm.isBusy()) dm.cancel();
  } catch {
    // Nothing to stop.
  }
}

/**
 * Resolve once dm.isBusy() is false (true) or the deadline passes (false). Waits on the store's
 * reactive phase, re-checking the controller in case the two briefly disagree.
 */
async function whenDmIdle(timeoutMs: number, isCancelled: () => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (dmIsBusy()) {
    if (isCancelled() || Date.now() >= deadline) return false;
    await waitForDmIdle(Math.min(1000, deadline - Date.now()));
    if (dmIsBusy()) await new Promise((resolve) => window.setTimeout(resolve, 200));
  }
  return !isCancelled();
}

/**
 * Call dm.beginOrResume() once per arrival at the table (StrictMode-safe), after any in-flight DM
 * work. `arrival` names one: the campaign id, plus a counter that moves when this tab takes the
 * campaign back from another tab (which may have ended or started a session meanwhile). A shared campaign's arrival
 * (`shared`) is `beginOrResume({ arrival: true })`: it never starts a session or a reply (B3).
 */
function useBeginOrResume(arrival: string | null, shared: boolean): void {
  const begunFor = useRef<string | null>(null);
  useEffect(() => {
    if (!arrival || begunFor.current === arrival) return;
    let cancelled = false;
    void (async () => {
      if (!(await whenDmIdle(30_000, () => cancelled)) || begunFor.current === arrival) return;
      // Marked only when the call is made, so a cancelled wait (unmount, reload) can try again.
      begunFor.current = arrival;
      try {
        await (shared ? dm.beginOrResume({ arrival: true }) : dm.beginOrResume());
      } catch (err) {
        // Let a later render try again (e.g. the campaign was mid-reload), unless we've left.
        if (begunFor.current === arrival) begunFor.current = null;
        if (!cancelled) await runDm(() => Promise.reject(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [arrival, shared]);
}

/**
 * The shared table's listeners (C11): another device took the turn this one was running (stop the run and wait for
 * it), the notices of a lost move, whose words go back in the message box, and what this device's player has seen of
 * the story (extras E2). Returns the unsubscribe.
 */
function listenToTable(campaignId: string): () => void {
  const stopSeen = watchSeen(campaignId);
  const stopLost = onTurnLost(async () => {
    dm.abandonTurn();
    await whenDmIdle(30_000, () => false);
  });
  const stopNotices = onShareNotice((notice) => {
    toast.error(notice.text);
    if (!notice.wordsBack) return;
    const words = takeWordsBack();
    if (words) usePlayView.getState().appendToDraft(words);
  });
  return () => {
    stopSeen();
    stopLost();
    stopNotices();
  };
}

/** While a move of this device is still on its way to GitHub, the browser asks before the page closes. */
function useLeaveGuard(campaignId: string | undefined): void {
  const sending = useShare((v) => v.campaignId !== null && v.campaignId === campaignId && (v.publishing || v.unsent));
  useEffect(() => {
    if (!sending) return;
    const ask = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Older browsers ask only when the event's returnValue is set.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [sending]);
}

/** Used when locking itself fails: playing on beats locking the player out of their campaign. */
const UNLOCKED: CampaignLock = { release: () => {}, lost: new Promise<void>(() => {}) };

/**
 * Whether this tab may play the campaign: 'waiting' for the lock, 'held', 'elsewhere' (another
 * tab had it open first) or 'taken' (another tab took it over from this one).
 */
type Access = 'waiting' | 'held' | 'elsewhere' | 'taken';

export function PlayScreen() {
  const { id } = useParams<{ id: string }>();
  const { storeCampaignId, loadedId, name, sessionNumber, hasCharacter, loading, loadError } = useGame(
    useShallow((s) => ({
      storeCampaignId: s.campaignId,
      loadedId: s.campaign?.id ?? null,
      name: s.campaign?.name ?? null,
      sessionNumber: s.activeSession?.number ?? null,
      hasCharacter: Boolean(s.campaign?.characterId) && s.character !== null,
      loading: s.loading,
      loadError: s.loadError,
    })),
  );
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  // The id whose load THIS screen started has finished. The store may already hold the campaign
  // (the builder leaves it loaded), but the DM must not start until our own reload settles —
  // otherwise the reload replaces the store's state in the middle of the session's opening.
  const [readyId, setReadyId] = useState<string | null>(null);
  const [access, setAccess] = useState<{ id: string; state: Access } | null>(null);
  // "Use this tab instead": the next claim of this id takes the campaign over from the other tab.
  const takeOverId = useRef<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!id) return;
    let active = true;
    const steal = takeOverId.current === id;
    takeOverId.current = null;
    // Claim the campaign before reading it: a second tab must never load it, start the DM or write.
    // (Holders in one tab share the lock, so a StrictMode remount doesn't lock itself out.)
    const claim = acquireCampaignLock(id, steal ? { steal: true } : undefined).catch((err: unknown) => {
      console.error('[PlayScreen] Could not claim the campaign for this tab:', err);
      return UNLOCKED;
    });
    // A shared campaign's table, open here from its load until the way out (its listeners with it).
    let table: (() => void) | null = null;
    const closeTable = () => {
      if (!table) return;
      table();
      table = null;
      closeSharedTable();
    };
    claim
      .then((lock) => {
        if (!active) return;
        if (!lock) {
          // Not even a copy the builder left loaded may be written from here.
          useGame.getState().unloadCampaign();
          setAccess({ id, state: 'elsewhere' });
          return;
        }
        setAccess({ id, state: 'held' });
        // Another tab took over: stop the DM and step back before this tab writes anything else.
        void lock.lost.then(() => {
          if (!active) return;
          closeTable();
          stopDm();
          useGame.getState().unloadCampaign();
          setReadyId(null);
          setAccess({ id, state: 'taken' });
        });
        return useGame
          .getState()
          .loadCampaign(id)
          .then(() => {
            if (!active) return;
            // Opened before the table shows, so the table never shows a shared campaign as one of this device's own.
            if (isSharedCampaign(id)) {
              table = listenToTable(id);
              openSharedTable(id);
            }
            setReadyId(id);
          });
      })
      .catch((err: unknown) => setFailure({ id, message: errorMessage(err) }));
    return () => {
      active = false;
      setReadyId(null);
      closeTable();
      stopDm();
      useGame.getState().unloadCampaign();
      // Let go once this tab's last writes are saved, so a tab that takes over reads all of them.
      void Promise.all([claim, whenPersisted(id)]).then(([lock]) => lock?.release());
    };
  }, [id, attempt]);

  const state = access && access.id === id ? access.state : 'waiting';
  const loaded = Boolean(id) && state === 'held' && readyId === id && loadedId === id && !loading;
  // A campaign waiting for its second hero starts no session ("Start without them" ends the wait).
  const waiting = useGame((s) => awaitingSecondHero(s.campaign) && s.activeSession === null);
  // A shared campaign arrives once its table's first look at GitHub is done (C11).
  const shared = useShare((v) => v.campaignId !== null && v.campaignId === id);
  const tableReady = useShare((v) => v.campaignId !== null && v.campaignId === id && v.ready);
  useBeginOrResume(loaded && hasCharacter && !waiting && id && (!shared || tableReady) ? `${id}#${attempt}` : null, shared);
  useLeaveGuard(id);

  const error =
    failure && failure.id === id ? failure.message : id && storeCampaignId === id && !loading ? loadError : null;
  const elsewhere = state === 'elsewhere' || state === 'taken';
  useDocumentTitle(
    error
      ? "Campaign couldn't be opened"
      : elsewhere
        ? 'Open in another tab'
        : loaded && name
          ? sessionNumber
            ? `${name} · Session ${sessionNumber}`
            : name
          : 'Opening the campaign',
  );

  if (!id) return <Navigate to="/" replace />;
  if (error) return <LoadFailed message={error} />;
  if (elsewhere) {
    const takeOver = () => {
      takeOverId.current = id;
      setAccess({ id, state: 'waiting' });
      setAttempt((n) => n + 1);
    };
    return <OpenElsewhere taken={state === 'taken'} onTakeOver={takeOver} />;
  }
  if (!loaded) return <Opening />;
  if (!hasCharacter) return <Navigate to={`/campaign/${id}/character`} replace />;
  return <PlayTable />;
}

function Opening() {
  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 bg-bg text-muted">
      <Spinner label="Opening the campaign" className="size-6!" />
      <p className="text-sm">Opening the campaign…</p>
    </div>
  );
}

/** Another tab has this campaign at the table: only one tab may play (and save) it at a time. */
function OpenElsewhere({ taken, onTakeOver }: { taken: boolean; onTakeOver: () => void }) {
  return (
    <main className="flex h-dvh items-center justify-center bg-bg px-4">
      <div className="flex max-w-md flex-col items-center gap-3 px-6 py-10 text-center">
        <AppWindow className="size-9 text-faint" aria-hidden />
        <h1 className="font-display text-base font-semibold">
          {taken ? 'This campaign moved to another tab' : 'This campaign is open in another tab'}
        </h1>
        <p role={taken ? 'alert' : undefined} className="max-w-sm text-sm text-muted">
          {taken
            ? 'You opened it in another tab, so this one stepped back.'
            : 'A campaign can be played in one tab at a time, so your saves never overwrite each other.'}{' '}
          Using this tab instead closes the table in the other one.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="primary" onClick={onTakeOver}>
            Use this tab instead
          </Button>
          <Link
            to="/"
            className="inline-flex h-10 items-center rounded-xl px-4 text-sm font-medium text-muted hover:bg-surface-2 hover:text-text"
          >
            Back to campaigns
          </Link>
        </div>
      </div>
    </main>
  );
}

function LoadFailed({ message }: { message: string }) {
  return (
    <div className="flex h-dvh items-center justify-center bg-bg px-4">
      <EmptyState
        icon={<BookX className="size-9" aria-hidden />}
        title="This campaign couldn't be opened"
        action={
          <Link
            to="/"
            className="inline-flex h-10 items-center rounded-xl bg-accent px-4 text-sm font-medium text-accent-ink hover:bg-accent-hover"
          >
            Back to campaigns
          </Link>
        }
      >
        <p role="alert">{message}</p>
      </EmptyState>
    </div>
  );
}
