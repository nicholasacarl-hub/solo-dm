import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_BUILD } from '@/lib/build';
import { sampleSecondHero, shareRecord, sharedHead } from '@/test/fixtures';
import { createFakeGithub, type FakeGithub } from '@/test/fakeGithub';
import type { SharedRepoSettings } from '@/types';
import { writeCampaignData } from '@/storage/campaignData';
import { db } from '@/storage/db';
import { decodeFile, encodeFile, forgetBookCaches } from '@/storage/party/books';
import { HEAD_PATH, STATE_PATH, type HeadFile, type HeadTurn, type LiveScope } from '@/storage/party/format';
import { resetGithubLog, treeOf } from '@/storage/party/githubLog';
import { completeJoin, joinPreview, shareCampaign } from '@/storage/party/share';
import { DEVICE_ID_KEY, readShare, SHARE_KEY_PREFIX, sharedWriteBlock, updateShare } from '@/storage/party/shareState';
import { campaignGraph, resetDatabase, type GraphOptions } from '@/storage/testData';
import * as gameStore from './gameStore';
import { initialDmStatus, useGame, whenPersisted } from './gameStore';
import { getSettings, useSettings } from './settingsStore';
import {
  claimSeat,
  closeSharedTable,
  onShareNotice,
  onTurnLost,
  openSharedTable,
  playsHere,
  pollSoon,
  setBothHere,
  sharedTable,
  takeOver,
  takeWordsBack,
  TurnRefusal,
  useShare,
  whenShareIdle,
  type ShareNotice,
  type SharedTable,
} from './shareStore';

const ID = 'a-camp';
const BRANCH = 'party-a-camp';
const REPO: SharedRepoSettings = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: 'github_pat_TEST_ONLY' };
const KEY = 'sk-ant-TEST-ONLY';
const OFFLINE_LEAD = "You're offline. You can read; playing needs a connection.";
const POLL = /^GET .*\/commits\/party-a-camp$/;
const PATCH = /^PATCH .*\/git\/refs\/heads\/party-a-camp$/;
const REF_READ = /^GET .*\/git\/ref\/heads\/party-a-camp$/;
const COMMITS = /^POST .*\/git\/commits$/;
const REPO_GET = /^GET \/repos\/lantern-keepers\/drowned-lantern$/;

let fake: FakeGithub;
/** Requests held until the test lets them go ('fail': no answer). */
let gates: { match: RegExp; reached: () => void; go: Promise<'answer' | 'fail'> }[];
/** Run once just before the next matching request. */
let hooks: { match: RegExp; run: () => void | Promise<void> }[];
/** The next matching request never gets an answer: it ends only when its signal aborts. */
let hangs: RegExp[];
let notices: ShareNotice[];
let stopNotices: () => void;

/** Hold the next matching request until answer() or fail(). */
function hold(match: RegExp): { reached: Promise<void>; answer: () => void; fail: () => void } {
  let reached = () => {};
  let go: (how: 'answer' | 'fail') => void = () => {};
  const atGate = new Promise<void>((resolve) => (reached = resolve));
  gates.push({ match, reached: () => reached(), go: new Promise((resolve) => (go = resolve)) });
  return { reached: atGate, answer: () => go('answer'), fail: () => go('fail') };
}

function before(match: RegExp, run: () => void | Promise<void>): void {
  hooks.push({ match, run });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(1_780_000_000_000);
  closeSharedTable();
  await whenShareIdle();
  useGame.getState().unloadCampaign();
  await whenPersisted();
  await resetDatabase();
  forgetBookCaches();
  resetGithubLog();
  takeWordsBack();
  localStorage.setItem(DEVICE_ID_KEY, 'device-a');
  useSettings.setState({ apiKey: KEY, mockMode: false, sharedRepo: REPO });
  fake = createFakeGithub(REPO.owner, REPO.repo);
  gates = [];
  hooks = [];
  hangs = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${init?.method ?? 'GET'} ${decodeURIComponent(url.pathname)}${url.search}`;
    const hook = hooks.findIndex((h) => h.match.test(key));
    if (hook >= 0) await hooks.splice(hook, 1)[0].run();
    const hang = hangs.findIndex((h) => h.test(key));
    if (hang >= 0) {
      hangs.splice(hang, 1);
      const signal = init?.signal;
      await new Promise<never>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    const gate = gates.findIndex((g) => g.match.test(key));
    if (gate >= 0) {
      const [held] = gates.splice(gate, 1);
      held.reached();
      if ((await held.go) === 'fail') throw new TypeError('Failed to fetch');
    }
    return fake.fetch(input, init);
  });
  notices = [];
  stopNotices = onShareNotice((notice) => notices.push(notice));
});

afterEach(async () => {
  stopNotices();
  closeSharedTable();
  await whenShareIdle();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const game = () => useGame.getState();
const headAt = () => JSON.parse(fake.files(BRANCH)[HEAD_PATH]) as HeadFile;
const stateAt = async () => (await decodeFile(fake.files(BRANCH)[STATE_PATH])) as LiveScope;
const record = () => readShare(ID);
const idle = () => whenShareIdle();
const requests = (match: RegExp) => fake.requests.filter((r) => match.test(`${r.method} ${r.path}`)).length;

/** A tick now, and everything it starts. */
async function tick(): Promise<void> {
  pollSoon();
  await idle();
}

/** Settle `promise`, moving the fake clock on while it waits (GitHub's retry waits). */
async function pump<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let i = 0; i < 400 && !settled; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(250);
  }
  return promise;
}

/** What `promise` gives within `ms` of fake time, or 'unsettled'. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'unsettled'> {
  const box: { result?: { value: T } } = {};
  void promise.then(
    (value) => (box.result = { value }),
    () => undefined,
  );
  for (let waited = 0; waited <= ms && !box.result; waited += 250) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(250);
  }
  return box.result ? box.result.value : 'unsettled';
}

function table(): SharedTable {
  const found = sharedTable();
  if (!found) throw new Error('No shared table.');
  return found;
}

const say = (words: string, signal = new AbortController().signal) => table().take({ kind: 'message', hero: 'a-char', words }, signal);

const theirTurn = (over: Partial<HeadTurn> = {}): HeadTurn => ({
  device: 'device-b',
  kind: 'message',
  hero: 'a-char-2',
  words: 'Linnet Corbie waits.',
  at: Date.now(),
  ...over,
});

/** A commit as the other device makes it: head.json over the branch's head, state.json changed by `change`. */
async function pushFromB(patch: Partial<HeadFile> = {}, change?: (scope: LiveScope) => void): Promise<string> {
  const head = headAt();
  const files: Record<string, string> = {};
  let { stateSeq } = head;
  if (change) {
    const scope = await stateAt();
    change(scope);
    files[STATE_PATH] = (await encodeFile(scope, 'device-b', [])).text;
    stateSeq += 1;
  }
  files[HEAD_PATH] = JSON.stringify({ ...head, by: 'device-b', seq: head.seq + 1, stateSeq, ...patch });
  return fake.push(BRANCH, files);
}

const rename = (name: string) => (scope: LiveScope) => {
  scope.campaign.name = name;
};

/** Campaign a (two heroes unless `solo`; sessions ended; no fight with `calm`), shared from here as Mira Voss. */
async function shareA(opts: GraphOptions & { solo?: boolean; calm?: boolean } = {}): Promise<void> {
  const { solo, calm, ...graphOpts } = opts;
  const graph = campaignGraph('a', { ...(solo ? {} : { secondHero: {} }), ...graphOpts, campaign: { activeSessionId: null } });
  graph.sessions = graph.sessions.map((s) => ({ ...s, status: 'ended', endedAt: s.endedAt ?? 1_700_002_000_000 }));
  if (calm) graph.combat = null;
  await writeCampaignData(graph);
  await shareCampaign(ID, REPO, 'a-char', getSettings());
}

/** Shared, the second player seated on Linnet Corbie (unless `solo`), loaded and open, the first tick done. */
async function setUp(opts: { solo?: boolean } = {}): Promise<void> {
  await shareA(opts);
  if (!opts.solo) await pushFromB({ seats: { 'device-a': 'a-char', 'device-b': 'a-char-2' } });
  await game().loadCampaign(ID);
  openSharedTable(ID);
  await idle();
}

describe('applying the other device', () => {
  it('applies a remote move in place (loading never true) and sets a DM error back to idle', async () => {
    await setUp();
    useGame.setState({ dm: { phase: 'error', activity: null, error: 'Overloaded.', retryable: true } });
    const loading: boolean[] = [];
    const stop = useGame.subscribe((s) => loading.push(s.loading));
    await pushFromB({}, rename('Renamed by Linnet'));
    await tick();
    stop();
    expect(game().campaign?.name).toBe('Renamed by Linnet');
    expect((await db.campaigns.get(ID))?.name).toBe('Renamed by Linnet');
    expect(loading).not.toContain(true);
    expect(game().dm).toEqual(initialDmStatus);
    expect(useShare.getState()).toMatchObject({ campaignId: ID, ready: true, problem: null, record: { file: { seq: 3, stateSeq: 2 } } });
    expect(notices).toEqual([]);
  });

  it('counts in shown the updates with data the table shows, never a head-only change (extras E2)', async () => {
    await setUp();
    const before = useShare.getState().shown;
    await pushFromB({ turn: theirTurn() });
    await tick();
    expect(useShare.getState().record?.file.turn).toMatchObject({ device: 'device-b' });
    expect(useShare.getState().shown).toBe(before);
    await pushFromB({ turn: null }, rename('Renamed by Linnet'));
    await tick();
    expect(game().campaign?.name).toBe('Renamed by Linnet');
    expect(useShare.getState().shown).toBe(before + 1);
  });

  it('ignores a lagging poll once; gone follows 10 s later', async () => {
    await setUp();
    fake.failNext(POLL, 'lag');
    await tick();
    expect(useShare.getState().problem).toBeNull();
    vi.setSystemTime(Date.now() + 10_000);
    fake.failNext(POLL, 'lag');
    await tick();
    expect(useShare.getState().problem).toEqual({ kind: 'gone' });
  });

  it('a missing book is the books problem, and nothing is applied', async () => {
    await setUp();
    const book = { id: 'abcdef0123456789', fingerprint: 'f1', title: 'The Salt Ledger', from: 'device-b' };
    await pushFromB({ books: [book] }, rename('Not here yet'));
    await tick();
    expect(useShare.getState().problem).toEqual({ kind: 'books', books: [{ book, state: 'missing' }] });
    expect(game().campaign?.name).toBe('Campaign a');
    expect(record()?.file.seq).toBe(2);
    expect(useShare.getState().editsOff).toBe("Changes wait until this device has the campaign's books.");
  });

  it('rolls a lost edit back with its notice', async () => {
    await setUp();
    await game().updateCampaign({ tension: 9 });
    expect(record()?.dirty).toBe(1);
    await pushFromB({}, rename('Renamed by Linnet'));
    await tick();
    expect(game().campaign?.tension).toBe(5);
    expect((await db.campaigns.get(ID))?.tension).toBe(5);
    expect(record()?.dirty).toBe(0);
    expect(notices).toEqual([{ text: "Your change wasn't saved: Linnet Corbie's device changed the campaign first. Make it again.", wordsBack: false }]);
  });

  it('sends leftover changes as an edit after the first tick', async () => {
    await setUp();
    closeSharedTable();
    game().unloadCampaign();
    await whenPersisted();
    // A crash left a change here that never went out.
    await db.campaigns.update(ID, { tension: 8 });
    updateShare(ID, { dirty: 1 });
    await game().loadCampaign(ID);
    openSharedTable(ID);
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-a', seq: 3, stateSeq: 2, turn: null });
    expect((await stateAt()).campaign.tension).toBe(8);
    expect(record()?.dirty).toBe(0);
  });

  it('sends an edit 1.5 s after the last write', async () => {
    await setUp();
    await game().updateCampaign({ tension: 6 });
    await idle();
    expect(headAt().stateSeq).toBe(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-a', stateSeq: 2 });
    expect((await stateAt()).campaign.tension).toBe(6);
    expect(record()?.dirty).toBe(0);
  });
});

describe('the turn', () => {
  it('take refuses S2 while the other device holds the turn; the X-card takes it anyway', async () => {
    await setUp();
    await pushFromB({ turn: theirTurn() });
    await tick();
    await expect(say('Mira Voss lights the lamp.')).rejects.toThrow(
      new TurnRefusal('The DM is answering Linnet Corbie on the other device. Send when that answer arrives, or use Answer here instead.'),
    );
    await table().take({ kind: 'xcard', hero: null, words: '' }, new AbortController().signal);
    expect(headAt().turn).toMatchObject({ device: 'device-a', kind: 'xcard', hero: null, words: '' });
    expect(table().holds()).toBe(true);
    expect(useShare.getState().runningHere).toBe(true);
    expect(await table().finish(null)).toBe('published');
  });

  it('take refuses "just arrived" when a move arrives as it starts', async () => {
    await setUp();
    await pushFromB({}, rename('Renamed by Linnet'));
    await expect(say('Mira Voss lights the lamp.')).rejects.toThrow(new TurnRefusal("Linnet Corbie's move just arrived. Read it, then send again."));
    expect(game().campaign?.name).toBe('Renamed by Linnet');
    await table().take({ kind: 'other', hero: null, words: '' }, new AbortController().signal);
    expect(headAt().turn).toMatchObject({ device: 'device-a', kind: 'other', words: '' });
    expect(await table().finish(null)).toBe('published');
  });

  it('take refuses "just arrived" when a tick under way as Send is pressed applies a move', async () => {
    await setUp();
    await pushFromB({}, rename('Renamed by Linnet'));
    const gate = hold(POLL);
    pollSoon();
    await gate.reached;
    // The player wrote these words while the screen still showed the campaign before that move.
    expect(game().campaign?.name).toBe('Campaign a');
    const taking = say('Mira Voss lights the lamp.').catch((error: unknown) => error);
    gate.answer();
    expect(await taking).toEqual(new TurnRefusal("Linnet Corbie's move just arrived. Read it, then send again."));
    expect(game().campaign?.name).toBe('Renamed by Linnet');
    expect(headAt()).toMatchObject({ by: 'device-b', turn: null });
    expect(table().holds()).toBe(false);
  });

  it('a commit of this page landing while the take waits for it is no news', async () => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    // The move changes the campaign, so its release raises stateSeq.
    await game().updateCampaign({ tension: 9 });
    const gate = hold(COMMITS);
    const finishing = table().finish(null);
    await gate.reached;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await finishing).toBe('kept');
    const taking = say('Mira Voss tries again.').catch((error: unknown) => error);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    // The release lands, and the other device takes the turn before this take looks at GitHub.
    before(POLL, async () => {
      await pushFromB({ turn: theirTurn() });
    });
    gate.answer();
    expect(await taking).toEqual(
      new TurnRefusal('The DM is answering Linnet Corbie on the other device. Send when that answer arrives, or use Answer here instead.'),
    );
  });

  it('a landed take keeps the full words, the head the first 120 code points; finish releases', async () => {
    await setUp();
    const words = `Mira Voss ${'speaks at length '.repeat(10)}`;
    await say(words);
    expect(headAt().turn).toMatchObject({ device: 'device-a', kind: 'message', hero: 'a-char', words: [...words].slice(0, 120).join('') });
    expect(record()?.words).toBe(words);
    expect(useShare.getState()).toMatchObject({ runningHere: true, editsOff: null });
    expect(sharedWriteBlock(ID)).toBeNull();
    expect(await table().finish('a-char-2')).toBe('published');
    expect(headAt()).toMatchObject({ by: 'device-a', turn: null, next: 'a-char-2' });
    expect(record()?.words).toBeNull();
    expect(useShare.getState().runningHere).toBe(false);
  });

  it('take waits for a commit in flight', async () => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    const gate = hold(COMMITS);
    const finishing = table().finish(null);
    await gate.reached;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await finishing).toBe('kept');
    const from = fake.requests.length;
    const taking = say('Mira Voss tries again.');
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    gate.answer();
    await taking;
    const after = fake.requests.slice(from).map((r) => `${r.method} ${r.path}`);
    // The release lands before the take looks at GitHub.
    expect(after.findIndex((key) => PATCH.test(key))).toBeLessThan(after.findIndex((key) => POLL.test(key)));
    expect(headAt()).toMatchObject({ seq: 5, turn: { device: 'device-a', words: 'Mira Voss tries again.' } });
    expect(await table().finish(null)).toBe('published');
  });

  it('Stop before the take commit gives the stopped refusal and holds nothing', async () => {
    await setUp();
    const controller = new AbortController();
    before(POLL, () => controller.abort());
    const writes = fake.requests.filter((r) => r.method !== 'GET').length;
    await expect(say('Mira Voss lights the lamp.', controller.signal)).rejects.toThrow(
      new TurnRefusal('Stopped before the DM started. Your message is back in the box.'),
    );
    expect(fake.requests.filter((r) => r.method !== 'GET').length).toBe(writes);
    expect(headAt().turn).toBeNull();
    expect(table().holds()).toBe(false);
    expect(useShare.getState().runningHere).toBe(false);
  });

  it('Stop while the take commit is prepared gives the stopped refusal and sends nothing', async () => {
    await setUp();
    const controller = new AbortController();
    const tasks = vi.spyOn(gameStore, 'runCampaignTask');
    // A write of this page holds the campaign's write queue from the take's poll on.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    before(POLL, () => {
      void gameStore.runCampaignTask(ID, () => held);
    });
    const writes = fake.requests.filter((r) => r.method !== 'GET').length;
    const patches = requests(PATCH);
    const taking = say('Mira Voss lights the lamp.', controller.signal).catch((error: unknown) => error);
    // The take waits in prepare, its commit queued behind that write: Stop, then the queue goes on.
    for (let i = 0; i < 50 && tasks.mock.calls.length < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(tasks).toHaveBeenCalledTimes(2);
    controller.abort();
    release();
    expect(await taking).toEqual(new TurnRefusal('Stopped before the DM started. Your message is back in the box.'));
    expect(requests(PATCH)).toBe(patches);
    expect(fake.requests.filter((r) => r.method !== 'GET').length).toBe(writes);
    expect(headAt().turn).toBeNull();
    expect(record()).toMatchObject({ pending: null, words: null });
    expect(table().holds()).toBe(false);
    expect(useShare.getState()).toMatchObject({ runningHere: false, publishing: false });
  });

  it('releases a take whose outcome was unknown and that landed after all', async () => {
    await setUp();
    fake.failNext(PATCH, 'applied-then-network');
    for (let i = 0; i < 4; i += 1) fake.failNext(REF_READ, 'network');
    const refused = await pump(say('Mira Voss lights the lamp.').catch((error: unknown) => error));
    expect(refused).toEqual(new TurnRefusal(OFFLINE_LEAD));
    await tick();
    expect(headAt()).toMatchObject({ seq: 4, by: 'device-a', turn: null });
    expect(record()).toMatchObject({ pending: null, file: { seq: 4, turn: null } });
    expect(useShare.getState()).toMatchObject({ problem: null, unsent: false, runningHere: false });
  });

  it('a take that lands keeps an unsent edit unsent: the release publishes it', async () => {
    await setUp();
    // Sent within 1.5 s of an edit, the take's answer lost on the way back (it landed).
    await game().updateCampaign({ tension: 9 });
    fake.failNext(PATCH, 'applied-then-network');
    for (let i = 0; i < 4; i += 1) fake.failNext(REF_READ, 'network');
    expect(await pump(say('Mira Voss lights the lamp.').catch((error: unknown) => error))).toEqual(new TurnRefusal(OFFLINE_LEAD));
    await tick();
    expect(headAt()).toMatchObject({ seq: 4, by: 'device-a', turn: null, stateSeq: 2 });
    expect((await stateAt()).campaign.tension).toBe(9);
    expect(record()).toMatchObject({ dirty: 0, pending: null });
  });

  it("take-over: 'done', 'arrived', and refused while a commit is being decided", async () => {
    await setUp();
    await pushFromB({ turn: theirTurn() });
    await tick();
    expect(await takeOver()).toBe('done');
    expect(headAt()).toMatchObject({ by: 'device-a', turn: null });

    await pushFromB({ turn: theirTurn() });
    await tick();
    await pushFromB({ turn: null }, rename('Answered on the other device'));
    expect(await takeOver()).toBe('arrived');
    expect(game().campaign?.name).toBe('Answered on the other device');
    expect(headAt().by).toBe('device-b');

    await pushFromB({ turn: theirTurn() });
    await tick();
    const file = record()?.file as HeadFile;
    updateShare(ID, { pending: { commit: 'c'.repeat(40), tree: 'd'.repeat(40), parent: 'e'.repeat(40), intent: { kind: 'takeover' }, file, sharedSeq: 0, dirtyAt: 0 } });
    // Online, with no problem on the page: the words say the commit is still being saved, not that this is offline.
    await expect(takeOver()).rejects.toThrow(new TurnRefusal('This device is still saving its last change to GitHub. Try again in a moment.'));
    // The poll can't decide it (no answer): the offline problem's lead.
    for (let i = 0; i < 4; i += 1) fake.failNext(REF_READ, 'network');
    pollSoon();
    await pump(idle());
    expect(useShare.getState().problem).toEqual({ kind: 'offline' });
    await expect(takeOver()).rejects.toThrow(new TurnRefusal(OFFLINE_LEAD));
  });

  it('a lost turn runs the onTurnLost listeners before the rollback, then S5 with the words', async () => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    await game().updateCampaign({ tension: 9 });
    const seen: number[] = [];
    const stop = onTurnLost(async () => {
      seen.push((await db.campaigns.get(ID))?.tension ?? -1);
    });
    await pushFromB({ turn: null });
    await tick();
    stop();
    expect(seen).toEqual([9]);
    expect(game().campaign?.tension).toBe(5);
    expect(useShare.getState().runningHere).toBe(false);
    expect(notices).toEqual([{ text: "Your message wasn't sent: Linnet Corbie's device took over. It's back in your message box.", wordsBack: true }]);
    expect(takeWordsBack()).toBe('Mira Voss lights the lamp.');
    expect(takeWordsBack()).toBeNull();
    expect(record()?.words).toBeNull();
  });

  it('a newer build with a lost turn stops the run and gives the words back without applying', async () => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    let stopped = 0;
    const stop = onTurnLost(async () => {
      stopped += 1;
    });
    const app = { run: (APP_BUILD.run ?? 0) + 1, sha: 'newer' };
    await pushFromB({ app, turn: theirTurn({ kind: 'xcard', hero: null, words: '' }) }, rename('From a newer build'));
    await tick();
    stop();
    expect(stopped).toBe(1);
    expect(useShare.getState()).toMatchObject({ problem: { kind: 'reload' }, runningHere: false });
    expect(record()?.reload).toBe(true);
    expect(game().campaign?.name).toBe('Campaign a');
    expect(notices).toEqual([{ text: "An X-card was played. Your message wasn't sent. It's back in your message box.", wordsBack: true }]);
    expect(takeWordsBack()).toBe('Mira Voss lights the lamp.');
    expect(table().cannotRun({ xCard: false })).toBe(
      'Solo DM was updated on the other device. Reload to keep playing. Your message is kept. If this shows again, wait a few ' +
        'minutes and reload.',
    );
  });

  it.each([
    ['answered', true, "Linnet Corbie's device answered while this one was away. Your unsent message is back in your message box."],
    ['took over', false, "Linnet Corbie's device took over while this one was away. Your unsent message is back in your message box."],
  ])('S13 on open: %s', async (_name, changed, text) => {
    await shareA();
    await pushFromB({ seats: { 'device-a': 'a-char', 'device-b': 'a-char-2' } });
    // This device took the turn, then the page closed before the DM answered.
    const head = headAt();
    const turn: HeadTurn = { device: 'device-a', kind: 'message', hero: 'a-char', words: 'Mira Voss lights the lamp.', at: Date.now() };
    const file: HeadFile = { ...head, by: 'device-a', seq: head.seq + 1, turn };
    const commit = fake.push(BRANCH, { [HEAD_PATH]: JSON.stringify(file) });
    updateShare(ID, { head: commit, tree: await treeOf(REPO, commit), file, words: 'Mira Voss lights the lamp.' });
    await pushFromB({ turn: null }, changed ? rename('Answered') : undefined);
    await game().loadCampaign(ID);
    openSharedTable(ID);
    await idle();
    expect(notices).toEqual([{ text, wordsBack: true }]);
    expect(takeWordsBack()).toBe('Mira Voss lights the lamp.');
    expect(game().campaign?.name).toBe(changed ? 'Answered' : 'Campaign a');
  });
});

describe('a take while an update is still loading into the table', () => {
  /** Run `press` as the next refreshLoadedCampaign starts: the update is in the record, not yet in the table. */
  function whenLoading(press: () => void): void {
    const refresh = gameStore.refreshLoadedCampaign;
    const spy = vi.spyOn(gameStore, 'refreshLoadedCampaign').mockImplementation((...args) => {
      spy.mockRestore();
      press();
      return refresh(...args);
    });
  }

  /** What the take pressed during the load gives, once the poll that loads the update ran (a landed take runs on). */
  async function pressedTake<T>(pressed: { taking?: Promise<T> }): Promise<T> {
    pollSoon();
    for (let i = 0; i < 200 && !pressed.taking; i += 1) await new Promise((resolve) => setImmediate(resolve));
    if (!pressed.taking) throw new Error('Nothing was pressed during the load.');
    return pressed.taking;
  }

  it('refuses "just arrived" for a move written to the record but not shown yet; once shown, the take goes', async () => {
    await setUp();
    await pushFromB({}, rename('Renamed by Linnet'));
    const pressed: { at?: { stateSeq?: number; name?: string }; taking?: Promise<unknown> } = {};
    whenLoading(() => {
      pressed.at = { stateSeq: record()?.file.stateSeq, name: game().campaign?.name };
      pressed.taking = say('Mira Voss lights the lamp.').catch((error: unknown) => error);
    });
    expect(await pressedTake(pressed)).toEqual(new TurnRefusal("Linnet Corbie's move just arrived. Read it, then send again."));
    expect(pressed.at).toEqual({ stateSeq: 2, name: 'Campaign a' });
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-b', turn: null });
    expect(game().campaign?.name).toBe('Renamed by Linnet');
    await say('Mira Voss lights the lamp.');
    expect(headAt().turn).toMatchObject({ device: 'device-a', words: 'Mira Voss lights the lamp.' });
    expect(await table().finish(null)).toBe('published');
  });

  it('refuses "just changed" for a take-over that rolled a kept move back, while it loads (stateSeq unchanged)', async () => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    // The move's release is kept: a check refused it.
    const journal = (await db.journal.toArray()).find((j) => j.campaignId === ID);
    if (!journal) throw new Error('No journal entry.');
    await db.journal.put({ ...journal, summary: `The key is ${KEY}` });
    updateShare(ID, { dirty: (record()?.dirty ?? 0) + 1 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await table().finish(null)).toBe('kept');
    // Linnet Corbie's player uses Answer here instead: the turn is free, and stateSeq stays.
    await pushFromB({ turn: null });
    const pressed: { taking?: Promise<unknown> } = {};
    whenLoading(() => {
      pressed.taking = say('Mira Voss tries again.').catch((error: unknown) => error);
    });
    expect(await pressedTake(pressed)).toEqual(new TurnRefusal("Linnet Corbie's device just changed the campaign. Read it, then send again."));
    await idle();
    expect(record()?.file).toMatchObject({ by: 'device-b', stateSeq: 1, turn: null });
    expect((await db.journal.get(journal.id))?.summary).toBe(journal.summary);
    await say('Mira Voss tries again.');
    expect(await table().finish(null)).toBe('published');
  });

  it('the X-card takes the turn while a move is still loading', async () => {
    await setUp();
    await pushFromB({}, rename('Renamed by Linnet'));
    const pressed: { taking?: Promise<void> } = {};
    whenLoading(() => {
      pressed.taking = table().take({ kind: 'xcard', hero: null, words: '' }, new AbortController().signal);
    });
    await pressedTake(pressed);
    expect(headAt().turn).toMatchObject({ device: 'device-a', kind: 'xcard' });
    expect(await table().finish(null)).toBe('published');
  });

  it("this device's own landed commits are no news: an edit, then a move", async () => {
    await setUp();
    await game().updateCampaign({ tension: 6 });
    await vi.advanceTimersByTimeAsync(1_500);
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-a', stateSeq: 2 });
    await say('Mira Voss lights the lamp.');
    await game().updateCampaign({ tension: 7 });
    expect(await table().finish(null)).toBe('published');
    expect(headAt()).toMatchObject({ by: 'device-a', stateSeq: 3, turn: null });
    await say('Mira Voss lights another lamp.');
    expect(await table().finish(null)).toBe('published');
  });

  it("a head-only change is no news: the other device's take is S2, and its release with nothing new frees the turn", async () => {
    await setUp();
    await pushFromB({ turn: theirTurn() });
    await tick();
    await expect(say('Mira Voss lights the lamp.')).rejects.toThrow(
      new TurnRefusal('The DM is answering Linnet Corbie on the other device. Send when that answer arrives, or use Answer here instead.'),
    );
    await pushFromB({ turn: null });
    await tick();
    await say('Mira Voss lights the lamp.');
    expect(headAt().turn).toMatchObject({ device: 'device-a' });
    expect(await table().finish(null)).toBe('published');
  });
});

describe('a commit GitHub never answers', () => {
  const TREES = /^POST .*\/git\/trees$/;

  /** From now on every write fails with `how` (reads still work) until stop(); tries() counts the commits sent. */
  function failWrites(how: { status: number } | 'network'): { tries: () => number; stop: () => void } {
    let on = true;
    let tries = 0;
    const inner = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (!on || method === 'GET') return inner(input, init);
      if (TREES.test(`${method} ${new URL(String(input)).pathname}`)) tries += 1;
      if (how === 'network') throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify({ message: `Simulated ${how.status}` }), { status: how.status, headers: { 'content-type': 'application/json' } });
    });
    return { tries: () => tries, stop: () => (on = false) };
  }

  /** `ms` of fake time, in pump's steps. */
  async function wait(ms: number): Promise<void> {
    for (let waited = 0; waited < ms; waited += 250) {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(250);
    }
  }

  /** The problem kinds shown from now on (stop() ends it). */
  function watchProblems(): { kinds: (string | null)[]; stop: () => void } {
    const kinds: (string | null)[] = [];
    return { kinds, stop: useShare.subscribe((s) => kinds.push(s.problem?.kind ?? null)) };
  }

  /** From the first offline problem on, nothing else was shown. */
  function steadyOffline(kinds: readonly (string | null)[]): boolean {
    const first = kinds.indexOf('offline');
    return first >= 0 && kinds.slice(first).every((kind) => kind === 'offline');
  }

  const HOW = [
    ['answers 502', { status: 502 }],
    ['gets no answer', 'network'],
  ] as const;

  it.each(HOW)('an edit whose commit %s waits 5, 10, 20, 40, then 60 s; Try again sends it at once', async (_name, how) => {
    await setUp();
    const writes = failWrites(how);
    const shown = watchProblems();
    await game().updateCampaign({ tension: 9 });
    await wait(180_000);
    // Sent 1.5 s after the change, then 5, 10, 20, 40 and 60 s after each failure: 6 times in 3 minutes.
    expect(writes.tries()).toBe(6);
    expect(steadyOffline(shown.kinds)).toBe(true);
    expect(useShare.getState()).toMatchObject({ problem: { kind: 'offline' }, editsOff: "You're offline; you can change this when you're back online." });
    await expect(say('Mira Voss lights the lamp.')).rejects.toThrow(new TurnRefusal(OFFLINE_LEAD));
    // Try again sends it at once.
    pollSoon();
    await idle();
    expect(writes.tries()).toBe(7);
    expect(steadyOffline(shown.kinds)).toBe(true);
    shown.stop();
    // GitHub takes writes again: the edit goes once its wait (60 s) ends, and the problem clears.
    writes.stop();
    await wait(55_000);
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-b', stateSeq: 1 });
    await wait(10_000);
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-a', stateSeq: 2 });
    expect((await stateAt()).campaign.tension).toBe(9);
    expect(record()?.dirty).toBe(0);
    expect(useShare.getState()).toMatchObject({ problem: null, editsOff: null, unsent: false });
  });

  it.each(HOW)('a kept release whose commit %s waits the same; Try again sends it at once', async (_name, how) => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    await game().updateCampaign({ tension: 9 });
    const writes = failWrites(how);
    const shown = watchProblems();
    expect(await table().finish('a-char-2')).toBe('kept');
    await wait(180_000);
    // Sent by finish, then 5, 10, 20, 40 and 60 s after each failure.
    expect(writes.tries()).toBe(6);
    expect(steadyOffline(shown.kinds)).toBe(true);
    expect(useShare.getState()).toMatchObject({ problem: { kind: 'offline' }, unsent: true });
    expect(headAt().turn).toMatchObject({ device: 'device-a' });
    pollSoon();
    await idle();
    expect(writes.tries()).toBe(7);
    expect(steadyOffline(shown.kinds)).toBe(true);
    shown.stop();
    writes.stop();
    await wait(55_000);
    await idle();
    expect(headAt().turn).toMatchObject({ device: 'device-a' });
    await wait(10_000);
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-a', turn: null, next: 'a-char-2', stateSeq: 2 });
    expect((await stateAt()).campaign.tension).toBe(9);
    expect(useShare.getState()).toMatchObject({ problem: null, unsent: false });
  });

  /** From the first `kind` problem on, nothing else was shown. */
  function steady(kind: string, kinds: readonly (string | null)[]): boolean {
    const first = kinds.indexOf(kind);
    return first >= 0 && kinds.slice(first).every((shownKind) => shownKind === kind);
  }

  // A write's 403 checks the repository at once (A6); its failure is the commit's problem, and reads still work.
  const REFUSED = [
    ['access', 'the token may no longer push', "GitHub can't see lantern-keepers/drowned-lantern with this device's token."],
    ['private', 'the repository was made public', "lantern-keepers/drowned-lantern isn't private any more, so Solo DM won't play from it."],
  ] as const;

  /** Writes answer 403 from now on: the token can't push (and, for 'private', the repository is public). */
  function refuseWrites(kind: (typeof REFUSED)[number][0]): { restore: () => void } {
    fake.canPush = false;
    if (kind === 'private') fake.visibility = 'public';
    return {
      restore: () => {
        fake.canPush = true;
        fake.visibility = 'private';
      },
    };
  }

  it.each(REFUSED)('an edit refused as %s (%s) waits 5, 10, 20, 40, then 60 s, and its problem stays', async (kind, _why, lead) => {
    await setUp();
    const sent = requests(TREES);
    const checks = requests(REPO_GET);
    const writes = refuseWrites(kind);
    const shown = watchProblems();
    await game().updateCampaign({ tension: 9 });
    await wait(180_000);
    // Sent 1.5 s after the change, then 5, 10, 20, 40 and 60 s after each refusal, each one checking the repository.
    expect(requests(TREES) - sent).toBe(6);
    expect(requests(REPO_GET) - checks).toBe(6);
    expect(steady(kind, shown.kinds)).toBe(true);
    expect(useShare.getState()).toMatchObject({ problem: { kind }, editsOff: "Changes can't be saved to GitHub right now.", unsent: true });
    await expect(say('Mira Voss lights the lamp.')).rejects.toThrow(new TurnRefusal(lead));
    // Try again (the token dialog polls too) sends it at once.
    pollSoon();
    await idle();
    expect(requests(TREES) - sent).toBe(7);
    expect(steady(kind, shown.kinds)).toBe(true);
    shown.stop();
    // GitHub takes the writes again: the edit goes once its wait (60 s) ends, and the problem clears.
    writes.restore();
    await wait(55_000);
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-b', stateSeq: 1 });
    await wait(10_000);
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-a', stateSeq: 2 });
    expect((await stateAt()).campaign.tension).toBe(9);
    expect(record()?.dirty).toBe(0);
    expect(useShare.getState()).toMatchObject({ problem: null, editsOff: null, unsent: false });
  });

  it.each(REFUSED)('a kept release refused as %s (%s) waits the same, and its problem stays', async (kind) => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    await game().updateCampaign({ tension: 9 });
    const sent = requests(TREES);
    const writes = refuseWrites(kind);
    const shown = watchProblems();
    expect(await table().finish('a-char-2')).toBe('kept');
    await wait(180_000);
    // Sent by finish, then 5, 10, 20, 40 and 60 s after each refusal.
    expect(requests(TREES) - sent).toBe(6);
    expect(steady(kind, shown.kinds)).toBe(true);
    expect(useShare.getState()).toMatchObject({ problem: { kind }, unsent: true });
    expect(headAt().turn).toMatchObject({ device: 'device-a' });
    pollSoon();
    await idle();
    expect(requests(TREES) - sent).toBe(7);
    expect(steady(kind, shown.kinds)).toBe(true);
    shown.stop();
    writes.restore();
    await wait(55_000);
    await idle();
    expect(headAt().turn).toMatchObject({ device: 'device-a' });
    await wait(10_000);
    await idle();
    expect(headAt()).toMatchObject({ by: 'device-a', turn: null, next: 'a-char-2', stateSeq: 2 });
    expect((await stateAt()).campaign.tension).toBe(9);
    expect(useShare.getState()).toMatchObject({ problem: null, unsent: false });
  });
});

describe('finish', () => {
  it("is 'kept' after 8 s, and the loop sends the release again", async () => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    const gate = hold(COMMITS);
    const finishing = table().finish('a-char-2');
    await gate.reached;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await finishing).toBe('kept');
    expect(useShare.getState()).toMatchObject({ runningHere: false, publishing: true, unsent: true });
    gate.fail();
    await idle();
    await tick();
    expect(headAt()).toMatchObject({ by: 'device-a', turn: null, next: 'a-char-2' });
    expect(useShare.getState()).toMatchObject({ problem: null, publishing: false, unsent: false });
  });

  it('keeps a release a check refused until dirty changes', async () => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    const journal = (await db.journal.toArray()).find((j) => j.campaignId === ID);
    if (!journal) throw new Error('No journal entry.');
    await db.journal.put({ ...journal, summary: `The key is ${KEY}` });
    updateShare(ID, { dirty: (record()?.dirty ?? 0) + 1 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await table().finish(null)).toBe('kept');
    expect(notices).toEqual([
      {
        text:
          "Nothing was sent to GitHub: the shared copy would have contained one of this device's keys. Ask Linnet Corbie's " +
          'player to use Answer here instead…, which drops this move.',
        wordsBack: false,
      },
    ]);
    const patches = requests(PATCH);
    await tick();
    expect(requests(PATCH)).toBe(patches);
    expect(headAt().turn).toMatchObject({ device: 'device-a' });
    expect(useShare.getState().unsent).toBe(true);
    await db.journal.put({ ...journal, summary: 'The key stays here.' });
    updateShare(ID, { dirty: (record()?.dirty ?? 0) + 1 });
    await tick();
    expect(headAt()).toMatchObject({ by: 'device-a', turn: null });
    expect((await stateAt()).journal.find((j) => j.id === journal.id)?.summary).toBe('The key stays here.');
    expect(notices).toHaveLength(1);
  });

  it('a tick that finds the turn lost while finish waits for it runs no listeners: lost at once, with S5', async () => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    await game().updateCampaign({ tension: 9 });
    // As the DM's listener: it waits (30 s at most) until the run stops, and a run that called finish stops with it.
    let listened = 0;
    let finished = () => {};
    const ended = new Promise<void>((resolve) => (finished = resolve));
    const stop = onTurnLost(async () => {
      listened += 1;
      await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 30_000))]);
    });
    await pushFromB({ turn: null });
    const gate = hold(POLL);
    pollSoon();
    await gate.reached;
    const finishing = table().finish(null);
    void finishing.then(finished);
    gate.answer();
    expect(await within(finishing, 8_000)).toBe('lost');
    stop();
    expect(listened).toBe(0);
    expect(game().campaign?.tension).toBe(5);
    expect(record()).toMatchObject({ words: null, file: { by: 'device-b', turn: null } });
    expect(useShare.getState().runningHere).toBe(false);
    expect(notices).toEqual([{ text: "Your message wasn't sent: Linnet Corbie's device took over. It's back in your message box.", wordsBack: true }]);
    expect(takeWordsBack()).toBe('Mira Voss lights the lamp.');
  });

  it('closing the table lets a finish under way land, and applies nothing after', async () => {
    await setUp();
    await say('Mira Voss lights the lamp.');
    const gate = hold(PATCH);
    const finishing = table().finish(null);
    await gate.reached;
    closeSharedTable();
    expect(useShare.getState().campaignId).toBeNull();
    gate.answer();
    expect(await finishing).toBe('published');
    expect(headAt()).toMatchObject({ by: 'device-a', turn: null });
    const polls = requests(POLL);
    await pushFromB({}, rename('Renamed by Linnet'));
    pollSoon();
    await vi.advanceTimersByTimeAsync(60_000);
    await idle();
    expect(requests(POLL)).toBe(polls);
    expect(game().campaign?.name).toBe('Campaign a');
  });
});

describe('seats', () => {
  it('claimSeat with a build that loses once adds the hero again and lands', async () => {
    await shareA({ solo: true, calm: true });
    // This browser becomes the second device and joins.
    await Promise.all(db.tables.map((t) => t.clear()));
    localStorage.removeItem(`${SHARE_KEY_PREFIX}${ID}`);
    localStorage.setItem(DEVICE_ID_KEY, 'device-b');
    await completeJoin(await joinPreview(REPO, BRANCH));
    await game().loadCampaign(ID);
    expect(record()?.seat).toBeNull();
    // The first device edits the campaign just before the seat commit is made.
    before(COMMITS, async () => {
      const head = headAt();
      const scope = await stateAt();
      scope.campaign.tension = 7;
      fake.push(BRANCH, {
        [HEAD_PATH]: JSON.stringify({ ...head, by: 'device-a', seq: head.seq + 1, stateSeq: head.stateSeq + 1 }),
        [STATE_PATH]: (await encodeFile(scope, 'device-a', [])).text,
      });
    });
    const adds = vi.spyOn(game(), 'addHero');
    await claimSeat(ID, { build: sampleSecondHero({ id: 'b-rook', campaignId: ID, name: 'Rook' }) });
    expect(adds).toHaveBeenCalledTimes(2);
    expect(record()?.seat).toBe('b-rook');
    expect(headAt()).toMatchObject({ by: 'device-b', seq: 3, seats: { 'device-a': 'a-char', 'device-b': 'b-rook' } });
    const state = await stateAt();
    expect(state.heroes.map((h) => h.id)).toEqual(['a-char', 'b-rook']);
    expect(state.campaign.tension).toBe(7);
    expect(game().party.map((h) => h.id)).toEqual(['a-char', 'b-rook']);
    expect(notices).toEqual([]);
  });

  it("a build whose seat commit failed stays here, and the next try's build takes its place and lands", async () => {
    await shareA({ solo: true, calm: true });
    // This browser becomes the second device and joins.
    await Promise.all(db.tables.map((t) => t.clear()));
    localStorage.removeItem(`${SHARE_KEY_PREFIX}${ID}`);
    localStorage.setItem(DEVICE_ID_KEY, 'device-b');
    await completeJoin(await joinPreview(REPO, BRANCH));
    await game().loadCampaign(ID);
    // GitHub fails while the seat commit is made: the ref never moves.
    fake.failNext(/^POST .*\/git\/trees$/, { status: 502 });
    const rook = (id: string) => sampleSecondHero({ id, campaignId: ID, name: 'Rook' });
    await expect(pump(claimSeat(ID, { build: rook('b-rook') }))).rejects.toThrow(OFFLINE_LEAD);
    expect(record()).toMatchObject({ seat: null, file: { heroes: [{ id: 'a-char' }] } });
    expect(game().party.map((h) => h.id)).toEqual(['a-char', 'b-rook']);
    // The builder makes each save a new hero (a new id): it takes the place of the one left here.
    await pump(claimSeat(ID, { build: rook('b-rook-again') }));
    expect(record()).toMatchObject({ seat: 'b-rook', dirty: 0 });
    expect(headAt()).toMatchObject({ by: 'device-b', seats: { 'device-a': 'a-char', 'device-b': 'b-rook' } });
    expect((await stateAt()).heroes.map((h) => h.id)).toEqual(['a-char', 'b-rook']);
    expect(game().party.map((h) => h.id)).toEqual(['a-char', 'b-rook']);
    expect(await db.characters.get('b-rook-again')).toBeUndefined();
  });

  it('playsHere: the seat, Both here, and a hero no device has', () => {
    const one = shareRecord({ file: sharedHead({ seats: { 'device-a': 'char-1' } }) });
    expect(playsHere(one, 'char-1', 'device-a', false)).toBe(true);
    expect(playsHere(one, 'char-2', 'device-a', false)).toBe(true);
    const both = shareRecord();
    expect(playsHere(both, 'char-2', 'device-a', false)).toBe(false);
    expect(playsHere(both, 'char-2', 'device-a', true)).toBe(true);
    expect(playsHere(both, 'char-1', 'device-b', false)).toBe(false);
  });

  it('the table plays the seat, and both heroes with Both here', async () => {
    await setUp();
    expect(table().seat).toBe('a-char');
    expect(table().playsHere('a-char')).toBe(true);
    expect(table().playsHere('a-char-2')).toBe(false);
    setBothHere(true);
    expect(table().playsHere('a-char-2')).toBe(true);
    expect(useShare.getState().bothHere).toBe(true);
    closeSharedTable();
    expect(useShare.getState().bothHere).toBe(false);
  });
});

describe('cannotRun and the write block', () => {
  it('cannotRun: connecting, S8, S9, away, and the X-card skipping the last three', async () => {
    await shareA();
    await pushFromB({ seats: { 'device-a': 'a-char', 'device-b': 'a-char-2' } });
    await game().loadCampaign(ID);
    expect(table().cannotRun({ xCard: true })).toBe('Connecting to GitHub…');
    openSharedTable(ID);
    await idle();
    expect(table().cannotRun({ xCard: false })).toBeNull();
    useSettings.setState({ apiKey: '' });
    expect(table().cannotRun({ xCard: false })).toBe(
      'Add your Anthropic API key in Settings first: in a shared campaign, the device that sends runs the DM with its own key.',
    );
    expect(table().cannotRun({ xCard: true })).toBeNull();
    useSettings.setState({ apiKey: KEY, mockMode: true });
    expect(table().cannotRun({ xCard: false })).toBe("The demo DM can't run a shared campaign. Turn it off in Settings and add your Anthropic API key.");
    expect(table().cannotRun({ xCard: true })).toBeNull();
    useSettings.setState({ mockMode: false });
    const campaign = game().campaign;
    if (!campaign) throw new Error('Not loaded.');
    useGame.setState({ campaign: { ...campaign, party: [{ characterId: 'a-char', away: true }, { characterId: 'a-char-2' }] } });
    expect(table().cannotRun({ xCard: false })).toBe('Mira Voss is away. Bring Mira Voss back to play.');
    expect(table().cannotRun({ xCard: true })).toBeNull();
  });

  it("cannotRun: the second hero isn't built yet", async () => {
    await setUp({ solo: true });
    expect(table().cannotRun({ xCard: true })).toBe("The second player hasn't built a hero yet.");
  });

  it('editsOff and the write block in each state', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await shareA();
    await pushFromB({ seats: { 'device-a': 'a-char', 'device-b': 'a-char-2' } });
    await game().loadCampaign(ID);
    openSharedTable(ID);
    const waiting = 'Changes wait until the latest moves have arrived from GitHub.';
    expect(useShare.getState().editsOff).toBe(waiting);
    expect(sharedWriteBlock(ID)).toBe(waiting);
    await idle();
    expect(useShare.getState().editsOff).toBeNull();
    expect(sharedWriteBlock(ID)).toBeNull();

    await pushFromB({ turn: theirTurn() });
    await tick();
    const theirs = "Linnet Corbie's device is running the DM; you can change this when it finishes.";
    expect(useShare.getState().editsOff).toBe(theirs);
    expect(sharedWriteBlock(ID)).toBe(theirs);
    await expect(game().updateCampaign({ tension: 9 })).rejects.toThrow(theirs);
    expect((await db.campaigns.get(ID))?.tension).toBe(5);

    // The poll fails with and without If-None-Match.
    fake.failNext(POLL, 'network');
    fake.failNext(POLL, 'network');
    await tick();
    expect(useShare.getState().problem).toEqual({ kind: 'offline' });
    expect(sharedWriteBlock(ID)).toBe("You're offline; you can change this when you're back online.");

    fake.failNext(POLL, { status: 401 });
    await tick();
    expect(useShare.getState().problem).toEqual({ kind: 'token' });
    expect(sharedWriteBlock(ID)).toBe("Changes can't be saved to GitHub right now.");

    await pushFromB({ app: { run: (APP_BUILD.run ?? 0) + 1, sha: 'newer' }, turn: null });
    await tick();
    expect(useShare.getState().problem).toEqual({ kind: 'reload' });
    expect(sharedWriteBlock(ID)).toBe('Reload to change this: Solo DM was updated on the other device.');

    closeSharedTable();
    expect(sharedWriteBlock(ID)).toBeNull();
    expect(useShare.getState().editsOff).toBeNull();
  });

  it("gives a campaign that isn't shared no table", async () => {
    await writeCampaignData(campaignGraph('b'));
    await game().loadCampaign('b-camp');
    expect(sharedTable()).toBeNull();
    openSharedTable('b-camp');
    expect(useShare.getState().campaignId).toBeNull();
  });
});

describe('the repository check', () => {
  it('a rate-limited check is the rate problem, and nothing is sent before GitHub allows it', async () => {
    await setUp();
    // The 30-minute check is due.
    vi.setSystemTime(Date.now() + 31 * 60_000);
    const reset = Math.floor(Date.now() / 1000) + 600;
    fake.failNext(REPO_GET, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } });
    await tick();
    expect(useShare.getState().problem).toEqual({ kind: 'rate', until: reset * 1000 });
    const sent = fake.requests.length;
    const checks = requests(REPO_GET);
    const polls = requests(POLL);
    await vi.advanceTimersByTimeAsync(30_000);
    await tick();
    expect(fake.requests.length).toBe(sent);
    expect(useShare.getState().problem).toEqual({ kind: 'rate', until: reset * 1000 });
    // Once the window ends, the loop checks again and polls.
    await vi.advanceTimersByTimeAsync(reset * 1000 - Date.now());
    await idle();
    expect(requests(REPO_GET)).toBe(checks + 1);
    expect(requests(POLL)).toBe(polls + 1);
    expect(useShare.getState().problem).toBeNull();
  });

  it('a check that gets no answer ends after 30 s: offline, and the table is ready', async () => {
    await shareA();
    await pushFromB({ seats: { 'device-a': 'a-char', 'device-b': 'a-char-2' } });
    await game().loadCampaign(ID);
    hangs.push(REPO_GET);
    openSharedTable(ID);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(useShare.getState()).toMatchObject({ ready: true, problem: { kind: 'offline' } });
    expect(table().cannotRun({ xCard: false })).toBe(OFFLINE_LEAD);
    await idle();
  });
});
