import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shareRecord, sharedHead } from '@/test/fixtures';
import { UnreadableShare } from './bookRuns';
import {
  DEVICE_ID_KEY,
  deviceId,
  forgetShare,
  hasUnpublished,
  isSharedCampaign,
  markSharedWrite,
  noteSharedTrim,
  onSharedWrite,
  readShare,
  setSharedWriteBlock,
  SHARE_KEY_PREFIX,
  sharedCampaignIds,
  sharedWriteBlock,
  updateShare,
  writeShare,
} from './shareState';

const KEY = `${SHARE_KEY_PREFIX}camp-1`;

beforeEach(() => {
  localStorage.clear();
  setSharedWriteBlock('camp-1', null);
});

describe('the share record', () => {
  it('round-trips under its own key', () => {
    expect(readShare('camp-1')).toBeNull();
    expect(isSharedCampaign('camp-1')).toBe(false);
    const record = shareRecord({ pending: null, words: 'Mira Voss opens the gate.' });
    writeShare('camp-1', record);
    expect(localStorage.getItem('solo-dm:party:camp-1')).toBe(JSON.stringify(record));
    expect(readShare('camp-1')).toEqual(record);
    expect(readShare('camp-2')).toBeNull();
    expect(isSharedCampaign('camp-1')).toBe(true);
    writeShare('camp-0', shareRecord({ branch: 'party-camp-0' }));
    expect(sharedCampaignIds()).toEqual(['camp-0', 'camp-1']);
  });

  it('keeps a pending commit with its intent', () => {
    const file = sharedHead({ seq: 2, turn: { device: 'device-a', kind: 'message', hero: 'char-1', words: 'Hello', at: 5 } });
    const pending = {
      commit: 'c'.repeat(40),
      tree: 'd'.repeat(40),
      parent: 'a'.repeat(40),
      intent: { kind: 'take' as const, turn: file.turn! },
      file,
      sharedSeq: 4,
      dirtyAt: 2,
    };
    writeShare('camp-1', shareRecord({ pending }));
    expect(readShare('camp-1')?.pending).toEqual(pending);
  });

  it('gives copies: changing what readShare returned changes nothing stored', () => {
    writeShare('camp-1', shareRecord());
    const first = readShare('camp-1')!;
    first.dirty = 9;
    first.file.heroes[0].name = 'Ash';
    expect(readShare('camp-1')).toEqual(shareRecord());
  });

  it('refuses to save a record that fails its check', () => {
    expect(() => writeShare('camp-1', { ...shareRecord(), dirty: -1 })).toThrow('failed its check');
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('updateShare merges into the stored record; forgetShare removes it and its block', () => {
    expect(updateShare('camp-1', { dirty: 3 })).toBeNull();
    writeShare('camp-1', shareRecord());
    expect(updateShare('camp-1', { dirty: 3, words: 'Rook waits.' })).toEqual(shareRecord({ dirty: 3, words: 'Rook waits.' }));
    expect(readShare('camp-1')).toEqual(shareRecord({ dirty: 3, words: 'Rook waits.' }));
    setSharedWriteBlock('camp-1', 'Edits are off.');
    forgetShare('camp-1');
    expect(readShare('camp-1')).toBeNull();
    expect(isSharedCampaign('camp-1')).toBe(false);
    expect(sharedWriteBlock('camp-1')).toBeNull();
  });

  it('a damaged record throws on read, still counts as shared and is never overwritten', () => {
    const listener = vi.fn();
    const stop = onSharedWrite(listener);
    const damaged = [
      '{ not json',
      JSON.stringify({ ...shareRecord(), dirty: 'one' }),
      JSON.stringify({ ...shareRecord(), file: { ...sharedHead(), format: 2 } }),
    ];
    for (const raw of damaged) {
      localStorage.setItem(KEY, raw);
      expect(() => readShare('camp-1')).toThrow(UnreadableShare);
      expect(isSharedCampaign('camp-1')).toBe(true);
      expect(sharedCampaignIds()).toEqual(['camp-1']);
      expect(() => writeShare('camp-1', shareRecord())).toThrow(UnreadableShare);
      expect(() => updateShare('camp-1', { dirty: 1 })).toThrow(UnreadableShare);
      markSharedWrite('camp-1');
      noteSharedTrim('camp-1', 'sess-1', 0);
      expect(localStorage.getItem(KEY)).toBe(raw);
    }
    expect(listener).not.toHaveBeenCalled();
    stop();
  });
});

describe('deviceId', () => {
  it('is made once and kept', () => {
    const id = deviceId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBe(id);
    expect(deviceId()).toBe(id);
    localStorage.setItem(DEVICE_ID_KEY, 'device-z');
    expect(deviceId()).toBe('device-z');
  });

  it('replaces a stored id that is not one', () => {
    localStorage.setItem(DEVICE_ID_KEY, 'not an id!');
    const id = deviceId();
    expect(id).not.toBe('not an id!');
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBe(id);
  });
});

describe('writes and trims', () => {
  it('markSharedWrite adds 1 to dirty and calls the listeners', () => {
    const heard: string[] = [];
    const stop = onSharedWrite((id) => heard.push(id));
    markSharedWrite('camp-1');
    expect(heard).toEqual([]);
    writeShare('camp-1', shareRecord({ dirty: 2 }));
    markSharedWrite('camp-1');
    markSharedWrite('camp-1');
    expect(readShare('camp-1')?.dirty).toBe(4);
    expect(heard).toEqual(['camp-1', 'camp-1']);
    stop();
    markSharedWrite('camp-1');
    expect(heard).toHaveLength(2);
    expect(readShare('camp-1')?.dirty).toBe(5);
  });

  it('noteSharedTrim lowers trimFrom only for the live session below sharedSeq', () => {
    const live = { sessionId: 'sess-1', turns: [2] };
    writeShare('camp-1', shareRecord({ file: sharedHead({ live }), sharedSeq: 6 }));
    noteSharedTrim('camp-1', 'sess-2', 3);
    noteSharedTrim('camp-1', 'sess-1', 6);
    noteSharedTrim('camp-1', 'sess-1', 9);
    expect(readShare('camp-1')?.trimFrom).toBeNull();
    noteSharedTrim('camp-1', 'sess-1', 4);
    expect(readShare('camp-1')?.trimFrom).toBe(5);
    noteSharedTrim('camp-1', 'sess-1', 5);
    expect(readShare('camp-1')?.trimFrom).toBe(5);
    noteSharedTrim('camp-1', 'sess-1', 1);
    expect(readShare('camp-1')?.trimFrom).toBe(2);
    writeShare('camp-1', shareRecord({ sharedSeq: 6 }));
    noteSharedTrim('camp-1', 'sess-1', 1);
    expect(readShare('camp-1')?.trimFrom).toBeNull();
    noteSharedTrim('camp-9', 'sess-1', 1);
    expect(localStorage.getItem(`${SHARE_KEY_PREFIX}camp-9`)).toBeNull();
  });

  it('hasUnpublished: dirty, trimFrom or this device holding the turn', () => {
    const turn = { device: 'device-a', kind: 'message' as const, hero: 'char-1', words: '', at: 5 };
    expect(hasUnpublished(shareRecord(), 'device-a')).toBe(false);
    expect(hasUnpublished(shareRecord({ dirty: 1 }), 'device-a')).toBe(true);
    expect(hasUnpublished(shareRecord({ trimFrom: 3 }), 'device-a')).toBe(true);
    expect(hasUnpublished(shareRecord({ file: sharedHead({ turn }) }), 'device-a')).toBe(true);
    expect(hasUnpublished(shareRecord({ file: sharedHead({ turn }) }), 'device-b')).toBe(false);
  });

  it('the write block is per campaign, in memory', () => {
    expect(sharedWriteBlock('camp-1')).toBeNull();
    setSharedWriteBlock('camp-1', 'The other device holds the turn.');
    expect(sharedWriteBlock('camp-1')).toBe('The other device holds the turn.');
    expect(sharedWriteBlock('camp-2')).toBeNull();
    expect(localStorage.length).toBe(0);
    setSharedWriteBlock('camp-1', null);
    expect(sharedWriteBlock('camp-1')).toBeNull();
  });
});
