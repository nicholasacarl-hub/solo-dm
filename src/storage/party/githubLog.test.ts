import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeGithub, type FakeGithub } from '@/test/fakeGithub';
import { sharedHead } from '@/test/fixtures';
import { GithubSyncError, PUBLIC_REPO_ERROR, READ_ONLY_TOKEN_ERROR } from '../githubSync';
import { HEAD_PATH, STATE_PATH } from './format';
import {
  checkRepo,
  commitFiles,
  createBranch,
  pollHead,
  readFileAt,
  resetGithubLog,
  resolvePending,
  ShareHttpError,
  treeOf,
  type FileWrite,
} from './githubLog';

const r = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: 'github_pat_TEST_ONLY' };
const BRANCH = 'party-camp-1';
const REPO = '/repos/lantern-keepers/drowned-lantern';
const POLL = /^GET .*\/commits\/party-camp-1$/;
const REF_READ = /^GET .*\/git\/ref\/heads\/party-camp-1$/;
const PATCH = /^PATCH .*\/git\/refs\/heads\/party-camp-1$/;
const TREES = /^POST .*\/git\/trees$/;
const REPO_GET = /^GET \/repos\/lantern-keepers\/drowned-lantern$/;

type Failure = Parameters<FakeGithub['failNext']>[1];

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  at: number;
}

let fake: FakeGithub;
/** Every request with its body and the (fake) time it was sent. */
let calls: Call[];

function install(after?: (url: string) => void): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method: init?.method ?? 'GET', path: `${decodeURIComponent(url.pathname)}${url.search}`, body, at: Date.now() });
    const response = await fake.fetch(input, init);
    after?.(url.href);
    return response;
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_780_000_000_000);
  resetGithubLog();
  fake = createFakeGithub(r.owner, r.repo);
  calls = [];
  install();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const headText = (seq: number) => JSON.stringify(sharedHead({ seq }));
const headWrite = (seq: number): FileWrite[] => [{ path: HEAD_PATH, content: headText(seq) }];
const callsTo = (method: string, end: string) => calls.filter((c) => c.method === method && c.path.endsWith(end));

/** The branch as Share leaves it: head.json at seq 1 and a state file. */
function seedBranch(): string {
  return fake.push(BRANCH, { [HEAD_PATH]: headText(1), [STATE_PATH]: '{"kept":true}' });
}

async function parentOf(commit: string) {
  return { commit, tree: await treeOf(r, commit) };
}

describe('pollHead', () => {
  it('answers same on 304, the new head when it moved, and null without the branch', async () => {
    expect(await pollHead(r, BRANCH, null)).toBeNull();
    const seed = seedBranch();
    expect(await pollHead(r, BRANCH, null)).toBe(seed);
    expect(await pollHead(r, BRANCH, seed)).toBe('same');
    const poll = fake.requests.at(-1)!;
    expect(poll.path).toBe(`${REPO}/commits/${BRANCH}`);
    expect(poll.headers.accept).toBe('application/vnd.github.sha');
    expect(poll.headers['if-none-match']).toBe(`"${seed}"`);
    expect(poll.headers.authorization).toBe('Bearer github_pat_TEST_ONLY');
    const moved = fake.push(BRANCH, { [HEAD_PATH]: headText(2) });
    expect(await pollHead(r, BRANCH, seed)).toBe(moved);
    fake.failNext(POLL, { status: 422 });
    expect(await pollHead(r, BRANCH, moved)).toBeNull();
  });

  it('drops If-None-Match only after it failed twice in a row where the same poll without it worked', async () => {
    const seed = seedBranch();
    fake.failNext(POLL, 'network');
    expect(await pollHead(r, BRANCH, seed)).toBe('same');
    expect(await pollHead(r, BRANCH, seed)).toBe('same');
    fake.failNext(POLL, 'network');
    expect(await pollHead(r, BRANCH, seed)).toBe('same');
    fake.failNext(POLL, 'network');
    expect(await pollHead(r, BRANCH, seed)).toBe('same');
    expect(await pollHead(r, BRANCH, seed)).toBe('same');
    const withHeader = fake.requests.filter((q) => q.path.endsWith(`/commits/${BRANCH}`)).map((q) => 'if-none-match' in q.headers);
    expect(withHeader).toEqual([true, false, true, true, false, true, false, false]);
  });

  it('backs off 5, 10, 20, 40, then 60 s after network failures; an answer resets it', async () => {
    seedBranch();
    const waits: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      fake.failNext(POLL, 'network');
      const error = await pollHead(r, BRANCH, null).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ShareHttpError);
      expect(error).toMatchObject({ failure: 'offline' });
      waits.push(((error as ShareHttpError).retryAt ?? 0) - Date.now());
    }
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect(await pollHead(r, BRANCH, null)).toMatch(/^c0/);
    fake.failNext(POLL, 'network');
    await expect(pollHead(r, BRANCH, null)).rejects.toMatchObject({ failure: 'offline', retryAt: Date.now() + 5_000 });
  });
});

describe('reads', () => {
  it('reads a file at a commit, raw', async () => {
    const seed = seedBranch();
    expect(await readFileAt(r, seed, HEAD_PATH)).toBe(headText(1));
    const read = fake.requests.at(-1)!;
    expect(read.path).toBe(`${REPO}/contents/party/head.json?ref=${seed}`);
    expect(read.headers.accept).toBe('application/vnd.github.raw+json');
  });

  it("retries a read's 404 after 0.5, 1 and 2 s, then gives null", async () => {
    const seed = seedBranch();
    const missing = readFileAt(r, seed, 'party/turns/sess-1/2.json');
    await vi.advanceTimersByTimeAsync(3_500);
    expect(await missing).toBeNull();
    const reads = calls.filter((c) => c.path.includes('/contents/party/turns/sess-1/2.json'));
    expect(reads.map((c) => c.at - reads[0].at)).toEqual([0, 500, 1_500, 3_500]);
    fake.failNext(/^GET .*\/contents\//, { status: 404 });
    const late = readFileAt(r, seed, HEAD_PATH);
    await vi.advanceTimersByTimeAsync(500);
    expect(await late).toBe(headText(1));
  });

  it('tells failures apart by status alone', async () => {
    const seed = seedBranch();
    const cases: [Failure, string][] = [
      [{ status: 401 }, 'token'],
      [{ status: 403 }, 'access'],
      [{ status: 404 }, 'access'],
      [{ status: 409 }, 'empty'],
      [{ status: 500 }, 'server'],
      [{ status: 503 }, 'server'],
      ['network', 'offline'],
    ];
    for (const [how, failure] of cases) {
      fake.failNext(/^GET .*\/git\/commits\//, how);
      await expect(treeOf(r, seed)).rejects.toMatchObject({ failure });
    }
    expect(await treeOf(r, seed)).toMatch(/^7ee/);
  });

  it('sends nothing while the browser is offline', async () => {
    const seed = seedBranch();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const sent = calls.length;
    await expect(readFileAt(r, seed, HEAD_PATH)).rejects.toMatchObject({ failure: 'offline' });
    expect(calls).toHaveLength(sent);
  });
});

describe('commitFiles', () => {
  it('lands: tree over the parent tree, commit, onCommit, then the ref update', async () => {
    const seed = seedBranch();
    const parent = await parentOf(seed);
    const onCommit = vi.fn(() => {
      expect(callsTo('PATCH', `/git/refs/heads/${BRANCH}`)).toHaveLength(0);
      expect(fake.head(BRANCH)).toBe(seed);
    });
    const outcome = await commitFiles(r, BRANCH, parent, headWrite(2), 2, 'Mira Voss takes the turn', onCommit);
    const head = fake.head(BRANCH)!;
    expect(outcome).toEqual({ kind: 'landed', commit: head, tree: expect.stringMatching(/^7ee/) });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(head, outcome.kind === 'landed' ? outcome.tree : '');
    expect(fake.files(BRANCH)).toEqual({ [HEAD_PATH]: headText(2), [STATE_PATH]: '{"kept":true}' });
    const writes = calls.filter((c) => c.method !== 'GET');
    expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${REPO}/git/trees`,
      `POST ${REPO}/git/commits`,
      `PATCH ${REPO}/git/refs/heads/${BRANCH}`,
    ]);
    expect(writes[0].body).toEqual({
      base_tree: parent.tree,
      tree: [{ path: HEAD_PATH, mode: '100644', type: 'blob', content: headText(2) }],
    });
    expect(writes[1].body).toEqual({ message: 'Mira Voss takes the turn', tree: outcome.kind === 'landed' && outcome.tree, parents: [seed] });
    expect(writes[2].body).toEqual({ sha: head, force: false });
  });

  it('a ref update applied and then lost on the way back has landed', async () => {
    const parent = await parentOf(seedBranch());
    fake.failNext(PATCH, 'applied-then-network');
    const outcome = await commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined);
    expect(outcome).toMatchObject({ kind: 'landed', commit: fake.head(BRANCH) });
    expect(callsTo('PATCH', `/git/refs/heads/${BRANCH}`)).toHaveLength(1);
  });

  it('a refused ref update with the ref still the parent is sent again and lands', async () => {
    for (const status of [422, 502]) {
      const seed = seedBranch();
      const parent = await parentOf(seed);
      calls = [];
      fake.failNext(PATCH, { status });
      const outcome = await commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined);
      expect(outcome).toMatchObject({ kind: 'landed', commit: fake.head(BRANCH) });
      expect(callsTo('PATCH', `/git/refs/heads/${BRANCH}`)).toHaveLength(2);
      fake.setHead(BRANCH, null);
    }
  });

  it('a lagging ref read showing the parent sends the update again; its 422 waits, then the ref shows it landed', async () => {
    const parent = await parentOf(seedBranch());
    fake.failNext(PATCH, 'applied-then-network');
    fake.failNext(REF_READ, 'lag');
    const pending = commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = await pending;
    expect(outcome).toMatchObject({ kind: 'landed', commit: fake.head(BRANCH) });
    expect(callsTo('PATCH', `/git/refs/heads/${BRANCH}`)).toHaveLength(2);
    expect(callsTo('GET', `/git/ref/heads/${BRANCH}`)).toHaveLength(2);
  });

  it('the ref moved by another commit at the same seq: lost, with the head that won', async () => {
    const parent = await parentOf(seedBranch());
    let other = '';
    const outcome = await commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => {
      other = fake.push(BRANCH, { [HEAD_PATH]: headText(2) });
    });
    expect(outcome).toEqual({ kind: 'lost', head: other });
    expect(fake.head(BRANCH)).toBe(other);
  });

  it('four failed ref reads: unknown, and no second commit is built', async () => {
    const seed = seedBranch();
    const parent = await parentOf(seed);
    fake.failNext(PATCH, { status: 502 });
    for (let i = 0; i < 4; i += 1) fake.failNext(REF_READ, 'network');
    const pending = commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await pending).toEqual({ kind: 'unknown' });
    const reads = callsTo('GET', `/git/ref/heads/${BRANCH}`);
    expect(reads.map((c) => c.at - reads[0].at)).toEqual([0, 1_000, 3_000, 7_000]);
    expect(callsTo('POST', '/git/commits')).toHaveLength(1);
    expect(callsTo('POST', '/git/trees')).toHaveLength(1);
    expect(fake.head(BRANCH)).toBe(seed);
  });

  it('an aborted request rethrows the abort; after onCommit the signal no longer stops the commit', async () => {
    const seed = seedBranch();
    const parent = await parentOf(seed);
    const stopped = new AbortController();
    stopped.abort();
    const sent = calls.length;
    const error = await commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined, stopped.signal).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ShareHttpError);
    expect(error).toMatchObject({ name: 'AbortError' });
    await expect(pollHead(r, BRANCH, null, stopped.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(sent);

    const midway = new AbortController();
    const missing = readFileAt(r, seed, 'party/missing.json', midway.signal);
    const caught = missing.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100);
    midway.abort();
    const abortError = await caught;
    expect(abortError).not.toBeInstanceOf(ShareHttpError);
    expect(abortError).toMatchObject({ name: 'AbortError' });

    const late = new AbortController();
    const outcome = await commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => late.abort(), late.signal);
    expect(outcome).toMatchObject({ kind: 'landed', commit: fake.head(BRANCH) });
  });

  it('a file over 400,000 characters goes through git/blobs first; one of 400,000 goes inline', async () => {
    const parent = await parentOf(seedBranch());
    const big = 'x'.repeat(400_001);
    const edge = 'y'.repeat(400_000);
    const files = [
      { path: STATE_PATH, content: big },
      { path: 'party/turns/sess-1/1.json', content: edge },
      ...headWrite(2),
    ];
    const outcome = await commitFiles(r, BRANCH, parent, files, 2, 'A move', () => undefined);
    expect(outcome.kind).toBe('landed');
    const blobs = callsTo('POST', '/git/blobs');
    expect(blobs).toHaveLength(1);
    expect(blobs[0].body).toEqual({ content: big, encoding: 'utf-8' });
    const tree = callsTo('POST', '/git/trees')[0].body?.tree as Record<string, unknown>[];
    expect(tree.map((entry) => ('sha' in entry ? 'sha' : 'content'))).toEqual(['sha', 'content', 'content']);
    expect(fake.files(BRANCH)[STATE_PATH]).toBe(big);
    expect(fake.files(BRANCH)['party/turns/sess-1/1.json']).toBe(edge);
  });

  it("a write's 422 on git/trees is sent once more with every file as a blob", async () => {
    const parent = await parentOf(seedBranch());
    const files = [...headWrite(2), { path: STATE_PATH, content: '{}' }];
    fake.failNext(TREES, { status: 422 });
    const outcome = await commitFiles(r, BRANCH, parent, files, 2, 'A move', () => undefined);
    expect(outcome.kind).toBe('landed');
    expect(callsTo('POST', '/git/blobs')).toHaveLength(2);
    const trees = callsTo('POST', '/git/trees');
    expect(trees).toHaveLength(2);
    expect((trees[1].body?.tree as Record<string, unknown>[]).every((entry) => typeof entry.sha === 'string')).toBe(true);
    expect(fake.files(BRANCH)[HEAD_PATH]).toBe(headText(2));
  });

  it("a write's 422 on git/trees twice: refused, with nothing committed", async () => {
    const seed = seedBranch();
    const parent = await parentOf(seed);
    fake.failNext(TREES, { status: 422 });
    fake.failNext(TREES, { status: 422 });
    const onCommit = vi.fn();
    const error = await commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', onCommit).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShareHttpError);
    expect(error).toMatchObject({ failure: 'refused', status: 422 });
    expect(callsTo('POST', '/git/trees')).toHaveLength(2);
    expect(callsTo('POST', '/git/commits')).toHaveLength(0);
    expect(onCommit).not.toHaveBeenCalled();
    expect(fake.head(BRANCH)).toBe(seed);
  });
});

describe('resolvePending', () => {
  it('sends the update again while the ref is still the parent', async () => {
    const seed = seedBranch();
    const ours = fake.push(BRANCH, { [HEAD_PATH]: headText(2) });
    fake.setHead(BRANCH, seed);
    expect(await resolvePending(r, BRANCH, { commit: ours, parent: seed, seq: 2 })).toBe('landed');
    expect(fake.head(BRANCH)).toBe(ours);
  });

  it('finds our commit under one other commit, and under 150 (the second page)', async () => {
    const seed = seedBranch();
    const landed = await commitFiles(r, BRANCH, await parentOf(seed), headWrite(2), 2, 'A move', () => undefined);
    const ours = landed.kind === 'landed' ? landed.commit : '';
    fake.push(BRANCH, { [HEAD_PATH]: headText(3) });
    expect(await resolvePending(r, BRANCH, { commit: ours, parent: seed, seq: 2 })).toBe('landed');
    expect(calls.at(-1)?.path).toContain('per_page=100&page=1');
    for (let seq = 4; seq <= 152; seq += 1) fake.push(BRANCH, { [HEAD_PATH]: headText(seq) });
    expect(await resolvePending(r, BRANCH, { commit: ours, parent: seed, seq: 2 })).toBe('landed');
    expect(calls.at(-1)?.path).toContain('per_page=100&page=2');
  });

  it('finds another commit at our seq 150 commits back: lost', async () => {
    const seed = seedBranch();
    let ours = '';
    const outcome = await commitFiles(r, BRANCH, await parentOf(seed), headWrite(2), 2, 'A move', (commit) => {
      ours = commit;
      fake.push(BRANCH, { [HEAD_PATH]: headText(2) });
    });
    expect(outcome.kind).toBe('lost');
    for (let seq = 3; seq <= 152; seq += 1) fake.push(BRANCH, { [HEAD_PATH]: headText(seq) });
    expect(await resolvePending(r, BRANCH, { commit: ours, parent: seed, seq: 2 })).toBe('lost');
  });

  it("tries again when the head.json read is behind the new seq", async () => {
    const older = seedBranch();
    const parent = fake.push(BRANCH, { [HEAD_PATH]: headText(2) });
    const landed = await commitFiles(r, BRANCH, await parentOf(parent), headWrite(3), 3, 'A move', () => undefined);
    const ours = landed.kind === 'landed' ? landed.commit : '';
    fake.setHead(BRANCH, older);
    // The read at the older commit shows seq 1 < 3: the ref read lagged. The next one sees our commit.
    install((url) => {
      if (url.includes(`ref=${older}`)) fake.setHead(BRANCH, ours);
    });
    const decided = resolvePending(r, BRANCH, { commit: ours, parent, seq: 3 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await decided).toBe('landed');
    expect(callsTo('GET', `/git/ref/heads/${BRANCH}`)).toHaveLength(2);
    expect(calls.some((c) => c.path.includes(`/contents/party/head.json?ref=${older}`))).toBe(true);
  });
});

describe('rate limits', () => {
  it('fail fast until retry-after, then writes go at least 1 s apart', async () => {
    const seed = seedBranch();
    const parent = await parentOf(seed);
    const start = Date.now();
    fake.failNext(POLL, { status: 403, headers: { 'retry-after': '120', 'x-ratelimit-remaining': '0' } });
    await expect(pollHead(r, BRANCH, null)).rejects.toMatchObject({ failure: 'rate', retryAt: start + 120_000 });
    const sent = calls.length;
    await expect(readFileAt(r, seed, HEAD_PATH)).rejects.toMatchObject({ failure: 'rate', retryAt: start + 120_000 });
    await expect(commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined)).rejects.toMatchObject({ failure: 'rate' });
    expect(calls).toHaveLength(sent);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await readFileAt(r, seed, HEAD_PATH)).toBe(headText(1));
    const pending = commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined);
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await pending).kind).toBe('landed');
    const writes = calls.filter((c) => c.method !== 'GET');
    expect(writes.map((c) => c.method)).toEqual(['POST', 'POST', 'PATCH']);
    expect(writes.map((c) => c.at - writes[0].at)).toEqual([0, 1_000, 2_000]);
  });

  it('keeps the window between 5 s and 1 hour: retry-after, then the reset time, else 60 s', async () => {
    seedBranch();
    const reset = Math.floor(Date.now() / 1000) + 30;
    const cases: [number, Record<string, string>, number][] = [
      [403, { 'retry-after': '1' }, Date.now() + 5_000],
      [429, { 'retry-after': '99999' }, Date.now() + 3_600_000],
      [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, reset * 1000],
      [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset + 7_200) }, Date.now() + 3_600_000],
      [429, {}, Date.now() + 60_000],
    ];
    for (const [status, headers, retryAt] of cases) {
      resetGithubLog();
      fake.failNext(POLL, { status, headers });
      await expect(pollHead(r, BRANCH, null)).rejects.toMatchObject({ failure: 'rate', retryAt });
    }
  });

  it("a write's plain 403 checks the repository at once: a secondary limit of 60 s", async () => {
    const parent = await parentOf(seedBranch());
    fake.failNext(TREES, { status: 403 });
    const at = Date.now();
    await expect(commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined)).rejects.toMatchObject({
      failure: 'rate',
      retryAt: at + 60_000,
    });
    expect(calls.at(-1)).toMatchObject({ method: 'GET', path: REPO });
    // The check getting no answer is offline, as any request without one.
    resetGithubLog();
    fake.failNext(TREES, { status: 403 });
    fake.failNext(/^GET \/repos\/lantern-keepers\/drowned-lantern$/, 'network');
    const error = await commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShareHttpError);
    expect(error).toMatchObject({ failure: 'offline' });
  });

  it("a write's 403 from a read-only token or a public repository fails with the repository's words", async () => {
    const parent = await parentOf(seedBranch());
    fake.canPush = false;
    const readOnly = await commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined).catch((e: unknown) => e);
    expect(readOnly).toBeInstanceOf(GithubSyncError);
    expect((readOnly as Error).message).toBe(READ_ONLY_TOKEN_ERROR);
    fake.canPush = true;
    fake.visibility = 'public';
    fake.failNext(TREES, { status: 403 });
    await expect(commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined)).rejects.toThrow(PUBLIC_REPO_ERROR);
  });

  it("a write's plain 403 whose check is rate-limited: rate, until the check's reset", async () => {
    const parent = await parentOf(seedBranch());
    const reset = Math.floor(Date.now() / 1000) + 600;
    fake.failNext(TREES, { status: 403 });
    fake.failNext(REPO_GET, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } });
    await expect(commitFiles(r, BRANCH, parent, headWrite(2), 2, 'A move', () => undefined)).rejects.toMatchObject({
      failure: 'rate',
      retryAt: reset * 1000,
    });
  });
});

describe('checkRepo', () => {
  it("passes a private repository this token can push to, and refuses the others with the repository's words", async () => {
    await expect(checkRepo(r)).resolves.toBeUndefined();
    expect(calls.at(-1)).toMatchObject({ method: 'GET', path: REPO });
    fake.canPush = false;
    await expect(checkRepo(r)).rejects.toThrow(new GithubSyncError(READ_ONLY_TOKEN_ERROR));
    fake.canPush = true;
    fake.visibility = 'public';
    await expect(checkRepo(r)).rejects.toThrow(new GithubSyncError(PUBLIC_REPO_ERROR));
    fake.visibility = 'private';
    fake.failNext(REPO_GET, { status: 404 });
    await expect(checkRepo(r)).rejects.toMatchObject({ failure: 'access' });
    fake.failNext(REPO_GET, { status: 401 });
    await expect(checkRepo(r)).rejects.toMatchObject({ failure: 'token' });
  });

  it('is rate-limited like every request: the window from its headers, and nothing is sent before it ends', async () => {
    seedBranch();
    const reset = Math.floor(Date.now() / 1000) + 600;
    fake.failNext(REPO_GET, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } });
    await expect(checkRepo(r)).rejects.toMatchObject({ failure: 'rate', retryAt: reset * 1000 });
    const sent = calls.length;
    await expect(checkRepo(r)).rejects.toMatchObject({ failure: 'rate', retryAt: reset * 1000 });
    await expect(pollHead(r, BRANCH, null)).rejects.toMatchObject({ failure: 'rate', retryAt: reset * 1000 });
    expect(calls).toHaveLength(sent);
    await vi.advanceTimersByTimeAsync(600_000);
    await expect(checkRepo(r)).resolves.toBeUndefined();
  });

  it('a check that gets no answer ends after 30 s: offline', async () => {
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      return new Promise<never>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const checking = checkRepo(r).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await checking;
    expect(error).toBeInstanceOf(ShareHttpError);
    expect(error).toMatchObject({ failure: 'offline' });
  });
});

describe('createBranch', () => {
  it('makes a root commit and points the new branch at it', async () => {
    const files = [...headWrite(1), { path: STATE_PATH, content: '{}' }];
    const made = await createBranch(r, BRANCH, files, 'Share The Drowned Lantern');
    expect(fake.head(BRANCH)).toBe(made.commit);
    expect(fake.files(BRANCH)).toEqual({ [HEAD_PATH]: headText(1), [STATE_PATH]: '{}' });
    expect(callsTo('POST', '/git/trees')[0].body).not.toHaveProperty('base_tree');
    expect(callsTo('POST', '/git/commits')[0].body).toEqual({ message: 'Share The Drowned Lantern', tree: made.tree, parents: [] });
    expect(callsTo('POST', '/git/refs')[0].body).toEqual({ ref: `refs/heads/${BRANCH}`, sha: made.commit });
  });

  it('a lost answer to the ref creation reads the ref: ours is done', async () => {
    fake.failNext(/^POST .*\/git\/refs$/, 'applied-then-network');
    const made = await createBranch(r, BRANCH, headWrite(1), 'Share');
    expect(fake.head(BRANCH)).toBe(made.commit);
  });

  it("an existing branch: 'exists'; an empty repository: 'empty'", async () => {
    const other = seedBranch();
    await expect(createBranch(r, BRANCH, headWrite(1), 'Share')).rejects.toMatchObject({ failure: 'exists' });
    expect(fake.head(BRANCH)).toBe(other);
    const empty = createFakeGithub(r.owner, r.repo);
    empty.empty = true;
    fake = empty;
    await expect(createBranch(r, 'party-camp-2', headWrite(1), 'Share')).rejects.toMatchObject({ failure: 'empty' });
    expect(empty.head('party-camp-2')).toBeNull();
  });
});
