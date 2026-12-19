import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_BUILD } from '@/lib/build';
import { bookFingerprint } from '@/lib/importedContent';
import { createFakeGithub, type FakeGithub } from '@/test/fakeGithub';
import { sampleSession, sharedHead, shareRecord, TEST_BOOK_TEXTS, testBookSource } from '@/test/fixtures';
import { DEFAULT_SETTINGS, type AppSettings, type Feature, type Session, type SharedRepoSettings, type TranscriptMessage } from '@/types';
import { writeCampaignData } from '../campaignData';
import { campaignTables, db } from '../db';
import { onCampaignChange, type CampaignChange } from '../events';
import { cantSeeSharedRepo, JOIN_READ_ONLY_ERROR, JOIN_TOKEN_ERROR, PUBLIC_REPO_ERROR } from '../githubSync';
import { saveImage } from '../images';
import { saveLibrarySource } from '../library';
import { campaignGraph, resetDatabase, type GraphOptions } from '../testData';
import type { CampaignData } from '../types';
import { bookCopyId, UnreadableShare } from './bookRuns';
import { BooksNeeded, decodeFile, forgetBookCaches } from './books';
import {
  HEAD_PATH,
  parseHead,
  sessionPath,
  STATE_PATH,
  turnsPath,
  type HeadFile,
  type Intent,
  type LiveScope,
  type SessionFile,
  type TurnsFile,
} from './format';
import { resetGithubLog, ShareHttpError } from './githubLog';
import {
  assertPublishable,
  completeJoin,
  fetchUpdate,
  joinPreview,
  openShare,
  ownCopyOpen,
  ownCopyRefusal,
  peekHead,
  prepareCommit,
  pullHead,
  removeSharedCampaign,
  sendCommit,
  shareCampaign,
  storeUpdate,
  TurnHeld,
  type PublishOutcome,
  type ShareContext,
} from './share';
import { DEVICE_ID_KEY, forgetShare, isSharedCampaign, noteSharedTrim, readShare, SHARE_KEY_PREFIX, updateShare, writeShare } from './shareState';

const ID = 'a-camp';
const BRANCH = 'party-a-camp';
const REPO: SharedRepoSettings = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: 'github_pat_TEST_ONLY' };
const SETTINGS: AppSettings = { ...DEFAULT_SETTINGS, apiKey: 'sk-ant-TEST-ONLY', sharedRepo: REPO };
const KEY_IN_FILE = "Nothing was sent to GitHub: the shared copy would have contained one of this device's keys.";
const TITLE = 'Tides of the Drowned Coast';
/** 40 units of the first test book entry, and 50 of the second. */
const QUOTE = TEST_BOOK_TEXTS[0].slice(0, 40);
const QUOTE_2 = TEST_BOOK_TEXTS[1].slice(10, 60);

let fake: FakeGithub;

beforeEach(async () => {
  await resetDatabase();
  forgetBookCaches();
  resetGithubLog();
  fake = createFakeGithub(REPO.owner, REPO.repo);
  vi.stubGlobal('fetch', fake.fetch);
  localStorage.setItem(DEVICE_ID_KEY, 'device-a');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Campaign a, ready to share: two heroes (one with `solo`), both sessions ended, no active session. */
async function seedShareable(opts: GraphOptions & { solo?: boolean } = {}): Promise<CampaignData> {
  const { solo, ...graphOpts } = opts;
  const graph = campaignGraph('a', {
    ...(solo ? {} : { secondHero: {} }),
    ...graphOpts,
    campaign: { activeSessionId: null, ...graphOpts.campaign },
  });
  graph.sessions = graph.sessions.map((s) => ({ ...s, status: 'ended', endedAt: s.endedAt ?? 1_700_002_000_000 }));
  await writeCampaignData(graph);
  return graph;
}

async function addBook(opts: Parameters<typeof testBookSource>[0] = {}): Promise<void> {
  const { source, entries } = testBookSource(opts);
  await saveLibrarySource(source, entries);
  forgetBookCaches();
}

/** Mira's feature quoting the test book, marked as copied from it. */
const bookFeature = (description: string, title = TITLE): Feature => ({
  id: 'a-feat-book',
  name: 'Warden Oath',
  source: 'feat',
  description,
  ref: { sourceId: 'book-tides', sourceTitle: title, entryId: 'lib:book-tides:1', kind: 'feat', entryName: 'Warden Oath', textHash: '', textCopied: true },
});

function context(): ShareContext {
  const opened = openShare(ID, SETTINGS);
  if (!opened || !('ctx' in opened)) throw new Error('Not shared on this device.');
  return opened.ctx;
}

async function publish(intent: Intent): Promise<PublishOutcome> {
  const ctx = context();
  return sendCommit(ctx, await prepareCommit(ctx, intent));
}

const take = (words: string): Intent => ({ kind: 'take', turn: { device: 'device-a', kind: 'message', hero: 'a-char', words, at: 1_780_000_000_000 } });

/** Session 3 starts here with `params` as its first rows, written as the store writes (dirty + 1). */
async function startSession(params: TranscriptMessage['param'][]): Promise<Session> {
  const session = sampleSession({ id: 'a-sess-3', campaignId: ID, number: 3, systemPrompt: 'You are the DM for Mira Voss and Linnet Corbie.' });
  await db.sessions.put(session);
  await db.campaigns.update(ID, { activeSessionId: session.id, sessionCount: 3 });
  await addRows(session.id, 1, params);
  return session;
}

async function addRows(sessionId: string, from: number, params: TranscriptMessage['param'][]): Promise<void> {
  await db.transcript.bulkPut(
    params.map((param, i) => ({ id: `a-r${from + i}`, sessionId, seq: from + i, param, createdAt: 1_780_000_000_000 + from + i })),
  );
  updateShare(ID, { dirty: (readShare(ID)?.dirty ?? 0) + 1 });
}

const headAt = (branch = BRANCH) => JSON.parse(fake.files(branch)[HEAD_PATH]) as HeadFile;

/** Every 32-unit stretch of the test book that `text` holds. */
function bookStretches(text: string): string[] {
  const found: string[] = [];
  for (const entry of TEST_BOOK_TEXTS) {
    for (let i = 0; i + 32 <= entry.length; i += 1) if (text.includes(entry.slice(i, i + 32))) found.push(entry.slice(i, i + 32));
  }
  return found;
}

const allFiles = () => Object.values(fake.files(BRANCH)).join('\n');

/** The other device's move: head.json (and files) merged over the branch's head. */
function pushFromB(patch: Partial<HeadFile>, files: Record<string, string> = {}): string {
  const applied = headAt();
  return fake.push(BRANCH, { [HEAD_PATH]: JSON.stringify({ ...applied, by: 'device-b', seq: applied.seq + 1, ...patch }), ...files });
}

/** This browser becomes the second device: its own id, no rows and no record. */
async function becomeDeviceB(): Promise<void> {
  await Promise.all(db.tables.map((table) => table.clear()));
  localStorage.removeItem(`${SHARE_KEY_PREFIX}${ID}`);
  localStorage.setItem(DEVICE_ID_KEY, 'device-b');
  forgetBookCaches();
}

const writes = () => fake.requests.filter((r) => r.method !== 'GET').length;

describe('shareCampaign', () => {
  it('writes the branch: head.json, state.json and a file per ended session, then the record', async () => {
    const graph = await seedShareable();
    const record = await shareCampaign(ID, REPO, 'a-char', SETTINGS);

    const files = fake.files(BRANCH);
    expect(Object.keys(files).sort()).toEqual([HEAD_PATH, sessionPath(1, 'a-sess-1'), sessionPath(2, 'a-sess-2'), STATE_PATH]);
    const head = headAt();
    expect(head).toEqual({
      format: 1,
      app: APP_BUILD,
      campaignId: ID,
      name: 'Campaign a',
      heroes: [
        { id: 'a-char', name: 'Mira Voss' },
        { id: 'a-char-2', name: 'Linnet Corbie' },
      ],
      seq: 1,
      stateSeq: 1,
      by: 'device-a',
      turn: null,
      next: null,
      seats: { 'device-a': 'a-char' },
      live: null,
      sessions: ['0001-a-sess-1.json', '0002-a-sess-2.json'],
      books: [],
    });
    const state = (await decodeFile(files[STATE_PATH])) as LiveScope;
    expect(JSON.stringify(state.campaign)).toBe(JSON.stringify(await db.campaigns.get(ID)));
    expect(state.heroes.map((h) => h.id)).toEqual(['a-char', 'a-char-2']);
    expect(state.session).toBeNull();
    const first = (await decodeFile(files[sessionPath(1, 'a-sess-1')])) as SessionFile;
    const { pendingToolResults: _none, ...s1 } = graph.sessions[0];
    expect(first).toEqual({ session: { ...s1, systemPrompt: '' }, log: graph.log.filter((e) => e.sessionId === 'a-sess-1'), turns: [] });

    expect(record).toEqual({
      owner: REPO.owner,
      repo: REPO.repo,
      branch: BRANCH,
      seat: 'a-char',
      head: fake.head(BRANCH),
      tree: expect.any(String),
      file: head,
      sharedSeq: 0,
      trimFrom: null,
      dirty: 0,
      pending: null,
      words: null,
      reload: false,
      turnSeenAt: null,
    });
    expect(readShare(ID)).toEqual(record);
  });

  it('gives a one-hero campaign its party key, published and stored alike', async () => {
    await seedShareable({ solo: true });
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
    const state = (await decodeFile(fake.files(BRANCH)[STATE_PATH])) as LiveScope;
    expect(state.campaign.party).toEqual([{ characterId: 'a-char' }]);
    expect(JSON.stringify(await db.campaigns.get(ID))).toBe(JSON.stringify(state.campaign));
  });

  it('refuses with its words, in order, and sends nothing', async () => {
    const graph = campaignGraph('a', { secondHero: {} });
    await writeCampaignData(graph);
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow(
      'End this session first: a campaign starts playing on two devices with its next session.',
    );

    await resetDatabase();
    localStorage.setItem(DEVICE_ID_KEY, 'device-a');
    await writeCampaignData({ ...campaignGraph('a', { campaign: { activeSessionId: null, characterId: null } }), character: null });
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow('Build the first hero before sharing the campaign.');

    await resetDatabase();
    localStorage.setItem(DEVICE_ID_KEY, 'device-a');
    await seedShareable();
    await expect(shareCampaign(ID, REPO, 'a-stranger', SETTINGS)).rejects.toThrow("That hero isn't part of this campaign.");

    fake.visibility = 'public';
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow(PUBLIC_REPO_ERROR);
    fake.visibility = 'private';

    writeShare(ID, shareRecord({ branch: BRANCH, file: sharedHead({ campaignId: ID }) }));
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow('This campaign is already shared.');
    forgetShare(ID);

    fake.push(BRANCH, { 'party/head.json': '{}' });
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow('This campaign is already shared in lantern-keepers/drowned-lantern.');
    fake.setHead(BRANCH, null);

    fake.empty = true;
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow(
      'The repository is empty: add a README on GitHub (Add file → Create new file works too), then share again.',
    );
    expect(isSharedCampaign(ID)).toBe(false);
  });

  it("names a book the sheet quotes that isn't in the Library, and sends nothing", async () => {
    await seedShareable({ character: { features: [bookFeature(`Mira swore: ${QUOTE}`)] } });
    const before = writes();
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow(
      `This campaign holds text from “${TITLE}”, which isn't in this device's Library any more. Import it again before sharing.`,
    );
    expect(writes()).toBe(before);
    expect(fake.head(BRANCH)).toBeNull();
  });

  it("refuses a copy holding one of this device's keys, and sends nothing", async () => {
    const graph = await seedShareable();
    await db.journal.put({ ...graph.journal[0], summary: `My key: ${SETTINGS.apiKey}` });
    const before = writes();
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow(KEY_IN_FILE);
    expect(writes()).toBe(before);
    expect(isSharedCampaign(ID)).toBe(false);
  });

  it.each([
    ['a hero', 'the id of Linnet Corbie'],
    ['an ended session', "a session's id"],
  ])("refuses %s with a hand-made id the other device can't read, and sends nothing", async (_name, what) => {
    // A backup imported in 'replace' mode keeps its ids, which need only be non-empty.
    const graph = campaignGraph('a', { secondHero: what.includes('Linnet') ? { id: 'linnet.corbie' } : {}, campaign: { activeSessionId: null } });
    const old = 'a-sess-1';
    const id = what.includes('Linnet') ? old : 'a sess 1';
    graph.sessions = graph.sessions.map((s) => ({ ...s, id: s.id === old ? id : s.id, status: 'ended', endedAt: s.endedAt ?? 1_700_002_000_000 }));
    graph.transcript = graph.transcript.map((m) => (m.sessionId === old ? { ...m, sessionId: id } : m));
    graph.log = graph.log.map((e) => (e.sessionId === old ? { ...e, sessionId: id } : e));
    await writeCampaignData(graph);
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow(
      `Nothing was sent to GitHub: ${what} isn't one a shared campaign can use (letters, digits, - and _, at most 100). Duplicate the ` +
        'campaign on the Home page (the copy gets new ids), then share the copy.',
    );
    // Only the repository check reached GitHub.
    expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /repos/${REPO.owner}/${REPO.repo}`]);
    expect(fake.head(BRANCH)).toBeNull();
    expect(isSharedCampaign(ID)).toBe(false);
  });

  it('refuses a copy holding text from more than 64 books, in the share and in a commit, and sends nothing', async () => {
    const tooMany =
      'Nothing was sent to GitHub: the campaign holds text from more than 64 books, and a shared campaign can hold text from 64 at most.';
    // 65 invented books, each 32-unit stretch of one naming its number.
    const texts = Array.from({ length: 65 }, (_, n) => {
      const tag = String(n).padStart(3, '0');
      return `Tally ${tag}: lamp ${tag}, wharf ${tag}, tide ${tag}, bell ${tag}, reef ${tag}, keel ${tag}, mast ${tag}.`;
    });
    for (const [n, text] of texts.entries()) await addBook({ id: `book-ledger-${n}`, title: `Harbor Ledger ${n}`, texts: [text] });
    const graph = await seedShareable();
    const entry = graph.journal[0];
    await db.journal.put({ ...entry, summary: texts.join('\n') });
    await expect(shareCampaign(ID, REPO, 'a-char', SETTINGS)).rejects.toThrow(tooMany);
    expect(writes()).toBe(0);
    expect(isSharedCampaign(ID)).toBe(false);

    // 64 is the most a head lists: shared.
    await db.journal.put({ ...entry, summary: texts.slice(0, 64).join('\n') });
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
    expect(headAt().books).toHaveLength(64);
    // An edit bringing in the 65th sends nothing.
    await db.journal.put({ ...entry, summary: texts.join('\n') });
    updateShare(ID, { dirty: 1 });
    const before = writes();
    await expect(publish({ kind: 'edit' })).rejects.toThrow(tooMany);
    expect(writes()).toBe(before);
    expect(readShare(ID)?.file.books).toHaveLength(64);
  });
});

describe('book text', () => {
  it('publishes pointers for a sheet, a transcript and a message quoting a book, and never the words', async () => {
    await addBook();
    const graph = await seedShareable({ character: { features: [bookFeature(`Mira swore: ${QUOTE}`)] } });
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
    const head = headAt();
    expect(head.books).toEqual([{ id: bookCopyId(TEST_BOOK_TEXTS), fingerprint: bookFingerprint(TEST_BOOK_TEXTS), title: TITLE, from: 'device-a' }]);
    expect(bookStretches(allFiles())).toEqual([]);

    const message = `Mira Voss asks: ${QUOTE}`;
    expect((await publish(take(message))).kind).toBe('landed');
    expect(headAt().turn?.words).toBe('Mira Voss asks: ');
    expect(bookStretches(allFiles())).toEqual([]);

    await startSession([
      { role: 'user', content: message },
      { role: 'assistant', content: [{ type: 'text', text: `The lamp answers: ${QUOTE_2}` }] },
    ]);
    expect((await publish({ kind: 'release', next: 'a-char-2' })).kind).toBe('landed');
    const files = fake.files(BRANCH);
    expect(bookStretches(allFiles())).toEqual([]);
    expect(headAt().books).toEqual(head.books);

    // The words come back exactly.
    const turns = (await decodeFile(files[turnsPath('a-sess-3', 3)])) as TurnsFile;
    expect(turns.rows.map((m) => m.param)).toEqual([
      { role: 'user', content: message },
      { role: 'assistant', content: [{ type: 'text', text: `The lamp answers: ${QUOTE_2}` }] },
    ]);
    const state = (await decodeFile(files[STATE_PATH])) as LiveScope;
    expect(state.heroes[0].features.at(-1)?.description).toBe(`Mira swore: ${QUOTE}`);
    expect(state.heroes[0].features.length).toBe(graph.character?.features.length);
  });

  it('shares a book with a 250-code-point title: the head carries its first 200, and the other device reads it', async () => {
    // A file name used as the title, the 200th code point an emoji (two UTF-16 units).
    const long = `${'Tides of the Drowned Coast, notes '.repeat(6).slice(0, 199)}🌊${' kept by the harbor wardens'.padEnd(50, '.')}`;
    expect([...long]).toHaveLength(250);
    await addBook({ title: long });
    await seedShareable({ character: { features: [bookFeature(`Mira swore: ${QUOTE}`, long)] } });
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);

    const head = parseHead(fake.files(BRANCH)[HEAD_PATH]) as HeadFile;
    expect(head.books.map((book) => book.title)).toEqual([`${long.slice(0, 199)}🌊`]);

    await becomeDeviceB();
    await addBook({ title: long });
    expect((await joinPreview(REPO, BRANCH)).books).toEqual([{ book: head.books[0], state: 'here' }]);
  });

  it("refuses a lookup naming a book that isn't here: BooksNeeded, nothing sent", async () => {
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
    await startSession([
      { role: 'user', content: 'Mira Voss looks up the wardens.' },
      { role: 'assistant', content: [{ type: 'text', text: '<imported-content source="The Salt Ledger">Wardens keep lamps.</imported-content>' }] },
    ]);
    const before = writes();
    const error = await publish({ kind: 'release', next: null }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BooksNeeded);
    expect((error as BooksNeeded).checks).toEqual([
      { book: { id: '', fingerprint: '', title: 'The Salt Ledger', from: 'device-a' }, state: 'missing' },
    ]);
    expect(writes()).toBe(before);
  });
});

describe('joinPreview', () => {
  beforeEach(async () => {
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
  });

  it('gives the Join words for each failure', async () => {
    await expect(joinPreview({ ...REPO, repo: 'sunken-bell' }, BRANCH)).rejects.toThrow(
      cantSeeSharedRepo({ owner: REPO.owner, repo: 'sunken-bell' }),
    );
    fake.canPush = false;
    await expect(joinPreview(REPO, BRANCH)).rejects.toThrow(JOIN_READ_ONLY_ERROR);
    fake.canPush = true;
    fake.failNext(/^GET \/repos\/lantern-keepers\/drowned-lantern$/, { status: 401 });
    await expect(joinPreview(REPO, BRANCH)).rejects.toThrow(JOIN_TOKEN_ERROR);
    fake.failNext(/^GET .*\/commits\/party-a-camp$/, { status: 403 });
    await expect(joinPreview(REPO, BRANCH)).rejects.toThrow(cantSeeSharedRepo(REPO));
    await expect(joinPreview(REPO, 'party-elsewhere')).rejects.toThrow('No shared campaign with that link in lantern-keepers/drowned-lantern.');
    pushFromB({ app: { run: (APP_BUILD.run ?? 0) + 1, sha: 'newer' } });
    await expect(joinPreview(REPO, BRANCH)).rejects.toThrow(
      'This campaign was shared from a newer Solo DM. Reload this page, then open the link again.',
    );
  });

  it("says whether this device has the campaign: shared, its own (named), or not at all", async () => {
    expect(await joinPreview(REPO, BRANCH)).toMatchObject({ existing: 'shared', localName: null, file: headAt(), commit: fake.head(BRANCH) });
    forgetShare(ID);
    expect(await joinPreview(REPO, BRANCH)).toMatchObject({ existing: 'solo', localName: 'Campaign a' });
    await becomeDeviceB();
    expect(await joinPreview(REPO, BRANCH)).toMatchObject({ existing: 'none', localName: null, books: [] });
  });
});

describe('completeJoin', () => {
  it("never stores over this device's own campaign, also one stored after the preview", async () => {
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
    forgetShare(ID);
    const solo = await joinPreview(REPO, BRANCH);
    await expect(completeJoin(solo)).rejects.toThrow(ownCopyRefusal('Campaign a'));

    await becomeDeviceB();
    const preview = await joinPreview(REPO, BRANCH);
    expect(preview.existing).toBe('none');
    await writeCampaignData({ ...campaignGraph('a', { campaign: { name: 'My Lantern' } }) });
    const rows = JSON.stringify(await db.transcript.toArray());
    await expect(completeJoin(preview)).rejects.toThrow(ownCopyRefusal('My Lantern'));
    expect(JSON.stringify(await db.transcript.toArray())).toBe(rows);
    expect((await db.campaigns.get(ID))?.name).toBe('My Lantern');
    expect(isSharedCampaign(ID)).toBe(false);
  });

  it('stores again over a copy joined here (Join retried)', async () => {
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
    await becomeDeviceB();
    const preview = await joinPreview(REPO, BRANCH);
    expect(await completeJoin(preview)).toBe(ID);
    expect(await completeJoin(preview)).toBe(ID);
    expect(readShare(ID)).toMatchObject({ seat: null, dirty: 0, head: fake.head(BRANCH), file: headAt() });
  });

  it("stores every row byte-identical to the sharing device's, and the same system prompt", async () => {
    await addBook();
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
    await startSession([
      { content: `Mira Voss reads aloud: ${QUOTE}`, role: 'user' } as TranscriptMessage['param'],
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'The DM rolls.' },
          { type: 'tool_use', id: 'toolu_1', name: 'roll_dice', input: { reason: 'Perception', notation: '1d20+3' } },
        ],
      },
    ]);
    expect((await publish({ kind: 'release', next: null })).kind).toBe('landed');
    const rowsA = (await db.transcript.where('sessionId').equals('a-sess-3').sortBy('seq')).map((row) => JSON.stringify(row));
    const promptA = (await db.sessions.get('a-sess-3'))?.systemPrompt;

    await becomeDeviceB();
    await addBook();
    await completeJoin(await joinPreview(REPO, BRANCH));
    const rowsB = (await db.transcript.where('sessionId').equals('a-sess-3').sortBy('seq')).map((row) => JSON.stringify(row));
    expect(rowsB).toEqual(rowsA);
    expect((await db.sessions.get('a-sess-3'))?.systemPrompt).toBe(promptA);
    expect(readShare(ID)).toMatchObject({ seat: null, sharedSeq: 2, dirty: 0 });
  });
});

describe("completeJoin over this device's own copy (extras E4)", () => {
  /** Every campaign row on this device, table by table. */
  const snapshot = async () => JSON.stringify(await Promise.all(campaignTables().map((t) => t.toArray())));
  let heard: CampaignChange[];
  let stopListening: () => void;

  /** This device's own copy of the campaign: a campaign of its own under the shared id, with one picture. */
  async function ownCopy(): Promise<CampaignData> {
    const graph = campaignGraph('a', { campaign: { name: 'My Lantern' } });
    await writeCampaignData(graph);
    await saveImage({
      id: 'img-1',
      campaignId: ID,
      sessionId: null,
      title: 'The lantern',
      subject: 'scene',
      prompt: 'p',
      model: 'm',
      mime: 'image/webp',
      blob: new Blob([new Uint8Array([1])], { type: 'image/webp' }),
      createdAt: 1,
    });
    return graph;
  }

  beforeEach(async () => {
    // The shared copy, made on device A: shared, then a published release with a live session.
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
    await startSession([
      { role: 'user', content: 'Mira Voss lights the lamp.' },
      { role: 'assistant', content: [{ type: 'text', text: 'The flame turns green.' }] },
    ]);
    expect((await publish({ kind: 'release', next: null })).kind).toBe('landed');
    await becomeDeviceB();
    heard = [];
    stopListening = onCampaignChange((change) => heard.push(change));
  });

  afterEach(() => {
    stopListening();
    Reflect.deleteProperty(window.navigator, 'locks');
    vi.restoreAllMocks();
  });

  it('with consent, stores the rows and the record of a fresh join, keeps the pictures and tells the other tabs', async () => {
    await ownCopy();
    const preview = await joinPreview(REPO, BRANCH);
    expect(preview).toMatchObject({ existing: 'solo', localName: 'My Lantern' });
    expect(await completeJoin(preview, { replaceOwn: true })).toBe(ID);
    const replaced = await snapshot();
    const record = readShare(ID);
    expect(record).toMatchObject({ seat: null, head: fake.head(BRANCH), sharedSeq: 2, dirty: 0 });
    expect(await db.images.get('img-1')).toMatchObject({ campaignId: ID, title: 'The lantern' });
    expect(heard).toEqual([{ type: 'replaced', campaignId: ID }]);

    // A fresh join of the same commit on an empty device.
    await becomeDeviceB();
    await completeJoin(await joinPreview(REPO, BRANCH));
    expect(replaced).toBe(await snapshot());
    expect(record).toEqual(readShare(ID));
    expect(heard).toEqual([{ type: 'replaced', campaignId: ID }]);
  });

  it('refuses while another tab plays the own copy, and stores nothing', async () => {
    await ownCopy();
    const preview = await joinPreview(REPO, BRANCH);
    const before = await snapshot();
    // Another tab holds the campaign's Web Lock (as in campaigns.test.ts).
    Object.defineProperty(window.navigator, 'locks', {
      configurable: true,
      value: {
        request: () => new Promise(() => {}),
        query: async () => ({ held: [{ name: 'solo-dm:campaign:a-camp', mode: 'exclusive' }], pending: [] }),
      },
    });
    await expect(completeJoin(preview, { replaceOwn: true })).rejects.toThrow(ownCopyOpen('My Lantern'));
    expect(ownCopyOpen('My Lantern')).toBe('“My Lantern” is open at the table in another tab or window. Close that tab, then press Join again.');
    expect(await snapshot()).toBe(before);
    expect(isSharedCampaign(ID)).toBe(false);
    expect(heard).toEqual([]);
  });

  it('keeps the own copy whole when a row of the shared copy clashes with another campaign here', async () => {
    const graph = await ownCopy();
    await db.journal.put({ ...graph.journal[0], campaignId: 'b-camp' });
    const preview = await joinPreview(REPO, BRANCH);
    const before = await snapshot();
    await expect(completeJoin(preview, { replaceOwn: true })).rejects.toThrow(
      "This device can't read the shared copy on GitHub: A row of the shared copy clashes with another campaign on this device.",
    );
    expect(await snapshot()).toBe(before);
    expect(readShare(ID)).toBeNull();
    expect(heard).toEqual([]);
  });

  it("tells the tabs the own copy was replaced also when the record can't be kept after the rows are stored", async () => {
    await ownCopy();
    const preview = await joinPreview(REPO, BRANCH);
    // The browser's storage is full for the record only (writeShare runs after the transaction has committed).
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === SHARE_KEY_PREFIX + ID) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    await expect(completeJoin(preview, { replaceOwn: true })).rejects.toThrow('The quota has been exceeded.');
    // The rows are the shared copy's, without a record; a store holding the own copy must hear of it.
    expect((await db.campaigns.get(ID))?.name).toBe('Campaign a');
    expect(isSharedCampaign(ID)).toBe(false);
    expect(heard).toEqual([{ type: 'replaced', campaignId: ID }]);
  });

  it("refuses an own copy stored after a lookup that found none, consent or not", async () => {
    const preview = await joinPreview(REPO, BRANCH);
    expect(preview.existing).toBe('none');
    await ownCopy();
    const before = await snapshot();
    await expect(completeJoin(preview, { replaceOwn: true })).rejects.toThrow(ownCopyRefusal('My Lantern'));
    expect(ownCopyRefusal('My Lantern')).toBe(
      "This device has “My Lantern” as a campaign of its own, so the shared copy wasn't stored. Look up the campaign again to replace it.",
    );
    expect(await snapshot()).toBe(before);
    expect(isSharedCampaign(ID)).toBe(false);
    expect(heard).toEqual([]);
  });
});

describe('peekHead (extras E1)', () => {
  beforeEach(async () => {
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
  });

  /** The applied head's commit. */
  const known = () => readShare(ID)?.head ?? '';

  it('sends nothing without a token for the repository', async () => {
    const before = fake.requests.length;
    expect(await peekHead(ID, { ...SETTINGS, sharedRepo: null }, known())).toEqual({ kind: 'noRepo' });
    expect(fake.requests).toHaveLength(before);
  });

  it('polls once, against the known commit, while the branch is unmoved', async () => {
    const before = fake.requests.length;
    expect(await peekHead(ID, SETTINGS, known())).toEqual({ kind: 'same' });
    const sent = fake.requests.slice(before);
    expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /repos/lantern-keepers/drowned-lantern/commits/party-a-camp']);
    expect(sent[0].headers['if-none-match']).toBe(`"${known()}"`);
  });

  it("reads the other device's move with GETs only, and writes neither the record nor IndexedDB", async () => {
    const rows = async () => JSON.stringify([await db.campaigns.toArray(), await db.log.toArray(), await db.transcript.toArray()]);
    const record = localStorage.getItem(SHARE_KEY_PREFIX + ID);
    const stored = await rows();
    const commit = pushFromB({ next: 'a-char' });
    const before = fake.requests.length;
    expect(await peekHead(ID, SETTINGS, known())).toEqual({ kind: 'head', commit, file: headAt() });
    const sent = fake.requests.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((r) => r.method === 'GET')).toBe(true);
    expect(localStorage.getItem(SHARE_KEY_PREFIX + ID)).toBe(record);
    expect(await rows()).toBe(stored);
  });

  it('keeps a head of another format as its ForeignHead', async () => {
    const commit = pushFromB({ format: 2 } as unknown as Partial<HeadFile>);
    expect(await peekHead(ID, SETTINGS, known())).toEqual({ kind: 'head', commit, file: { format: 2, by: 'device-b', turn: null } });
  });

  it('refuses a head of another campaign, and one that fails its checks', async () => {
    pushFromB({ campaignId: 'b-camp' });
    await expect(peekHead(ID, SETTINGS, known())).rejects.toBeInstanceOf(UnreadableShare);
    fake.push(BRANCH, { [HEAD_PATH]: '{"format":1}' });
    await expect(peekHead(ID, SETTINGS, known())).rejects.toBeInstanceOf(UnreadableShare);
  });

  it('finds no branch once it is deleted', async () => {
    fake.setHead(BRANCH, null);
    expect(await peekHead(ID, SETTINGS, known())).toEqual({ kind: 'none' });
  });

  it("gives GitHub's refusal of the token as a ShareHttpError", async () => {
    fake.failNext(/^GET .*\/commits\/party-a-camp$/, { status: 401 });
    const error = await peekHead(ID, SETTINGS, known()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShareHttpError);
    expect((error as ShareHttpError).failure).toBe('token');
  });

  it("rejects with the abort's reason, and sends nothing", async () => {
    const controller = new AbortController();
    const reason = new DOMException('Home was left.', 'AbortError');
    controller.abort(reason);
    const before = fake.requests.length;
    await expect(peekHead(ID, SETTINGS, known(), controller.signal)).rejects.toBe(reason);
    expect(fake.requests).toHaveLength(before);
  });
});

describe('commits', () => {
  beforeEach(async () => {
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
  });

  it('a release after a regenerate writes a turns file from the trimmed seq', async () => {
    await startSession([
      { role: 'user', content: 'Mira Voss lights the lamp.' },
      { role: 'assistant', content: [{ type: 'text', text: 'The flame turns green.' }] },
    ]);
    expect((await publish({ kind: 'release', next: null })).kind).toBe('landed');
    expect(headAt().live).toEqual({ sessionId: 'a-sess-3', turns: [2] });
    expect(readShare(ID)?.sharedSeq).toBe(2);

    // Regenerate: the DM's reply goes, and a new one takes its place.
    await db.transcript.delete('a-r2');
    noteSharedTrim(ID, 'a-sess-3', 1);
    await addRows('a-sess-3', 2, [{ role: 'assistant', content: [{ type: 'text', text: 'The flame turns blue.' }] }]);
    expect((await publish({ kind: 'release', next: null })).kind).toBe('landed');
    expect(headAt().live).toEqual({ sessionId: 'a-sess-3', turns: [2, 3] });
    const turns = (await decodeFile(fake.files(BRANCH)[turnsPath('a-sess-3', 3)])) as TurnsFile;
    expect(turns.fromSeq).toBe(2);
    expect(turns.rows.map((m) => m.param)).toEqual([{ role: 'assistant', content: [{ type: 'text', text: 'The flame turns blue.' }] }]);
    expect(readShare(ID)).toMatchObject({ trimFrom: null, dirty: 0, sharedSeq: 2 });
  });

  it('a release with nothing to publish writes head.json only', async () => {
    expect((await publish(take('Mira Voss waits.'))).kind).toBe('landed');
    const before = fake.files(BRANCH);
    expect((await publish({ kind: 'release', next: 'a-char-2' })).kind).toBe('landed');
    const after = fake.files(BRANCH);
    expect(Object.keys(after).filter((path) => after[path] !== before[path])).toEqual([HEAD_PATH]);
    expect(headAt()).toMatchObject({ seq: 3, stateSeq: 1, turn: null, next: 'a-char-2' });
  });

  it('an edit, or a built seat, while a turn is held throws TurnHeld', async () => {
    expect((await publish(take('Mira Voss waits.'))).kind).toBe('landed');
    updateShare(ID, { dirty: 1 });
    await expect(prepareCommit(context(), { kind: 'edit' })).rejects.toBeInstanceOf(TurnHeld);
    await expect(prepareCommit(context(), { kind: 'seat', hero: 'a-char-2', replace: false, built: true })).rejects.toBeInstanceOf(TurnHeld);
  });

  it('a landing keeps the writes made after its snapshot dirty', async () => {
    updateShare(ID, { dirty: 2 });
    const ctx = context();
    const prepared = await prepareCommit(ctx, { kind: 'edit' });
    updateShare(ID, { dirty: 3 });
    const outcome = await sendCommit(ctx, prepared);
    expect(outcome.kind).toBe('landed');
    expect(readShare(ID)).toMatchObject({ dirty: 1, pending: null, head: fake.head(BRANCH) });
    expect(headAt().stateSeq).toBe(2);
  });

  it('assertPublishable refuses a file holding a key, and an edit holding one sends nothing', async () => {
    expect(() => assertPublishable([{ path: STATE_PATH, content: `{"x":"${SETTINGS.apiKey}"}` }], [SETTINGS.apiKey])).toThrow(KEY_IN_FILE);
    expect(() => assertPublishable([{ path: STATE_PATH, content: '{"x":"no key"}' }], [SETTINGS.apiKey])).not.toThrow();
    const journal = await db.journal.where('campaignId').equals(ID).first();
    if (!journal) throw new Error('No journal entry.');
    await db.journal.put({ ...journal, summary: `The token is ${REPO.token}` });
    updateShare(ID, { dirty: 1 });
    const before = writes();
    await expect(publish({ kind: 'edit' })).rejects.toThrow(KEY_IN_FILE);
    expect(writes()).toBe(before);
  });

  it("refuses a move whose session uses a custom model id (the other device's check refuses it), and sends nothing", async () => {
    const session = await startSession([{ role: 'user', content: 'Mira Voss lights the lamp.' }]);
    // Settings accept a custom model id, and a shared session freezes it.
    const request: Session['request'] = { model: 'custom-id-TEST-ONLY', effort: 'high', thinkingDisplay: 'omitted', cacheTtl: '5m', useFallbacks: false };
    await db.sessions.put({ ...session, request });
    const before = writes();
    await expect(publish({ kind: 'release', next: null })).rejects.toThrow(
      "Nothing was sent to GitHub: the session uses a custom model id (“custom-id-TEST-ONLY”), which a shared campaign can't use. " +
        'Choose a model from the list in Settings.',
    );
    expect(writes()).toBe(before);
    expect(headAt().live).toBeNull();
  });
});

describe('fetchUpdate and storeUpdate', () => {
  beforeEach(async () => {
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
  });

  const theirTurn = { device: 'device-b', kind: 'message' as const, hero: 'a-char-2', words: 'Linnet Corbie waits.', at: 5 };

  async function pullNew() {
    const pulled = await pullHead(context());
    if (pulled.kind !== 'new') throw new Error(`Pulled ${pulled.kind}.`);
    return pulled;
  }

  it('reads state.json for an unchanged stateSeq only while this device holds unpublished changes', async () => {
    pushFromB({ turn: theirTurn });
    const pulled = await pullNew();
    const clean = await fetchUpdate(context(), pulled);
    expect(clean).toMatchObject({ kind: 'update', update: null });

    updateShare(ID, { dirty: 1 });
    const reads = () => fake.requests.filter((r) => r.path.includes('state.json')).length;
    const before = reads();
    const dirty = await fetchUpdate(context(), pulled);
    expect(dirty.kind === 'update' && dirty.update?.scope.campaign.id).toBe(ID);
    expect(reads()).toBeGreaterThan(before);
  });

  it("storeUpdate returns 'refetch' when unpublished changes appeared after the fetch, and writes nothing", async () => {
    pushFromB({ turn: theirTurn });
    const fetched = await fetchUpdate(context(), await pullNew());
    if (fetched.kind !== 'update') throw new Error(fetched.kind);
    updateShare(ID, { dirty: 1 });
    const record = readShare(ID);
    expect(await storeUpdate(context(), fetched)).toBe('refetch');
    expect(readShare(ID)).toEqual(record);
  });

  it('stores a head that only moved the turn, and sees the turn', async () => {
    const commit = pushFromB({ turn: theirTurn });
    const fetched = await fetchUpdate(context(), await pullNew());
    if (fetched.kind !== 'update') throw new Error(fetched.kind);
    const stored = await storeUpdate(context(), fetched);
    expect(stored).toMatchObject({ rolledBack: false, record: { head: commit, file: { turn: theirTurn }, turnSeenAt: expect.any(Number) } });
  });

  it("a head whose history doesn't extend the applied one is gone", async () => {
    pushFromB({ sessions: ['0002-a-sess-2.json'] });
    expect(await fetchUpdate(context(), await pullNew())).toEqual({ kind: 'gone' });
  });

  it('a seat outside the party is unreadable', async () => {
    pushFromB({ stateSeq: 2, seats: { 'device-a': 'a-char', 'device-b': 'a-stranger' } });
    expect(await fetchUpdate(context(), await pullNew())).toEqual({ kind: 'unreadable', error: "The shared copy seats a hero it doesn't have." });
  });
});

describe('removeSharedCampaign', () => {
  it('gives up the seat on GitHub, forgets the record and deletes the campaign here', async () => {
    await seedShareable();
    await shareCampaign(ID, REPO, 'a-char', SETTINGS);
    await removeSharedCampaign(ID, SETTINGS);
    expect(headAt()).toMatchObject({ seq: 2, seats: {}, by: 'device-a' });
    expect(readShare(ID)).toBeNull();
    expect(isSharedCampaign(ID)).toBe(false);
    expect(await db.campaigns.get(ID)).toBeUndefined();
  });
});
