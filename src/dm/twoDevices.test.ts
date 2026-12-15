/**
 * Two devices play one shared campaign end to end (party batch 2, B10): the fake GitHub, fake-indexeddb, a fake client
 * and a DmSessionController per device, and createDevices (A14). Invented names and book text only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGame, whenPersisted } from '@/state/gameStore';
import { getSettings, reloadSettings, useSettings } from '@/state/settingsStore';
import { claimSeat, closeSharedTable, openSharedTable, takeOver, takeWordsBack, useShare, whenShareIdle } from '@/state/shareStore';
import { writeCampaignData } from '@/storage/campaignData';
import { campaignTables, db } from '@/storage/db';
import { saveLibrarySource } from '@/storage/library';
import { forgetBookCaches } from '@/storage/party/books';
import { HEAD_PATH } from '@/storage/party/format';
import { resetGithubLog } from '@/storage/party/githubLog';
import { completeJoin, joinPreview, shareCampaign } from '@/storage/party/share';
import { readShare } from '@/storage/party/shareState';
import { campaignGraph, resetDatabase } from '@/storage/testData';
import { createDevices } from '@/test/devices';
import { createFakeGithub, type FakeGithub } from '@/test/fakeGithub';
import { TEST_BOOK_TEXTS, testBookSource } from '@/test/fixtures';
import { DEFAULT_SETTINGS, MODELS, type AppSettings, type SharedRepoSettings } from '@/types';
import { deps, type DmDeps } from './deps';
import { buildMessageRequest } from './request';
import { makeMessage, textBlock, toolUseBlock } from './scripted';
import { DmSessionController } from './session';
import { FakeClient } from './testing/fakeClient';
import { createFakeRulesIndex } from './testing/fakeData';

const ID = 'a-camp';
const BRANCH = 'party-a-camp';
const REPO: SharedRepoSettings = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: 'github_pat_TEST_ONLY' };
const PATCH = /^PATCH .*\/git\/refs\/heads\/party-a-camp$/;
const REF_READ = /^GET .*\/git\/ref\/heads\/party-a-camp$/;
const BOOK = testBookSource();
/** Device B's own model and effort: a shared session's requests use the frozen ones on both devices (B1). */
const OTHER_MODEL = MODELS.find((m) => m.id !== DEFAULT_SETTINGS.model)?.id ?? DEFAULT_SETTINGS.model;

let fake: FakeGithub;
/** Every request body sent to the fake GitHub. */
let sent: string[];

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
  fake = createFakeGithub(REPO.owner, REPO.repo);
  sent = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body === 'string') sent.push(init.body);
    return fake.fetch(input, init);
  });
});

afterEach(async () => {
  closeSharedTable();
  await pump(whenShareIdle());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const game = () => useGame.getState();
const requests = (match: RegExp) => fake.requests.filter((r) => match.test(`${r.method} ${r.path}`)).length;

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

/** One device's DM: the app's own deps, with this device's fake client and an index over the book. */
function deviceDm(client: FakeClient): DmSessionController {
  const index = {
    ...createFakeRulesIndex(BOOK.entries),
    sources: () => [{ id: BOOK.source.id, name: BOOK.source.title, count: BOOK.entries.length }],
  };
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

/** This device's key, the shared repository, its own settings and the book in its Library. */
async function setUpDevice(apiKey: string, own: Partial<AppSettings> = {}): Promise<void> {
  useSettings.getState().setApiKey(apiKey, true);
  useSettings.getState().setSharedRepo(REPO);
  useSettings.getState().update(own);
  await saveLibrarySource(BOOK.source, BOOK.entries);
  forgetBookCaches();
}

/** Open the campaign at the table, as Play does: the first look at GitHub applies what arrived. */
async function openTable(): Promise<void> {
  await game().loadCampaign(ID);
  openSharedTable(ID);
  await pump(whenShareIdle());
}

/** What both devices agree on once a move has arrived: the next request's bytes and every stored campaign row. */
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

/** Every 32-unit stretch of the book's texts found in a file on the fake GitHub or in anything sent to it. */
function bookTextOnGithub(): string[] {
  const texts = [...Object.values(fake.files(BRANCH)), ...sent];
  const found: string[] = [];
  for (const text of TEST_BOOK_TEXTS) {
    for (let i = 0; i + 32 <= text.length; i += 1) {
      const stretch = text.slice(i, i + 32);
      if (texts.some((file) => file.includes(stretch))) found.push(stretch);
    }
  }
  return found;
}

describe('two devices, one campaign (party batch 2)', () => {
  it('shares, joins, plays both ways, and rolls back a regenerate whose release stayed undecided', async () => {
    const devices = createDevices();
    const clientA = new FakeClient();
    const clientB = new FakeClient();
    const dmA = deviceDm(clientA);
    const dmB = deviceDm(clientB);

    // Device A: the book, a two-hero campaign that hasn't started, shared as Mira Voss.
    await setUpDevice('sk-ant-TEST-ONLY');
    const graph = campaignGraph('a', { secondHero: {}, campaign: { activeSessionId: null, sessionCount: 0 } });
    Object.assign(graph, { sessions: [], transcript: [], log: [], combat: null });
    await writeCampaignData(graph);
    await shareCampaign(ID, REPO, 'a-char', getSettings());
    await openTable();

    // A's move: the session opens, Mira Voss asks, and the DM reads the book before answering.
    clientA.push(
      makeMessage([textBlock('Rain drums on the breakwater while the harbor lamps gutter.')], 'end_turn'),
      makeMessage([toolUseBlock('tu-wardens', 'lookup_rules', { query: 'Lantern Wardens' })], 'tool_use'),
      makeMessage([textBlock('The warden turns a brass key over in weathered fingers.')], 'end_turn'),
    );
    await dmA.sendPlayerMessage('Mira Voss asks the warden about the old lights.', 'a-char');
    expect(clientA.requests).toHaveLength(3);
    expect(JSON.stringify(clientA.requests[2].messages)).toContain(TEST_BOOK_TEXTS[0]);
    expect(useShare.getState().record?.file).toMatchObject({ by: 'device-a', turn: null });
    let published = await agreed();
    expect(published.rows.some((row) => row.includes(TEST_BOOK_TEXTS[0]))).toBe(true);
    // The lookup went to GitHub with the move; its book text went as pointers.
    expect(sent.some((body) => body.includes('tu-wardens'))).toBe(true);
    expect(bookTextOnGithub()).toEqual([]);

    // Device B: its own key, model and effort, and the same book. It joins, takes Linnet Corbie's seat and applies
    // A's move.
    await devices.switchTo('b');
    expect(OTHER_MODEL).not.toBe(DEFAULT_SETTINGS.model);
    await setUpDevice('sk-ant-OTHER-TEST-ONLY', { model: OTHER_MODEL, effort: 'low' });
    await completeJoin(await joinPreview(REPO, BRANCH));
    await claimSeat(ID, { hero: 'a-char-2', replace: false });
    await openTable();
    expect(readShare(ID)?.seat).toBe('a-char-2');
    expect(await agreed()).toEqual(published);
    expect(bookTextOnGithub()).toEqual([]);

    // B plays a move with the session's frozen model and effort; A applies it.
    clientB.push(makeMessage([textBlock('The drowned road glows green beneath the shallows.')], 'end_turn'));
    await dmB.sendPlayerMessage('Linnet Corbie follows the drowned road.', 'a-char-2');
    expect(clientB.requests).toHaveLength(1);
    expect(clientB.requests[0]).toMatchObject({ model: DEFAULT_SETTINGS.model, output_config: { effort: DEFAULT_SETTINGS.effort } });
    expect(useShare.getState().record?.file).toMatchObject({ by: 'device-b', turn: null });
    published = await agreed();
    expect(bookTextOnGithub()).toEqual([]);

    await devices.switchTo('a');
    await openTable();
    expect(await agreed()).toEqual(published);
    expect(bookTextOnGithub()).toEqual([]);

    // A regenerates B's answer, but the release's ref update and every read of the ref after it fail: 'kept', pending.
    const reads = requests(REF_READ);
    clientA.push(() => {
      // The take has landed by the time the DM is asked: the failures are the release's.
      fake.failNext(PATCH, 'network');
      // The release's four reads, then the poll's four that try to decide the pending commit.
      for (let i = 0; i < 8; i += 1) fake.failNext(REF_READ, 'network');
      return makeMessage([textBlock('A second telling: the road flares bright, then dims.')], 'end_turn');
    });
    await pump(dmA.regenerate());
    expect(JSON.stringify(game().transcript)).toContain('A second telling');
    expect(readShare(ID)?.pending).toMatchObject({ intent: { kind: 'release' } });
    expect(useShare.getState().unsent).toBe(true);
    const held = fake.head(BRANCH);
    expect(JSON.parse(fake.files(BRANCH)[HEAD_PATH])).toMatchObject({ by: 'device-a', turn: { device: 'device-a', kind: 'other' } });

    // B sees A holding the turn, answers there instead and plays.
    await pump(devices.switchTo('b'));
    expect(requests(REF_READ) - reads).toBe(8);
    await openTable();
    expect(useShare.getState().record?.file.turn).toMatchObject({ device: 'device-a', kind: 'other' });
    expect(await agreed()).toEqual(published);
    expect(bookTextOnGithub()).toEqual([]);
    expect(await takeOver()).toBe('done');
    clientB.push(makeMessage([textBlock('Linnet Corbie reaches dry ground before the third bell.')], 'end_turn'));
    await dmB.sendPlayerMessage('Linnet Corbie runs for the vaulted shelter.', 'a-char-2');
    expect(useShare.getState().record?.file).toMatchObject({ by: 'device-b', turn: null });
    published = await agreed();
    expect(published.request).not.toContain('A second telling');
    const head = fake.head(BRANCH);
    expect(head).not.toBe(held);

    // A reopens: its pending release is lost, and its regenerated answer is rolled back to B's copy.
    await devices.switchTo('a');
    await openTable();
    await dmA.beginOrResume({ arrival: true });
    expect(readShare(ID)?.pending).toBeNull();
    expect(fake.head(BRANCH)).toBe(head);
    expect(JSON.stringify(game().transcript)).not.toContain('A second telling');
    expect(clientA.requests).toHaveLength(4);
    expect(await agreed()).toEqual(published);
    expect(bookTextOnGithub()).toEqual([]);
  });
});
