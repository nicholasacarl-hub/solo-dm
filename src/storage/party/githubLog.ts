/**
 * Every request a shared campaign makes to its repository (docs/DESIGN.md, Two devices): the poll, reads at a commit,
 * commits with a compare-and-swap on the branch, and the read-the-ref rule that decides an unanswered ref update.
 * One serial queue per tab carries them all. Failures are told apart by status and headers only: no error body is read.
 */
import { GithubSyncError, readRepoInfo, repoPath, request, sharedRepoRefusal } from '../githubSync';
import { UnreadableShare } from './bookRuns';
import { HEAD_PATH, MAX_FILE_CHARS } from './format';

export interface RepoRef {
  owner: string;
  repo: string;
  token: string;
}

export type ShareFailure = 'offline' | 'token' | 'access' | 'rate' | 'exists' | 'empty' | 'server' | 'refused';

/**
 * A request that failed: what kind of failure, when to try again (rate; offline from a poll, its backoff) and the
 * status GitHub answered (refused: its status code).
 */
export class ShareHttpError extends Error {
  constructor(
    readonly failure: ShareFailure,
    message: string,
    readonly retryAt?: number,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface FileWrite {
  path: string;
  content: string;
}

export type CommitOutcome =
  | { kind: 'landed'; commit: string; tree: string }
  | { kind: 'lost'; head: string }
  | { kind: 'unknown' };

const SHA_MEDIA = 'application/vnd.github.sha';
const RAW_MEDIA = 'application/vnd.github.raw+json';
const TIMEOUT_MS = 30_000;
/** Files up to this long go inline in the tree; longer ones are sent as blobs first. */
const INLINE_MAX = 400_000;
/** Seconds between polls after network failures in a row. */
const POLL_BACKOFF = [5, 10, 20, 40, 60];
const SHA = /^[0-9a-f]{40,64}$/;

const enc = encodeURIComponent;

// ---------------------------------------------------------------------------
// The queue, the rate window and the backoff (this tab)
// ---------------------------------------------------------------------------

let queue: Promise<unknown> = Promise.resolve();
/** Nothing is sent before this (a rate limit's retryAt). */
let rateUntil = 0;
/** After a rate failure, writes are sent at least 1 s apart for the rest of the page's life. */
let spaceWrites = false;
let lastWriteAt = 0;
/** Polls that failed for the network in a row. */
let pollFailures = 0;
/** If-None-Match fails where the same poll without it works: twice in a row drops the header for good. */
let headerFallbacks = 0;
let headerDropped = false;

/** Forget the rate window, the backoff and a dropped header (tests, and two devices in one test process). */
export function resetGithubLog(): void {
  queue = Promise.resolve();
  rateUntil = 0;
  spaceWrites = false;
  lastWriteAt = 0;
  pollFailures = 0;
  headerFallbacks = 0;
  headerDropped = false;
}

function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const offline = () => new ShareHttpError('offline', "GitHub can't be reached from this device right now.");
const rateError = (until: number, status?: number) =>
  new ShareHttpError('rate', 'GitHub asked Solo DM to wait before sending more.', until, status);

function startRate(until: number): void {
  rateUntil = Math.max(rateUntil, until);
  spaceWrites = true;
}

interface Answer {
  status: number;
  headers: Headers;
  /** The body of a 2xx answer ('' otherwise: error bodies are never read). */
  text: string;
}

interface Send {
  method?: 'GET' | 'POST' | 'PATCH';
  body?: unknown;
  accept?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** One request through the queue; the 30 s timeout covers its body. Throws ShareHttpError or the caller's abort. */
function send(r: RepoRef, path: string, opts: Send = {}): Promise<Answer> {
  return enqueue(async () => {
    const { signal } = opts;
    const write = (opts.method ?? 'GET') !== 'GET';
    signal?.throwIfAborted();
    if (rateUntil > Date.now()) throw rateError(rateUntil);
    if (write && spaceWrites) {
      const wait = lastWriteAt + 1000 - Date.now();
      if (wait > 0) await sleep(wait, signal);
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw offline();
    if (write) lastWriteAt = Date.now();
    const stop = new AbortController();
    const abort = () => stop.abort(signal?.reason);
    signal?.addEventListener('abort', abort);
    const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
    try {
      const res = await request(r, path, { method: opts.method, body: opts.body, accept: opts.accept, headers: opts.headers, signal: stop.signal });
      const ok = res.status >= 200 && res.status < 300;
      if (!ok) void res.body?.cancel().catch(() => undefined);
      return { status: res.status, headers: res.headers, text: ok ? await res.text() : '' };
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw offline();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  });
}

/** A rate limit's retryAt from the headers (null: not a rate limit), kept between 5 s and 1 hour from now. */
function rateLimitedUntil(answer: Answer): number | null {
  const { headers, status } = answer;
  const retryAfter = headers.get('retry-after');
  if (retryAfter === null && headers.get('x-ratelimit-remaining') !== '0' && status !== 429) return null;
  const now = Date.now();
  const seconds = retryAfter === null ? Number.NaN : Number(retryAfter);
  const reset = Number(headers.get('x-ratelimit-reset') ?? Number.NaN);
  // The reset time is GitHub's clock (epoch seconds).
  const at = Number.isFinite(seconds) ? now + seconds * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 : now + 60_000;
  return Math.min(Math.max(at, now + 5_000), now + 3_600_000);
}

/** A failed answer as the error it means. A write's plain 403 checks the repository at once. */
async function failed(r: RepoRef, answer: Answer, write: boolean): Promise<never> {
  const { status } = answer;
  if (status === 401) throw new ShareHttpError('token', "GitHub refused this device's token (401).", undefined, status);
  if (status === 409) throw new ShareHttpError('empty', 'The shared repository has no commits yet (409).', undefined, status);
  if (status >= 500) throw new ShareHttpError('server', `GitHub had a problem (${status}).`, undefined, status);
  if (status === 403 || status === 429) {
    const until = rateLimitedUntil(answer);
    if (until !== null) {
      startRate(until);
      throw rateError(until, status);
    }
    if (!write) throw new ShareHttpError('access', "GitHub doesn't let this token read the shared repository (403).", undefined, status);
    // The repository check's failure when it fails, else a secondary rate limit.
    await checkRepo(r);
    const retryAt = Date.now() + 60_000;
    startRate(retryAt);
    throw rateError(retryAt, status);
  }
  if (write) throw new ShareHttpError('refused', `GitHub refused a change from this device (${status}).`, undefined, status);
  if (status === 404) throw new ShareHttpError('access', "GitHub doesn't show this token the shared repository (404).", undefined, status);
  throw new ShareHttpError('server', `GitHub answered ${status}.`, undefined, status);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ShareHttpError('server', "GitHub sent an answer Solo DM couldn't read.");
  }
}

/** The sha at `path` of a JSON answer (`['object', 'sha']`), or a 'server' failure. */
function shaIn(text: string, ...path: string[]): string {
  let value = parseJson(text);
  for (const key of path) value = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  if (typeof value !== 'string' || !SHA.test(value)) throw new ShareHttpError('server', "GitHub sent an answer Solo DM couldn't read.");
  return value;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The repository check (openSharedRepo's: it exists, is private and lets this token push), sent like every request
 * here: in the queue, inside the rate window, with the timeout. Throws ShareHttpError, or GithubSyncError with
 * openSharedRepo's words for a repository that isn't private or a token that can't push.
 */
export async function checkRepo(r: RepoRef): Promise<void> {
  const answer = await send(r, repoPath(r));
  if (answer.status !== 200) return failed(r, answer, false);
  const refusal = sharedRepoRefusal(readRepoInfo(parseJson(answer.text)));
  if (refusal) throw new GithubSyncError(refusal);
}

const isOffline = (error: unknown) => error instanceof ShareHttpError && error.failure === 'offline';

/** The branch's head commit, or 'same' when it is still `known`; null when the branch isn't there. */
export async function pollHead(r: RepoRef, branch: string, known: string | null, signal?: AbortSignal): Promise<string | 'same' | null> {
  const path = `${repoPath(r)}/commits/${enc(branch)}`;
  let answer: Answer;
  try {
    if (known !== null && !headerDropped) {
      try {
        answer = await send(r, path, { accept: SHA_MEDIA, headers: { 'If-None-Match': `"${known}"` }, signal });
        headerFallbacks = 0;
      } catch (error) {
        if (!isOffline(error)) throw error;
        // Some browsers refuse If-None-Match before sending: the same poll without it.
        answer = await send(r, path, { accept: SHA_MEDIA, signal });
        headerFallbacks += 1;
        if (headerFallbacks >= 2) headerDropped = true;
      }
    } else answer = await send(r, path, { accept: SHA_MEDIA, signal });
  } catch (error) {
    if (!isOffline(error)) throw error;
    pollFailures += 1;
    const wait = POLL_BACKOFF[Math.min(pollFailures, POLL_BACKOFF.length) - 1];
    throw new ShareHttpError('offline', (error as Error).message, Date.now() + wait * 1000);
  }
  pollFailures = 0;
  if (answer.status === 304) return 'same';
  if (answer.status === 404 || answer.status === 422) return null;
  if (answer.status !== 200) return failed(r, answer, false);
  const sha = answer.text.trim();
  if (!SHA.test(sha)) throw new ShareHttpError('server', "GitHub sent an answer Solo DM couldn't read.");
  return sha === known ? 'same' : sha;
}

/** A file's text at a commit; null when the file isn't there (after the retries below). */
export async function readFileAt(r: RepoRef, commit: string, path: string, signal?: AbortSignal): Promise<string | null> {
  const url = `${repoPath(r)}/contents/${path.split('/').map(enc).join('/')}?ref=${enc(commit)}`;
  // A new commit can take a moment to be readable: a 404 is tried again after 0.5, 1 and 2 seconds.
  for (let attempt = 0; ; attempt += 1) {
    const answer = await send(r, url, { accept: RAW_MEDIA, signal });
    if (answer.status === 200) {
      if (answer.text.length > MAX_FILE_CHARS) throw new UnreadableShare(`${path} is too long.`);
      return answer.text;
    }
    if (answer.status !== 404) return failed(r, answer, false);
    if (attempt === 3) return null;
    await sleep(500 * 2 ** attempt, signal);
  }
}

/** A commit's root tree: `GET /git/commits/{sha}` → `tree.sha`. */
export async function treeOf(r: RepoRef, commit: string): Promise<string> {
  const answer = await send(r, `${repoPath(r)}/git/commits/${enc(commit)}`);
  if (answer.status !== 200) return failed(r, answer, false);
  return shaIn(answer.text, 'tree', 'sha');
}

/** The branch's commit as the ref reads it, or null when the branch isn't there. */
async function readRef(r: RepoRef, branch: string): Promise<string | null> {
  const answer = await send(r, `${repoPath(r)}/git/ref/heads/${enc(branch)}`);
  if (answer.status === 404) return null;
  if (answer.status !== 200) return failed(r, answer, false);
  return shaIn(answer.text, 'object', 'sha');
}

/** head.json's seq at a commit (read leniently: only the number counts here), or null. */
async function seqAt(r: RepoRef, commit: string): Promise<number | null> {
  const text = await readFileAt(r, commit, HEAD_PATH);
  if (text === null) return null;
  const head = parseJson(text);
  const seq = typeof head === 'object' && head !== null ? (head as Record<string, unknown>).seq : undefined;
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

/** The commit `back` commits before `head` on its history (one page of `GET /commits`), or null. */
async function commitBefore(r: RepoRef, head: string, back: number): Promise<string | null> {
  const page = Math.floor(back / 100) + 1;
  const answer = await send(r, `${repoPath(r)}/commits?sha=${enc(head)}&per_page=100&page=${page}`);
  if (answer.status !== 200) return failed(r, answer, false);
  const list = parseJson(answer.text);
  const entry: unknown = Array.isArray(list) ? list[back % 100] : undefined;
  const sha = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>).sha : undefined;
  return typeof sha === 'string' && SHA.test(sha) ? sha : null;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

type TreeEntry = { path: string; mode: '100644'; type: 'blob' } & ({ content: string } | { sha: string });

async function post(r: RepoRef, path: string, body: unknown, signal?: AbortSignal): Promise<Answer> {
  const answer = await send(r, `${repoPath(r)}${path}`, { method: 'POST', body, signal });
  if (answer.status !== 200 && answer.status !== 201) return failed(r, answer, true);
  return answer;
}

/** A blob, tree or commit made: its sha. */
async function postFor(r: RepoRef, path: string, body: unknown, signal?: AbortSignal): Promise<string> {
  return shaIn((await post(r, path, body, signal)).text, 'sha');
}

const blobOf = (r: RepoRef, content: string, signal?: AbortSignal) =>
  postFor(r, '/git/blobs', { content, encoding: 'utf-8' }, signal);

/** The tree of `files` over `base` (null: a root tree). A refused tree with inline files is sent once more as blobs. */
async function makeTree(r: RepoRef, files: readonly FileWrite[], base: string | null, signal?: AbortSignal): Promise<string> {
  const entries: TreeEntry[] = [];
  for (const { path, content } of files) {
    const blob = content.length <= INLINE_MAX ? null : await blobOf(r, content, signal);
    entries.push(blob === null ? { path, mode: '100644', type: 'blob', content } : { path, mode: '100644', type: 'blob', sha: blob });
  }
  const post = (tree: TreeEntry[]) => postFor(r, '/git/trees', base === null ? { tree } : { base_tree: base, tree }, signal);
  try {
    return await post(entries);
  } catch (error) {
    const inline = entries.some((entry) => 'content' in entry);
    if (!(error instanceof ShareHttpError && error.failure === 'refused') || !inline) throw error;
    // In case the inline content was too long for GitHub: every file as a blob.
    const blobs: TreeEntry[] = [];
    for (const entry of entries) {
      blobs.push('content' in entry ? { path: entry.path, mode: '100644', type: 'blob', sha: await blobOf(r, entry.content, signal) } : entry);
    }
    return await post(blobs);
  }
}

/** The ref update (compare-and-swap: force false). True when GitHub answered 200; never throws. */
async function moveRef(r: RepoRef, branch: string, commit: string): Promise<boolean> {
  try {
    const answer = await send(r, `${repoPath(r)}/git/refs/heads/${enc(branch)}`, { method: 'PATCH', body: { sha: commit, force: false } });
    if (answer.status === 403 || answer.status === 429) {
      const until = rateLimitedUntil(answer);
      if (until !== null) startRate(until);
    }
    return answer.status === 200;
  } catch {
    return false;
  }
}

type Decided = { kind: 'landed' } | { kind: 'lost'; head: string } | { kind: 'unknown' };

/**
 * The read-the-ref rule (A6): read the ref, send the same update again while it is the parent, else find the commit
 * at the new seq on the ref's history. A failed read or a try again waits 1 s × 2^attempt; after attempt 3: unknown.
 */
async function readTheRef(r: RepoRef, branch: string, target: { commit: string; parent: string; seq: number }): Promise<Decided> {
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    try {
      const ref = await readRef(r, branch);
      if (ref === target.commit) return { kind: 'landed' };
      if (ref === target.parent) {
        if (await moveRef(r, branch, target.commit)) return { kind: 'landed' };
      } else if (ref !== null) {
        // Every commit adds 1 to seq and the branch never merges: the commit at seq s is r − s commits back.
        const seq = await seqAt(r, ref);
        if (seq !== null && seq >= target.seq) {
          const found = await commitBefore(r, ref, seq - target.seq);
          if (found !== null) return found === target.commit ? { kind: 'landed' } : { kind: 'lost', head: ref };
        }
      }
    } catch {
      // A failed read counts as an attempt.
    }
    if (attempt < 3) await sleep(1000 * 2 ** attempt);
  }
  return { kind: 'unknown' };
}

/**
 * One commit on top of `parent` with `files` changed, then the ref moved to it only if the ref is still `parent`.
 * `onCommit` runs once the commit exists and before the ref update (the caller records it as pending). `seq` is the
 * new head.json's, for the read-the-ref rule.
 */
export async function commitFiles(
  r: RepoRef,
  branch: string,
  parent: { commit: string; tree: string },
  files: readonly FileWrite[],
  seq: number,
  message: string,
  onCommit: (commit: string, tree: string) => void,
  signal?: AbortSignal,
): Promise<CommitOutcome> {
  const tree = await makeTree(r, files, parent.tree, signal);
  const commit = await postFor(r, '/git/commits', { message, tree, parents: [parent.commit] }, signal);
  onCommit(commit, tree);
  // From here the commit is pending: it is decided whatever happens to `signal`.
  if (await moveRef(r, branch, commit)) return { kind: 'landed', commit, tree };
  const decided = await readTheRef(r, branch, { commit, parent: parent.commit, seq });
  if (decided.kind === 'landed') return { kind: 'landed', commit, tree };
  return decided;
}

/**
 * Decide a pending commit by the read-the-ref rule (the same ref update is sent again while the ref is its parent).
 */
export async function resolvePending(
  r: RepoRef,
  branch: string,
  pending: { commit: string; parent: string; seq: number },
): Promise<'landed' | 'lost' | 'unknown'> {
  return (await readTheRef(r, branch, pending)).kind;
}

/** Share: a root commit with `files`, and the branch pointing at it. Throws ShareHttpError ('exists', 'empty', …). */
export async function createBranch(r: RepoRef, branch: string, files: readonly FileWrite[], message: string): Promise<{ commit: string; tree: string }> {
  const tree = await makeTree(r, files, null);
  const commit = await postFor(r, '/git/commits', { message, tree, parents: [] });
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
    try {
      await post(r, '/git/refs', { ref: `refs/heads/${branch}`, sha: commit });
      return { commit, tree };
    } catch (error) {
      // Nothing can be read either while the token is refused or the rate window lasts.
      const hopeless = error instanceof ShareHttpError && (error.failure === 'token' || error.failure === 'rate');
      if (hopeless || error instanceof GithubSyncError) throw error;
    }
    // A failed or unanswered ref: whose commit the branch holds now decides.
    let ref: string | null;
    try {
      ref = await readRef(r, branch);
    } catch {
      continue;
    }
    if (ref === commit) return { commit, tree };
    if (ref !== null) throw new ShareHttpError('exists', 'This campaign already has a branch in the shared repository.');
  }
  throw offline();
}
