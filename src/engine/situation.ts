/**
 * What the character's own conditions, gear and traits do to a d20 test (SRD 5.2.1 conditions, Armor, Armor Training,
 * Barbarian, Champion, Dwarf, Elf, Gnome, Halfling): Advantage / Disadvantage sources, automatic failures, a wider
 * critical range, Luck, and situational notes the DM must judge.
 *
 * Use it for every player d20 test, before rolling or opening the roll dialog:
 *
 *   const situation = rollSituation(character, request);
 *   if (situation.autoFail) → don't roll: the test fails (success = false); say why (situation.autoFail).
 *   const advantage = combineAdvantage(request.advantage, situation); // the DM's own state plus the sheet's
 *   … roll with that advantage …
 *   if (situation.luck && result.natural === 1) result = rerollNaturalOne(result, { rng }); // auto mode
 *   if (request.rollType === 'attack') result = applyAttackRollRules(result, { critRange: situation.critRange });
 *   … report situation.advantage / disadvantage / notes in the tool result.
 *
 * combineAdvantage doesn't stack sources, and Advantage plus Disadvantage cancel out, so a DM who already
 * asked for Disadvantage because of Poisoned isn't double-counted.
 *
 * A d20 test the DM didn't ask for (the sheet's own roll buttons) follows the same rules through planUnpromptedRoll
 * (before the dice) and finishUnpromptedRoll (after them), which also put what the rules did into words.
 */
import type { AdvantageState, Character, D20TestResult, PlayerRollRequest } from '@/types';
import { SKILL_ABILITY } from '@/types';
import { nameKey } from '@/lib/id';
import { wornArmor } from './armorData';
import { AUTO_FAIL_STR_DEX_SAVES, conditionKey, conditionName } from './conditions';
import { applyAttackRollRules, rerollNaturalOne, type Rng } from './dice';
import { attackCritRange, findAttack, hasAdvantageFeature, hasArmorTraining, hasUncountedFeature, isIncapacitated } from './rules';

export interface RollSituation {
  /** Sources of Advantage, e.g. "Invisible", "Gnomish Cunning". */
  advantage: string[];
  /** Sources of Disadvantage, e.g. "Poisoned", "Chain Mail (Stealth)". */
  disadvantage: string[];
  /** Why the roll fails automatically (e.g. a Stunned creature's Dexterity save), else null. */
  autoFail: string | null;
  /** Effects that depend on circumstances the DM must judge ("Frightened: Disadvantage while the source is in sight"). */
  notes: string[];
  /**
   * Weapon and Unarmed Strike attack rolls only: the lowest natural d20 that is a Critical Hit when it
   * is below 20 (Champion's Improved Critical 19, Superior Critical 18). Pass it to applyAttackRollRules.
   */
  critRange?: number;
  /**
   * Halfling Luck: when the d20 shows a 1, the die is rerolled once and the new roll must be used
   * (rerollNaturalOne in auto mode; offer the reroll in the roll dialog).
   */
  luck?: string;
}

/**
 * A species trait, found as Halfling Luck always was: a species trait of that name on the sheet, or a hero of that
 * species (the word in its species name) whose sheet records no species traits.
 */
function hasSpeciesTrait(c: Character, trait: string, species: string): boolean {
  if (c.features.some((f) => f.source === 'species' && nameKey(f.name) === nameKey(trait))) return true;
  return new RegExp(`\\b${species}\\b`, 'i').test(c.species ?? '') && !c.features.some((f) => f.source === 'species');
}

/**
 * Gnomish Cunning (srd:species:gnome): a feature of that name from any source, as the engine's other names are found
 * (the import review warns of the name), or a Gnome whose sheet records no species traits, as Luck is found, when the
 * SRD's words fit its species (srdSpeciesWords): an older edition's gnome has a narrower trait.
 */
function hasGnomishCunning(c: Character): boolean {
  return c.features.some((f) => nameKey(f.name) === nameKey('Gnomish Cunning')) || (srdSpeciesWords(c) && hasSpeciesTrait(c, 'Gnomish Cunning', 'gnome'));
}

/**
 * Species traits whose Advantage on a save hangs on what the save is against, which only the DM knows: a note on a save
 * the dice decide without Advantage (SRD 5.2.1 Halfling, Elf, Dwarf: "saving throws you make to avoid or end the …
 * condition"). Each is the trait, its species' word and the condition.
 */
const SAVE_TRAITS = [
  ['Brave', 'halfling', 'Frightened'],
  ['Fey Ancestry', 'elf', 'Charmed'],
  ['Dwarven Resilience', 'dwarf', 'Poisoned'],
] as const;

/**
 * Whether those SRD words fit the hero's traits: an SRD or DM's species (no speciesRef), or a book's recorded as 2024.
 * Another book's trait of the name may say otherwise, so its note sends the DM to the trait.
 */
function srdSpeciesWords(c: Character): boolean {
  return !c.speciesRef || c.speciesRef.format === '2024';
}

/** Halfling's Luck trait (SRD 5.2.1 Halfling): a species trait named "Luck", or a Halfling without the feature list. */
export function hasLuckTrait(c: Character): boolean {
  return hasSpeciesTrait(c, 'Luck', 'halfling');
}

/** Advantage and Disadvantage from any number of sources: one of each cancels out (SRD 5.2.1 Advantage). */
export function combineAdvantage(...states: Array<AdvantageState | RollSituation | undefined>): AdvantageState {
  let adv = false;
  let dis = false;
  for (const s of states) {
    if (!s) continue;
    if (typeof s === 'string') {
      adv ||= s === 'advantage';
      dis ||= s === 'disadvantage';
    } else {
      adv ||= s.advantage.length > 0;
      dis ||= s.disadvantage.length > 0;
    }
  }
  return adv === dis ? 'normal' : adv ? 'advantage' : 'disadvantage';
}

type RollKind = 'attack' | 'check' | 'save' | 'initiative' | 'none';

function rollKind(req: PlayerRollRequest): RollKind {
  switch (req.rollType) {
    case 'attack':
      return 'attack';
    case 'skill':
    case 'ability':
      return 'check';
    case 'save':
      return 'save';
    case 'initiative':
      return 'initiative';
    default:
      return 'none';
  }
}

/** The ability a request's d20 test uses, when the sheet can tell. */
function rollAbility(c: Character, req: PlayerRollRequest): string | null {
  if (req.rollType === 'initiative') return 'dex';
  if (req.rollType === 'skill' || req.rollType === 'ability') return req.ability ?? (req.skill ? SKILL_ABILITY[req.skill] : null);
  if (req.rollType === 'save') return req.ability ?? null;
  if (req.rollType === 'attack') {
    const attack = req.attackName ? findAttack(c, req.attackName) : undefined;
    if (!attack) return req.ability ?? null;
    if (attack.ability === 'finesse') return 'dex';
    return attack.ability === 'spell' ? null : attack.ability;
  }
  return null;
}

/** Conditions, worn armor and traits that affect this roll (see the module comment for how to apply it). */
export function rollSituation(c: Character, req: PlayerRollRequest): RollSituation {
  const situation: RollSituation = { advantage: [], disadvantage: [], autoFail: null, notes: [] };
  // A death saving throw is a D20 Test too, so Luck applies to it.
  if ((rollKind(req) !== 'none' || req.rollType === 'death-save') && hasLuckTrait(c)) {
    situation.luck = 'Luck (Halfling): a natural 1 is rerolled once, and the new roll must be used.';
  }
  const kind = rollKind(req);
  if (kind === 'none') return situation;
  if (kind === 'attack') {
    const critRange = attackCritRange(c, req);
    if (critRange < 20) situation.critRange = critRange;
  }
  const ability = rollAbility(c, req);
  const has = new Set(c.conditions.map((x) => conditionKey(x.id)));
  const name = (id: string) => conditionName(id);

  if (kind === 'attack') {
    for (const id of ['blinded', 'poisoned', 'prone', 'restrained']) if (has.has(id)) situation.disadvantage.push(name(id));
    if (has.has('invisible')) situation.advantage.push(name('invisible'));
    if (has.has('frightened')) situation.notes.push('Frightened: Disadvantage while the source of fear is in sight.');
    if (has.has('grappled')) situation.notes.push('Grappled: Disadvantage against targets other than the grappler.');
    if (has.has('invisible')) situation.notes.push('Invisible: no Advantage against a creature that can see the hero.');
  }
  if (kind === 'check' || kind === 'initiative') {
    if (has.has('poisoned')) situation.disadvantage.push(name('poisoned'));
    if (has.has('frightened')) situation.notes.push('Frightened: Disadvantage while the source of fear is in sight.');
    if (has.has('blinded')) situation.notes.push('Blinded: automatically fails checks that require sight.');
    if (has.has('deafened')) situation.notes.push('Deafened: automatically fails checks that require hearing.');
  }
  if (kind === 'initiative') {
    if (has.has('invisible')) situation.advantage.push(name('invisible'));
    if (isIncapacitated(c)) situation.disadvantage.push('Incapacitated (surprised)');
  }
  if (kind === 'save' && (ability === 'str' || ability === 'dex')) {
    const failing = [...has].find((id) => AUTO_FAIL_STR_DEX_SAVES.has(id));
    if (failing) situation.autoFail = `${name(failing)}: automatically fails Strength and Dexterity saving throws.`;
    if (ability === 'dex' && has.has('restrained')) situation.disadvantage.push(name('restrained'));
  }
  // Traits that give Advantage on their own (SRD 5.2.1 Gnome, Barbarian, Champion), listed after the conditions.
  const mental = ability === 'int' || ability === 'wis' || ability === 'cha';
  if (kind === 'save' && mental && hasGnomishCunning(c)) situation.advantage.push('Gnomish Cunning');
  // "Unless you have the Incapacitated condition" (srd:rule:barbarian-danger-sense).
  if (kind === 'save' && ability === 'dex' && !isIncapacitated(c) && hasAdvantageFeature(c, 'Danger Sense')) {
    situation.advantage.push('Danger Sense');
  }
  // Initiative and Strength (Athletics) checks: an Athletics check made with another ability isn't one.
  const athletics = kind === 'check' && req.skill === 'athletics' && ability === 'str';
  if ((kind === 'initiative' || athletics) && hasAdvantageFeature(c, 'Remarkable Athlete')) situation.advantage.push('Remarkable Athlete');
  if (kind === 'initiative' && hasAdvantageFeature(c, 'Feral Instinct')) situation.advantage.push('Feral Instinct');
  // What a save is against is the DM's to judge: a note on a save the dice decide without Advantage. None on an
  // automatic failure, and none where the DM or the sheet already gives Advantage: the trait's wouldn't stack with it.
  if (kind === 'save' && !situation.autoFail && req.advantage !== 'advantage' && !situation.advantage.length) {
    const srd = srdSpeciesWords(c);
    for (const [trait, species, condition] of SAVE_TRAITS) {
      if (!hasSpeciesTrait(c, trait, species)) continue;
      situation.notes.push(srd ? `${trait}: Advantage on saving throws to avoid or end the ${condition} condition.` : `${trait}: Advantage on some saving throws; see the trait.`);
    }
    // An older edition's Danger Sense isn't counted (hasUncountedFeature), but its own, narrower Advantage is the DM's
    // to judge: a note on the Dexterity saves the SRD's would cover.
    if (ability === 'dex' && !isIncapacitated(c) && hasUncountedFeature(c, 'Danger Sense')) situation.notes.push('Danger Sense: Advantage on some saving throws; see the trait.');
  }

  for (const worn of wornArmor(c.inventory).known) {
    const { stats } = worn;
    if (stats.kind !== 'armor') continue;
    if (stats.stealthDisadvantage && req.skill === 'stealth') situation.disadvantage.push(`${stats.name} (Stealth)`);
    if (stats.armorType && !stats.trained && !hasArmorTraining(c, stats.armorType) && (ability === 'str' || ability === 'dex')) {
      situation.disadvantage.push(`${stats.name} (untrained)`);
    }
  }
  return situation;
}

// ---------------------------------------------------------------------------
// A d20 test the DM didn't ask for: the sheet's own roll buttons
// ---------------------------------------------------------------------------

/** How a d20 test the player makes on their own is rolled: the sheet's rules, before the dice. */
export interface UnpromptedRollPlan {
  request: PlayerRollRequest;
  /** What the sheet does to the roll. An automatic failure (`situation.autoFail`) is not rolled at all. */
  situation: RollSituation;
  /** The Advantage state to roll with: the request's (a roll nobody asked for asks for none) and the sheet's. */
  advantage: AdvantageState;
  /** The sheet's Advantage and Disadvantage in words: "with Disadvantage (Poisoned)", or both "cancel out". */
  words: string[];
}

/** A finished roll: its result, what the sheet's rules did in words, and what the DM must judge. */
export interface UnpromptedRollOutcome {
  result: D20TestResult;
  /** For the player and the DM: the plan's words, then "Luck rerolled a natural 1" and a wider range's Critical Hit. */
  words: string[];
  /** For the DM alone: each effect it must judge, as "Check: <note>". */
  notes: string[];
}

/** The sources rollSituation names, joined: Advantage and Disadvantage on one roll cancel out (SRD 5.2.1 Advantage). */
function advantageWords(situation: RollSituation): string[] {
  const advantage = situation.advantage.length ? `Advantage (${situation.advantage.join(', ')})` : '';
  const disadvantage = situation.disadvantage.length ? `Disadvantage (${situation.disadvantage.join(', ')})` : '';
  if (advantage && disadvantage) return [`${advantage} and ${disadvantage} cancel out`];
  return advantage || disadvantage ? [`with ${advantage || disadvantage}`] : [];
}

/** Before the dice: rollSituation, and the Advantage state to roll with (combineAdvantage). */
export function planUnpromptedRoll(c: Character, request: PlayerRollRequest): UnpromptedRollPlan {
  const situation = rollSituation(c, request);
  return { request, situation, advantage: combineAdvantage(request.advantage, situation), words: advantageWords(situation) };
}

/** Halfling Luck rerolls this d20: a natural 1 on a D20 Test of a hero with Luck. */
export function luckRerolls(situation: RollSituation, result: D20TestResult): boolean {
  return situation.luck !== undefined && result.natural === 1;
}

/**
 * After the dice: Luck rerolls a natural 1 once and the new roll stands, a second 1 included (SRD 5.2.1 Halfling);
 * then an attack roll's critical range (Champion's Improved Critical). `rng` rolls the new d20 with the app's dice;
 * `value` is the d20 the player kept after rolling it again on physical dice.
 */
export function finishUnpromptedRoll(
  plan: UnpromptedRollPlan,
  rolled: D20TestResult,
  opts: { rng?: Rng; value?: number } = {},
): UnpromptedRollOutcome {
  const { request, situation } = plan;
  const rerolled = luckRerolls(situation, rolled) ? rerollNaturalOne(rolled, opts) : rolled;
  const attack = request.rollType === 'attack';
  const result = attack ? applyAttackRollRules(rerolled, { critRange: situation.critRange }) : rerolled;
  const words = [...plan.words];
  if (rerolled !== rolled) words.push('Luck rerolled a natural 1');
  if (attack && result.isCritical && result.natural !== undefined && result.natural < 20) {
    words.push(`a natural ${result.natural} is a Critical Hit (wider critical range)`);
  }
  return { result, words, notes: situation.notes.map((note) => `Check: ${note}`) };
}
