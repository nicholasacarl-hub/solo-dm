/**
 * Two devices (party batch 2): a press on this device while the other device's update is still loading into the
 * table (refreshLoadedCampaign's load) is refused, and nothing of that update is cut on either device. The fake
 * GitHub, fake-indexeddb, a fake client and a DmSessionController per device, and createDevices. Invented names only.
 */
import { APIConnectionError } from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGame, whenPersisted } from '@/state/gameStore';
import { getSettings, reloadSettings, useSettings } from '@/state/settingsStore';
import {
  claimSeat,
  closeSharedTable,
  openSharedTable,
  pollSoon,
  takeOver,
  takeWordsBack,
  TurnRefusal,
  useShare,
  whenShareIdle,
} from '@/state/shareStore';
import { writeCampaignData } from '@/storage/campaignData';
import { campaignTables, db } from '@/storage/db';
import { forgetBookCaches } from '@/storage/party/books';
import { HEAD_PATH, type HeadFile } from '@/storage/party/format';
import { resetGithubLog } from '@/storage/party/githubLog';
import { completeJoin, joinPreview, shareCampaign } from '@/storage/party/share';
import { readShare } from '@/storage/party/shareState';
import { campaignGraph, resetDatabase } from '@/storage/testData';
import { createDevices } from '@/test/devices';
import { createFakeGithub, type FakeGithub } from '@/test/fakeGithub';
import type { SharedRepoSettings } from '@/types';
import { deps, type DmDeps } from './deps';
import { buildMessageRequest } from './request';
import { makeMessage, textBlock } from './scripted';
import { DmSessionController } from './session';
import { FakeClient } from './testing/fakeClient';
import { createFakeRulesIndex } from './testing/fakeData';

/** Run once as refreshLoadedCampaign starts loading a stored update into the table (a test arms it). */
const loading = vi.hoisted(() => ({ press: null as (() => void) | null }));

vi.mock('@/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/storage')>();
  return {
    ...actual,
    loadCampaignRecords: (campaignId: string) => {
      const press = loading.press;
      if (press && new Error().stack?.includes('refreshLoadedCampaign')) {
        loading.press = null;
        press();
      }
      return actual.loadCampaignRecords(campaignId);
    },
  };
});

const ID = 'a-camp';
const BRANCH = 'party-a-camp';
const REPO: SharedRepoSettings = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: 'github_pat_TEST_ONLY' };
const KEY_A = 'sk-ant-TEST-ONLY';
const KEY_B = 'sk-ant-OTHER-TEST-ONLY';
const A_WORDS = 'Mira Voss asks the warden about the old lights.';
const A_ANSWER = 'The warden turns a brass key over in weathered fingers.';
const B_WORDS = 'Linnet Corbie follows the drowned road.';
const B_ANSWER = 'The drowned road glows green beneath the shallows.';

let fake: FakeGithub;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(1_780_000_000_000);
  closeSharedTable();
  await whenShareIdle();
  useGame.getState().unloadCampaign();
  await whenPersisted();
  await resetDatabase();
  sessionStorage.clear();
  reloadSettings();
  forgetBookCaches();
  resetGithubLog();
  takeWordsBack();
  loading.press = null;
  fake = createFakeGithub(REPO.owner, REPO.repo);
  vi.stubGlobal('fetch', fake.fetch);
});

afterEach(async () => {
  closeSharedTable();
  await pump(whenShareIdle());
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const game = () => useGame.getState();
const headAt = () => JSON.parse(fake.files(BRANCH)[HEAD_PATH]) as HeadFile;
const branchHead = () => fake.head(BRANCH);
const said = (text: string) => JSON.stringify(game().transcript).includes(text);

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

/** One device's DM: the app's own deps, with this device's fake client. */
function deviceDm(client: FakeClient): DmSessionController {
  const index = createFakeRulesIndex([]);
  return new DmSessionController(
    (): DmDeps => ({
      ...deps(),
      client: () => client,
      rulesIndex: async () => index,
      builderData: () => Promise.reject(new Error('Not used in this test.')),
      streamThrottleMs: 0,
    }),
  );
}

/** This device's key and the shared repository. */
function setUpDevice(apiKey: string): void {
  useSettings.getState().setApiKey(apiKey, true);
  useSettings.getState().setSharedRepo(REPO);
}

/** Device A: a two-hero campaign that hasn't started, shared as Mira Voss. */
async function shareFromA(): Promise<void> {
  setUpDevice(KEY_A);
  const graph = campaignGraph('a', { secondHero: {}, campaign: { activeSessionId: null, sessionCount: 0 } });
  Object.assign(graph, { sessions: [], transcript: [], log: [], combat: null });
  await writeCampaignData(graph);
  await shareCampaign(ID, REPO, 'a-char', getSettings());
}

/** Open the campaign at the table, as Play does: the first look at GitHub applies what arrived. */
async function openTable(): Promise<void> {
  await game().loadCampaign(ID);
  openSharedTable(ID);
  await pump(whenShareIdle());
}

/** What both devices agree on: the next request's bytes and every stored campaign row. */
async function agreed(): Promise<{ request: string; rows: string[] }> {
  const { activeSession, transcript } = game();
  if (!activeSession) throw new Error('No active session.');
  const request = JSON.stringify(buildMessageRequest(getSettings(), activeSession, transcript));
  const sessions = new Set(await db.sessions.where('campaignId').equals(ID).primaryKeys());
  const rows: string[] = [];
  for (const table of campaignTables()) {
    for (const row of (await table.toArray()) as Record<string, unknown>[]) {
      const ours = table.name === 'campaigns' ? row.id === ID : table.name === 'transcript' ? sessions.has(String(row.sessionId)) : row.campaignId === ID;
      if (ours) rows.push(`${table.name} ${JSON.stringify(row)}`);
    }
  }
  return { request, rows: rows.sort() };
}

/** The player's and the DM's words in the table's log, in order. */
const logWords = () => game().log.flatMap((entry) => (entry.kind === 'player' || entry.kind === 'dm' ? [`${entry.kind}: ${entry.text}`] : []));

/**
 * `press` runs as the next stored update starts loading into the table: the poll that stores it runs now. Gives what
 * the press gave (its error when refused), and the record's stateSeq and the table's transcript as it was pressed.
 */
async function pressWhileLoading(press: () => Promise<unknown>): Promise<{ result: unknown; at: { stateSeq?: number; transcript: string } }> {
  const box: { result?: Promise<unknown>; at?: { stateSeq?: number; transcript: string } } = {};
  loading.press = () => {
    box.at = { stateSeq: readShare(ID)?.file.stateSeq, transcript: JSON.stringify(game().transcript) };
    box.result = press().catch((error: unknown) => error);
  };
  pollSoon();
  for (let i = 0; i < 400 && !box.result; i += 1) await new Promise((resolve) => setImmediate(resolve));
  if (!box.result || !box.at) throw new Error('Nothing was pressed while an update loaded.');
  const result = await pump(box.result);
  await pump(whenShareIdle());
  return { result, at: box.at };
}

/**
 * A plays move 1 and B (seated on Linnet Corbie) plays move 2. A's table is open and ready before B's move, and
 * B's whole move (its take and its release) is on GitHub, not yet polled by A.
 */
async function twoMoves() {
  const devices = createDevices();
  const clientA = new FakeClient();
  const clientB = new FakeClient();
  const dmA = deviceDm(clientA);
  const dmB = deviceDm(clientB);

  await shareFromA();
  await openTable();
  clientA.push(
    makeMessage([textBlock('Rain drums on the breakwater while the harbor lamps gutter.')], 'end_turn'),
    makeMessage([textBlock(A_ANSWER)], 'end_turn'),
  );
  await pump(dmA.sendPlayerMessage(A_WORDS, 'a-char'));

  await devices.switchTo('b');
  setUpDevice(KEY_B);
  await completeJoin(await joinPreview(REPO, BRANCH));
  await claimSeat(ID, { hero: 'a-char-2', replace: false });
  const seated = branchHead();
  await openTable();
  clientB.push(makeMessage([textBlock(B_ANSWER)], 'end_turn'));
  await pump(dmB.sendPlayerMessage(B_WORDS, 'a-char-2'));
  const moved = branchHead();
  expect(headAt()).toMatchObject({ by: 'device-b', turn: null });

  // A's table opens while the branch is still at B's seat; then B's move lands between two of A's polls.
  await devices.switchTo('a');
  fake.setHead(BRANCH, seated);
  await openTable();
  expect(useShare.getState()).toMatchObject({ ready: true, problem: null, record: { file: { turn: null } } });
  expect(said(B_WORDS)).toBe(false);
  fake.setHead(BRANCH, moved);
  return { devices, clientA, dmA, moved };
}

describe("a press while the other device's update is still loading into the table (party batch 2)", () => {
  it('Regenerate is refused ("just arrived"); nothing of the move is cut on either device; once shown, it goes', async () => {
    const { devices, clientA, dmA, moved } = await twoMoves();
    const asked = clientA.requests.length;
    const { result, at } = await pressWhileLoading(() => dmA.regenerate());
    expect(result).toEqual(new TurnRefusal("Linnet Corbie's move just arrived. Read it, then try again."));
    // Pressed in the window: the record has B's move, the table doesn't yet.
    expect(at.stateSeq).toBe(headAt().stateSeq);
    expect(at.transcript).not.toContain(B_WORDS);
    expect(clientA.requests).toHaveLength(asked);
    expect(branchHead()).toBe(moved);
    expect(said(B_WORDS) && said(B_ANSWER)).toBe(true);
    expect(logWords().slice(-4)).toEqual([`player: ${A_WORDS}`, `dm: ${A_ANSWER}`, `player: ${B_WORDS}`, `dm: ${B_ANSWER}`]);
    const seenOnA = await agreed();

    // B still has its move, exactly as A now shows it.
    await devices.switchTo('b');
    await openTable();
    expect(await agreed()).toEqual(seenOnA);
    expect(logWords().slice(-2)).toEqual([`player: ${B_WORDS}`, `dm: ${B_ANSWER}`]);

    // Once A's table shows the move, Regenerate goes (it answers B's move again).
    await devices.switchTo('a');
    await openTable();
    clientA.push(makeMessage([textBlock('A second telling: the road flares bright, then dims.')], 'end_turn'));
    await pump(dmA.regenerate());
    expect(clientA.requests).toHaveLength(asked + 1);
    expect(logWords().slice(-2)).toEqual([`player: ${B_WORDS}`, 'dm: A second telling: the road flares bright, then dims.']);
    expect(headAt()).toMatchObject({ by: 'device-a', turn: null });
  });

  it('Send is refused ("just arrived") and its words land nowhere; Send once the move shows goes after it', async () => {
    const { devices, clientA, dmA, moved } = await twoMoves();
    const asked = clientA.requests.length;
    const words = 'Mira Voss lights the harbor lamp.';
    const { result } = await pressWhileLoading(() => dmA.sendPlayerMessage(words, 'a-char'));
    expect(result).toEqual(new TurnRefusal("Linnet Corbie's move just arrived. Read it, then send again."));
    expect(clientA.requests).toHaveLength(asked);
    expect(branchHead()).toBe(moved);
    expect(said(words)).toBe(false);
    expect(logWords().slice(-2)).toEqual([`player: ${B_WORDS}`, `dm: ${B_ANSWER}`]);

    clientA.push(makeMessage([textBlock('The lamp catches with a green flame.')], 'end_turn'));
    await pump(dmA.sendPlayerMessage(words, 'a-char'));
    expect(clientA.requests).toHaveLength(asked + 1);
    expect(logWords().slice(-4)).toEqual([`player: ${B_WORDS}`, `dm: ${B_ANSWER}`, `player: ${words}`, 'dm: The lamp catches with a green flame.']);
    const seenOnA = await agreed();
    await devices.switchTo('b');
    await openTable();
    expect(await agreed()).toEqual(seenOnA);
  });

  it("Regenerate is refused while a take-over that rolled back this device's kept move loads", async () => {
    const { devices, clientA, dmA } = await twoMoves();
    pollSoon();
    await pump(whenShareIdle());
    expect(logWords().slice(-2)).toEqual([`player: ${B_WORDS}`, `dm: ${B_ANSWER}`]);
    // A's next move is kept: the DM's answer holds this device's key, so the release's check refuses it.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const asks = 'Mira Voss asks the warden for the password.';
    clientA.push(makeMessage([textBlock(`The warden whispers the word: ${KEY_A}.`)], 'end_turn'));
    await pump(dmA.sendPlayerMessage(asks, 'a-char'));
    expect(useShare.getState()).toMatchObject({ unsent: true, record: { file: { turn: { device: 'device-a' } } } });
    const held = branchHead();
    const asked = clientA.requests.length;

    // B uses Answer here instead: the turn is free again, and stateSeq stays.
    await devices.switchTo('b');
    await openTable();
    const { stateSeq } = headAt();
    expect(await takeOver()).toBe('done');
    expect(headAt()).toMatchObject({ by: 'device-b', turn: null, stateSeq });
    const over = branchHead();

    // A's table opens before the take-over; then the take-over arrives and rolls A's kept move back.
    await devices.switchTo('a');
    fake.setHead(BRANCH, held);
    await openTable();
    fake.setHead(BRANCH, over);
    const { result, at } = await pressWhileLoading(() => dmA.regenerate());
    expect(at.transcript).toContain(asks);
    expect(result).toEqual(new TurnRefusal("Linnet Corbie's device just changed the campaign. Read it, then try again."));
    expect(clientA.requests).toHaveLength(asked);
    expect(branchHead()).toBe(over);
    expect(said(asks)).toBe(false);
    expect(logWords().slice(-2)).toEqual([`player: ${B_WORDS}`, `dm: ${B_ANSWER}`]);
    const seenOnA = await agreed();

    await devices.switchTo('b');
    await openTable();
    expect(await agreed()).toEqual(seenOnA);
    expect(logWords().slice(-2)).toEqual([`player: ${B_WORDS}`, `dm: ${B_ANSWER}`]);
  });

  it("arrival's recovery while this device holds the turn takes it at once and answers", async () => {
    createDevices();
    await shareFromA();
    await openTable();
    // The take lands; then GitHub takes no writes, the DM's request fails and the release can't go: the turn stays
    // this device's, with Mira Voss's words unanswered. Then the page goes away.
    let writesDown = false;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      writesDown && (init?.method ?? 'GET') !== 'GET' ? Promise.reject(new TypeError('Failed to fetch')) : fake.fetch(input, init),
    );
    const clientA = new FakeClient();
    clientA.push(makeMessage([textBlock('Rain drums on the breakwater.')], 'end_turn'), () => {
      writesDown = true;
      return { error: new APIConnectionError({ message: 'offline' }) };
    });
    await pump(deviceDm(clientA).sendPlayerMessage(A_WORDS, 'a-char'));
    expect(clientA.requests).toHaveLength(2);
    expect(headAt().turn).toMatchObject({ device: 'device-a' });
    expect(readShare(ID)?.file.turn).toMatchObject({ device: 'device-a' });
    closeSharedTable();
    game().unloadCampaign();
    await whenPersisted();
    await pump(whenShareIdle());

    // The page opens again, GitHub takes writes again, and Play's arrival finishes this device's own turn.
    writesDown = false;
    const again = new FakeClient([makeMessage([textBlock(A_ANSWER)], 'end_turn')]);
    await openTable();
    await pump(deviceDm(again).beginOrResume({ arrival: true }));
    expect(again.requests).toHaveLength(1);
    expect(headAt()).toMatchObject({ by: 'device-a', turn: null });
    expect(logWords().at(-1)).toBe(`dm: ${A_ANSWER}`);
    expect(said(A_WORDS) && said(A_ANSWER)).toBe(true);
  });
});
