import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  downloadCampaign,
  exportCampaignBundle,
  getCampaign,
  importCampaignBundle,
  listCampaigns,
  loadCampaignRecords,
  parseCampaignBundle,
  putHomebrew,
  saveLibrarySource,
  type CampaignBundle,
} from '@/storage';
import { characterStatusLine } from '@/engine';
import { wrapImported } from '@/lib/importedContent';
import { sampleCompanions, sampleMappedCombat, sampleStopCombat, shareRecord, sharedHead } from '@/test/fixtures';
import { BATTLE_MAPS_MODES, CREATURE_SIZES, MODELS, type CombatState, type LogEntry, type TranscriptMessage } from '@/types';
import { db } from './db';
import { writeCampaignData } from './campaignData';
import { SAVE_BATTLE_MAPS_MODES, SAVE_CREATURE_SIZES, SHARED_REPLACE_ERROR, serializeBundle } from './backup';
import { isSharedCampaign, writeShare } from './party/shareState';
import { onCampaignChange, type CampaignChange } from './events';
import { allIds, campaignGraph, resetDatabase, seedCampaign, sharedHomebrew } from './testData';
import type { CampaignData } from './types';

beforeEach(resetDatabase);

/** A bundle as it would come back from a file: serialized and parsed again. */
function roundTrip(bundle: CampaignBundle): unknown {
  return JSON.parse(serializeBundle(bundle)) as unknown;
}

/**
 * Campaign `tag` in the middle of a fight on the warehouse battle map (§5.4 Example 2: positions, a Large ogre, a
 * hidden cutthroat, a spent Reaction, the hero's turn record and a pending stop), Bandit 1 using the campaign's
 * homebrew stat block like the plain graph's.
 */
function mappedGraph(tag = 'a', combat: CombatState = sampleStopCombat()): CampaignData {
  const graph = campaignGraph(tag);
  const homebrewId = graph.homebrew[0].id;
  return {
    ...graph,
    combat: { ...combat, combatants: combat.combatants.map((c) => (c.id === 'c-2' ? { ...c, statBlockId: homebrewId } : c)) },
  };
}

/** A one-hero save's top-level keys, in order. */
const ONE_HERO_KEYS = ['format', 'version', 'exportedAt', 'campaign', 'character', 'sessions', 'transcript', 'log', 'combat', 'journal', 'quests', 'clocks', 'homebrew'];

function mappedBundle(tag = 'a', combat?: CombatState): Record<string, unknown> {
  return roundTrip({ format: 'solo-dm-campaign', version: 1, exportedAt: 1, ...mappedGraph(tag, combat) }) as Record<string, unknown>;
}

describe('exportCampaignBundle', () => {
  it('holds one campaign with every session transcript, its own homebrew only, and no library content', async () => {
    await seedCampaign('a');
    await seedCampaign('b');
    await putHomebrew(sharedHomebrew());
    await saveLibrarySource(
      { id: 'phb', title: 'My book', kind: 'import', enabled: true, entryCount: 0, createdAt: 1, updatedAt: 1 },
      [{ id: 'lib:phb:1', sourceId: 'phb', sourceName: 'My book', kind: 'rule', name: 'Secret rule', text: 'COPYRIGHTED TEXT' }],
    );

    const bundle = await exportCampaignBundle('a-camp');

    expect(bundle).toMatchObject({ format: 'solo-dm-campaign', version: 1 });
    expect(bundle.exportedAt).toBeGreaterThan(0);
    expect(bundle.transcript.map((m) => m.id)).toEqual(['a-t1', 'a-t2', 'a-t3', 'a-t4', 'a-t5']);
    expect(bundle.homebrew.map((h) => h.id)).toEqual(['hb:a-fireblade']);
    const text = serializeBundle(bundle);
    expect(text).not.toContain('COPYRIGHTED TEXT');
    expect(text).not.toContain('b-camp');
    expect(Object.keys(bundle).sort()).toEqual(
      ['campaign', 'character', 'clocks', 'combat', 'exportedAt', 'format', 'homebrew', 'journal', 'log', 'quests', 'sessions', 'transcript', 'version'],
    );
  });

  it('rejects for a missing campaign', async () => {
    await expect(exportCampaignBundle('missing')).rejects.toThrow(/no longer exists/);
  });

  it("leaves the player's imported-book text out of the file, but keeps it on this device", async () => {
    await seedCampaign('a');
    const book = 'COPYRIGHTED TEXT: Fireball. A bright streak flashes from your pointing finger…';
    const lookups: TranscriptMessage[] = [
      {
        id: 'a-t6',
        sessionId: 'a-sess-2',
        seq: 4,
        createdAt: 6,
        param: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_1', name: 'get_entry', input: { name: 'Fireball' } },
            { type: 'tool_use', id: 'toolu_2', name: 'lookup_rules', input: { query: 'grapple' } },
          ],
        },
      },
      {
        id: 'a-t7',
        sessionId: 'a-sess-2',
        seq: 5,
        createdAt: 7,
        param: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: `Found it.\n${wrapImported('My Book', book)}` },
            { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: wrapImported('My Book', book) }] },
          ],
        },
      },
    ];
    await db.transcript.bulkPut(lookups);
    const toolLine: LogEntry = {
      id: 'a-log-book',
      campaignId: 'a-camp',
      sessionId: 'a-sess-2',
      seq: 13,
      createdAt: 8,
      kind: 'tool',
      tool: 'get_entry',
      icon: 'rules',
      summary: 'Looked up Fireball',
      detail: wrapImported('My Book', book),
    };
    await db.log.put(toolLine);

    const bundle = await exportCampaignBundle('a-camp');

    const text = serializeBundle(bundle);
    expect(text).not.toContain('COPYRIGHTED TEXT');
    expect(text).toContain('Text from the player\'s imported book \\"My Book\\" was left out of this copy.');
    const results = bundle.transcript.find((m) => m.id === 'a-t7')?.param.content;
    expect(results).toEqual([
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'toolu_1', content: expect.stringMatching(/^Found it\.\n\[Text from/) }),
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'toolu_2' }),
    ]);
    // Everything else is exported unchanged, and the stored records keep the full text.
    expect(bundle.transcript.find((m) => m.id === 'a-t3')).toEqual(campaignGraph('a').transcript[2]);
    expect(JSON.stringify(await db.transcript.get('a-t7'))).toContain('COPYRIGHTED TEXT');
    expect((await db.log.get('a-log-book'))).toEqual(toolLine);
  });

  it('a one-hero export has exactly the keys it always had: save format 1 and no party key', async () => {
    await seedCampaign('a');

    const bundle = await exportCampaignBundle('a-camp');

    expect(Object.keys(bundle)).toEqual(ONE_HERO_KEYS);
    expect(bundle.version).toBe(1);
    expect(bundle.campaign).not.toHaveProperty('party');
  });

  it('a two-hero export is save format 2 with the other hero right after the lead; a waiting campaign stays format 1', async () => {
    await seedCampaign('a', { secondHero: {} });
    await seedCampaign('b', { campaign: { party: [] } });

    const two = await exportCampaignBundle('a-camp');
    const waiting = await exportCampaignBundle('b-camp');

    expect(Object.keys(two)).toEqual([...ONE_HERO_KEYS.slice(0, 5), 'otherHeroes', ...ONE_HERO_KEYS.slice(5)]);
    expect(two.version).toBe(2);
    expect(two.otherHeroes?.map((c) => [c.id, c.name])).toEqual([['a-char-2', 'Linnet Corbie']]);
    expect(two.campaign.party).toEqual([{ characterId: 'a-char' }, { characterId: 'a-char-2' }]);
    // Still waiting for the second hero: format 1 with its party key (an older app ignores it).
    expect(Object.keys(waiting)).toEqual(ONE_HERO_KEYS);
    expect(waiting.version).toBe(1);
    expect(waiting.campaign.party).toEqual([]);
  });
});

describe('importCampaignBundle', () => {
  let changes: CampaignChange[] = [];
  let unsubscribe = () => {};
  beforeEach(() => {
    changes = [];
    unsubscribe = onCampaignChange((c) => changes.push(c));
  });
  afterEach(() => unsubscribe());

  it("round-trips in 'replace' mode: same ids, and records missing from the file are removed", async () => {
    const graph = await seedCampaign('a');
    const bundle = parseCampaignBundle(roundTrip(await exportCampaignBundle('a-camp')));
    // Play on after the backup was made.
    await db.journal.put({ ...graph.journal[0], id: 'a-j-new', name: 'Later NPC' });
    await db.characters.update('a-char', { hp: { max: 17, current: 1, temp: 0 } });

    const imported = await importCampaignBundle(bundle, 'replace');

    expect(imported.id).toBe('a-camp');
    const { exportedAt: _e, format: _f, version: _v, ...data } = await exportCampaignBundle('a-camp');
    expect(data).toEqual(campaignGraph('a'));
    expect(changes).toEqual([{ type: 'replaced', campaignId: 'a-camp' }]);
  });

  it("imports with the original ids when the campaign doesn't exist yet (either mode)", async () => {
    const bundle = { format: 'solo-dm-campaign', version: 1, exportedAt: 1, ...campaignGraph('a') } as const;
    const imported = await importCampaignBundle(parseCampaignBundle(roundTrip(bundle)), 'copy');
    expect(imported.id).toBe('a-camp');
    expect(imported.name).toBe('Campaign a');
    expect((await loadCampaignRecords('a-camp'))?.transcript).toHaveLength(3);
    expect(changes).toEqual([]);
  });

  it("round-trips in 'copy' mode: fresh ids, remapped references, original untouched", async () => {
    const graph = await seedCampaign('a');
    const bundle = parseCampaignBundle(roundTrip(await exportCampaignBundle('a-camp')));

    const copy = await importCampaignBundle(bundle, 'copy');

    expect(copy.id).not.toBe('a-camp');
    expect(copy.name).toBe('Campaign a (copy)');
    expect((await listCampaigns()).map((s) => s.campaign.id).sort()).toEqual([copy.id, 'a-camp'].sort());
    const data = await exportCampaignBundle(copy.id);
    const originalIds = new Set(allIds(graph));
    for (const id of allIds(data)) expect(originalIds.has(id), id).toBe(false);
    expect(data.character?.campaignId).toBe(copy.id);
    expect(copy.characterId).toBe(data.character?.id);
    expect(copy.activeSessionId).toBe(data.sessions.find((s) => s.number === 2)?.id);
    const sessionIds = new Set(data.sessions.map((s) => s.id));
    expect(data.transcript.every((m) => sessionIds.has(m.sessionId))).toBe(true);
    expect(data.log.every((e) => e.campaignId === copy.id && (e.sessionId === null || sessionIds.has(e.sessionId)))).toBe(true);
    expect(data.transcript).toHaveLength(graph.transcript.length);
    const { exportedAt: _e, format: _f, version: _v, ...original } = await exportCampaignBundle('a-camp');
    expect(original).toEqual(graph);
    expect(changes).toEqual([]);
  });

  it('makes the records agree with the campaign (links, owners, orphan transcript)', async () => {
    const graph = campaignGraph('a');
    const bundle: CampaignBundle = {
      format: 'solo-dm-campaign',
      version: 1,
      exportedAt: 1,
      ...graph,
      campaign: { ...graph.campaign, characterId: 'stale', activeSessionId: 'a-sess-1' },
      journal: graph.journal.map((j) => ({ ...j, campaignId: 'elsewhere' })),
      transcript: [...graph.transcript, { ...graph.transcript[0], id: 'orphan', sessionId: 'unknown-session' }],
    };

    const imported = await importCampaignBundle(bundle);

    expect(imported.characterId).toBe('a-char');
    // Session 1 has ended, so it can't be the active one.
    expect(imported.activeSessionId).toBeNull();
    expect((await db.journal.where('campaignId').equals('a-camp').count())).toBe(graph.journal.length);
    expect(await db.transcript.get('orphan')).toBeUndefined();
  });

  it.each([
    ['sampleMappedCombat', sampleMappedCombat()],
    ['sampleStopCombat (turn record and stop)', sampleStopCombat()],
  ])('round-trips a fight on a battle map (%s): it comes back equal', async (_label, combat) => {
    const graph = mappedGraph('a', combat);
    await writeCampaignData(graph);
    const bundle = parseCampaignBundle(roundTrip(await exportCampaignBundle('a-camp')));
    expect(bundle.combat).toEqual(graph.combat);
    // The fight went on after the backup was made.
    await db.combat.put({ campaignId: 'a-camp', state: { ...sampleStopCombat(), round: 9, map: undefined } });

    await importCampaignBundle(bundle, 'replace');

    const { exportedAt: _e, format: _f, version: _v, ...data } = await exportCampaignBundle('a-camp');
    expect(data).toEqual(graph);
    expect((await loadCampaignRecords('a-camp'))?.combat).toEqual(graph.combat);
  });

  // srd:spell:mage-armor, srd:spell:shield-of-faith (Character.acSpells); srd:rule:concentration (an NPC's spell and the
  // hero's countdown on the fight's combatants).
  it('round-trips the AC spells on the sheet and the Concentration records in a fight: they come back equal', async () => {
    const graph = campaignGraph('a', {
      character: { acSpells: ['Mage Armor', 'Shield of Faith'], armorClass: 17, acFormula: 'Mage Armor: 13 + DEX 2 + Shield of Faith 2' },
    });
    const fight = graph.combat as CombatState;
    const saved: CampaignData = {
      ...graph,
      combat: {
        ...fight,
        combatants: fight.combatants.map((c) =>
          c.isPlayer
            ? { ...c, concentrationCountdown: { spell: 'Shield of Faith', roundsLeft: 87 } }
            : c.id === 'c-2'
              ? { ...c, concentration: { spell: 'Hold Person', roundsLeft: 7 } }
              : c.id === 'c-4'
                ? { ...c, concentration: { spell: 'Spirit Guardians' } }
                : c,
        ),
      },
    };
    await writeCampaignData(saved);
    const bundle = parseCampaignBundle(roundTrip(await exportCampaignBundle('a-camp')));
    expect(bundle.character?.acSpells).toEqual(['Mage Armor', 'Shield of Faith']);
    expect(bundle.combat).toEqual(saved.combat);
    // Played on after the backup: Shield of Faith ended, the fight moved on.
    await db.characters.update('a-char', { acSpells: ['Mage Armor'], armorClass: 15 });
    await db.combat.put({ campaignId: 'a-camp', state: { ...fight, round: 9 } });

    await importCampaignBundle(bundle, 'replace');

    const { exportedAt: _e, format: _f, version: _v, ...data } = await exportCampaignBundle('a-camp');
    expect(data).toEqual(saved);
    expect((await loadCampaignRecords('a-camp'))?.combat).toEqual(saved.combat);
  });

  it('imports a mapped fight as a copy with every map reference intact (combatant ids are kept)', async () => {
    const graph = mappedGraph('a');
    await writeCampaignData(graph);
    const bundle = parseCampaignBundle(roundTrip(await exportCampaignBundle('a-camp')));

    const copy = await importCampaignBundle(bundle, 'copy');

    const combat = (await exportCampaignBundle(copy.id)).combat as CombatState;
    const original = graph.combat as CombatState;
    expect(combat.map).toEqual(original.map);
    expect(combat.combatants.map(({ statBlockId: _s, ...c }) => c)).toEqual(original.combatants.map(({ statBlockId: _s, ...c }) => c));
    // Only the homebrew stat block moved to the copy's own id.
    expect(combat.combatants.find((c) => c.id === 'c-2')?.statBlockId).toBe((await exportCampaignBundle(copy.id)).homebrew[0].id);
  });

  it("round-trips the companions and a fight's companion links, also in 'copy' mode", async () => {
    const graph = campaignGraph('a', { campaign: { companions: sampleCompanions() } });
    const fight = graph.combat as CombatState;
    // The ally row plays Brindle (companion comp-1, from the SRD Mastiff).
    const brindleRow = {
      name: 'Brindle',
      initiativeBonus: 2,
      ac: 12,
      hp: { max: 5, current: 2, temp: 0 },
      conditions: [{ id: 'prone' }],
      statBlockId: 'srd:monster:mastiff',
      statBlockName: 'Mastiff',
      hideHp: false,
      companionId: 'comp-1',
    };
    const saved: CampaignData = {
      ...graph,
      combat: { ...fight, combatants: fight.combatants.map((c) => (c.id === 'c-4' ? { ...c, ...brindleRow } : c)) },
    };
    await writeCampaignData(saved);
    // The GitHub sync path: the file's text, read back.
    const bundle = parseCampaignBundle(serializeBundle(await exportCampaignBundle('a-camp')));
    expect(bundle.campaign.companions).toEqual(sampleCompanions());
    expect(bundle.combat).toEqual(saved.combat);
    // Played on after the backup: the last companion left.
    const { companions: _left, ...noCompanions } = saved.campaign;
    await db.campaigns.put(noCompanions);
    expect(await getCampaign('a-camp')).not.toHaveProperty('companions');

    await importCampaignBundle(bundle, 'replace');

    const { exportedAt: _e, format: _f, version: _v, ...data } = await exportCampaignBundle('a-camp');
    expect(data).toEqual(saved);

    const copy = await importCampaignBundle(bundle, 'copy');

    expect(copy.id).not.toBe('a-camp');
    expect(copy.companions).toEqual(sampleCompanions());
    const copied = await exportCampaignBundle(copy.id);
    expect(copied.campaign.companions).toEqual(sampleCompanions());
    // Combatant ids, the SRD stat block id and the companion link all stay.
    const row = saved.combat?.combatants.find((c) => c.id === 'c-4');
    expect(row).toMatchObject({ ...brindleRow, side: 'ally' });
    expect(copied.combat?.combatants.find((c) => c.id === 'c-4')).toEqual(row);
  });

  it('imports as a copy when record ids already belong to another campaign', async () => {
    await seedCampaign('a');
    const graph = campaignGraph('a');
    // A hand-edited file: new campaign id, but every other record id is campaign a's.
    const bundle: CampaignBundle = { format: 'solo-dm-campaign', version: 1, exportedAt: 1, ...graph, campaign: { ...graph.campaign, id: 'edited' } };

    const imported = await importCampaignBundle(bundle, 'replace');

    expect(imported.id).not.toBe('edited');
    expect(imported.id).not.toBe('a-camp');
    const { exportedAt: _e, format: _f, version: _v, ...original } = await exportCampaignBundle('a-camp');
    expect(original).toEqual(graph);
  });

  it("round-trips two heroes in 'replace' mode: both sheets and the seats come back", async () => {
    const graph = await seedCampaign('a', { secondHero: {} });
    const bundle = parseCampaignBundle(roundTrip(await exportCampaignBundle('a-camp')));
    // Played on after the backup: Linnet Corbie was hurt, then left the table.
    await db.characters.update('a-char-2', { hp: { max: 21, current: 3, temp: 0 } });
    await db.campaigns.update('a-camp', { party: [{ characterId: 'a-char' }, { characterId: 'a-char-2', away: true }] });

    await importCampaignBundle(bundle, 'replace');

    const { exportedAt: _e, format: _f, version: _v, ...data } = await exportCampaignBundle('a-camp');
    expect(data).toEqual(graph);
    expect((await loadCampaignRecords('a-camp'))?.otherHeroes).toEqual(graph.otherHeroes);
    expect(changes).toEqual([{ type: 'replaced', campaignId: 'a-camp' }]);
  });

  it("imports two heroes in 'copy' mode: both sheets and the seats get the copy's ids", async () => {
    const graph = await seedCampaign('a', { secondHero: {} });
    const bundle = parseCampaignBundle(roundTrip(await exportCampaignBundle('a-camp')));

    const copy = await importCampaignBundle(bundle, 'copy');

    const data = await exportCampaignBundle(copy.id);
    const originalIds = new Set(allIds(graph));
    for (const id of allIds(data)) expect(originalIds.has(id), id).toBe(false);
    const [other] = data.otherHeroes ?? [];
    expect(other).toMatchObject({ name: 'Linnet Corbie', campaignId: copy.id });
    expect(copy.party).toEqual([{ characterId: data.character?.id }, { characterId: other?.id }]);
    const { exportedAt: _e, format: _f, version: _v, ...original } = await exportCampaignBundle('a-camp');
    expect(original).toEqual(graph);
  });

  it("keeps the log entries' characterId and next through an export and an import", async () => {
    const graph = campaignGraph('a', { secondHero: {} });
    const entry = { campaignId: 'a-camp', sessionId: 'a-sess-2' };
    const log: LogEntry[] = [
      ...graph.log,
      {
        ...entry,
        id: 'a-log-13-dm',
        seq: 13,
        createdAt: 13,
        kind: 'dm',
        text: 'The lantern flares green.',
        choices: ['Shield your eyes', 'Step closer'],
        next: 'Linnet Corbie',
      },
      { ...entry, id: 'a-log-14-player', seq: 14, createdAt: 14, kind: 'player', text: 'I step closer.', characterId: 'a-char-2' },
      {
        ...entry,
        id: 'a-log-15-roll',
        seq: 15,
        createdAt: 15,
        kind: 'roll',
        actor: 'player',
        characterId: 'a-char-2',
        purpose: 'Wisdom saving throw',
        secret: false,
        roll: { expression: '1d20+5', total: 16, dice: [{ sides: 20, value: 11 }], modifier: 5, breakdown: 'd20 (11) + 5 = 16', natural: 11 },
      },
    ];
    const saved: CampaignData = { ...graph, log };
    await writeCampaignData(saved);
    const bundle = parseCampaignBundle(roundTrip(await exportCampaignBundle('a-camp')));
    expect(bundle.log).toEqual(log);
    await db.log.bulkDelete(['a-log-13-dm', 'a-log-14-player', 'a-log-15-roll']);

    await importCampaignBundle(bundle, 'replace');

    const { exportedAt: _e, format: _f, version: _v, ...data } = await exportCampaignBundle('a-camp');
    expect(data).toEqual(saved);
  });

  it('makes the seats agree with the sheets in the file: a seat without a sheet goes', async () => {
    const graph = campaignGraph('a', { secondHero: {} });
    const ghost = { characterId: 'a-char-9' };
    const bundle: CampaignBundle = {
      format: 'solo-dm-campaign',
      version: 2,
      exportedAt: 1,
      ...graph,
      campaign: { ...graph.campaign, party: [{ characterId: 'a-char' }, ghost, { characterId: 'a-char-2' }] },
    };

    const imported = await importCampaignBundle(bundle);

    expect(imported.party).toEqual([{ characterId: 'a-char' }, { characterId: 'a-char-2' }]);
    expect((await getCampaign('a-camp'))?.party).toEqual(imported.party);
    // A file whose second sheet is missing keeps the lead's seat only.
    const { otherHeroes: _linnet, ...leadOnly } = graph;
    const alone = await importCampaignBundle({ format: 'solo-dm-campaign', version: 1, exportedAt: 1, ...leadOnly }, 'replace');
    expect(alone.party).toEqual([{ characterId: 'a-char' }]);
    expect(await db.characters.get('a-char-2')).toBeUndefined();
  });

  it('imports a hand-edited one-hero save whose party is null as a one-hero campaign: no party key', async () => {
    const file = roundTrip({ format: 'solo-dm-campaign', version: 1, exportedAt: 1, ...campaignGraph('a') }) as { campaign: Record<string, unknown> };
    file.campaign.party = null;

    const imported = await importCampaignBundle(parseCampaignBundle(file));

    expect(imported).not.toHaveProperty('party');
    expect(await getCampaign('a-camp')).not.toHaveProperty('party');
  });

  it("imports as a copy when the other hero's id already belongs to another campaign", async () => {
    await seedCampaign('b', { secondHero: {} });
    // A hand-edited file: campaign a's second hero carries campaign b's second hero's id.
    const graph = campaignGraph('a', { secondHero: { id: 'b-char-2' } });

    const imported = await importCampaignBundle({ format: 'solo-dm-campaign', version: 2, exportedAt: 1, ...graph }, 'replace');

    expect(imported.id).not.toBe('a-camp');
    expect(imported.party?.[1]?.characterId).not.toBe('b-char-2');
    expect((await db.characters.get('b-char-2'))?.campaignId).toBe('b-camp');
  });
});

describe('a campaign shared on two devices', () => {
  const share = (campaignId: string) =>
    writeShare(campaignId, shareRecord({ branch: `party-${campaignId}`, file: sharedHead({ campaignId }) }));

  it('refuses a replace-import of its id and writes nothing; a copy imports under new ids', async () => {
    const graph = await seedCampaign('a');
    const bundle = parseCampaignBundle(roundTrip(await exportCampaignBundle('a-camp')));
    share('a-camp');
    await db.journal.put({ ...graph.journal[0], id: 'a-j-new', name: 'Later NPC' });

    await expect(importCampaignBundle(bundle, 'replace')).rejects.toThrow(SHARED_REPLACE_ERROR);
    expect(await db.journal.get('a-j-new')).toBeDefined();
    const { exportedAt: _e, format: _f, version: _v, ...kept } = await exportCampaignBundle('a-camp');
    expect(kept.campaign).toEqual(graph.campaign);
    expect(kept.transcript).toEqual(graph.transcript);

    const copy = await importCampaignBundle(bundle, 'copy');
    expect(copy.id).not.toBe('a-camp');
    expect(copy.name).toBe('Campaign a (copy)');
    expect(isSharedCampaign(copy.id)).toBe(false);
    const originalIds = new Set(allIds(graph));
    for (const id of allIds(await exportCampaignBundle(copy.id))) expect(originalIds.has(id), id).toBe(false);
    expect(await getCampaign('a-camp')).toEqual(graph.campaign);
  });

  it('a file of a shared id is a campaign of its own even when the shared campaign is not on this device', async () => {
    share('a-camp');
    const bundle = parseCampaignBundle(roundTrip({ format: 'solo-dm-campaign', version: 1, exportedAt: 1, ...campaignGraph('a') }));
    await expect(importCampaignBundle(bundle, 'replace')).rejects.toThrow(SHARED_REPLACE_ERROR);
    const copy = await importCampaignBundle(bundle, 'copy');
    expect(copy.id).not.toBe('a-camp');
    expect(await getCampaign('a-camp')).toBeUndefined();
  });
});

describe('parseCampaignBundle', () => {
  const valid = () => roundTrip({ format: 'solo-dm-campaign', version: 1, exportedAt: 1, ...campaignGraph('a') }) as Record<string, unknown>;

  it('accepts a valid bundle, or its JSON text', () => {
    const data = valid();
    expect(parseCampaignBundle(data).campaign.id).toBe('a-camp');
    expect(parseCampaignBundle(JSON.stringify(data)).log).toHaveLength(12);
  });

  it.each([
    ['not an object', 42, /expected a JSON object/],
    ['an array', [], /expected a JSON object/],
    ['null', null, /expected a JSON object/],
    ['invalid JSON text', '{nope', /not valid JSON/],
    ['another format', { format: 'something-else', version: 1 }, /format marker/],
  ])('rejects %s with a readable error', (_label, input, message) => {
    expect(() => parseCampaignBundle(input)).toThrow(message);
  });

  it("reads a session's frozen request settings, and refuses ones it can't use", () => {
    const request = { model: MODELS[0].id, effort: 'high', thinkingDisplay: 'summarized', cacheTtl: '1h', useFallbacks: true };
    const withRequest = (value: unknown) => {
      const data = valid();
      const sessions = data.sessions as Record<string, unknown>[];
      data.sessions = sessions.map((s, i) => (i === 1 ? { ...s, request: value } : s));
      return data;
    };
    const parsed = parseCampaignBundle(withRequest(request));
    expect(parsed.sessions[1].request).toEqual(request);
    expect(parsed.sessions[0]).not.toHaveProperty('request');
    for (const bad of [
      { ...request, model: 'not-a-model' },
      { ...request, effort: 'extreme' },
      { ...request, thinkingDisplay: 'loud' },
      { ...request, cacheTtl: '2h' },
      { ...request, useFallbacks: 'yes' },
      'high',
    ]) {
      expect(() => parseCampaignBundle(withRequest(bad))).toThrow();
    }
  });

  it('explains saves from a newer version', () => {
    expect(() => parseCampaignBundle({ ...valid(), version: 3 })).toThrow(/newer version of Solo DM/);
  });

  it('reads a format 2 save (two heroes): the other hero and the seats; a one-hero save gains no otherHeroes key', () => {
    const saved = campaignGraph('a', { secondHero: {} });

    const bundle = parseCampaignBundle(roundTrip({ format: 'solo-dm-campaign', version: 2, exportedAt: 1, ...saved }));

    expect(bundle.version).toBe(2);
    expect(bundle.otherHeroes).toEqual(saved.otherHeroes);
    expect(bundle.campaign.party).toEqual([{ characterId: 'a-char' }, { characterId: 'a-char-2' }]);
    expect(parseCampaignBundle(valid())).not.toHaveProperty('otherHeroes');
  });

  it('refuses a save with more than one other hero', () => {
    const saved = campaignGraph('a', { secondHero: {} });
    const linnet = saved.otherHeroes?.[0];
    const third = { ...linnet, id: 'a-char-3', name: 'Ash' };
    const file = roundTrip({ format: 'solo-dm-campaign', version: 2, exportedAt: 1, ...saved }) as Record<string, unknown>;
    expect(() => parseCampaignBundle({ ...file, otherHeroes: [linnet, third] })).toThrow(/otherHeroes/);
  });

  it("reads a log entry's characterId and next, setting aside one it can't read (the entry stays)", () => {
    const data = valid();
    const log = data.log as Record<string, unknown>[];
    const kind = (k: string) => log.find((e) => e.kind === k) as Record<string, unknown>;
    const bundle = parseCampaignBundle({
      ...data,
      log: [
        ...log,
        { ...kind('player'), id: 'p-hero', seq: 70, characterId: 'a-char-2' },
        { ...kind('player'), id: 'p-odd', seq: 71, characterId: 7 },
        { ...kind('roll'), id: 'r-hero', seq: 72, characterId: 'a-char-2' },
        { ...kind('roll'), id: 'r-odd', seq: 73, characterId: ['a-char-2'] },
        { ...kind('dm'), id: 'd-next', seq: 74, next: 'Linnet Corbie' },
        { ...kind('dm'), id: 'd-odd', seq: 75, next: { hero: 'Linnet Corbie' } },
      ],
    });
    const entry = (id: string) => bundle.log.find((e) => e.id === id) as LogEntry & { characterId?: unknown; next?: unknown };
    expect(entry('p-hero')).toMatchObject({ kind: 'player', characterId: 'a-char-2' });
    expect(entry('r-hero')).toMatchObject({ kind: 'roll', characterId: 'a-char-2' });
    expect(entry('d-next')).toMatchObject({ kind: 'dm', next: 'Linnet Corbie' });
    for (const id of ['p-odd', 'r-odd']) expect(entry(id).characterId).toBeUndefined();
    expect(entry('d-odd')).toMatchObject({ kind: 'dm', text: kind('dm').text });
    expect(entry('d-odd').next).toBeUndefined();
  });

  it('names the broken field', () => {
    const data = valid();
    const campaign = data.campaign as Record<string, unknown>;
    expect(() => parseCampaignBundle({ ...data, campaign: { ...campaign, id: '' } })).toThrow(/campaign\.id/);
    const log = data.log as Record<string, unknown>[];
    expect(() => parseCampaignBundle({ ...data, log: [{ ...log[0], seq: 'first' }] })).toThrow(/log\[0\]\.seq/);
    expect(() => parseCampaignBundle({ ...data, sessions: 'none' })).toThrow(/sessions/);
    const { settings: _s, ...noSettings } = campaign;
    expect(() => parseCampaignBundle({ ...data, campaign: noSettings })).toThrow(/campaign\.settings/);
  });

  it('fills everything the rules engine reads from a character, so play works after the import', () => {
    const data = valid();
    const character = data.character as Record<string, unknown>;
    const {
      deathSaves: _d,
      currency: _c,
      skills: _s,
      personality: _p,
      speed: _sp,
      armorClass: _ac,
      hitDice: _hd,
      ...slim
    } = character;
    const classes = [{ name: 'Wizard', level: 3 }, { name: 'Blood Hunter', level: 1, hitDie: 7 }];

    const c = parseCampaignBundle({ ...data, character: { ...slim, classes, size: 'medium' } }).character;

    expect(c?.deathSaves).toEqual({ successes: 0, failures: 0, stable: false, dead: false });
    expect(c?.currency).toEqual({ cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 });
    expect(c?.skills).toEqual({});
    expect(c?.personality).toEqual({});
    expect(c).toMatchObject({ speed: 30, size: 'Medium', armorClass: 10 });
    expect(c?.classes).toEqual([
      { name: 'Wizard', level: 3, classId: 'srd:class:wizard', hitDie: 6, casterType: 'full' },
      { name: 'Blood Hunter', level: 1, classId: 'class:blood-hunter', hitDie: 8, casterType: 'none' },
    ]);
    expect(c?.hitDice).toEqual([
      { die: 6, total: 3, spent: 0 },
      { die: 8, total: 1, spent: 0 },
    ]);
    expect(() => characterStatusLine(c!)).not.toThrow();

    // A spellcaster without a spellcasting ability gets its class's.
    const { ability: _a, ...spellcasting } = character.spellcasting as Record<string, unknown>;
    const caster = parseCampaignBundle({
      ...data,
      character: { ...character, classes: [{ name: 'Cleric', level: 1, spellcastingAbility: 'wis' }], spellcasting },
    }).character;
    expect(caster?.spellcasting?.ability).toBe('wis');
  });

  it("never fills an imported class's hit die or caster type from an SRD class of the same name (spec §5.7)", () => {
    const data = valid();
    const character = data.character as Record<string, unknown>;
    const classes = [
      { name: 'Fighter', level: 3, classId: 'lib:gloam:class:fighter' },
      { name: 'Fighter', level: 2 },
    ];
    const c = parseCampaignBundle({ ...data, character: { ...character, classes } }).character;
    expect(c?.classes[0]).toMatchObject({ classId: 'lib:gloam:class:fighter', hitDie: 8, casterType: 'none' });
    expect(c?.classes[1]).toMatchObject({ classId: 'srd:class:fighter', hitDie: 10, casterType: 'none' });
  });

  it('keeps provenance refs and drops a malformed one without losing the entry', () => {
    const data = valid();
    const character = data.character as Record<string, unknown>;
    const ref = { sourceId: 'gloam', sourceTitle: 'The Gloamwood Almanac', entryId: 'lib:gloam:35', kind: 'feat', entryName: "Moth's Grace", textHash: 'abc', textCopied: true, redacted: true };
    const c = parseCampaignBundle({
      ...data,
      character: {
        ...character,
        features: [
          { id: 'f1', name: "Moth's Grace", source: 'feat', description: 'x', ref },
          { id: 'f2', name: 'Broken', source: 'feat', ref: { sourceId: 5 } },
        ],
        inventory: [{ id: 'i1', name: 'Hookstaff', quantity: 1, ref: { ...ref, kind: 'not-a-kind' } }],
        classes: [{ name: 'Wickwright', level: 1, classId: 'lib:gloam:class:wickwright', hitDie: 8, ref: { ...ref, kind: 'class' }, subclassRef: 'oops' }],
        speciesRef: { ...ref, kind: 'species', entryName: 'Mothkin' },
        backgroundRef: [],
        adaptationNotes: ['Older edition: a note.'],
      },
    }).character;
    expect(c?.features[0].ref).toEqual(ref);
    expect(c?.features[1]).toMatchObject({ id: 'f2', name: 'Broken' });
    expect(c?.features[1].ref).toBeUndefined();
    expect(c?.inventory[0].ref).toBeUndefined();
    expect(c?.classes[0].ref?.kind).toBe('class');
    expect(c?.classes[0].subclassRef).toBeUndefined();
    expect(c?.speciesRef?.entryName).toBe('Mothkin');
    expect(c?.backgroundRef).toBeUndefined();
    expect(c?.adaptationNotes).toEqual(['Older edition: a note.']);
  });

  it("keeps a class ref's edition (the engine's class rules read it) and drops one it doesn't know, never the ref", () => {
    const data = valid();
    const character = data.character as Record<string, unknown>;
    const ref = { sourceId: 'gloam', sourceTitle: 'The Gloamwood Almanac', entryId: 'lib:gloam:class:wickwright', kind: 'class', entryName: 'Wickwright', textHash: '', textCopied: false };
    const classes = [
      { name: 'Wickwright', level: 1, classId: 'lib:gloam:class:wickwright', hitDie: 8, ref: { ...ref, format: '2024' } },
      { name: 'Wickwright', level: 1, classId: 'lib:gloam:class:wickwright', hitDie: 8, ref: { ...ref, format: '1999' } },
    ];
    const c = parseCampaignBundle({ ...data, character: { ...character, classes } }).character;
    expect(c?.classes[0].ref?.format).toBe('2024');
    expect(c?.classes[1].ref).toMatchObject({ entryId: ref.entryId });
    expect(c?.classes[1].ref?.format).toBeUndefined();
  });

  it('drops display-log entries that lack what their kind needs, and fills the rest', () => {
    const data = valid();
    const log = data.log as Record<string, unknown>[];
    const { roll: _roll, ...rollWithoutResult } = log.find((e) => e.kind === 'roll') ?? {};

    const bundle = parseCampaignBundle({
      ...data,
      log: [
        ...log,
        { ...rollWithoutResult, id: 'broken-roll', seq: 50 },
        { ...log[0], id: 'odd-session', seq: 51, event: 'paused' },
        { id: 'loose-tool', seq: 52, kind: 'tool', createdAt: 1, summary: 'HP 5 → 3', icon: '' },
        { id: 'plain-error', seq: 53, kind: 'error', createdAt: 1, text: 'Network error' },
      ],
    });

    const ids = bundle.log.map((e) => e.id);
    expect(ids).not.toContain('broken-roll');
    expect(ids).not.toContain('odd-session');
    expect(bundle.log).toHaveLength(log.length + 2);
    expect(bundle.log.find((e) => e.id === 'loose-tool')).toMatchObject({ tool: '', icon: 'info', summary: 'HP 5 → 3', sessionId: null });
    expect(bundle.log.find((e) => e.id === 'plain-error')).toMatchObject({ retryable: false });
  });

  it("P4: keeps a player entry's map note when it is text, and sets aside one it can't show (the entry stays; app convention)", () => {
    const data = valid();
    const log = data.log as Record<string, unknown>[];
    const player = log.find((e) => e.kind === 'player') as Record<string, unknown>;
    const bundle = parseCampaignBundle({
      ...data,
      log: [
        ...log,
        { ...player, id: 'note-text', seq: 60, mapNote: 'Moved B6 → C7 · 5 ft' },
        { ...player, id: 'note-object', seq: 61, mapNote: { moved: 'B6' } },
        { ...player, id: 'note-number', seq: 62, mapNote: 5 },
      ],
    });
    expect(bundle.log.find((e) => e.id === 'note-text')).toMatchObject({ kind: 'player', mapNote: 'Moved B6 → C7 · 5 ft' });
    for (const id of ['note-object', 'note-number']) {
      const entry = bundle.log.find((e) => e.id === id) as LogEntry & { mapNote?: unknown };
      expect(entry).toMatchObject({ kind: 'player', text: player.text });
      expect(entry.mapNote).toBeUndefined();
    }
  });

  // srd:rule:damage-and-healing-damage-rolls: "it's possible to deal 0 damage but not negative damage."
  it("keeps a floored damage roll's raw total, and sets aside one it can't read (the entry stays; app convention)", () => {
    const data = valid();
    const log = data.log as Record<string, unknown>[];
    const rolled = log.find((e) => e.kind === 'roll') as Record<string, unknown> & { roll: Record<string, unknown> };
    const club = { ...rolled.roll, expression: '1d4-3', total: 0, dice: [{ sides: 4, value: 1 }], modifier: -3, breakdown: "d4 (1) − 3 = −2 → 0 (damage can't be negative)" };
    const bad: [string, unknown][] = [['as-text', '-2'], ['positive', 3], ['zero', 0], ['fraction', -1.5]];
    const bundle = parseCampaignBundle({
      ...data,
      log: [
        ...log,
        { ...rolled, id: 'floored', seq: 70, roll: { ...club, clampedFrom: -2 } },
        ...bad.map(([id, clampedFrom], i) => ({ ...rolled, id, seq: 71 + i, roll: { ...club, clampedFrom } })),
      ],
    });
    expect(bundle.log.find((e) => e.id === 'floored')).toMatchObject({ kind: 'roll', roll: { total: 0, clampedFrom: -2 } });
    for (const [id] of bad) {
      const entry = bundle.log.find((e) => e.id === id);
      expect(entry, id).toMatchObject({ kind: 'roll', roll: { total: 0, breakdown: club.breakdown } });
      expect(entry?.kind === 'roll' && entry.roll.clampedFrom, id).toBeUndefined();
    }
  });

  it('is lenient: keeps unknown fields and fills missing optional ones', () => {
    const data = valid();
    const campaign = data.campaign as Record<string, unknown>;
    const { tension: _t, usage: _u, scene: _sc, ...slim } = campaign;
    const journal = (data.journal as Record<string, unknown>[]).map(({ tags: _tags, ...j }) => j);

    const bundle = parseCampaignBundle({
      ...data,
      futureField: { keep: true },
      campaign: { ...slim, futureSetting: 'kept', settings: { ...(slim.settings as object), difficulty: 'legendary' } },
      journal,
      quests: undefined,
    });

    expect((bundle as unknown as Record<string, unknown>).futureField).toEqual({ keep: true });
    expect((bundle.campaign as unknown as Record<string, unknown>).futureSetting).toBe('kept');
    expect(bundle.campaign.tension).toBe(5);
    expect(bundle.campaign.usage.requests).toBe(0);
    expect(bundle.campaign.scene).toEqual({ location: 'Unknown' });
    expect(bundle.campaign.settings.difficulty).toBe('standard');
    expect(bundle.journal.every((j) => Array.isArray(j.tags))).toBe(true);
    expect(bundle.quests).toEqual([]);
    expect(bundle.character?.spellcasting?.spells).toHaveLength(10);
  });

  it('reads transformations, the art style and ambitions, setting aside what it cannot read', () => {
    const data = valid();
    const campaign = data.campaign as { settings: Record<string, unknown> };
    const vampirism = {
      id: 'tr-1',
      name: 'Vampirism',
      summary: 'Hungry for blood; strong at night.',
      stage: 'Stage 1 of 3',
      origin: 'imposed',
      status: 'active',
      featureIds: ['f-1'],
      startedSession: 2,
      createdAt: 1,
      updatedAt: 1,
    };
    const bundle = parseCampaignBundle({
      ...data,
      campaign: { ...campaign, settings: { ...campaign.settings, transformations: 'consequences', artStyle: 'ink and wash' } },
      character: {
        ...(data.character as object),
        transformations: [vampirism, { id: 'tr-2', name: 'Odd', origin: 'sideways', status: '?' }, { name: 'No id' }],
      },
      quests: [{ id: 'q-1', title: 'Found a thieves’ guild', ambition: true }, { id: 'q-2', title: 'Odd', ambition: 'yes' }],
    });
    expect(bundle.campaign.settings).toMatchObject({ transformations: 'consequences', artStyle: 'ink and wash' });
    expect(bundle.character?.transformations).toEqual([
      vampirism,
      expect.objectContaining({ id: 'tr-2', origin: 'accepted', status: 'active', featureIds: [], summary: '' }),
    ]);
    expect(bundle.quests.map((q) => q.ambition)).toEqual([true, undefined]);

    const odd = parseCampaignBundle({ ...data, campaign: { ...campaign, settings: { ...campaign.settings, transformations: 'always' } } });
    expect(odd.campaign.settings.transformations).toBeUndefined();
    expect(parseCampaignBundle(data).character).not.toHaveProperty('transformations');
  });

  it('reads Hit Point maximum adjustments, setting aside what it cannot read', () => {
    const data = valid();
    const adjustments = [
      { name: 'Aid', amount: 5, ends: 'long-rest' },
      { name: 'Tough (missed at 1st level)', amount: 4, ends: 'never' },
      { name: 'Mummy Rot', amount: -7, ends: 'when-ended' },
    ];
    const read = (hpMaxAdjustments: unknown) => parseCampaignBundle({ ...data, character: { ...(data.character as object), hpMaxAdjustments } }).character;
    expect(read(adjustments)?.hpMaxAdjustments).toEqual(adjustments);
    const odd = read([...adjustments, { name: '', amount: 3, ends: 'never' }, { name: 'Zero', amount: 0, ends: 'never' }, { name: 'Half', amount: 1.5, ends: 'never' }, 'Aid +5']);
    expect(odd?.hpMaxAdjustments).toEqual(adjustments);
    // An end from a later version stays in view until someone ends it.
    expect(read([{ name: 'Moonblight', amount: -2, ends: 'next-dawn' }])?.hpMaxAdjustments).toEqual([{ name: 'Moonblight', amount: -2, ends: 'when-ended' }]);
    expect(read('Aid +5')?.hpMaxAdjustments).toBeUndefined();
    // An old save gains no such key.
    expect(parseCampaignBundle(data).character).not.toHaveProperty('hpMaxAdjustments');
  });

  it('reads the AC spells on the sheet in their stored form, leaving out a name the app does not count', () => {
    const data = valid();
    const read = (acSpells: unknown) => parseCampaignBundle({ ...data, character: { ...(data.character as object), acSpells } }).character;
    expect(read(['Mage Armor', 'Shield of Faith'])?.acSpells).toEqual(['Mage Armor', 'Shield of Faith']);
    // Each once, in the app's order; a name it doesn't count (a later version's, a hand edit) is left out, never the file.
    expect(read(['Shield of Faith', 'Barkskin', 3, { name: 'Haste' }, 'Mage Armor', 'Shield of Faith'])?.acSpells).toEqual(['Mage Armor', 'Shield of Faith']);
    // Nothing it counts, or no list at all: no key, as the engine writes it; an old save gains none.
    for (const odd of [['Barkskin'], [], 'Mage Armor', null]) expect(read(odd), JSON.stringify(odd)).not.toHaveProperty('acSpells');
    expect(parseCampaignBundle(data).character).not.toHaveProperty('acSpells');
  });

  it("reads a fight's Concentration records through the shared normalizer: an NPC's spell, the hero's countdown", () => {
    const data = valid();
    const combat = data.combat as Record<string, unknown> & { combatants: Record<string, unknown>[] };
    const [mira, bandit1, bandit2, tam] = combat.combatants;
    const parsed = parseCampaignBundle({
      ...data,
      combat: {
        ...combat,
        combatants: [
          // The hero's Concentration is the sheet's: a record of her own is dropped, her countdown kept.
          { ...mira, concentration: { spell: 'Bless' }, concentrationCountdown: { spell: 'Bless', roundsLeft: 7 } },
          { ...bandit1, concentration: { spell: 'Hold Person', roundsLeft: 7 } },
          // A countdown is the hero's only; an odd count is left out, the spell kept.
          { ...bandit2, concentration: { spell: 'Hold Person', roundsLeft: 2.5 }, concentrationCountdown: { spell: 'Hold Person', roundsLeft: 3 } },
          { ...tam, concentration: { spell: '' } },
        ],
      },
    }).combat;
    const [hero, holder, other, ally] = parsed?.combatants ?? [];
    expect(hero).toMatchObject({ concentrationCountdown: { spell: 'Bless', roundsLeft: 7 } });
    expect(hero).not.toHaveProperty('concentration');
    expect(holder.concentration).toEqual({ spell: 'Hold Person', roundsLeft: 7 });
    expect(other.concentration).toEqual({ spell: 'Hold Person' });
    expect(other).not.toHaveProperty('concentrationCountdown');
    expect(ally).not.toHaveProperty('concentration');
    // A fight without them reads as before.
    expect(parseCampaignBundle(data).combat).toEqual(campaignGraph('a').combat);
  });

  it("reads a class's open spell choices, setting aside what it cannot read", () => {
    const data = valid();
    const character = data.character as { spellcasting: object };
    const read = (spellPicks: unknown) => parseCampaignBundle({ ...data, character: { ...character, spellcasting: { ...character.spellcasting, spellPicks } } }).character?.spellcasting;
    const picks = [{ classId: 'srd:class:wizard' }, { classId: 'srd:class:sorcerer', replaceSpell: true, replaceCantrip: true }];
    expect(read(picks)?.spellPicks).toEqual(picks);
    // A bad entry is left out and a bad flag reads as unset: the file is never refused for them.
    expect(read([...picks, { replaceSpell: true }, 'Wizard 4', { classId: 'srd:class:bard', replaceSpell: 'yes' }])?.spellPicks).toEqual([...picks, { classId: 'srd:class:bard' }]);
    expect(read('Wizard 4')?.spellPicks).toBeUndefined();
    // An old save gains no such key.
    expect(parseCampaignBundle(data).character?.spellcasting).toBeDefined();
    expect(parseCampaignBundle(data).character?.spellcasting).not.toHaveProperty('spellPicks');
  });

  it('reads the battle-maps table rule, treating an unknown value as missing (When it helps)', () => {
    const data = valid();
    const campaign = data.campaign as { settings: Record<string, unknown> };
    const withRule = (battleMaps: unknown) =>
      parseCampaignBundle({ ...data, campaign: { ...campaign, settings: { ...campaign.settings, battleMaps } } }).campaign.settings;
    expect(withRule('always').battleMaps).toBe('always');
    expect(withRule('off').battleMaps).toBe('off');
    expect(withRule('sometimes').battleMaps).toBeUndefined();
    expect(withRule(3).battleMaps).toBeUndefined();
    expect(parseCampaignBundle(data).campaign.settings).not.toHaveProperty('battleMaps');
  });

  it('loads an old save (no battle map, none of the new fields) unchanged', () => {
    const combat = parseCampaignBundle(valid()).combat;
    expect(combat).toEqual(campaignGraph('a').combat);
    expect(combat).not.toHaveProperty('map');
  });

  it("keeps the hero's companions as saved, and an old save gains no companions key", () => {
    const saved = campaignGraph('a', { campaign: { companions: sampleCompanions() } });
    const bundle = roundTrip({ format: 'solo-dm-campaign', version: 1, exportedAt: 1, ...saved });
    expect(parseCampaignBundle(bundle).campaign.companions).toEqual(sampleCompanions());
    expect(parseCampaignBundle(valid()).campaign).not.toHaveProperty('companions');
  });

  it('reads a mapped fight exactly as it was saved', () => {
    expect(parseCampaignBundle(mappedBundle()).combat).toEqual(mappedGraph().combat);
    const mapped = sampleMappedCombat({ heroTurn: true });
    expect(parseCampaignBundle(mappedBundle('a', mapped)).combat).toEqual(mappedGraph('a', mapped).combat);
  });

  it('drops a battle map it cannot read and keeps the fight (and nobody keeps a position)', () => {
    const data = mappedBundle();
    const combat = data.combat as Record<string, unknown>;
    for (const map of [{ width: 'wide', height: 12 }, 'the warehouse', [1, 2], null]) {
      const parsed = parseCampaignBundle({ ...data, combat: { ...combat, map } }).combat;
      expect(parsed?.map).toBeUndefined();
      expect(parsed).toMatchObject({ active: true, round: 3, encounterName: 'Ambush in the warehouse' });
      expect(parsed?.combatants.map((c) => c.name)).toEqual(['Mira Voss', 'Bandit 1', 'Cutthroat', 'Bandit 2', 'Old Tam', 'Dock Ogre']);
      expect(parsed?.combatants.some((c) => c.position !== undefined)).toBe(false);
      // What doesn't need a map stays.
      expect(parsed?.combatants.find((c) => c.name === 'Cutthroat')?.hidden).toBe(true);
    }
  });

  it('reads what it can of a damaged map: clips it, leaves out unknown terrain and dangling references', () => {
    const data = mappedBundle();
    const combat = data.combat as Record<string, unknown> & { map: Record<string, unknown>; combatants: Record<string, unknown>[] };
    const parsed = parseCampaignBundle({
      ...data,
      combat: {
        ...combat,
        combatants: combat.combatants.filter((c) => c.id !== 'c-6').map((c) => (c.id === 'c-2' ? { ...c, position: { x: 99, y: 2 } } : c)),
        map: {
          ...combat.map,
          width: 120,
          terrain: [...(combat.map.terrain as unknown[]), { id: 't20', kind: 'lava', rects: [{ x0: 0, y0: 0, x1: 1, y1: 1 }] }],
        },
      },
    }).combat;
    expect(parsed?.map).toMatchObject({ width: 40, height: 12 });
    expect(parsed?.map?.terrain.map((t) => t.label)).toEqual(['office wall', 'office door', 'pillar', 'crates', 'spilled grain', 'flooded dock', 'brazier']);
    // The ogre (the stop's only reactor) has left the fight, so the stop goes; Bandit 1 was off the map.
    expect(parsed?.map?.stop).toBeUndefined();
    expect(parsed?.map?.turn?.moves[0].provoked).toEqual([]);
    expect(parsed?.combatants.find((c) => c.id === 'c-2')).not.toHaveProperty('position');
  });

  it('gives a combatant without conditions an empty list (the tracker lists them)', () => {
    const data = mappedBundle();
    const combat = data.combat as Record<string, unknown> & { combatants: Record<string, unknown>[] };
    const [first, second, ...others] = combat.combatants;
    const { conditions: _c, ...noConditions } = second;
    const parsed = parseCampaignBundle({ ...data, combat: { ...combat, combatants: [{ ...first, conditions: 'prone' }, noConditions, ...others] } });
    expect(parsed.combat?.combatants[0].conditions).toEqual([]);
    expect(parsed.combat?.combatants[1].conditions).toEqual([]);
    expect(parsed.combat?.combatants[3].conditions).toEqual([{ id: 'prone' }]);
  });

  it('keeps its z.enum tuples equal to the shared vocabularies', () => {
    expect([...SAVE_CREATURE_SIZES]).toEqual(CREATURE_SIZES);
    expect([...SAVE_BATTLE_MAPS_MODES]).toEqual(BATTLE_MAPS_MODES);
  });
});

describe('downloadCampaign', () => {
  afterEach(() => vi.restoreAllMocks());

  it('downloads "<slug>.solodm.json" through a temporary link', async () => {
    await seedCampaign('a', { campaign: { name: "Mira's Lantern: Act II" } });
    let blob: Blob | undefined;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      blob = b as Blob;
      return 'blob:solo-dm-test';
    });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });

    const report = await downloadCampaign('a-camp');

    expect(report).toEqual({ books: [], passages: 0 });
    expect(clicked).toHaveLength(1);
    expect(clicked[0].download).toBe('mira-s-lantern-act-ii.solodm.json');
    expect(clicked[0].href).toBe('blob:solo-dm-test');
    expect(document.body.contains(clicked[0])).toBe(false);
    expect(blob?.type).toBe('application/json');
    const parsed = parseCampaignBundle(JSON.parse((await blob?.text()) ?? '') as unknown);
    expect(parsed.campaign.id).toBe('a-camp');
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:solo-dm-test'));
    expect(await getCampaign('a-camp')).toBeDefined();
  });
});
