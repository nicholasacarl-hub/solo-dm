/**
 * A shared campaign's status for its Home card (extras E1): this device's record at once, then a look at the
 * branch's head on GitHub (GETs only, never stored) when Home opens, the window gets focus or the tab comes back, at
 * most every 30 s per campaign unless this device's token or repository changed. Null for a campaign that isn't
 * shared here (or whose record is damaged): no listener, no request.
 */
import { useEffect, useReducer, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { getSettings, useSettings } from '@/state/settingsStore';
import { UnreadableShare } from '@/storage/party/bookRuns';
import type { ForeignHead, HeadFile } from '@/storage/party/format';
import { ShareHttpError } from '@/storage/party/githubLog';
import { peekHead } from '@/storage/party/share';
import { deviceId, readShare, type ShareRecord } from '@/storage/party/shareState';
import type { SharedRepoSettings } from '@/types';
import { cardStatus, type CardStatus } from './cardStatus';
import { savedToken } from './TokenField';

/** After a look ends, focus or a return to the tab looks again only this much later. */
export const LOOK_GAP_MS = 30_000;

/** What this tab last saw of a shared campaign's branch: memory only, never stored or sent. */
interface Look {
  /** When the look ended (a failed look counts; an aborted one is never kept). */
  at: number;
  /** The shared repository setting it used: another one (a new token, another tab's save) looks at once. */
  repo: SharedRepoSettings | null;
  /** The newest head a look found, or null. */
  head: { commit: string; file: HeadFile | ForeignHead } | null;
  /** The look found no branch this token can see, was refused (token or access) or found a head it can't read. */
  failed: boolean;
}

/** Finished looks only: a look in flight writes nothing here until it ends, and an aborted one never does. */
const looks = new Map<string, Look>();

/** Forget every look (tests). */
export function forgetLooks(): void {
  looks.clear();
}

/** `file` is newer than `than`: a head of another format always is; else a higher seq. */
function isNewer(file: HeadFile | ForeignHead, than: HeadFile | ForeignHead): boolean {
  if (file.format !== 1) return than.format === 1;
  return than.format === 1 && (file as HeadFile).seq > (than as HeadFile).seq;
}

/** The same shared repository setting: Settings build a new object on every save, so the values are compared. */
function sameSetting(a: SharedRepoSettings | null, b: SharedRepoSettings | null): boolean {
  return a === b || (a !== null && b !== null && a.owner === b.owner && a.repo === b.repo && a.token === b.token);
}

/** One look: the new Look, or null when it was aborted. Never writes the record or IndexedDB. */
async function lookAt(campaignId: string, repo: SharedRepoSettings | null, signal: AbortSignal): Promise<Look | null> {
  const before = looks.get(campaignId);
  // A failure seen with another token says nothing about this one.
  const failed = before !== undefined && sameSetting(before.repo, repo) && before.failed;
  const next: Look = { at: 0, repo, head: before?.head ?? null, failed };
  try {
    const record = readShare(campaignId);
    if (record) {
      // Poll against the newest head this tab knows of, so a quiet branch answers 304.
      const known = next.head && isNewer(next.head.file, record.file) ? next.head : null;
      const peeked = await peekHead(campaignId, { ...getSettings(), sharedRepo: repo }, known?.commit ?? record.head, signal);
      // No branch this token can see (a token without this repository, a removed member, a deleted branch) fails.
      next.failed = peeked.kind === 'noRepo' || peeked.kind === 'none';
      // A lagging answer can show an older head: only a newer one replaces what this tab knows.
      if (peeked.kind === 'head' && isNewer(peeked.file, known?.file ?? record.file)) {
        next.head = { commit: peeked.commit, file: peeked.file };
      }
    }
  } catch (error) {
    if (signal.aborted) return null;
    // Offline, a rate limit or GitHub's own trouble keeps what this tab knew; a refusal or a bad head is shown.
    const refused = error instanceof ShareHttpError && (error.failure === 'token' || error.failure === 'access');
    if (refused || error instanceof UnreadableShare) next.failed = true;
  }
  next.at = Date.now();
  looks.set(campaignId, next);
  return next;
}

export function useCardStatus(campaignId: string, record: ShareRecord | null): CardStatus | null {
  // Field by field: a save of another setting, here or in another tab, is no new repository.
  const sharedRepo = useSettings(useShallow((s) => s.sharedRepo));
  const [look, setLook] = useState<Look | undefined>(() => looks.get(campaignId));
  // Focus or a return re-reads this device's record (CampaignCard reads it at render), even with no look sent.
  const [, reread] = useReducer((n: number) => n + 1, 0);
  const shared = record !== null;
  const missing = record !== null && savedToken(record, sharedRepo) === '';

  useEffect(() => {
    if (!shared || missing) return;
    let running: AbortController | null = null;
    const lookNow = () => {
      const last = looks.get(campaignId);
      if (running || (last && sameSetting(last.repo, sharedRepo) && Date.now() - last.at < LOOK_GAP_MS)) return;
      const controller = new AbortController();
      running = controller;
      void lookAt(campaignId, sharedRepo, controller.signal).then((next) => {
        if (running === controller) running = null;
        if (next) setLook(next);
      });
    };
    const onFocus = () => {
      reread();
      lookNow();
    };
    const whenShown = () => {
      if (document.visibilityState !== 'hidden') onFocus();
    };
    lookNow();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', whenShown);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', whenShown);
      // Leaving Home (Continue) frees githubLog's queue for the table's first requests.
      running?.abort();
    };
  }, [campaignId, shared, missing, sharedRepo]);

  if (!record) return null;
  const head = look?.head && isNewer(look.head.file, record.file) ? look.head.file : record.file;
  return cardStatus({ head, record, me: deviceId(), failed: missing || (look?.failed ?? false) });
}
