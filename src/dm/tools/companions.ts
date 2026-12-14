/**
 * update_companion: the hero's companions (a hireling, an animal, a rescued prisoner), kept on the campaign
 * (Campaign.companions; rules in src/engine/companions.ts). Their AC, initiative and Hit Points come from an SRD or
 * reviewed stat block; damage and healing come from the DM's rolls. In a fight a companion is a combatant like any
 * ally: start_combat brings it in, update_combat changes it, end_combat writes it back. So this tool refuses what
 * belongs to update_combat while the companion is in the fight, and never adds anyone to a fight.
 */
import {
  changeCompanionConditions,
  companionInFight,
  createCompanion,
  damageCompanion,
  exhaustionOf,
  findCompanion,
  healCompanion,
  MAX_COMPANIONS,
  partyLine,
  readCompanions,
  sheetsOf,
  statBlockMapStats,
  withCompanions,
} from '@/engine';
import { nameKey } from '@/lib/id';
import type { Companion, ToolActivityIcon } from '@/types';
import { blockNumbers, companionDownLine, companionExhaustedLine, signedText, statBlockEntry } from './combat';
import { fail, heroSheets, keptHomebrewLines, logTool, ok, requireCampaign, ToolInputError, twoHeroes, type ToolContext, type ToolOutcome } from './context';
import type { ToolInput } from './definitions';

type CompanionInput = ToolInput<'update_companion'>;

/** The last line of every result: the companions as they are now (the <game_state> line). */
function partyNow(ctx: ToolContext): string {
  const store = ctx.deps.store();
  return partyLine(readCompanions(store.campaign), store.combat) ?? 'Companions: none';
}

/** Replace one companion (by id) in the latest campaign. */
async function saveCompanion(ctx: ToolContext, next: Companion): Promise<void> {
  await ctx.deps.store().updateCampaign((c) => withCompanions(c, readCompanions(c).map((x) => (x.id === next.id ? next : x))));
}

/** The player's log line; `reason` in its detail. */
async function logLine(ctx: ToolContext, icon: ToolActivityIcon, summary: string, reason?: string): Promise<void> {
  await logTool(ctx, 'update_companion', icon, summary, reason ? { detail: reason } : {});
}

/** Input mistakes, before anything is read or written. */
function checkInput(input: CompanionInput): void {
  const a = input.action;
  if (!input.name.trim()) throw new ToolInputError("update_companion needs `name`: the companion's own name.");
  if (a !== 'add' && input.stat_block !== undefined) throw new ToolInputError('`stat_block` goes with action add.');
  if (a !== 'damage' && a !== 'heal' && input.amount !== undefined) throw new ToolInputError('`amount` goes with action damage or heal.');
  if (a !== 'conditions' && (input.conditions_add !== undefined || input.conditions_remove !== undefined)) {
    throw new ToolInputError('`conditions_add` and `conditions_remove` go with action conditions.');
  }
  if (a === 'add' && input.stat_block === undefined) {
    throw new ToolInputError('update_companion add needs `stat_block`: the SRD\'s stat block or one the player reviewed ("Mastiff", "Guard").');
  }
  if ((a === 'damage' || a === 'heal') && input.amount === undefined) throw new ToolInputError(`update_companion ${a} needs an amount.`);
  if (a === 'conditions' && !input.conditions_add?.length && !input.conditions_remove?.length) {
    throw new ToolInputError('update_companion conditions needs conditions_add or conditions_remove.');
  }
}

export async function updateCompanionTool(input: CompanionInput, ctx: ToolContext): Promise<ToolOutcome> {
  checkInput(input);
  const store = ctx.deps.store();
  const campaign = requireCampaign(store);
  const name = input.name.trim();
  if (input.action === 'add') return addCompanion(ctx, input, name);
  const companion = findCompanion(readCompanions(campaign), name);
  if (!companion) return fail(`No companion named "${name}". ${partyNow(ctx)}`);
  const inFight = companionInFight(store.combat, companion.id);
  switch (input.action) {
    case 'damage':
    case 'heal':
      return changeHp(ctx, input, input.action, companion, inFight);
    case 'conditions':
      return changeConditions(ctx, input, companion, inFight);
    case 'away':
      return goAway(ctx, input, companion, inFight);
    case 'rejoin':
      return rejoin(ctx, input, companion);
    case 'remove':
      return removeCompanion(ctx, input, companion, inFight);
  }
}

/**
 * A new companion from a stat block the app can read numbers from (the SRD's or a reviewed import's, blockNumbers),
 * at full Hit Points: refused during a fight, for the hero's name or a companion's, past MAX_COMPANIONS, and for a
 * stat block that is missing or gives no numbers.
 */
async function addCompanion(ctx: ToolContext, input: CompanionInput, name: string): Promise<ToolOutcome> {
  const store = ctx.deps.store();
  const campaign = requireCampaign(store);
  if (store.combat?.active) {
    return fail(
      `Companions join between fights: in this fight, run ${name} as an ally with update_combat add; after end_combat, add ${name}, then apply what the fight left with damage and conditions (a new companion starts at full Hit Points).`,
    );
  }
  const heroNamed = sheetsOf(heroSheets(store)).find((h) => nameKey(h.name) === nameKey(name));
  if (heroNamed) {
    return fail(twoHeroes(store) ? `${name} is a hero's name: give the companion another name.` : `${name} is the hero's name: give the companion another name.`);
  }
  const companions = readCompanions(campaign);
  const same = findCompanion(companions, name);
  if (same) return fail(`The hero already has a companion named ${same.name}: give this one another name.`);
  if (companions.length >= MAX_COMPANIONS) {
    return fail(`The hero already has ${MAX_COMPANIONS} companions, the most the app keeps: remove one first (update_companion remove).`);
  }
  const entry = await statBlockEntry(ctx, input.stat_block, campaign);
  if (!entry) return fail(`No stat block named "${input.stat_block}" was found (the SRD's or one the player reviewed): find one with lookup_rules.`);
  const block = blockNumbers(entry);
  if (block.ac === undefined || block.hp === undefined || block.initiative === undefined) {
    return fail(
      `${entry.name} (${entry.sourceName}) has no AC, Hit Points and initiative the app can use: a companion's stat block comes from the SRD or a book the player reviewed.`,
    );
  }
  const companion = createCompanion({
    id: ctx.deps.newId(),
    name,
    statBlockId: entry.id,
    statBlockName: entry.name,
    ac: block.ac,
    initiativeBonus: block.initiative,
    hpMax: block.hp,
    ...statBlockMapStats(entry),
  });
  await ctx.deps.store().updateCampaign((c) => withCompanions(c, [...readCompanions(c), companion]));
  const label = nameKey(entry.name) === nameKey(name) ? name : `${name} (${entry.name})`;
  const summary = `${label} joins the party`;
  await logLine(ctx, 'info', summary, input.reason);
  const numbers = `AC ${block.ac}, initiative ${signedText(block.initiative)} and HP ${block.hp} from the stat block (${entry.sourceName}).`;
  return ok([summary, numbers, partyNow(ctx)].join('\n'));
}

/** Damage or healing outside a fight, by the DM's amount (damageCompanion, healCompanion). */
async function changeHp(ctx: ToolContext, input: CompanionInput, action: 'damage' | 'heal', c: Companion, inFight: boolean): Promise<ToolOutcome> {
  const name = c.name;
  if (inFight) return fail(`${name} is in the fight: use update_combat ${action} with target "${name}".`);
  const amount = input.amount ?? 0;
  const r = action === 'damage' ? damageCompanion(c, amount) : healCompanion(c, amount);
  await saveCompanion(ctx, r.companion);
  await logLine(ctx, action === 'damage' ? 'hp' : 'heal', r.line, input.reason);
  const down = action === 'damage' && r.companion.hp.current <= 0 ? [companionDownLine(name)] : [];
  return ok([r.line, ...down, partyNow(ctx)].join('\n'));
}

/** Conditions outside a fight, matched as update_combat matches an ally's (changeCompanionConditions). */
async function changeConditions(ctx: ToolContext, input: CompanionInput, c: Companion, inFight: boolean): Promise<ToolOutcome> {
  const name = c.name;
  if (inFight) return fail(`${name} is in the fight: use update_combat conditions with target "${name}".`);
  const r = changeCompanionConditions(c, input.conditions_add ?? [], input.conditions_remove ?? []);
  const parts = [
    r.added.length ? `+${r.added.map((x) => x.id).join(', +')}` : '',
    r.removed.length ? `−${r.removed.map((x) => x.id).join(', −')}` : '',
  ].filter(Boolean);
  const summary = parts.length ? `${name}: ${parts.join(' ')}` : `${name}: no change`;
  const has = c.conditions.length ? ` (${name} has ${c.conditions.map((x) => x.id).join(', ')})` : '';
  const notes = [
    ...r.missed.map((missed) => `Not removed: ${name} has no "${missed}"${has}.`),
    ...keptHomebrewLines(input.conditions_add, r.companion.conditions),
    ...(exhaustionOf(r.companion.conditions) >= 6 ? [companionExhaustedLine(name)] : []),
  ];
  if (parts.length) {
    await saveCompanion(ctx, r.companion);
    await logLine(ctx, 'condition', summary, input.reason);
  }
  return ok([summary, ...notes, partyNow(ctx)].join('\n'));
}

/** A companion that stays behind: it keeps its Hit Points and joins no fight until it rejoins. */
async function goAway(ctx: ToolContext, input: CompanionInput, c: Companion, inFight: boolean): Promise<ToolOutcome> {
  const name = c.name;
  if (inFight) {
    return fail(`${name} is in the fight: take ${name} out with update_combat remove first (the Hit Points and conditions are kept), then update_companion away.`);
  }
  if (c.away) return ok([`${name} is already away.`, partyNow(ctx)].join('\n'));
  await saveCompanion(ctx, { ...c, away: true });
  const summary = `${name} stays behind`;
  await logLine(ctx, 'info', summary, input.reason);
  return ok([summary, `${name} joins no fight until update_companion rejoin.`, partyNow(ctx)].join('\n'));
}

/**
 * A companion back with the hero: only `away` goes, so it joins the next fight (never one under way), unless it is
 * at 0 HP or Exhaustion 6, which start_combat leaves out: then nothing promises it a fight.
 */
async function rejoin(ctx: ToolContext, input: CompanionInput, c: Companion): Promise<ToolOutcome> {
  const name = c.name;
  if (!c.away) return ok([`${name} is already with the hero.`, partyNow(ctx)].join('\n'));
  const { away: _away, ...back } = c;
  await saveCompanion(ctx, back);
  await logLine(ctx, 'info', `${name} is back with the hero`, input.reason);
  const fights = c.hp.current >= 1 && exhaustionOf(c.conditions) < 6;
  const first = ctx.deps.store().combat?.active && fights ? `${name} is back with the hero and joins the next fight.` : `${name} is back with the hero.`;
  return ok([first, partyNow(ctx)].join('\n'));
}

/** A companion that dies or leaves for good: the record goes (the key with the last one). */
async function removeCompanion(ctx: ToolContext, input: CompanionInput, c: Companion, inFight: boolean): Promise<ToolOutcome> {
  const name = c.name;
  if (inFight) {
    return fail(
      `${name} is in the fight: take ${name} out with update_combat remove first (the Hit Points and conditions are kept), or wait for end_combat; then update_companion remove.`,
    );
  }
  await ctx.deps.store().updateCampaign((x) => withCompanions(x, readCompanions(x).filter((y) => y.id !== c.id)));
  const summary = `${name} leaves the party`;
  await logLine(ctx, 'info', summary, input.reason);
  return ok([summary, partyNow(ctx)].join('\n'));
}
