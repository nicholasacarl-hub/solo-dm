/**
 * Two devices in one test process (shared campaigns, docs/DESIGN.md): each keeps its own IndexedDB rows, localStorage
 * (its device id 'device-a' or 'device-b', its share records, its settings) and sessionStorage.
 */
import { useGame, whenPersisted } from '@/state/gameStore';
import { reloadSettings } from '@/state/settingsStore';
import { closeSharedTable, whenShareIdle } from '@/state/shareStore';
import { db } from '@/storage/db';
import { forgetBookCaches } from '@/storage/party/books';
import { resetGithubLog } from '@/storage/party/githubLog';
import { DEVICE_ID_KEY } from '@/storage/party/shareState';

type Device = 'a' | 'b';

interface Kept {
  tables: Map<string, unknown[]>;
  local: [string, string][];
  session: [string, string][];
}

function itemsOf(storage: Storage): [string, string][] {
  const items: [string, string][] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key !== null) items.push([key, storage.getItem(key) ?? '']);
  }
  return items;
}

function putItems(storage: Storage, items: readonly [string, string][]): void {
  storage.clear();
  for (const [key, value] of items) storage.setItem(key, value);
}

/**
 * Two devices in one test process, each with its own IndexedDB rows, localStorage and settings. switchTo closes the
 * shared table, waits for whenShareIdle(), unloads the campaign, keeps the current device's rows and keys, puts the
 * other device's back (none the first time) and reloads the settings store.
 */
export function createDevices(): { switchTo(device: Device): Promise<void>; current(): Device } {
  let current: Device = 'a';
  const kept = new Map<Device, Kept>();
  if (localStorage.getItem(DEVICE_ID_KEY) === null) localStorage.setItem(DEVICE_ID_KEY, 'device-a');
  return {
    current: () => current,
    async switchTo(device) {
      if (device === current) return;
      closeSharedTable();
      await whenShareIdle();
      useGame.getState().unloadCampaign();
      await whenPersisted();
      const tables = new Map<string, unknown[]>();
      for (const table of db.tables) tables.set(table.name, await table.toArray());
      kept.set(current, { tables, local: itemsOf(localStorage), session: itemsOf(sessionStorage) });
      const other = kept.get(device);
      await db.transaction('rw', db.tables, async () => {
        for (const table of db.tables) {
          await table.clear();
          const rows = other?.tables.get(table.name) ?? [];
          if (rows.length > 0) await table.bulkPut(rows);
        }
      });
      putItems(localStorage, other?.local ?? [[DEVICE_ID_KEY, `device-${device}`]]);
      putItems(sessionStorage, other?.session ?? []);
      current = device;
      resetGithubLog();
      forgetBookCaches();
      reloadSettings();
    },
  };
}
