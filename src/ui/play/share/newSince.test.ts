import '../testing/setup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useGame } from '@/state/gameStore';
import { closeSharedTable, useShare, type ShareView } from '@/state/shareStore';
import { DEVICE_ID_KEY, markSharedWrite, writeShare } from '@/storage/party/shareState';
import { sharedHead, shareRecord } from '@/test/fixtures';
import type { LogEntry } from '@/types';
import { seedGame } from '../testing/seed';
import { firstNewIndex, useNewSince, watchSeen } from './newSince';
import { readSeen, seenKey, writeSeen } from './seen';

/** Entry `e<n>`, stamped `n`. */
const entry = (n: number): LogEntry => ({
  id: `e${n}`,
  campaignId: 'camp-1',
  sessionId: 'sess-1',
  seq: n,
  createdAt: n,
  kind: 'dm',
  text: `The tide turns (${n}).`,
});
const entries = (...ns: number[]): LogEntry[] => ns.map(entry);

let stopWatching: (() => void) | null = null;

/** Start watching camp-1 (the afterEach stops it). */
function watch(): void {
  stopWatching = watchSeen('camp-1');
}

/** Stop watching now. */
function stop(): void {
  const end = stopWatching;
  stopWatching = null;
  end?.();
}

const view = (patch: Partial<ShareView>) => useShare.setState(patch);
const ready = () => view({ ready: true });
const divider = () => useNewSince.getState().entryId;
/** New entries land in the story (an arrival's refresh, or this device's own writes). */
const land = (...ns: number[]) => useGame.setState({ log: [...useGame.getState().log, ...entries(...ns)] });

function hidePage(): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
}

function showPage(): void {
  Reflect.deleteProperty(document, 'visibilityState');
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(DEVICE_ID_KEY, 'device-a');
  seedGame({ log: entries(1, 2, 3, 4) });
  // The record lets markSharedWrite('camp-1') reach the listeners.
  writeShare('camp-1', shareRecord());
  closeSharedTable();
  view({ campaignId: 'camp-1' });
});

afterEach(() => {
  stop();
  Reflect.deleteProperty(document, 'visibilityState');
  useNewSince.setState({ campaignId: null, entryId: null });
  closeSharedTable();
  localStorage.clear();
});

describe('firstNewIndex (extras E2)', () => {
  it('finds the entry after the one seen, or the first stamped later when that entry is gone', () => {
    const log = entries(1, 2, 3, 4);
    expect(firstNewIndex(log, { id: 'e2', at: 2 })).toBe(2);
    expect(firstNewIndex(log, { id: 'e4', at: 4 })).toBe(-1);
    // Trimmed or rolled back: the first entry stamped after it.
    expect(firstNewIndex(log, { id: 'gone', at: 2.5 })).toBe(2);
    expect(firstNewIndex(log, { id: 'gone', at: 9 })).toBe(-1);
    expect(firstNewIndex(log, null)).toBe(-1);
    expect(firstNewIndex([], { id: 'e1', at: 1 })).toBe(-1);
  });
});

describe('watchSeen (extras E2)', () => {
  it("places the divider after the kept entry once the table's first look is done, not before", () => {
    writeSeen('camp-1', { id: 'e2', at: 2 });
    watch();
    expect(useNewSince.getState()).toEqual({ campaignId: 'camp-1', entryId: null });
    view({ record: shareRecord() });
    expect(divider()).toBeNull();

    ready();
    expect(useNewSince.getState()).toEqual({ campaignId: 'camp-1', entryId: 'e3' });
    expect(readSeen('camp-1')).toEqual({ id: 'e2', at: 2 });
  });

  it('a first visit with nothing kept places nothing and keeps the newest entry', () => {
    watch();
    ready();
    expect(divider()).toBeNull();
    expect(readSeen('camp-1')).toEqual({ id: 'e4', at: 4 });
  });

  it("places it when a move of the other device is shown, and clears it when this device takes the turn", () => {
    watch();
    ready();
    land(5);
    expect(divider()).toBeNull();
    view({ shown: 1 });
    expect(divider()).toBe('e5');

    view({ runningHere: true });
    expect(divider()).toBeNull();
    // The run's own writes are seen as they land; a shown change waits until the run ends.
    land(6);
    markSharedWrite('camp-1');
    expect(readSeen('camp-1')).toEqual({ id: 'e6', at: 6 });
    land(7);
    view({ shown: 2 });
    expect(divider()).toBeNull();
    view({ runningHere: false });
    expect(divider()).toBe('e7');
  });

  it("keeps the newest entry when a write of this device's lands while the page is visible, for this campaign only", () => {
    writeShare('camp-2', shareRecord({ branch: 'party-camp-2', file: sharedHead({ campaignId: 'camp-2', name: 'Salt Roads' }) }));
    watch();
    ready();
    land(5);
    markSharedWrite('camp-1');
    expect(readSeen('camp-1')).toEqual({ id: 'e5', at: 5 });
    land(6);
    markSharedWrite('camp-2');
    expect(readSeen('camp-1')).toEqual({ id: 'e5', at: 5 });
    expect(readSeen('camp-2')).toBeNull();
  });

  it('keeps the newest entry when the page is hidden or shown again with no divider, and nothing while hidden', () => {
    watch();
    ready();
    localStorage.removeItem(seenKey('camp-1'));
    hidePage();
    expect(readSeen('camp-1')).toEqual({ id: 'e4', at: 4 });

    land(5);
    markSharedWrite('camp-1');
    expect(readSeen('camp-1')).toEqual({ id: 'e4', at: 4 });
    showPage();
    expect(readSeen('camp-1')).toEqual({ id: 'e5', at: 5 });

    hidePage();
    land(6);
    window.dispatchEvent(new Event('pagehide'));
    expect(readSeen('camp-1')).toEqual({ id: 'e5', at: 5 });
    showPage();
    // A browser that closes the tab without hiding it first: pagehide while visible keeps the newest.
    land(7);
    window.dispatchEvent(new Event('pagehide'));
    expect(readSeen('camp-1')).toEqual({ id: 'e7', at: 7 });
  });

  it("keeps nothing before the table's first look is done", () => {
    watch();
    hidePage();
    showPage();
    window.dispatchEvent(new Event('pagehide'));
    expect(readSeen('camp-1')).toBeNull();
    stop();
    expect(readSeen('camp-1')).toBeNull();
  });

  it('keeps the old entry while the divider shows: hidden, shown again and at the stop; the stop clears the divider', () => {
    writeSeen('camp-1', { id: 'e2', at: 2 });
    watch();
    ready();
    expect(divider()).toBe('e3');
    hidePage();
    expect(readSeen('camp-1')).toEqual({ id: 'e2', at: 2 });
    showPage();
    expect(readSeen('camp-1')).toEqual({ id: 'e2', at: 2 });
    stop();
    expect(readSeen('camp-1')).toEqual({ id: 'e2', at: 2 });
    expect(useNewSince.getState()).toEqual({ campaignId: null, entryId: null });
  });

  it('the stop while visible with no divider keeps the newest entry; while hidden, nothing', () => {
    watch();
    ready();
    land(5);
    stop();
    expect(readSeen('camp-1')).toEqual({ id: 'e5', at: 5 });
    expect(useNewSince.getState()).toEqual({ campaignId: null, entryId: null });

    watch();
    ready();
    hidePage();
    land(6);
    stop();
    expect(readSeen('camp-1')).toEqual({ id: 'e5', at: 5 });
  });

  it("one divider at a time; when its entry leaves the story, the next shown change places a new one", () => {
    writeSeen('camp-1', { id: 'e2', at: 2 });
    watch();
    ready();
    expect(divider()).toBe('e3');
    land(5);
    view({ shown: 1 });
    expect(divider()).toBe('e3');

    // A rolled-back move takes e3 away.
    useGame.setState({ log: entries(1, 2, 4, 5) });
    view({ shown: 2 });
    expect(divider()).toBe('e4');
  });

  it("ignores another campaign's table", () => {
    writeSeen('camp-1', { id: 'e2', at: 2 });
    watch();
    view({ campaignId: 'camp-2', ready: true, shown: 3 });
    expect(divider()).toBeNull();
    view({ campaignId: 'camp-1', ready: true });
    expect(divider()).toBe('e3');
  });
});
