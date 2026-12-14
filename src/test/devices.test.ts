import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGame, whenPersisted } from '@/state/gameStore';
import { getSettings, reloadSettings, useSettings } from '@/state/settingsStore';
import { claimSeat, closeSharedTable, openSharedTable, sharedTable, takeWordsBack, useShare, whenShareIdle } from '@/state/shareStore';
import { writeCampaignData } from '@/storage/campaignData';
import { db } from '@/storage/db';
import { forgetBookCaches } from '@/storage/party/books';
import { resetGithubLog } from '@/storage/party/githubLog';
import { completeJoin, joinPreview, shareCampaign } from '@/storage/party/share';
import { deviceId, readShare } from '@/storage/party/shareState';
import { campaignGraph, resetDatabase } from '@/storage/testData';
import type { SharedRepoSettings } from '@/types';
import { createDevices } from './devices';
import { createFakeGithub } from './fakeGithub';
import { sampleSecondHero } from './fixtures';

const ID = 'a-camp';
const BRANCH = 'party-a-camp';
const REPO: SharedRepoSettings = { owner: 'lantern-keepers', repo: 'drowned-lantern', token: 'github_pat_TEST_ONLY' };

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
  vi.stubGlobal('fetch', createFakeGithub(REPO.owner, REPO.repo).fetch);
});

afterEach(async () => {
  closeSharedTable();
  await whenShareIdle();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const game = () => useGame.getState();

describe('createDevices', () => {
  it("keeps each device's rows, device id and keys apart", async () => {
    const devices = createDevices();
    expect(devices.current()).toBe('a');
    expect(deviceId()).toBe('device-a');
    useSettings.getState().setApiKey('sk-ant-TEST-ONLY', true);
    await writeCampaignData(campaignGraph('a'));

    await devices.switchTo('b');
    expect(devices.current()).toBe('b');
    expect(deviceId()).toBe('device-b');
    expect(await db.campaigns.count()).toBe(0);
    expect(getSettings().apiKey).toBe('');
    useSettings.getState().setApiKey('sk-ant-OTHER-TEST-ONLY', true);

    await devices.switchTo('a');
    expect(deviceId()).toBe('device-a');
    expect((await db.campaigns.get(ID))?.name).toBe('Campaign a');
    expect(getSettings().apiKey).toBe('sk-ant-TEST-ONLY');
    await devices.switchTo('b');
    expect(getSettings().apiKey).toBe('sk-ant-OTHER-TEST-ONLY');
    expect(await db.campaigns.count()).toBe(0);
  });

  it('plays one campaign from two devices: share, join with a new hero, and a move that arrives', async () => {
    const devices = createDevices();
    useSettings.getState().setApiKey('sk-ant-TEST-ONLY', true);
    useSettings.getState().setSharedRepo(REPO);
    const graph = campaignGraph('a', { campaign: { activeSessionId: null } });
    graph.sessions = graph.sessions.map((s) => ({ ...s, status: 'ended', endedAt: s.endedAt ?? 1_700_002_000_000 }));
    graph.combat = null;
    await writeCampaignData(graph);
    await shareCampaign(ID, REPO, 'a-char', getSettings());

    await devices.switchTo('b');
    useSettings.getState().setApiKey('sk-ant-OTHER-TEST-ONLY', true);
    useSettings.getState().setSharedRepo(REPO);
    await completeJoin(await joinPreview(REPO, BRANCH));
    await game().loadCampaign(ID);
    await claimSeat(ID, { build: sampleSecondHero({ id: 'b-rook', campaignId: ID, name: 'Rook' }) });
    expect(readShare(ID)?.seat).toBe('b-rook');

    await devices.switchTo('a');
    await game().loadCampaign(ID);
    openSharedTable(ID);
    await whenShareIdle();
    expect(game().party.map((h) => h.name)).toEqual(['Mira Voss', 'Rook']);
    const table = sharedTable();
    if (!table) throw new Error('No shared table.');
    expect(table.playsHere('b-rook')).toBe(false);
    await table.take({ kind: 'message', hero: 'a-char', words: 'Mira Voss lights the lamp.' }, new AbortController().signal);
    await game().updateCampaign({ tension: 6 });
    expect(await table.finish('b-rook')).toBe('published');

    await devices.switchTo('b');
    await game().loadCampaign(ID);
    openSharedTable(ID);
    await whenShareIdle();
    expect(game().campaign?.tension).toBe(6);
    expect(useShare.getState()).toMatchObject({ problem: null, record: { seat: 'b-rook', file: { by: 'device-a', turn: null, next: 'b-rook' } } });
    expect(sharedTable()?.playsHere('b-rook')).toBe(true);
  });
});
