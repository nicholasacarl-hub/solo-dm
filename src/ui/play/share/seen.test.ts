import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedCampaignIds, writeShare } from '@/storage/party/shareState';
import { shareRecord } from '@/test/fixtures';
import { forgetSeen, readSeen, seenKey, writeSeen } from './seen';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('what this device has seen of a shared story (extras E2)', () => {
  it('keeps an entry under solo-dm:log-seen:<id> and reads it back', () => {
    writeSeen('camp-1', { id: 'log-3-player', at: 1_700_000_003_000 });
    expect(seenKey('camp-1')).toBe('solo-dm:log-seen:camp-1');
    expect(JSON.parse(localStorage.getItem('solo-dm:log-seen:camp-1') ?? 'null')).toEqual({ id: 'log-3-player', at: 1_700_000_003_000 });
    expect(readSeen('camp-1')).toEqual({ id: 'log-3-player', at: 1_700_000_003_000 });
    expect(readSeen('camp-2')).toBeNull();

    forgetSeen('camp-1');
    expect(localStorage.getItem('solo-dm:log-seen:camp-1')).toBeNull();
    expect(readSeen('camp-1')).toBeNull();
  });

  it.each([
    ['bad JSON', '{"id":'],
    ['a number', '42'],
    ['null', 'null'],
    ['an empty id', '{"id":"","at":1}'],
    ['no id', '{"at":1}'],
    ['an id that is too long', JSON.stringify({ id: 'x'.repeat(201), at: 1 })],
    ['a non-finite at', '{"id":"log-1","at":1e999}'],
    ['no at', '{"id":"log-1"}'],
  ])('reads nothing from %s', (_what, raw) => {
    localStorage.setItem(seenKey('camp-1'), raw);
    expect(readSeen('camp-1')).toBeNull();
  });

  it('reads nothing when storage is blocked, and never throws when it is', () => {
    writeSeen('camp-1', { id: 'log-1', at: 1 });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked.', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Full.', 'QuotaExceededError');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('Blocked.', 'SecurityError');
    });
    expect(readSeen('camp-1')).toBeNull();
    expect(() => writeSeen('camp-1', { id: 'log-2', at: 2 })).not.toThrow();
    expect(() => forgetSeen('camp-1')).not.toThrow();
  });

  it('is never taken for a share record', () => {
    writeShare('camp-1', shareRecord());
    writeSeen('camp-1', { id: 'log-1', at: 1 });
    writeSeen('camp-2', { id: 'log-1', at: 1 });
    expect(sharedCampaignIds()).toEqual(['camp-1']);
  });
});
