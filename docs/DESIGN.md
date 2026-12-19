# Solo DM — Design

Solo DM is a browser app for playing solo tabletop campaigns with Claude as the Dungeon Master.
It is compatible with fifth edition (the 2024 rules, via SRD 5.2.1).

## Principles

1. **Claude narrates and adjudicates; the app keeps the books.** Hit points, spell slots, inventory,
   initiative, dice and quest state live in the app. Claude changes them only through tools, and the
   player sees every change as a line in the log. Claude never invents a die result.
2. **The player keeps agency.** The DM never decides what the player character does, thinks or says.
   Checks the player makes are rolled by the player (auto, tap-to-roll, or physical dice).
3. **Real stakes.** Failure is possible and has consequences ("fail forward"), scaled by the
   campaign's difficulty setting. The DM is not a yes-man.
4. **Rules first, creativity always.** The DM follows the 2024 rules (SRD 5.2.1 + whatever the player
   imported) per the campaign's rules-fidelity setting, and may homebrew within the campaign's
   homebrew-freedom setting. Homebrew is transparent, balanced against SRD benchmarks, and saved to the
   campaign compendium where the player can read, edit or retire it.
5. **Everything is local and portable.** Saves, imports and the API key stay in this browser.
   Campaigns export to a file and can optionally sync to the player's own private GitHub repo.
   Book text copied onto a character remembers where it came from: exports and GitHub saves keep the
   names and leave the text out, and a device that has the book fills it back in.
6. **No copyrighted content in the repo.** Only CC-BY-4.0 SRD 5.2.1 content ships. The player's purchased
   books are imported into their own browser storage and are never committed or uploaded.
7. **Nothing from a book changes the game until the player checks it.** Structured records sit beside the
   imported text and feed the builder, combat and the DM only once accepted; app code parses every number.

## Architecture

```
src/
  types/        Shared domain types (the contract). Character, Campaign, Session, LogEntry, ...
  engine/       Pure rules logic: dice, derived stats, damage/healing, slots, rests, leveling,
                combat tracker, oracle, conditions, text summaries. No React, no I/O. Unit-tested.
  data/         SRD 5.2.1 loaders, the rules search index (MiniSearch over SRD + imports + homebrew),
                character-builder data, the import pipeline (paste / PDF / photo via Claude vision),
                structured imports (data/structured: detection, parsers, normalizers, materialize, merge,
                restore, packs) and option lookups (data/options).
  storage/      IndexedDB (Dexie) persistence, save slots, export/import bundles (with export redaction),
                GitHub sync, structured records and extraction jobs.
  state/        Zustand stores: gameStore (the loaded campaign; write-through to storage),
                settingsStore (browser-only settings and the API key).
  dm/           The AI DM: client, system prompt, tool definitions + handlers, the streaming agent
                loop, session lifecycle (start / recap / end), the offline mock DM; structuring
                (dm/extract: the job runner and its API; every request built in dm/libraryRequests.ts).
  ui/           React screens and components.
public/srd/     Generated SRD 5.2.1 JSON (lazy-loaded at runtime).
scripts/        build-srd.mjs converts the upstream SRD dataset into public/srd/.
```

Data flow during play:

```
Player types → dm.sendPlayerMessage → agent loop (stream from Claude)
   ├─ text deltas → gameStore.updateLog(dm entry, persist:false) → UI renders live
   ├─ tool_use → handler → engine (pure) → gameStore actions (write-through) → log entries
   │                └─ request_player_roll → gameStore.requestInteraction → UI dialog → player rolls
   └─ end_turn → final dm entry persisted; choices chips rendered
```

## The DM harness (src/dm)

Model defaults: `claude-opus-5-5`, adaptive thinking (always on for this model), effort `medium`,
streaming, `max_tokens` 32000. The player can pick Sonnet 5.5 / Haiku 5.5 and effort in Settings.

**Sessions are the unit of context.** A campaign is played in sessions, like at a real table.
Within a session the API conversation is **append-only**:

- The `system` prompt is built once when the session starts and stored on the Session (frozen).
  It contains the DM instructions, campaign settings, the chronicle (recaps of earlier sessions plus
  the DM's private notes), and a snapshot of the character, quests, journal, homebrew and scene.
- The `tools` array is static and identical for every request (deterministic order).
- Each player turn appends one user message: a compact `<game_state>` status block, then the
  player's words. Mid-session operator notes (player edited the sheet, changed a setting) are appended
  as `role: "system"` messages after that user message.
- Nothing earlier is ever edited. Regenerate/cancel only trims from the END of the transcript.
- Thinking blocks are passed back unchanged. Requests set
  `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` (beta
  `thinking-binding-controls-2026-08-01`) so an accidental prefix change degrades instead of failing.

This keeps prompt caching effective (explicit breakpoint on the system prompt + automatic caching of
the conversation tail; TTL from Settings, default 1h because players pause between turns) and keeps
preserved thinking valid.

**The hero's sheet** (`characterSheetText`, src/engine/summary.ts) is one rendering for the frozen
prompt's snapshot and `get_character_sheet`. The numbers are compact; every text is whole: what the
player wrote (traits, ideals, bonds, flaws, appearance, backstory, notes), each feature's rules text, a
transformation's summary and way back, an item's description wherever the app didn't write it (a custom
item, the DM's words on an SRD magic item or a homebrew item, or the DM's words on a book's item, wrapped like
copied text; non-magic SRD gear carries the SRD's own text, left to `get_entry`) and a spell's notes (the DM's, or the
builder's on a feat's or species' spell). A book's item linked without the DM's words gets a line naming the book and
`get_entry`, then the app's numbers-only line (`describeOption`), so the sheet says which items to read. A spell linked
to a homebrew entry (this campaign's or shared homebrew: picked in the builder, named by `spells_add`, or a subclass's
spell a level-up adds) keeps the entry's id as `homebrewId` and is tagged "homebrew", so it never reads as the SRD spell
of its name (`spellHomebrewId`); a spell `spells_add` names again keeps its id, and takes a homebrew id only when it is
that id. Numbers name their sources where a condition may matter: the AC formula names each item it counts, the Saving
throws line what every save includes (`saveBonusSources`: a Ring or Cloak of Protection, an item's bonus the app read as
always on, Aura of Protection), and an attack line the magic weapon whose +N it counts ("+6 to hit, 1d8+4 slashing (each
includes +1 from +1 Longsword)"). A magic weapon's +N (`weaponMagicBonus`, src/engine/magicWeapons.ts) is a book's
`bonuses.attack` and `bonuses.damage`, or else exactly one +1 to +3 in its name as the SRD writes it ("+1 Longsword",
"Longsword, +1"; never "Weapon, +1, +2, or +3", whose bonus is its rarity's). It counts on the sheet attack named with
the same words as its weapon, never a spell attack, while the weapon is wielded (equipped, or attuned and not put away,
as `activeBonusItems` has it for a book item's bonuses: "A weapon must be held", SRD 5.2.1) and attuned if it requires
it; the best such one counts, once, and a Critical Hit doubles only the dice. A `request_player_roll` result on a sheet
attack names the +N its total includes, with the total without it (not a damage `expression` the DM gives, which is
rolled as given; an unprompted roll's notice names only the weapon whose +N it counts: "Dagger attack (with +1
Dagger)"), and a session whose frozen prompt predates the rule (it lacks `MAGIC_WEAPON_RULE`) gets a one-time note once
a sheet attack counts a +N, with those attack lines as they are now, with its next turn or with the Retry, resumed
opening or Regenerate that answers the transcript as it stands (`magicWeaponsNote`, src/dm/session.ts). A book's attack
and damage bonuses for a weapon the sheet has no attack for are tagged "not counted by the app"; a weapon an attack
doesn't count now is tagged with why (put away, or another counts instead, which equipping it wouldn't change); no tag
is given to one that needs an attunement it lacks (SRD 5.2.1 Attunement: "you gain only its nonmagical benefits"), or to
a name's +N no attack is for (a "+1 Shield", whose +1 the AC counts). The DM instructions ("Bonuses")
say the app counts only what the sheet names (attack ability and proficiency and a magic weapon's +N, the AC formula,
the Saving throws line, the Skills line's totals (Thaumaturge and Magician included), the Defenses line, the Advantage
sources the Advantage line lists) and leave the rest to the DM: the Proficiency Bonus a hero lacks with an off-sheet
weapon, cover, a fighting style, a spell such as Bless, and for items a bonus an item's text gives only sometimes, a
condition that stops a counted one (an attack made with the plain Dagger of a pair), the bonuses tagged "not counted by
the app", a magic weapon's +N off the sheet's attacks or in its own text, magic ammunition's, and any bonus of an SRD or
homebrew item (the app reads no text there; it counts only the Ring and Cloak of Protection, Bracers of Defense, a "+N"
armor, shield or weapon by name, and an SRD magic armor's or shield's own bonus by its entry), applied by adjusting the
AC or DC it passes (extra damage goes in the damage roll's `expression`; a die such as Bless's is rolled first) and told
to the player in a line; the order of truth says an
item's own text (or a recorded ruling) beats a number the app worked out from it, and the player's inventory says which
attack counts a weapon's +N or, for a book's numbers no attack is for, that the DM adds it, so nobody adds them twice.
An AC the DM sets by hand (`armor_class`, for Haste or a homebrew effect; Mage Armor and Shield of Faith are
`ac_spells_add`) gets the formula "set by the DM: <reason>" rather than keeping the old one's items, and a change in
what every save includes, or in the magic weapon an attack counts ("Longsword attacks now include +1 from +1 Longsword:
+6 to hit, 1d8+4 slashing"), is announced in the tool's result and in the player's equip, attune and remove notices
("saving throws now include …"), since the frozen sheet's lines date from the start of the session.
Those notices, and removing an item from the sheet (which keeps the AC in step as unequipping it would), end with
`syncArmorClass`'s warning when it keeps an AC set by hand or meets armor it can't identify; the player, who can't set
the AC on the sheet, gets a plain toast ("Your AC stays 15: … your DM will be told"), and the AC stays the DM's to set.
Paragraphs and lists are kept and indented under their bullet; a Markdown heading inside a field
becomes a bold line, so it can't pass for a section of the sheet. A field is cut only past 20,000
characters (`SHEET_TEXT_MAX`, far above any real sheet: the longest SRD feature is about 4,300, Wizard
Spellcasting, and a level-20 SRD character's features 8,000–15,000 in all), at a paragraph, line or word
end and never inside an emoji; the sheet then says how many characters it left out, and to ask the player
(for book text: to rule from what is there or read the entry); a cut inside a book passage a field quotes
closes its wrapper, so a copy leaves out that passage only. The sheet's text boxes tell the player when the
sheet would cut a field, measured as the sheet measures it. Edits mid-session reach the DM as one-line notices (they are parsed back line
by line): a personality or notes edit quotes its opening and points to `get_character_sheet` for the
whole text, as do a details edit and a rebuild. Every cut the DM's text goes through (notices, journal
lines, cards, memory excerpts, rules excerpts, refused-call previews, the sheet) ends at a whole character,
so no request carries half an emoji, and closes a wrapper it cuts inside. A journal line cut at 300
characters points to `search_memory`, which puts an entry whose name the query is (case and spacing aside)
first and whole.

**SRD magic armor and shields** (`srdMagicArmor`, src/engine/armorData.ts) count as the armor they are made of. The
engine's table (`SRD_MAGIC_ARMOR`) holds the 19 SRD 5.2.1 magic items of category Armor by compendium id, each with its
base item as the SRD writes it ("Scale Mail", "Chain Mail or Chain Shirt", "Any Medium or Heavy, Except Hide Armor")
and its own AC bonus. An item is read by its `compendiumId` alone, never by its name, and only when it has no armor
numbers of its own (an item's own `armor` wins, and its own `bonuses` stand in for the table's bonus) and a category
that may be armor (none, armor, shield, magic item or other); past that, the table says armor or Shield, whatever the
category, and the sheet's Equip puts away the other suit or Shield by it. The DM's `inventory_update` equip
(`updateItem`) does the same by the same rule (`armorSlot`; srd:rule:armor-one-at-a-time), and its result names each
item put away ("Unequipped Chain Mail: only one suit of armor can be worn at a time."). An entry with one base is that
armor; with several, a note naming one picks it, as the SRD writes armor in a note (SRD 5.2.1 Magic Item Rarity: "+1
Armor (Plate Armor)"): "Elven Chain (Chain Shirt)". A name so written links to the entry of the name before the note
(`srdArmorWithNote`, in the sheet's Add item and `inventory_add`, after the exact links); "+1 Armor (Plate Armor)"
itself names no entry: it links to nothing and counts its +1 by name. Otherwise it is armor of unknown type, worn armor
like any armor the app can't identify (but with no Stealth or untrained Disadvantage): the AC is kept, and the warning
says how to settle it ("AC kept at 12: Elven Chain can be Chain Mail or Chain Shirt, and its name doesn't say which:
replace it with one that does, as "Elven Chain (Chain Mail)" or "Elven Chain (Chain Shirt)", or set the AC by hand.";
over an AC set by hand, the DM's tool result says "AC stays 15 (set by hand): … set armor_class by hand."). The item's
own bonus ("Dwarven Plate (Plate Armor) 18 + 2 (magic)") counts while it is worn, and attuned if it requires attunement
(SRD 5.2.1 Attunement). The "Armor, +1, +2, or +3" and "Shield, +1, +2, or +3" entries count their armor without the +N
(a "+2 Shield" counts its +2 by name, as before). Mithral Armor drops its armor's Strength and Stealth Disadvantage, and
Elven Chain counts as armor the hero is trained in. It is all worked out on read, with no stored field or migration: a
hero already wearing one keeps the stored AC until taking it off and putting it back on, and the DM's tools never call
that AC set by hand (see update_character's AC check below).

**Attack damage** (`attackDamageExpression`, src/engine/rules.ts) is the one source for an attack's damage: the Combat
tab, the builder's preview, the DM's sheet lines, the roll dialog and every roll result read it. The ability modifier
goes in when `addsAbilityToDamage` says so. An attack's own `addAbilityToDamage` decides outright (false for a spell's
dice, true for a rule that says otherwise); unset, a damage roll adds it and a fixed amount that uses no roll doesn't
("Unless a rule says otherwise, you don't add your ability modifier to a fixed damage amount that doesn't use a roll,
such as the damage of a Blowgun", srd:rule:damage-and-healing-damage-rolls), except on an Unarmed Strike by a name
`isUnarmedStrikeName` reads (1 plus the Strength modifier). It is decided after Martial Arts, since a Monk weapon's die
makes its fixed 1 a roll and armor takes that die away again. A magic weapon's +N still counts (a +1 Blowgun deals 2;
a Critical Hit has no dice to double), and the DM's request for a fixed amount resolves without the dialog, as any roll
with no dice does. The amount is worked out on read, never stored, so a hero made before the rule gets it with no
migration; a session started before it keeps the old number on its frozen sheet's attack line, while its roll results
give the new one. A Blowgun found in play has no sheet attack: its damage is the DM's `expression`, which the DM
instructions say takes no modifier on a fixed amount ("1", or "2" for a +1 Blowgun).

**Ending a session** (player clicks End Session, or the DM suggests it, or the context passes the
soft limit): the app appends a wrap-up instruction; the DM records any missing journal/quest updates
via tools, then writes `## Recap` (player-facing) and `## DM Notes` (private plans/secrets). The
session is marked ended. The next session starts a fresh conversation whose system prompt carries
the chronicle — "simple compaction", which is compatible with preserved thinking.

**Interruptions and recovery** (all append-only):

- *Stop* after text appeared appends the visible text as a text-only assistant message, plus a note
  that the reply was cut off; Stop before any text carries the player's words into their next turn
  in an `<unanswered_turn>` block.
- A reload in the middle of a tool batch: each finished tool's result is saved on the session
  (`pendingToolResults`) as it completes, so recovery returns the real results for finished tools and
  an "interrupted — check the current state" note only for the one in flight (no double damage).
- DM notices (sheet edits, vetoes, Library homebrew edits) persist on the campaign record until
  delivered; a new session delivers them with its opening request. A repeat is a new notice (a change made, undone
  and made again reaches the DM as three, in order), unless it repeats the newest one waiting (a retry); a save keeps
  the notices queued elsewhere by position and count, never by text alone (`src/lib/dmNotices.ts`). A turn set aside
  unanswered (its request failed, was refused or stopped before any text) puts its notices back ahead of any queued
  since, so the DM still hears every notice in the order it happened. Every transcript write (a turn appended, a turn
  set aside, a note folded into an unanswered turn's notes) is one IndexedDB transaction with the campaign record that
  holds or lets go of the notices (`writeTranscriptKeepingNotices`), so a tab closed mid-write neither loses a notice
  nor leaves one to be delivered twice.
- One tab at a time: the play screen holds a per-campaign Web Lock; the store refuses writes to a
  campaign another tab holds.
- Rules lookups search the SRD, every import switched on in the Library, and homebrew.

**Refusals and errors:** `stop_reason: "refusal"` is handled before reading content. On models that
support it, requests opt into server-side fallbacks (`fallbacks: "default"`, beta
`server-side-fallback-2026-07-01`). Typed SDK errors map to friendly log errors with Retry.
Invalid tool input (eager input streaming means the client validates) returns an `is_error`
tool_result so Claude can correct itself.

### Tool catalog

| Tool | Purpose |
|---|---|
| `roll_dice` | DM rolls (NPC attacks, damage, random tables, secret checks). `secret` hides it unless the campaign shows DM rolls. On a battle map, `attacker` and `target` add distance, reach, line of sight and cover, and warn when a melee attacker is out of reach. |
| `request_player_roll` | Ask the player to roll a check/save/attack/damage/initiative/death save. Uses the sheet's modifiers; resolves per roll mode (auto / tap / physical). Returns total, natural, success vs DC; a sheet attack's result names the magic weapon's +N its total includes (`weaponMagicBonus`), with the total without it (not a damage `expression` the DM gives, which is rolled as given), and an `attack_name` that names one ("+1 Longsword") is refused with the attack it is for, unless the call gives `ability` (an attack roll) or `expression` (a damage roll): then it rolls as a weapon off the sheet, whose +N is the DM's to fold into the dc or the expression. An unarmed strike by another name (`isUnarmedStrikeName`: "Kick", "Punch", a fist named alone such as "Bare Fists"; never a spell or weapon that names one, such as Arcane Hand's "Clenched Fist") rolls the engine's damage for it (`unarmedDamageExpression`: the sheet's Unarmed Strike, else 1 + STR, with a Monk's Martial Arts die and Dexterity). A roll with no dice (a flat 1 + STR) resolves without the dialog: nothing to roll, no die for Heroic Inspiration. |
| `update_character` | Batched sheet changes: HP (damage/healing/temp), the HP maximum (`hp_max`, `hp.drain`, `hp_max_end`), conditions, exhaustion, slots, feature uses, inventory, currency, XP, inspiration, features, spells, concentration, AC/speed, AC from spells (`ac_spells_add`, `ac_spells_end`: Mage Armor and Shield of Faith) and the Initiative bonus (`initiative_change`). Returns a summary and warnings. |
| `take_rest` | Short rest (player chooses hit dice in a dialog) or long rest; after a long rest the result says which classes may change prepared spells on the sheet. |
| `level_up` | Apply a level (HP, hit dice, slots, proficiency, new features, always-prepared spells) and return reminders for choices, with the spell choices now open (the player makes them on the sheet). For an imported class or subclass the app adds that level's features with their text. |
| `transform_character` | Begin, advance or end a **transformation** (vampirism, lycanthropy, a fey mark...): features, defenses, senses, speeds, size and ability changes applied atomically and recorded with what they granted, so ending one undoes exactly that. Enforces the campaign's transformations rule (see below). |
| `start_combat` / `update_combat` / `end_combat` | Initiative tracker: add combatants (auto-numbered), roll NPC initiative, request the player's, advance turns, damage/heal/conditions on NPCs, end with a summary. AC, HP and initiative default to the stat block (SRD or reviewed import) when left out; `start_combat` can lay out a battle map (size, terrain, places, positions; size, speeds and reach default from the stat block); `update_combat` can `reveal` / `hide` creatures, its `concentrate` action records an NPC's or monster's Concentration (the app rolls its saves after damage and counts it down by round, as it counts the hero's), and its `next_turn` result says where everyone stands. |
| `update_map` | Battle map: create, replace or remove it; add or clear terrain; open, close or lock doors; name places; set creatures' size, speeds and reach. |
| `move_tokens` | Every position change on the map: moves on the creature's own turn (turn guard), off-turn moves, forced movement, teleports and placement. The engine prices the path (SRD grid rules), stops at Opportunity Attacks (asking the player in-tool when the hero can react), refuses illegal moves with the nearest reachable square, and records the turn's movement. |
| `resolve_area` | Areas of effect (sphere, cylinder, cone, line, cube, emanation, listed squares): who is caught, with cover; lasting areas become terrain (difficult, obscured, hazard). |
| `check_map` | Read-only: measure distance, line of sight and cover, plan a path, preview an area, or draw the map. |
| `lookup_rules` | Search SRD 5.2.1 + enabled imports + homebrew. |
| `get_entry` | Full text of one spell / monster / item / feature by name (reviewed imports add their stats line; other entries with the same name are listed). Up to 20,000 characters (`SHEET_TEXT_MAX`); a longer entry says how much didn't fit, to rule from what is there. |
| `get_character_sheet` | Full current sheet. |
| `create_homebrew` / `update_homebrew` | Create or modify homebrew (refused when the campaign disables homebrew). |
| `update_journal` | Upsert NPCs, locations, factions, lore, secrets (DM-only when `secret`). |
| `update_quest` | Upsert quests and objectives. `ambition: true` marks a goal the player set for the hero (found a guild, take the throne): no DM-invented checklist, progress on a progress clock. |
| `search_memory` | Search journal, quests and earlier session recaps. |
| `set_scene` | Location, time of day, weather, in-world date, mood (shown in the scene header). With `new_scene: true` the app runs a **scene check** against the tension dial (d10 ≤ tension → altered if odd, interrupted if even) and returns a twist to build on; `tension_change` nudges the dial (+1 when things slip out of the hero's control, −1 when they take charge). |
| `update_clocks` | Upsert progress clocks: threats/fronts that advance off-screen, countdowns, long projects. Filling a clock triggers its consequence. Secret clocks are hidden from the player. |
| `show_image` | Ask for an illustration (scene, hero, NPC, creature, item, battle). Returns at once; the picture is painted in the background with the player's OpenAI key and appears in the log. Allowed only as the illustrations setting says. |
| `consult_oracle` | Yes/no oracle with likelihood for questions the DM genuinely can't answer from the fiction. The DM sets the likelihood before rolling. |
| `update_companion` | The hero's companions (at most 4): add, damage, heal, conditions, away, rejoin, remove. |

Damage rolls: a damage total below 0 counts as 0 (SRD 5.2.1 "Damage Rolls": "it's possible to deal 0 damage but not
negative damage"). The engine handles it (`rollDamage`, `manualDamageResult`): the result keeps what the dice and
modifiers came to in `clampedFrom`, and its breakdown ends "→ 0 (damage can't be negative)". The floor applies to the
expression's whole total, after a Critical Hit's doubled dice, for every roll known to be damage: a
`request_player_roll` damage roll (rolled by the app, tapped, or entered from physical dice, and a Heroic Inspiration
reroll of it), a sheet attack's damage button, and `roll_dice` with `critical` (Critical Hit damage). Other rolls keep
their totals: a Hit Point Die, a custom roll, and `roll_dice` without `critical`, whose purpose is free text. The roll
dialog and the story log's card show the 0 and add "Damage can't be negative: −2 counts as 0"; the sheet's toast and
the DM's tool result and notice give the 0 with that breakdown. A physical-dice total is entered as rolled, below 0
too: a total's input doesn't ask for a phone's numeric keypad, which may have no minus key. It must be a total the
dice can roll, checked before the floor: `manualRollResult` refuses one outside `diceRange` of the expression asked
for, a Critical Hit's with its doubled dice, so 99 for 1d4-3 gets "1d4-3 can total −2 to 1." and the dialog stays
open, while −2 is taken and counts as 0. A `roll_dice` damage total below 0 without `critical` is the DM's to floor:
the DM instructions say, on the line about the DM's own rolls, that a damage total below 0 deals 0 (passing 0 to
`update_character` or `update_combat` only logs the hit: no death saving throw failure, no Concentration check). A
session started before that line keeps its frozen prompt without it.

Rulings: when the DM makes a call the rules don't settle, it records it with `update_journal`
(kind `ruling`) so later calls stay consistent; rulings appear in the Journal as house rules.

### Story systems: homebrew, transformations, ambitions, illustrations

- **Homebrew on the fly.** The prompt encourages the DM to improvise rewards, monster variants,
  bargains, boons and curses whenever the story calls for them, within the campaign's homebrew
  freedom, balanced against named SRD comparables and saved with `create_homebrew`.
- **Transformations** are lasting, story-driven changes to who the hero is. The campaign's
  transformations rule (Table rules) decides what's allowed: *Off* (the hero stays as built; an
  active one can still be ended), *Offered* (the default: temptations and bargains, but nothing
  begins or advances unless the player chooses it, `origin: "accepted"` with `player_chose_it`), or
  *Consequences* (the player's knowing choices can also impose one, `origin: "imposed"`, always
  telegraphed and always with a way back in `how_it_ends`). There is no quota: never shoehorned in,
  never withheld when the player pursues one. Each brings costs as well as powers and may unfold in
  stages. The engine (src/engine/transform.ts) records what each one granted, so ending it removes
  only that, even when two transformations grant the same defense.
- **Ambitions and an indifferent world.** The player may take the story anywhere. A goal the player
  commits to (found a thieves' guild, take the throne) becomes an ambition: no checklist the DM
  invented, progress only for what the hero earns, tracked on a 6–12 segment progress clock that can
  go back, usually paired with a threat clock. Mistakes can close the door. NPCs and factions pursue
  their own interests.
- **Illustrations** (src/images) are optional and use the player's own OpenAI key. Settings →
  Illustrations picks when the DM may paint (*Off*, *When I ask*, *Key moments*: at most about one
  per scene), the model and the quality. The DM writes the description; the app adds the campaign's
  art style, the hero's look from the sheet when they're in frame, and guardrails (no text, maps or
  UI). A pending card appears in the log at once and turns into the picture; at most two paint at a
  time. Pictures live in IndexedDB on this device only: exports and GitHub saves keep the log entry
  but never the picture or prompt. The sheet's Paint portrait and the Gallery tab use the same store.
- **Settings that change mid-session.** The frozen system prompt renders the current transformations
  rule and illustrations mode. When either changes, the next turn's system note carries a one-line
  "Setting update — …" with the new guidance (src/dm/modes.ts); nothing earlier is edited.

### Companions

Companions are creatures the DM runs for the hero: a hireling, an animal, a rescued prisoner, each with a name
of its own (`update_companion`, src/engine/companions.ts). At most 4.

- **The record** (`Campaign.companions`, absent when empty) keeps the stat block's id and name, AC, initiative
  bonus, size, speeds and reach, and the companion's own HP and conditions; `away` marks one that stays behind.
  The stat block is the SRD's or a reviewed import's, as `start_combat` takes them (homebrew and unreviewed
  imports give no numbers); a name without one is refused. No stat block text is copied: the Party section reads
  it from the rules index by id. The campaign row carries the list, so saves, exports, GitHub sync and duplicates
  keep it as they keep any campaign field; `readCompanions` reads it leniently (rows are never validated) and
  keeps fields it doesn't know. An app version from before companions keeps the list but ignores it; a fight it
  ends loses what that fight did to the companions.
- **Hit Points** are the stat block's number. Outside a fight `update_companion` applies damage, healing and
  conditions; healing from 0 HP ends a recorded Unconscious (still Prone), and Exhaustion gains a level each time
  it is added, in a fight too (SRD 5.2.1 Exhaustion).
- **Fights.** `start_combat` adds every companion that isn't away and has at least 1 HP as an ally (the row's
  `companionId` links it), at its HP and conditions, with its own Initiative roll (its conditions count;
  Disadvantage when the hero is surprised), next to the hero on a battle map. The DM runs it like any ally (it
  can't be hidden); `update_combat remove` and `end_combat` write its HP and conditions back. Companions enter a
  fight only as it starts: one back from away, healed or new joins the next fight. When a spell ends (at
  `end_combat`, or the hero's Concentration through `update_character`), the DM is told which companions'
  conditions name it, as for the hero and the fight's creatures.
- **Rests.** A Long Rest restores every companion with at least 1 HP and removes one Exhaustion level (SRD 5.2.1
  Long Rest); a Short Rest doesn't heal them (their Hit Point Dice aren't tracked).
- **0 HP.** A monster dies at 0 HP unless the DM treats it like a character (SRD 5.2.1 Dropping to 0 Hit Points;
  the DM then rolls its death saves): a companion at 0 HP stays on the list, joins no fight and gets no Long Rest
  until it is healed or removed.
- **Exhaustion 6** kills (SRD 5.2.1 Exhaustion): such a companion joins no fight and gets no Long Rest, and the DM
  is told to remove it.
- **On screen.** The DM sees a `Companions:` line in every `<game_state>`; the player sees the Party section
  (desktop left rail, phone Journal tab): name, stat block (its text opens in a dialog), AC, HP and conditions,
  live during a fight, "Down" at 0 HP. Nothing changes for a campaign without companions.

### Two heroes

Two players can share a campaign at one device, each with a hero of their own, taking turns (src/engine/party.ts,
src/state/heroes.ts). At most two heroes; a campaign with one has no `party` key and plays exactly as before.

- **The record** (`Campaign.party`) lists the seats in order, the lead's (`characterId`) first: each seat is a
  Character id and an `away` flag. A campaign made for two heroes keeps fewer than two seats until the second hero
  is built ("Start without them" removes the key). A second hero joins only between sessions and outside a fight;
  a hero can't be removed or made the lead.
- **The store** keeps every sheet in `party` (seat order) and the sheet on screen in `character` (the lead after a
  load; the builder, the hero switcher and a new hero move it). `updateCharacter(fn, id)` and
  `queueDmNotice(text, id)` take an optional hero id; one-hero callers pass none (`heroArgs`), so their calls are
  unchanged. A notice about one hero names the hero or that hero's player (`noticeFor`).
- **The DM.** A session that starts with two heroes gets the two-hero instructions (`PARTY_INSTRUCTIONS`: another
  opening, and "Two heroes" in place of "Solo play") and both sheets; the prompt stays frozen, which is why a hero
  joins only between sessions. Each player turn arrives as `<player hero="Name">…</player>` (the X-card stays
  anonymous), `<game_state>` has a `Hero:` line per hero, and the DM names whose move it is after the word choices
  on the first line of its choices block, kept as the narration's `next`.
- **Tools.** The hero tools take `hero`, the hero's name (`findHero`: the full name, or a first name only one hero
  has); missing or unknown is an error naming both. They run for that hero through a scoped store (`forHero`), so
  the one-hero code, its dialogs and its log lines act on that hero; roll cards and the player's words keep the
  hero's id (`characterId`) and show its current name. `take_rest` rests every hero at the table who is alive
  unless one is named. Items and coins move with two `update_character` calls. Two heroes never share a name.
- **Fights.** `start_combat` rolls Initiative for each hero at the table who is alive; hero rows carry
  `characterId`, and tied heroes go by the usual order (bonus, then name). Concentration counts down per hero. A
  hero stays in the turn order until `end_combat` unless dead (`update_combat defeat`). `end_combat`'s `xp_award`
  is split evenly between the living heroes who fought, rounded down; a hero who was away gets the same share, a
  dead one none. Battle maps are off in every fight of a two-hero campaign: `start_combat` ignores a map and the
  four map tools refuse.
- **Away.** A hero whose player leaves is marked away in the Party section (outside a fight, never both heroes):
  the DM keeps that hero off-screen, out of rolls, rests and fights, and the tools refuse what needs the player.
  Coming back tells the DM, with the level-up that waited (the XP, or in a milestone campaign the other hero's
  higher level).
- **Saves.** A two-hero campaign exports as save format 2 with `otherHeroes` (an older app refuses it rather than
  lose a hero); GitHub cloud saves carry the same file, and a sync never pulls a copy with fewer heroes over this
  device's (it reports a conflict). One hero: format 1, byte for byte as before.
- **On screen.** The composer's "Speaking as" bar picks the hero who speaks (by hand, else whose move or turn it
  is), the sheet panel switches between the heroes, dialogs and log lines name the hero, pictures describe each
  hero they show, and the campaign card and the next-session card offer "Add a second hero".

### Two devices

A campaign can be shared between two devices (src/storage/party, src/state/shareStore.ts). Each device plays its own
hero; whoever sends a message runs the DM with that device's own key. Nothing changes for a campaign that isn't
shared: the marker is the device's share record (localStorage `solo-dm:party:<id>`), never the campaign row.

- **The turn log.** One branch per shared campaign (`party-<id>`) in a private repository: `party/head.json` (the
  turn, whose move, the seats, the build, the books), `party/state.json` (the live scope), `party/turns/…` (the live
  session's transcript, one file per move, never rewritten) and `party/sessions/…` (each ended session). Every commit
  is a compare-and-swap on the ref (PATCH with force false). After a failed or unanswered ref update the device reads
  the ref and decides; it never depends on GitHub's error bodies, and never builds a second commit for the same change.
- **One answer at a time.** Sending takes the turn (a commit), the DM runs on that device, and the move is published
  and the turn released in one commit when the run ends. The other device polls (2 s while a turn is held) and
  applies a new head in one transaction, refreshing the table in place. "Answer here instead…" releases a stuck turn;
  the X-card takes it at once. A lost move gives the player's words back. A change made outside a run (the sheet, the
  journal, Away) is published in a commit of its own, only while no turn is held.
- **Same bytes on both devices.** The system prompt and the request settings (model, effort, thinking display, cache
  TTL, fallbacks) are frozen on the Session; transcript rows travel and are stored exactly; both devices must run the
  same build (`head.app`; an older or different build stops until it reloads). Max tokens stays each device's own.
  Roll back a bad deploy with a revert commit (a new build number), never by re-running an old deploy.
- **Book text stays on the device.** Every published file replaces each stretch of 32 or more characters that equals
  a book's text with a pointer (book copy, entry, offsets), and the other device puts the exact text back from its
  own Library; `head.json`'s few free-text fields are cut before any such stretch. Shorter pieces, and text the app or
  the DM reworded (a stats line, joined or re-indented lines, a paraphrase), go to the private repository as written.
  A device without the exact copy applies nothing and says which book it needs; no commit is sent while a book the
  campaign uses is missing.
- **A hero not played here.** Rolls and Hit Point Dice for the other device's hero are made by the app (the DM is
  told so); that hero's death saving throws and level-ups wait for a message from that hero's player ("Level up ready"
  on that device). Both here lets one device play both heroes for a while.
- **At a glance.** A shared campaign's Home card says whose move it is, from this device's record or a look at the
  branch's head, whichever is newer: a conditional poll, then `head.json` when the branch moved (GETs only, checked
  like every file; never stored, and it never decides a commit or applies anything), when Home opens, the window gets
  focus or the tab comes back, at most every 30 s per campaign. It also says when Solo DM was updated on the other
  device, when the DM is busy there, when this device has no hero yet or waits for the second hero, when a move of
  this device's hasn't been sent, and when it can't look (no token here, no branch this token can see, a refused
  token, an unreadable head). A table open in a hidden tab starts the tab's title with "(Your move) " or
  "(Your turn) " while the move is this device's, or while the DM here waits for this player's roll or answer.
- **New since you last played.** Each device keeps the newest log entry its player has seen (localStorage
  `solo-dm:log-seen:<id>`, never published): kept when a write of this device's lands while the page is visible, and
  when the page is hidden, shown again or closed or the table closes, unless new entries are still waiting. When the
  table's first look is done, and when a move or an edit of the other device has just been shown, a divider sits
  before the first newer entry and the log scrolls to it (reaching back up to 1,000 entries); taking the turn
  clears it.
- **Settings → Shared campaigns** (once this device shares): the repository this device plays from (Share and Join
  set it), this device's token for it with Save (it saves, then checks the repository) and Check the repository, and
  the shared campaigns on this device. Joining a campaign the device has as one of its own asks first ("Replace this
  device's copy"), then deletes that copy and stores the shared one in one transaction, after checking that no other
  tab plays it; its pictures stay.
- **Left out for now**: pictures (off in shared campaigns), notifications, more than two players, battle maps with
  two heroes. Sync (cloud saves) leaves shared campaigns alone.

### Battle map

Fights where positions matter get a square grid (5-ft squares, SRD 5.2.1 "Playing on a Grid"). The campaign's
battle-maps table rule picks *Off* (theater of the mind), *When it helps* (the default) or *Every fight*; it reaches
the DM mid-session like the transformations rule.

- **State.** The map lives on the combat (`CombatState.map`: size, terrain, places, lasting effects, this turn's
  movement and any pending Opportunity Attack stop). Each `Combatant` carries its position, elevation, size, speeds,
  reach, `hidden` and whether its Reaction is used. Everything is optional, so old saves load as "no map"; one
  normalizer (`src/engine/mapNormalize.ts`) cleans maps on load and import.
- **Engine** (`src/engine/grid|mapCells|sight|areas|movement|battleMap.ts`, pure and tested with SRD citations):
  grid distance (diagonals count 5 ft), Difficult Terrain, the corner rule, moving through and ending in other
  creatures' spaces, sizes, Prone, Speed 0, Frightened, Dash, switching speeds, swimming and flying, Opportunity
  Attacks (reach with no Total Cover between, line of sight, Disengage), areas, line of sight and suggested cover.
  Where the SRD is silent the app documents its convention: spheres and cylinders are round (square centres inside
  the radius), cones start at the caster's centre with grid-counted length, lines step square by square, cover comes
  from four corner lines. The engine returns data; `src/dm/mapText.ts` writes the DM's text and
  `src/ui/play/map/text.ts` the player's.
- **The DM.** A move is refused for anyone but the creature whose turn it is (catches a forgotten `next_turn`). A
  move that provokes stops on the last square in reach; for the hero as the reactor the tool asks the player
  ("Attack" / "Let it go") through the existing confirm interaction. Each player turn's `<game_state>` carries a
  compact map block (about 100–350 tokens: positions, distances and cover from the hero, who reaches whom, effects,
  the current creature's movement, anything new since the DM's last reply, a turn check). Terrain is never repeated
  per turn. A DM turn may take 40 requests while a mapped fight is active (24 otherwise).
- **The player.** On the hero's turn the player taps (or clicks, or uses the keyboard) to plan a move: the path, its
  cost, movement left, and warnings for Opportunity Attacks, hazards, Dash and Frightened, with Disengage offered.
  Moves commit at once and can be undone until the player sends; the DM learns about them from the next
  `<game_state>`. A move is "seen" only once a DM reply follows the message that carried it, so a failed request or
  a set-aside turn reports it again. Measure and area templates help plan; a template adds one `[Area: …]` line to
  the message. Desktop docks the map above the story (three sizes); phones show it on the Combat tab with a chip on
  the Story tab.
- **Hidden creatures.** Every player-facing computation runs on one redacted player view (`playerView`): hidden
  creatures, their turns, moves, reactions and effect labels never reach the player's screen, accessible text, log or
  tracker unless "Show DM secrets" is on. A player move that runs into something unseen stops and can't be undone.

### Grounding each turn

The `<game_state>` block appended to each player message contains: the character status line,
the companions line (only when the hero has companions), the scene, the combat summary (if any), open
clocks, and **entity cards** — short journal entries for any known NPC / place / faction / item whose
name (or tag alias) appears in the player's message or in the DM's previous narration. This is cheap
retrieval that prevents contradictions.

The combat summary (here, in combat tool results and in the frozen prompt's combat section) and the player's tracker
show the hero's AC from the sheet, never the copy `start_combat` stored, so Shield of Faith or Mage Armor mid-fight
shows at once. Conditions show the duration and source the DM gave them ("Frightened (until the end of your next
turn; Ghost)", each part clipped near 60 characters) on the status line, the sheet and the DM's combat lines;
update_combat's log lines and the player's tracker keep a creature's conditions bare, so a source can't name a
hidden creature (the hero's own conditions show their duration and source on the player's sheet and in the log line
that sets them). A condition name is matched strictly (with whole-input aliases such as "blindness" and "exhausted
…"): an effect the DM names itself ("Protection from Poison", "Charm of Warding") stays its own condition with no
standard rules, and the result says so and how to apply the standard one. `take_rest` refuses a dead hero or one
below 1 HP before logging anything or opening the Hit Dice dialog, and points to the SRD's way back: death saving
throws for a dying hero, 1 HP after 1d4 hours for a Stable one. When another creature stabilizes the hero (the Help
action's Medicine check, a Healer's Kit, Spare the Dying), the DM marks it with `update_character` conditions_add
"Stable" ("Stabilized", or either with a detail that says how, such as "Stable (Healer's Kit)"): the engine's
`stabilize` makes them Stable with both tallies reset, and no condition is stored (a hero with HP keeps a homebrew
effect so named, such as "Stable Footing", and the DM is told it marks no stabilization); removing "Stable" changes
nothing and says why (an older save's homebrew "Stable" is still removed). Damage at 0 HP starts a Stable hero's
tallies from zero however Stable was marked (the sheet's pips keep theirs). A Halfling's natural 1 on physical dice
is rerolled in the same `request_player_roll` call (the dialog asks for the d20 that showed 1), so a death save
records only the new roll; and every d20 result names Exhaustion when it is in the total. A D20 Test the player rolls
from the sheet unasked (a save, a check, an attack, a death save) follows the same rules (`planUnpromptedRoll` and
`finishUnpromptedRoll`, src/engine/situation.ts): the hero's conditions, armor and traits give Advantage or
Disadvantage, a Strength or Dexterity save a condition fails is not rolled, Luck rerolls a natural 1 (on physical dice
the dialog asks again) and a Champion's 19 is a Critical Hit; the toast and the DM's notice say what applied, and only
the DM's notice carries the notes the DM must judge ("Check: …"). A roll nothing changes reads as before.
The app also gives four traits' Advantage on its own, named as Poisoned is ("with Advantage (Gnomish Cunning)"), on
the DM's requests, `start_combat`'s Initiative roll for the hero and the sheet's rolls alike: Gnomish Cunning on
Intelligence, Wisdom and Charisma saves, Danger Sense on Dexterity saves unless the hero is Incapacitated, Remarkable
Athlete on Initiative and Strength (Athletics) checks, and Feral Instinct on Initiative. Gnomish Cunning is a feature
of its name from any source, or the species while the sheet records no species trait (as Luck is found) when it is an
SRD or DM's species or a book's recorded as 2024 (an older edition's gnome has a narrower trait); a class
feature is found as the Champion's critical range is (`hasAdvantageFeature`: the class's own levels, a 2024 book's
class standing in, or a feature of its name), but a Danger Sense or Remarkable Athlete copied from the hero's own
class or subclass of a book not recorded as 2024 isn't counted: an older edition prints them with other rules (its
Feral Instinct gives the same Advantage), and a book read before these names had an import notice never showed one.
An older edition's Danger Sense still gives a narrower Advantage of its own, so a Dexterity save the dice decide
without Advantage notes it for the DM unless the hero is Incapacitated ("Check: Danger Sense: Advantage on some saving
throws; see the trait."), and the DM instructions say it is only noted; an older Remarkable Athlete gives no
Advantage, so nothing is noted for it. A book class's ref and a book subclass's (on an SRD class too) are both kept in
step with their book's records on load and after review (`withClassEditions`); a subclass ref that still records no
edition (one taken before refs recorded them, its book since switched off or gone) reads its class's of the same book.
Brave, Fey Ancestry and Dwarven Resilience hang on what the save is against, so a save the dice decide without
Advantage notes them for the DM ("Check: Fey Ancestry: Advantage on saving throws to avoid or end the Charmed
condition."; for a book's species not recorded as 2024, "Advantage on some saving throws; see the trait."). The DM
instructions name all seven, say to ask for a save again when a noted trait was missed, and say what to pass when the
DM's own circumstances give both Advantage and Disadvantage (the roll has neither, whatever the app adds). A session
started before that keeps its frozen prompt, which tells the DM to pass Gnomish Cunning and Danger Sense: passing them
changes nothing, but any of the four netted into "normal" against a Disadvantage the app doesn't track now rolls with
Advantage. The DM instructions also say how to cancel Gnomish Cunning (new sessions only) while the hero is in a form
that replaces the hero's game statistics: the app keeps no state for one, and Wild Shape keeps no species trait.

**Hit Point maximum adjustments.** `hp.max` stays the maximum in force, so every reader (healing's cap, Hit Point
Dice, the Long Rest refill, massive damage, the dying rules, Bloodied, the map and tracker, older devices through sync)
reads one number. `Character.hpMaxAdjustments` records each change beyond what the app counts: a name, the amount it
actually made (after a maximum of 0 or Harm's floor) and when it `ends` (`long-rest`, `when-ended`, `never`). The
records are deltas, never a saved old maximum, so level-ups, Constitution changes and the feats' numbers (which all add
to the maximum in force) compose with them, and ending one gives back exactly its amount (`adjustHpMax`,
`endHpMaxAdjustments` in the engine; the DM's `hp_max`, `hp_max_end` and `hp.drain`; the sheet's pencil and chips). One
name is one entry, so `hp_max_end` and the status line know each by its name alone: an effect's change that goes the
other way under an effect's name, or any change that ends differently from the entry under its name, is refused (a
draining hit under such a name, or a blank one, is refused whole, so no damage lands without its drain; as `hp` applies
before `hp_max_end`, its refusal asks for a name of its own, or the other's end in an earlier call), except a
stronger casting of the same spell, which replaces its entry; a lasting change under a lasting entry's name adds up
either way, and a total of 0 takes it back. Names are read the way the engine writes them (one line, at most 60
characters), so one from a hand-edited file can still be ended. A name ends the entries named exactly; else a bare name
ends the same spell's or effect's ("Aid" ends "Aid (3rd level)") and a qualified one the bare entry, never another
qualifier's ("Bite (Otyugh)" leaves "Bite (Vampire Spawn)"). An effect that
raises it (Aid, Heroes' Feast) adds as much to current HP and wakes a hero at 0 HP; the same spell again doesn't add,
and only a stronger casting replaces it, by the difference (Combining Spell Effects: "Aid (3rd level)" is Aid).
Reductions add up under one name and lower current HP only to fit; a maximum of 0 kills (Instant Death), Harm stops at
1. A drain (`hp.drain`: Life Drain, Harm) lowers the maximum by the damage after the Defenses line, temporary HP
included, once the damage lands, so massive damage is judged on the maximum before it. Ending a reduction raises only
the maximum ("returns to normal" doesn't heal); ending a raise lowers current HP only to fit, and one that leaves a
maximum of 0 kills, its shortfall coming off the newest effect reductions (a lasting one only for what is left: a
ruling outlasts the curse that ran the maximum into 0) so the records still add up. `hp_max_end` ends all its names in
one pass, every reduction before the raises (a lasting one taken back too), so the order of the names never matters; a
raise that ran out first (Aid, before Greater Restoration) is ended alone, first. A Constitution increase adds exactly
its Hit Points; a loss keeps the floor of 1 for the hero's own maximum (lasting entries part of it), with the effects in
force on top: one that a drain holds within reach of 0 kills, like Aid ending, its shortfall coming off the drain. A lasting change (a ruling, a boon, Hit Points the app counted too few) is bookkeeping like Constitution:
current HP moves with it, never below a maximum of 1, and its record stays so the DM and the player see why the maximum
is what it is. A Long Rest ends the `long-rest` raises first, since Aid's 8 hours are over before the rest finishes
(casting it would stop the rest), so a drained hero Aid kept alive dies and the drains stay with them; then the
reductions end and HP refill (SRD 5.2.1 Long Rest: "When you finish the rest … If your Hit Point maximum was reduced, it
returns to normal"), and its result lists what stays, with how to switch a curse's or a poison's reduction to end at the
next Long Rest once its cause ends (a Mummy's, a Death Dog's: theirs only stop a Long Rest from restoring the maximum).
With no game clock, the status line names every effect in force each turn ("HP max includes Aid +5 (until a Long
Rest)"), which is what reminds the DM to end Aid or Heroes' Feast; the sheet's chips say when each ends, and the sheet
text names lasting ones too. Without records nothing is printed, so the prompt and the sheet text of a hero without them
are byte for byte as before. `initiative_change` adds to the Initiative bonus beyond Dexterity (a ruling, or an Alert the
app didn't count), never sets a total, and keeps no record.

**Spell effects.** The app ends what it can end exactly, in the same tool call as the trigger, and says so; what it can
only guess at it names for the DM with the exact call, and prints nothing when nothing matches
(src/engine/spellEffects.ts; the DM's lookups and lines in src/dm/tools/spellEffects.ts). *An NPC's or monster's
Concentration* is `Combatant.concentration` (`update_combat` action `concentrate`, `spell` null to end it): one spell at
a time (another ends the first, SRD Concentration), refused for a defeated creature, an Incapacitated one and a spell
the rules data says needs no Concentration ("Shield doesn't require Concentration (Duration: 1 round)."; a spell the
data doesn't know is never refused), and the same spell again is a recast that restarts its count. For the hero,
`concentrate` only sets the rounds of the sheet's spell: the hero's Concentration is the sheet's, started and ended with
`update_character concentration`, which refuses a spell that needs none in the same words and says where its effect goes
(Mage Armor and Shield of Faith to `ac_spells_add`, Shield's +5 into the dc of attacks on the hero). The refusal looks
the name up as given, so a namesake on the sheet never decides it for a name the data knows (Invisibility beside See
Invisibility isn't refused; Shield beside Shield of Faith is), and only a name the data doesn't know is read as the
sheet's spell it matches ("Armor" is refused as Mage Armor); the name it would be recorded under (below) is refused the
same way, so "Armor" is refused beside the same call's `spells_add` of Mage Armor too. Both tools then read the DM's
name by one rule (`heroConcentration`): it is the same spell as another name when the two agree without a trailing note
("Hold Person (3rd level)", "Hold Person (scroll)" and "Hold Person"), when a sheet copy is linked to the entry the data
finds for it, or when its words, without a trailing note, are within the other's and the data doesn't find two spells
whose Concentration or duration differ ("Faith" is Shield of Faith, and a book's longer name for an SRD spell is that
spell, named with a note or without, while Invisibility is neither See Invisibility nor Greater Invisibility). The same
spell as the one held is a recast (nothing ends; in a fight its count restarts), unless the two names differ without
their trailing notes, the sheet holds a spell of the given name, either name's note aside (a row the same call's
`spells_remove` removes counts: a scroll read as it is removed), and the data finds the given name and the held spell as
two entries (Polymorph, or "Polymorph (4th level)", beside a held True Polymorph switches; a scroll's "Hold Person
(scroll)" beside a held Hold Person never does, whatever entries the data finds by link and by name); otherwise the
spell is recorded under the sheet's own name for it (once the held spell ends, not under that one's), counting the
spells the same call's `spells_add` adds and not those its `spells_remove` removes (so the Spells tab's toggle shows it,
and a used-up scroll's copy isn't recorded), else under the data's name, as an NPC's is, else as given, and the engine
takes that name as final (`setConcentration`'s `exact`, so "Invisibility" while holding Greater Invisibility ends it);
the same call's `spells_remove` never ends the Concentration the call names. Whatever reads a recorded Concentration as
a spell reads its name with a trailing note or without (`withoutNote`): a "Shield of Faith (scroll)" copy's +2 ends with
it and `ac_spells_add` takes the +2 to be that casting, `ac_spells_add` and `ac_spells_end` read "Shield of Faith
(scroll)" as Shield of Faith, and the areas, conditions and AC set by hand named when "Haste (scroll)" ends include
those that name Haste. Without the rules data only names that agree without their notes count as one.
`update_combat concentrate` on the hero accepts any name `update_character` reads as the sheet's spell. Damage to a
concentrating NPC or monster rolls its Constitution save with the app's dice (DC 10 or half the damage, at most 30:
`concentrationSaveDC`) before the one combat write, from the SRD stat block's save; reviewed imports and homebrew stat
blocks carry no saves, so the DM is told to roll it with `roll_dice` and the purpose the app's own card uses, which
keeps the spell out. A creature with Legendary Resistance (read from its stat block's text) is told a failure, never
ended, since using one is the DM's choice. 0 HP and an Incapacitating condition end it; `defeat` and `remove` only note
it (a creature that fled still concentrates). It is DM-only (SRD Targets: "a creature doesn't know it was targeted"): no
player log line, tracker chip or map mark names the spell, the save card (logged as a save and read as one, vs DC with
Success or Failure, whatever the creature is called; so is a `roll_dice` card without `is_attack` whose purpose names a
save) is secret for a hidden creature or one whose HP are hidden, and an ally's visible card says "Constitution save to
keep concentration" without the spell. *Durations* count rounds: `durationRounds` reads the SRD duration
("Concentration, up to 1 minute" is 10 rounds, a round being about 6 seconds; a name with a trailing note, "Hold Person
(3rd level)", is looked up without it, and an NPC's is recorded under the data's name), the DM's `rounds` overrides it,
and the count is the caster's turn starts left, from round 2 (none counts down at a turn start in round 1, so a count
given before the caster's first turn lasts that many of its turns whatever the initiative order); the spell ends at the
start of the caster's turn when it reaches 0 (`concentrationTurnStart`, run on `next_turn` and on removing the current
creature: the hero's ending is written to the sheet first, then the one combat write, with a visible log line after the
turn line). The hero's count is `concentrationCountdown` on the hero's combatant, for the sheet's spell only:
`update_character` starts it in full when the call starts or recasts the spell, else it starts at the hero's next turn
start, in full in round 1 (a spell running when the fight starts ends at the hero's round-11 turn start, whatever the
initiative order, as does one given 10 rounds then) and at the duration less one later; outside a fight nothing counts,
and a saved count reads at most 14,400 rounds (a day). `start_combat` says what it counts for the sheet's spell, with
the call that gives fewer rounds, or, for one the data says needs no Concentration (an older save's Mage Armor), the
refusal and the call that ends it. `end_combat` ends the hero's spell with a minute or less left ("runs out after the
fight") and names a longer one, and NPCs still concentrating, for the DM. When a spell ends in a DM tool's result, the
DM is told which map areas share its name (with the `update_map effects_end` call, each label once; a label more than
one area carries is flagged, since the call ends them all and any that isn't the spell's is placed again with
`resolve_area` as a lasting area, rolling no saves for it; the app never removes one), which conditions name it in their
source or duration (skipping those the same call added), a Shield of Faith on the hero another caster may have held, and
an AC set by hand that may have counted it, with the AC to set back and the AC spells that number counts (not for a
spell the hero holds a record of, nor for Mage Armor, which a Concentration never carries: an older save's Concentration
on it, or an NPC's recorded without the rules data, ends nothing). For an NPC removed from the fight or still
concentrating when it ends, the DM is told the conditions to remove, and the hero's Shield of Faith to end, when that
spell ends. A sheet-side end (the toggle, the chip's ×, 0 HP, an Incapacitating condition, death by Exhaustion or by a
Hit Point maximum of 0, lowered or when Aid ends) names the hero's own conditions that name the spell and adds one
conditional `effects_end` clause for the spell's name without a trailing note, which says it ends every area of that
name, since the sheet can't see the fight to tell the hero's area from another caster's (none for Shield of Faith or
Mage Armor). *AC from spells* is `Character.acSpells` (Mage Armor, Shield of Faith; `ac_spells_add` / `ac_spells_end`,
and the sheet's chips), counted inside `computeArmorClass`: Mage Armor is one more unarmored base (13 + DEX, never while
armor is worn, and not ended by putting armor on: the DM ends it), Shield of Faith a +2 part after the items'.
`armorClass` stays the AC in force, so every reader and older devices read one number, and the formula's whole ` + `
parts ("Mage Armor: 13", "Shield of Faith 2") say which spells it counts. One rule in `syncArmorClass` handles every
change: the spells' change in AC is worked out first, from the spells added and the ended ones the AC counted. A spell
added that a hand-set formula already names in the DM's own words (an older save's "set by the DM: Shield of Faith and
Haste") is taken to be in it while that AC is above what gear, features and the AC spells its formula counts gave, or
the armor is unknown; one no higher is taken not to hold it, so the spell is added as below, and when that moves the AC
the DM is warned how to set it back (naming the AC spells that baseline counts), since the DM's words may have counted
the spell beside a penalty the app doesn't count (Slow). Taken to be in it, the AC becomes derived when the armor is
known and the computed AC equals it, else it is kept, the spell's part is added and the DM is warned (with the computed
AC when the armor is known). When the app takes a counted Shield of Faith off a formula whose DM words still name it, it
leaves the part "Shield of Faith ended", so those words stop counting it: the next casting adds the +2 again and its end
takes it off once. Unknown armor or a hand-set AC moves by the change (armor it can't identify, put on or renamed, keeps
the counted parts, its own part giving the AC less their bonuses: "Elven Chain (stats unknown — AC kept at 16) + Shield
of Faith 2" at 18); otherwise the reworded warning. A hand-set or unknown-armor formula drops "Mage Armor: 13" once Mage
Armor's record ends or armor goes on; since no change in number takes a base out, when Mage Armor's end leaves a
hand-set AC that counted it where it was and gear, features and the AC spells still recorded give that same number, the
DM is warned to set it again if it still includes Mage Armor, in words that name a Shield of Faith that number counts
(another number gets the kept-AC warning); one `ac_spells_end` ends the recorded spells first, Shield of Faith before
Mage Armor, then answers a name with no record (its reminder worked out on the AC the ends leave), as a Long Rest does.
`armor_class` sent with `ac_spells_add` or `ac_spells_end` is refused (the spells first, then the AC), and restating the
AC kept for unknown armor keeps the counted parts. The hero's Shield of Faith ends with the hero's Concentration on
every path (`afterConcentrationEnds`: 0 HP, death, an Incapacitating condition, another spell, removing the spell, a
Long Rest, the countdown), except the sheet's spell swaps (at a level-up, after a Long Rest), which keep the
Concentration and the record: SRD Concentration lists what ends it, and a swap isn't among them. A Long Rest ends both,
Shield of Faith first (Mage Armor's 8 hours), and reminds once about an AC set by hand for an unrecorded Mage Armor. The
concentration chip folds in only Shield of Faith, and its × and the Spells tab's Stop ask twice while it carries the +2
(the Stop's label adds "not counted" when the AC doesn't count it, as the chip does). The status line reads "AC 17 (Mage
Armor, Shield of Faith)" and the DM's combat view "Concentrating: Hold Person (7 rounds left)" / "Bless: 7 rounds left";
the player's view adds nothing. Without records, prompts, `<game_state>`, summaries and the sheet text are byte for byte
as before.

**Spell choices at a level-up.** What a class may still choose is never stored: `owedSpells`
(src/data/options/spellPicks.ts) works it out whenever it is read, from the class table and the sheet, the SRD's way
("choose additional spells … until the number of spells on your list matches the number on the table"): cantrips up
to the Cantrips column plus a chosen Divine or Primal Order's extra cantrip, prepared spells up to the Prepared Spells
column, and a Wizard's spellbook up to six plus two per level after 1. The class's spells are those whose source is
its name, that aren't always prepared and whose level the class has slots for; the highest spell level is the class's
own (`classSpellLevelCap`: its single-class slots, or a Warlock's Slot Level), never the combined multiclass slots, so
a Mystic Arcanum recorded under "Warlock" counts nowhere. A spellbook counts the spells its levels added, always
prepared ones too (the book still holds them); a spell copied into it or added free (Evocation Savant), recorded as
"Wizard (copied)", comes on top of each level's two and counts only as a prepared spell. Re-added under the bare class
name, as a DM preparing it may do, such a spell keeps its source (`keepsBookExtra`), and `update_character` tells the DM
so (from each spell's last entry with a source, with the number its class's levels add): only removing it and adding it
again, prepared as it was, makes it one of a level's spells (an always-prepared one is left alone: added again, it would
lose that). Copying prepares nothing, so the DM is told to
add a copy unprepared unless the player prepares it. Each spellbook spell still owed keeps the limit of the level it belongs to (`bookCaps`:
the book's spells take the lowest places they fit), so a choice put off across a level, or an older hero's catch-up,
can't fill earlier levels with the newest spell level. A level-up (the dialog or the DM's
`level_up`) leaves only a mark, `Spellcasting.spellPicks`: one entry per class, the newest level's, with that level's
swaps (a Bard, Sorcerer or Warlock may replace one spell on its list, a prepared one; a Bard, Cleric, Druid, Sorcerer
or Warlock one cantrip), all read from the class's own Spellcasting text. So a hero from before this feature owes
nothing until its next level-up, and then catches up to the table; deferring, a second level or a prepared checkbox
never makes a count wrong. In the same edit (`levelSpellsEdit`), the always-prepared spells that a class feature, an
SRD subclass's table or a book subclass grants up to the class level are added, or, when the sheet already holds one
as an ordinary pick, turned always prepared, so it stops counting (one unprepared, or above its class's spell level,
wasn't counted, and frees nothing); a spellbook's keeps its source and stays in the book, and another class whose pick was turned is marked open
(without swaps) for the place it left. The dialog's Level up waits for the rules index first. The wait and how it
ended belong to the dialog, not its form: a dialog open when it ends (the one pressed, or one reopened meanwhile) shows
the Summary, or why the plan was dropped, in place of the form, so no Level up is left under the player's finger for
the next level; one closed meanwhile shows nothing later (the level is on the sheet). The plan is dropped when, after
the wait, its campaign is no longer loaded or another hero is, or the hero passed that level (the DM's `level_up`);
the reason is a toast when the dialog isn't open to show it. The player
chooses on the sheet: the level-up dialog's summary continues into the choices in the same dialog, and while any are
open the Spells panel shows a banner, the sheet header a note and the Spells tab a dot. A pick never takes a name the
sheet holds (one spell per name), and a spell given up is removed by its id. A Long Rest change (Cleric and Druid any
prepared spell, Paladin and Ranger one, the Wizard a cantrip; the Wizard's prepared list changes with the checkboxes)
is one-for-one, and offered rather than gated, since rests happen only through `take_rest`. The DM learns through
result and notice text only, so `DM_TOOLS` doesn't change: `level_up` says what is owed with the sheet's numbers (each
class it left open, the earlier levels' book limits too, as the dialog's notice does) and how to record choices the
player names (spells_add, source the class's name, prepared false for a spell only added to the spellbook, "Wizard
(copied)" for a copy or a spell added free, a book spell prepared by name with no source), names an always-prepared
spell the rules here lack with what grants it, the source to add it under so no class counts it, and drops the generic
"Review your … cantrips and prepared spells" line wherever the class could be counted; spells the DM records for a class
with open choices settle them as the sheet's form does (`settleSpellPicks`: closed once nothing is owed, otherwise the
level's swaps lapse), and `update_character` says so; `take_rest long` says which classes may change prepared spells,
and that a book spell is prepared by name; a re-added spell keeps its source and prepared flag.

**Lineage spells.** An Elf's Elven Lineage and a Tiefling's Fiendish Legacy give a spell at character levels 3 and 5
(srd:species:elf: "When you reach character levels 3 and 5, you learn a higher-level spell"). At a level-up (the dialog
or the DM's `level_up`), the lineage the species trait's feature names ("Elven Lineage (Drow)") gives the spells its
option's own "Level 3:" and "Level 5:" tags name, up to the character level (`lineageSpellGrants`,
src/data/options/spellPicks.ts). They join `levelSpellsEdit` as extra always-prepared grants, so the same count adds
them, with the lineage as their source and its cantrip's spellcasting ability and the free casting in their notes, or
turns one the sheet holds as a pick always prepared (a spellbook's keeps its source and stays in the book; a spell with
notes of its own keeps them). Names come from the rules index: a cantrip tag is skipped, and one the index doesn't find
is listed as missing, under its own name only when that reads like a name (otherwise by its column: "the Level 3 spell
the app couldn't read from Drow's table"), so no more of a book's words than a name-like cell reaches the transcript.
Each lineage spell the sheet then holds always prepared gets its free casting as a feature, "Faerie Fire (free casting)"
(one use, regained on a Long Rest, spent with `features_use`), unless the DM already counts it (a feature with uses
named for the spell) or has ruled the trait's own uses, which the result names; the trait itself reads no use off the
spells' free-casting sentence (read as a species trait, `UsesContext.speciesTrait`, its text leaves out the paragraph
that says "learn a higher-level spell", however an import joined the compound (the PDF reader's "higherlevel" too), or
that opens "When you reach character levels 3 and 5", with any two levels, and has the word "spell", and each paragraph
right after it that opens "You can cast it once without a spell slot"; every feature, a class's, subclass's or feat's
too, reads all of its text but its first line that opens, after any spaces or tabs, with those words and has the word
"spell", as the SRD's lineage lines do; such a paragraph or line without the word ("When you reach character levels 5
and 9, the mark darkens") keeps its use, and the same words in mid-line take nothing away). The dialog's notice adds
"free casting once per Long Rest: Faerie Fire (Drow)" and `level_up` a line on how to spend it. A hero already past
character level 3 or 5 catches up at its next level-up (nothing runs at load); a level whose spell edit doesn't run (a
class the builder data lacks) adds neither the spells nor the castings, and a later one adds both.

**Speed from class features.** `Character.speed` stays the hero's own walking Speed (species or lineage, a
transformation's change, a DM's ruling); the class features that raise it are worked out whenever it is read, never
stored (`speedDetails`, src/engine/rules.ts). Unarmored Movement gives +10 ft at Monk 2, growing to +30 ft at 18 (the
Monk Features table), while the Monk wears no armor and wields no Shield (the Martial Arts test: armor the app can't
identify counts as armor, as does an SRD magic armor whose name doesn't say which armor it is); Fast Movement at
Barbarian 5 and Roving at Ranger 6 give +10 ft each out of Heavy armor (a Shield doesn't stop them, and armor the app
can't identify withholds them, saying so). Class levels count by
`rulesClassFor` (a 2024 book's class stands in; an older-edition one gets none), and a multiclass hero's bonuses add up.
Dead, a condition that makes the Speed 0 and a stored Speed of 0 stay 0 ("can't increase"); otherwise the bonuses come
first, then heavy armor below its Strength and Exhaustion. The app's ruling, not SRD text: a standing bonus raises the
walking Speed only, Roving's Climb and Swim Speeds equal the Speed after penalties (by their own words), and a penalty
still reaches every speed on the map. Every reader takes these numbers: the map (`heroSpeeds`: the walk is the higher of
the raised Speed and a granted walk, less the penalties, and Dash follows), the status line ("Speed 45 ft (Unarmored
Movement)", printed for a hero with one of the features even while gear suspends it), the sheet text ("45 ft (base 30
ft; Unarmored Movement: +15 ft)", or "(base 30 ft; Unarmored Movement: no +15 ft in armor or with a Shield)"), the Speed
tile (the base and the danger border only below the raised Speed; its title, a screen reader and the line a press
shows under the tiles get the notes, for any hero (one without these features too: "Exhaustion 1: −5 ft")), Senses &
size (Roving's speeds), the gear notices ("AC 13 → 12; Speed 45 → 30 ft", for any hero whose Speed the change moves), a
level-up ("Speed 40 ft → 45 ft (Unarmored Movement)": the engine's event, the dialog's notice and Summary, `level_up`'s
result) and `update_character` speed and a transformation's change to it, whose results say the number set is the Speed
before the features they name ("the Speed before Unarmored Movement, which the app adds") and quote the sheet's ("Mira
Voss's Speed is now 55 ft (base 40 ft; Unarmored Movement: +15 ft)"); a transformation's climb or swim line names the
speed the sheet shows ("Swim Speed stays 40 ft (Tidemark gives 35 ft)" for a Ranger 6). A Speed the DM raised by hand
for one of these features before the app counted them now gets the bonus on top: the app keeps no record of why a Speed
was set, so it leaves the number, and the sheet's base and the status line's bonus put it in front of the DM.

**Counted features at a level-up.** A class feature named with its use count ("Indomitable (two uses)"; in SRD 5.2.1
only the Fighter's Action Surge and Indomitable) is one entry that grows in place. A counted family is the entries of
one base name (`baseFeatureName`) named bare or with a use count, the class's own and the DM's "Granted in play" ones,
when the hero's class table names the base with a count (`classCountingByName`: the SRD Fighter's, and the SRD class a
2024 book's Fighter stands in for) or the class names an entry with one (an entry it holds, a new feature at this level,
or, on the DM's path, the SRD table's row). A DM's own counted label beside a class feature no table counts ("Wild Shape
(2 uses)" beside the Druid's "Wild Shape") is no family, and an entry under another parenthetical ("Action Surge
(Bonus)") is its own feature. Engine `levelUp` collapses each family after the level's features join
(`collapseCountedFamilies`): the entry with the DM's ruled uses stays as it is (its name and ruling, the others' spent
uses joining it), else the class's earliest entry, else the DM's earliest (an older DM-levelled Fighter's are all the
DM's), whole (its id, place and text), under the newest name and count, keeping the uses spent (no more than the count
before), and the others go; one whose uses follow its class table (a book Fighter's "Indomitable", by-table scale), or
that reads its counts from a 2024 book's class table (named with the base alone, `readsItsTable`), keeps its own name, a
higher count from another entry becoming the DM's ruling on it (its own older count is no ruling: the next read gives
the table's); and any other kept count above the class table's at the class level is the DM's ruling, so both paths keep
it when the entry has uses (one without them, the DM's "Indomitable (two uses)" recorded without `uses_max` at Fighter
8, keeps nothing on a `level_up` whose `new_features` gives its family no `uses_max`, which names the table's row to
add, below, while the level-up dialog's row, or an entry of its family a `level_up` lists in `new_features` with a
`uses_max` (the row, the bare "Indomitable", a count in digits), brings uses and the merge makes that count the DM's
ruling). An older sheet's duplicates merge at its next level-up ("Indomitable (one use) and Indomitable (two uses)
merged into Indomitable (two uses): 2 uses, 1 left."), a lone grow reads "Feature uses now: Indomitable (two uses) 1 →
2.", and a folded feature is never listed as new or as grown; nor is a new feature the merge renames (the class's
"Action Surge (one use)" at Fighter 2 kept under the count of the DM's "Action Surge (two uses)"), which is named first
among those merged ("Action Surge (one use) and Action Surge (two uses) merged into Action Surge (two uses): 2 uses, 2
left."). The DM's `level_up` without `new_features` joins the SRD level's counted names to a family the sheet holds, the
DM's entries alone included, so the entry grows whether the DM lists it or not; the reminder names a row only when the
sheet holds no entry of its family or class feature of its name that has uses (a ruled entry or the DM's higher count
holds it; a boon's or an item's entry of its name doesn't, so beside a boon "Indomitable (one use)" `level_up` to
Fighter 9 names that row to add, and the class's entry the DM records for it joins beside the boon, as the dialog's
does; nor does an entry of its family or class feature of its name without uses: one the level-up leaves under the row's
very name is on the sheet, so the row isn't named to add but gets a line of its own with the row's count (one `level_up`
lists in `new_features` under that name without `uses_max`; the DM's or the class's own without uses from an earlier
level, which a later row renames to its name with no uses to give it unless it carries a higher count), "Fighter 2:
Action Surge (one use) is on the sheet without its 1 use." when `level_up` to Fighter 2 lists that row in `new_features`
without `uses_max`, and "Fighter 13: Indomitable (two uses) is on the sheet without its 2 uses." after an "Indomitable
(one use)" so recorded at 9, and the DM's `features_add` of the row's exact name gives that entry its uses only with
`uses_max`, the row's count, no ruling (without it, only the text changes); one of its family under another name (the
bare "Action Surge" or a count in digits a `level_up` lists in `new_features`, or the DM's or the class's own under a
higher count, which the fold keeps: the DM's "Indomitable (two uses)" recorded without `uses_max` at Fighter 8) leaves
the row named to add, as the sheet holds no class feature of the row's name, and the class's `features_add` of the row's
name goes to that entry, which, given the row's count as `uses_max`, takes the row's name and count, no ruling (without
`uses_max`, one counting fewer by its name, as the bare one does, takes them too, and any other keeps its name and
changes only its text)). A lookup by an older counted name finds the family's entry, and `features_add` of a counted
name the call records as a class feature (`source` "class") rewrites one entry of a counted family (the ruled one, else
the class's counted one, its by-table one, the DM's counted one, the class's own, else the DM's bare one: an entry takes
the name only given that name's count, as `uses_max` or filled in for one left out, and gets no ruling from it; given
another `uses_max` it keeps its own name ("Action Surge (one use)" with 2 at Fighter 17 reads "Updated feature: Action
Surge (two uses)", 2 to Fighter 20 on both paths), its uses judged as for a name without a count: the number it had
keeps how it grows, and another is the DM's ruling; one that keeps its own name because it follows its table or is a
2024 book's bare entry, `readsItsTable`, gets none from its table's count and a ruling from any other number, and until
its table counts it on the sheet (the book's data not on this device, or a table that counts nothing) any `uses_max` the
DM gives it is the DM's ruling, the number it already holds included ("Action Surge (two uses)" with 2 on an older
save's 2), so no later read takes it away, since a name the entry doesn't keep vouches for no number, while the count
filled in for a `uses_max` left out is no ruling; a counted name's rewrite keeps the entry's recharge when the call
gives none, routed onto its family's entry under another name as under the entry's own (one onto an entry without uses
takes `features_add`'s default, a Long Rest), and without `uses_max` it changes only the text of an entry that is ruled,
follows its table or counts at least as many uses, and gives one counting fewer the name's count, no ruling); otherwise,
and under any other source (a boon's "Indomitable (two uses)", an item's), it is added beside, as before ("Rage (3
uses)" beside a Barbarian's "Rage", a second label beside the first), and the class's entry keeps its source and text,
so the table's rows go on growing that one entry on both paths. When the sheet holds several entries of the name a
`features_add` gives, the call changes the one under its own source, else the first (of two under that source, the
first); but no entry under another source (a boon's, an item's) takes a class feature's counted name (`source` "class")
whose family is counted: the call goes to the family's entry as above, or, with none, is added beside, as the level-up
dialog adds the table's row (the class's "Indomitable (one use)" at Fighter 9 beside a boon of that name), so the boon
or item keeps its source, words and uses ("Indomitable (two uses)" with 3 at Fighter 17 beside a boon of that name reads
"Updated feature: Indomitable (three uses)", 3 + 2 to Fighter 20 on both paths). Once the table grows the class's entry
into the name of a boon kept beside it (an SRD Fighter 9's boon "Indomitable (two uses)", from Fighter 13), the boon's
call changes the boon and a call with `source` "class" the class's entry, the result naming the one changed as a use
does ("Updated feature: Indomitable (two uses) (Granted in play)" beside the dialog's "Fighter 9" entry; "(boon)" or
"(class)" on the DM's `level_up` path, where both are "Granted in play"), and the kept-ruling line, which names a ruled
entry by that label too, gives the call that changes it, as `features_add` takes no label ("kept your ruling:
Indomitable (two uses) (boon) 1 use (a new uses_max in features_add changes it: name "Indomitable (two uses)", source
"boon")"), and gives it too for a ruled entry under another source alone in a counted name that a call with `source`
"class" passes by (a counted family's, or a feat's: from Fighter 17, where the class's entry has grown past the boon's
name, "kept your ruling: Indomitable (two uses) 1 use (a new uses_max in features_add changes it: name "Indomitable (two
uses)", source "boon")"), so the class's entry counts 3 uses at Fighter 17 beside the boon's 2 on both paths; a name no
table counts goes the same way on the level-up dialog's path (a boon's "Tactical Mind" beside the class's own, which the
dialog adds at Fighter 2). A book Fighter's bare "Action Surge" and "Indomitable" read their counts from the class
table's features column ("Indomitable (two uses)" at 13; `usesFromCountedCells`), which the dialog and the DM's
`level_up` read again before any level, and `update_character` before a call that adds, spends or restores features, for
every book class the hero holds (`refreshBookTableCounts`; the dialog after the level too, as it reads every feature),
so an older save's are right from its first level-up or features call on (until then the sheet's own use pips, a rest
and `get_character_sheet` use the older count); `level_up` and `update_character` name what that read corrected, one
line per class, first ("Uses read from the Fighter class table: Action Surge 2 → 1, Indomitable none → 2."; in
`update_character`'s player log, an entry of its own before the call's), apart from what grew.

### Player-side controls that talk to the DM

- **OOC:** messages starting with `OOC:` (or sent with the OOC toggle) are answered out of character
  and don't advance the story.
- **X-card:** a always-available button that tells the DM to steer away from the current content,
  without discussion, and adds the topic to the campaign's veils if the player wants.
- **Veto homebrew:** homebrew cards in the log have a Veto action; the DM is notified next turn and
  retires or reworks it.
- **Manual edits:** when the player edits the sheet, quests or journal by hand, a DM notice is queued
  and delivered as a `role: "system"` note with the next player message.
- **Behind the screen:** secret DM rolls are logged; the player can reveal them per roll or for the
  whole session (trust, auditable fairness).

Narration may end with a fenced block that the UI renders as tappable suggestions:

````
```choices
Slip past the guards
Bluff your way in
Wait for nightfall
```
````

## UX

Screens (hash routing, so GitHub Pages refreshes work):

- `#/` **Save slots** — campaign cards (cover emoji/color, name, character name · species · class
  level, last played, session count; a shared campaign's card says whose move it is). Actions: Continue, New
  campaign, Duplicate, Export, Delete, Import save file. First run shows a welcome card explaining the API key and a
  "Try the demo DM" option (mock mode).
- `#/new` **New campaign** — a short wizard: (1) Premise & tone (pitch textarea, tone presets,
  setting notes, or "Surprise me"), (2) Table rules (rules fidelity, homebrew freedom, difficulty,
  narration length, roll mode, milestone vs XP, show DM rolls), (3) Safety (lines & veils with
  common presets), then on to the character.
- `#/campaign/:id/character` **Character builder** — 2024 order: class → background (ability score
  increases +2/+1 or +1/+1/+1 among its three abilities, origin feat, skills, tool) → species
  (+ lineage, size) → ability scores (standard array / point buy / 4d6-drop-lowest roll) → skills →
  equipment (class + background packages, or gold) → details (name, pronouns, alignment, personality,
  backstory, portrait emoji) → review. "Let the DM help" is always an option: the builder stays
  editable, and the DM can finish details during session one. Its spell lists (and "Let the DM decide")
  take homebrew as the rules search shows it, this campaign's and shared homebrew only, and a spell that
  isn't the SRD's says where it comes from ("From Homebrew", "From <book>").
- `#/play/:id` **Play** — the table.
  - Desktop (≥1024px): left rail (scene header, the Party section when the hero has companions, quests,
    journal, homebrew), center narrative log + composer, right rail (character sheet; combat tracker on top
    when combat is active).
  - Mobile: narrative full-screen with a bottom tab bar (Story · Sheet · Combat · Journal · Rules; the
    Journal tab holds the scene, the Party section and the journal); the composer sits above the tab bar.
  - Log rendering: DM narration in the serif narration style; player turns as right-aligned bubbles;
    rolls as compact dice cards (d20 face, modifier, total, DC, success/fail/crit styling; a damage total counted
    as 0 adds a line with what the dice came to); tool activity as small icon lines ("❤ HP 23 → 15 (8 slashing)");
    session dividers; recaps as cards.
  - Composer: textarea (Enter to send, Shift+Enter newline), quick actions (Ask the DM a rules
    question (OOC), Roll a die yourself, Short/Long rest request), and a Stop button while streaming.
  - Interactions: roll prompts are a modal the player can't dismiss accidentally (the DM is waiting);
    they show the reason, modifier breakdown, advantage, DC if revealed, and "Roll" or a number input
    in physical mode. The input takes a whole number, a d20 from 1 to 20 or a total the dice can roll; anything else
    is refused with a line saying what to enter ("1d4-3 can total −2 to 1."), and the modal stays open. The sheet's
    own roll buttons ask the same way, except for a fixed amount with no dice (a Blowgun's 1, an Unarmed Strike's
    1 + STR): the app gives it at once, logged as not rolled on physical dice, as `request_player_roll` does.
  - Status: a slim activity bar ("The DM is thinking…", "Rolling for the goblins…").
  - Header: campaign name, session number, End session, context meter, cost estimate, settings.
- `#/library` **Library** — Browse SRD (by kind, search), My imports (paste/upload, enable/disable,
  delete, structuring status), Homebrew (all campaigns; edit/retire), and About (the SRD attribution
  and how your books stay private).
- `#/library/source/:sourceId` **A book's page** — structure it (consent, progress, pause), review what
  was found (list · fields · source text on wide screens; list → full-screen detail on phones), an
  *All entries* view for anything detection missed (*Structure as…*), and the ⋯ menu (look again,
  re-check for free, *Download book data*, delete). Its view, filters and selection live in the URL.
- `#/settings` **Settings** — API key (test button, remember toggle, link to console.anthropic.com),
  model, effort, thinking display, cache TTL, session soft limit, illustrations (OpenAI key, when the
  DM may paint, model, quality, pictures stored on this device), theme, narration font & size, dice
  animations, demo mode, GitHub cloud saves (token, owner/repo, test, sync now), shared campaigns (once this device
  shares: the repository, its token, the list), danger zone.

Visual system (see src/index.css): dark "candlelit table" (ink-blue night, ember accent) and light
"vellum". Meaningful accent colors: ember = primary action, crimson = harm, verdant = healing/success,
arcane violet = magic & homebrew, gold = treasure/XP. Cinzel only for small-caps section titles and
the wordmark; Spectral for narration; Inter for UI. Avoid gradients, glassmorphism, and emoji-heavy UI
chrome (emoji are fine for campaign covers and portraits).

## Structured imports

The player's imported books can be structured into per-kind **records** — classes, subclasses, species,
backgrounds, feats, spells, magic items, gear and monsters — that sit beside the raw library entries,
are reviewed by the player, and only then feed the rules index, the character builder, level-up,
combat, the battle map, spell lists, inventory and the DM. Contracts: `src/types/structured.ts`,
`src/data/structured/{wire,schemas}.ts`, `src/dm/libraryRequests.ts`, `src/dm/extract/`; the test book
is `src/test/structuredFixtures.ts` (invented content only).

**Pipeline.** Import is unchanged (read → Markdown → `chunkDocument` → `saveLibrarySource`) and stores
the book's fingerprint (FNV-1a over its entries in ordinal order). `detectStructure` then runs locally
and for free: it segments the entries in reading order, detects candidates by their labels, parses
what it can offline into the same wire object Claude returns, and normalizes it with one normalizer
per kind. What the offline reader can't read waits as *Not read yet* (the player can fill it in by hand). A
subclass with a Spellcasting feature of its own (a Fighter's or Rogue's spellcasting subclass) reads as a third
caster with the ability its text names; when it names none, the ability waits for Claude. A species printed under
"<Species> Traits" takes the species' name, and a 2024 background's Ability Scores line must name abilities (a
species' Creature Type line, a type: "Humanoid", or the whole sentence 2022 books print, "You are a Humanoid.", in
emphasis too), so a chapter's explanation of a background's or species' parts, which says what each line holds, isn't
one ("You are a Humanoid unless your species says otherwise" explains).
With the player's consent — the model (the Settings model and the cheaper ones, each with a price range
and minutes), the kinds, and a spending limit — the runner sends one entry per request: streamed,
structured-output JSON, adaptive thinking at effort `low`, one cached system block per kind, a warm-up
request per kind before fanning out. Each answer is normalized the same way. **Claude labels, the app
parses**: Claude returns short verbatim excerpts and paragraph spans, never rules text or computed
numbers; app code parses, grounds and cross-checks every number. A request carries one entry's text and
nothing else (no book title, character or campaign). Extraction has its own ledger (`job.usage`) and
never touches a DM session, transcript or `Campaign.usage`.

**Detection rules.** Entry kinds are guessed at import (`guessKind`, `src/data/chunk.ts`) from an entry's own
lines, never from mentions in prose. Headings don't decide a kind, because PDF, photo and pasted-text imports often
lose or merge them.

- **Feats**: a category line ("General Feat (Prerequisite: Level 4+)", also when a PDF or pasted text joined it to
  the feat's first sentence or wrapped it), a name that says so, or a bare "Prerequisite:" line before the text,
  which is how older books print feats. Books print other things that way too, so a bare Prerequisite line doesn't
  make a feat when the entry shows a shape such things print and feats don't: a type line before it (a stronghold
  room's "Level 5 … Room", a class option's "Eldritch Invocation"), a prerequisite naming a class at a level, a
  warlock pact, a cantrip or a patron ("Level 5+ Warlock", "ember dart cantrip"), labelled lines after it ("Item: A
  pair of boots", "Space: Roomy", or such a label joined into the Prerequisite line), or a heading above it that
  names invocations or infusions. A level alone ("4th Level") and "Prerequisite: None" are not signs: feats print
  them too. Only the prerequisite itself is read, not the feat's first sentence a PDF joined to its line, and a web
  copy's "Source:" line never counts. Under a heading that names feats, a Prerequisite line always counts.
- **Magic items**: a type line that starts with its category (perhaps after a "Type:" label, a table cell, or the
  item's name and a dash or parenthesis) and names a rarity. It is checked first, so an item that mentions a cantrip
  stays an item.
- **Monsters**: AC and HP lines with a CR and its XP, or the six ability scores. A stat block's "Actions" and the like
  follow the creature before them when a PDF puts them at its heading level. With no creature before it, an "Actions",
  "Bonus Actions", "Reactions" or "Legendary Actions" section stays in the section above it only when it reads as a
  stat block's part: that section's own text shows AC and HP lines or ability scores; the part holds no sections but
  other stat-block parts and shows a stat block's notation (an attack's line, "Hit:", a recharge, uses per day, a
  saving throw's DC line, "Trigger: … Response:", "Legendary Action Uses:"), read through Markdown emphasis; or a part
  kept that way comes just before it and it holds no sections but stat-block parts. Otherwise it is the book's own
  section, as in a chapter on how to play, even one whose subsections quote that notation or that follows its
  "Traits". "Traits", "Lair Actions", "Regional Effects" and "Mythic Actions" always stay: under a lair, an
  adventure's area or a creature's lore, they belong to it.
- **Spells**: a level and school line, a "Casting Time:" label, or a spell card's labels without colons at the top
  of the entry. A card is labels alone over their values, or a run of labels over a run of values (a web grid
  copied as text, but not a run whose Name or Spell label holds another spell's name); a grid's row of labels,
  Casting Time first, over its row of values ("CASTING TIME RANGE" / "1 action 120 feet"); a label set off from its
  value by a tab, spaces or a dash ("—", "–", "--", pandoc's "---"), or by one space after a bold label or a PDF's
  label run; a one-row table under its labels; or a table of label/value pairs, two or four columns, whose every row
  is a card field. A table is a Markdown pipe table, one pasted as text, or one of pandoc's own (a simple table: a
  header over a rule of each column's dashes; a multiline table: between two rules across), read by its rule's
  column positions, a merged title row over the labels counting as a caption. A pandoc table that isn't a card that
  way is still read row by row ("Casting Time   1 action" under a "Property   Value" header) when its header is one
  a key/value card has (a values column, "Property | Value" or "Attribute | Info"; the spell's name; or one of the
  card's own rows), its cells read without emphasis (a bold header row, a Word table's bold label column), not a
  table that compares spells or modes ("| Ember Lash | Glow Mote", "Normal casting | As a ritual") or says what
  each field means, holds or defaults to ("Field | Meaning", "Field | Example"). pandoc's grid tables aren't read.

Before a card is read, converter marks go: hard-break backslashes and `<br>`, Markdown escapes, and any run of quote
marks and bullets a line opens with (a callout's "> - ", ● ■ ◆ ► ▪ • · U+F0B7, and - + – — before a space). Any space
a converter writes (no-break, en, em, thin, hair, figure, narrow no-break, ideographic, or its HTML reference) reads
as a space, and characters that show nothing are dropped. Casting Time's value must be one spell's casting time
(Action, Bonus Action, Magic action, Reaction, N minutes or hours…, "Action or 8 hours", "1 minute or Ritual"), not a
page number, "Varies", a definition, or a list of the casting times spells can have: two with a comma between them,
or "or longer", anywhere in the value's own words (up to the card's next label on its line, a reaction's ", which
you take …" trigger left out); "or more" counts only right after the casting times. So neither an index nor a
glossary is a card, and a rules section that opens with such a glossary keeps its subsections as rule entries. A
feat or an item that prints the card of a spell it grants or casts stays a feat or an item (its category or type
line anywhere above the card, or a Prerequisite line above it); a creature or feat that prints a table of spells
stays what it is; a summoning spell is read before the stat block it prints. A section that reads as a spell but
has subsections that read as spells is a chapter: its own text is an entry, read as whatever it reads as, and each
subsection is an entry. Other entities keep their subsections (a creature its Variant stat block, a summoning spell
its creature). Pasted text never takes for a heading a table's row (any line with "|"), a card label over its
value, a label set off from its value, or "Origin Feat". An entry too long for one part splits between paragraphs;
a table stays whole up to an entry's size, and a longer one splits only between rows, each part under the table's
header (never at a "lb." inside a row).

**Paste with formatting** (`src/data/htmlPaste.ts`): a copy from a web page, a word processor or a doc editor carries
HTML beside its plain text. With the paste box's Markdown format chosen, a paste whose HTML holds headings, tables or
lists arrives as Markdown. Headings come as they are tagged or marked (Word for the web's `role="heading"`, and a list
item that is only a heading, as numbered headings are). Headings shown only by their look count too: with none tagged,
short lines set at least 15% larger than the body text, their levels by size, as the PDF reader reads them, and in a
document editor's copy (Google Docs, Word, LibreOffice, Pages) two or more short bold lines at the body size, unless a
heading by size follows the first of them (then they are labels); beside a few tagged headings (a styled title), such
lines when they are bold and outnumber the tagged ones, a level below them (and any larger line after the first bold
one, bold or not, makes the bold lines labels). A bold line naming an entry's part ("Actions", "Reactions", a
species' "Traits", "At Higher Levels") goes a level below the other bold lines, so the creature, species or spell
above it keeps it. Word's complex-script weight, style and size (`mso-bidi-…`) aren't read as the text's own. A
table's second header row arrives as its first row (Markdown has one header row); the class reader folds a class
table's two rows into one header, whichever comes first ("Spell Slots per Spell Level" over 1 to 9, or, as D&D
Beyond prints it, that group row over "Level | Proficiency Bonus | … | 1 | 2 …"). A class's spell list printed as a
table per spell level gives the spells in its tables, not the tables' captions. A spell's save, attack, damage and area
come from its own text, not from a creature's stat block printed inside it (a summoning spell's spirit or steed, found
by its AC, HP and Speed lines: as labels, colon labels or a list, after the bullets a word processor or a PDF's text
layer prints, on lines a text layer wrapped or joined; the PDF reader starts a line at each stat line, after a bullet
too, and after a dash or a middle dot when another stat line so marked, with its value, sits within two lines of it:
a spaced dash in prose stands alone), both offline and in what Claude is asked for. Paragraphs keep their bold and italics, a
line break starts a line (a stat block's lines stay apart), list items come as lists (Word's list paragraphs too),
tables as pipe tables with their caption above and merged cells keeping the cells after them in their columns (a
table that only lays out a page or boxes a sidebar reads as its cells' blocks), and a description list's term and
value share a line. Links keep their text; images (a figure that is only a picture takes its caption and artist's
credit with it), scripts, styles, form controls, hidden elements and a site's navigation (and a banner, footer or
search box marked as one) go, and a whole page copied is read from its main
landmark when that holds most of the text. Text that would turn into Markdown (a leading "#", "-" or "1.", an
asterisk) is escaped. A copy with only prose, one that is Markdown already (copied from an editor) or a paste with
"Plain text" chosen pastes as the browser does. The Markdown goes in on lines of its own (a second paste's heading
doesn't join the first paste's last line), through the browser's editing so Ctrl+Z undoes it, while that is quick: the
browser inserts line by line, each line slower the longer the text in the box, so at most 200 lines and lines × the
box's characters within a budget (about 0.15 s on a desktop). A paste beyond that is set directly; the box is taken out
of the page and put back, which drops Chromium's undo steps for it (they would replay an earlier paste onto the new
text), and Ctrl+Z right after it puts back the text from before. The box says what the paste kept and offers the plain
text instead. DOMParser builds an inert document: nothing is fetched, run or shown.

**PDF import** (`src/data/pdfLayout.ts`) reads headings from font sizes: the largest heading size is level 1, the next
two are levels 2 and 3, and any smaller heading size is level 4, so a book's sub-subsections stay under their
sections. A level-3 heading over text the chunker reads as an entity (a stat block, a spell, a magic item or a feat,
which it keeps whole) is an entry, not a section: until the next heading of level 3 or above, the smaller headings
after it stay at level 3, except its stat block's parts, so a creature printed among smaller spell, feature or area
headings doesn't take them in; its parts set at its own size ("Traits", "Actions") don't end it. It drops a repeated
line as a running header only where it stands at the top or bottom of its page, and never a stat block's line, an
item's type line, a feat's category line, a labelled line in body text such as "Casting Time:", or a line that starts
with a spell card's label set at 70% of the body size or more (in any case, with or without a bullet or a colon); a
chapter header such as "Appendix B: Magic Items" still goes. A feat's category line keeps its own line, and a line of
card labels alone (one label, or a grid's row of them) is a paragraph of its own.

**Magic items** (`src/data/structured/parse/magicItem.ts`). A type line is read by its own grammar: a category,
then rarities joined by "or", each with its parentheticals (attunement among them), also when wrapped over two
lines, and cut only where a PDF joined prose onto it. Variants start at a "Name (Rarity)." run-in, or at the same
name as a heading, bold line or PDF line; a variant's text runs to the next variant or to a paragraph about the whole
item ("Each such cloak…", "These cloaks…" after the last variant), and its bonuses and charges are its own.

A +N bonus to AC, saving throws, attack rolls or damage rolls is applied only when the text says it always holds:
the item worn, held, carried or attuned. Anything else is left out with a note ("…holds only in some situations, so
the app doesn't apply it (the DM can)"), and a Claude reading that applies such a bonus gets "…check it". The
reader fails closed, so a shape it can't read is noted rather than applied: a conditional bonus applied silently
changes combat without the player knowing, while an always-on bonus left out shows its note and the DM can still
apply it. **The reader is frozen**: it changes only for outright bugs (a crash, a hang, a bonus taken from another
item or sentence, a note that misstates what the app applies), not to learn more wordings. A condition it misses is
the DM's to honor, from the sheet's named sources and the item's text (see "The hero's sheet" above), and ROADMAP.md
lists the shapes it is known to misjudge. It reads the item's own name with it, and judges:

- **Paragraphs.** List items, headings and bold-only label lines are paragraphs of their own. A paragraph with no
  closing punctuation goes on into the next when that one starts in lower case, with "(" or a dash, or when the
  first ends where a sentence can't (an article, a preposition, "you", "+N", a comma…), never into a heading, a
  table, a list item, a type line or a variant, nor after a ":". A bullet a PDF column cut off starts its list item
  again; a sentence still cut at a paragraph's end is noted.
- **Labels and intros.** A run-in label fails on "Only", a parenthesis, a condition, or a place, state or time word,
  and then governs the rest of its paragraph; one that is an always-on or no-armor phrase ("While Attuned", "While
  Wearing This Cloak") holds. An intro (a last sentence ending in ":", or one that offers "the following…", "these
  benefits", "as follows") offers the run-ins and list items after it, and governs them when it fails. A paragraph
  that is only a label and its ":" holds only when the label names what follows ("Benefits:", "Magical
  Properties:", "Its Powers:") or is an always-on or no-armor phrase ("While attuned:", "No Armor:"); any other
  ("Wild Shape:", "While raging:") is an intro that fails. A paragraph that is only a label (a heading, a bold line,
  a label a PDF column ended after) governs as an intro does, up to the next label-only paragraph or variant; a
  label alone ending in "." (a run-in label a column ended after) governs only its own text, up to the next run-in,
  while a heading or bold line keeps its range even where flattened text prints it plain. A failing label's or
  intro's range, and a no-armor one's, goes on past plain paragraphs that a list item or run-in follows (a list
  item's or run-in's second paragraph; a Homebrewery `\column` or `\page`, `---`, an image, an HTML comment,
  `{{note}}`, `<br>` or `&nbsp;` line between bullets), up to the next intro, label-only paragraph, variant or
  paragraph about the whole item. A label or intro that holds by the no-armor condition gives the AC bonuses it
  governs `acOnlyWhen` ("no-armor", "no-armor-no-shield") and leaves their other targets out. A choice never holds
  ("choose one of these bonuses", "choose one of the listed bonuses", "choose one of the following bonuses",
  "alternatively…", "…instead"); "choose one of the following/below" properties, powers or the like offers what
  follows, and leaves an always-on bonus before it applied.
- **The bonus's own sentence.** Everything between a clause's start and its subject is its lead-in, and holds only
  as an always-on or no-armor phrase, a body place ("In your hands"), a connective, or a concession with no
  condition word ("even if/when/while…", "even in/at/during…", "even underwater", "whether or not", "regardless
  of", "no matter", "at all times", "in any light"). A colon run-in label before the subject is judged as a label:
  one that holds ("Stealth:", "Care:", "Lore:") is dropped and the sentence judged on its own; one that doesn't
  stays its lead-in. An
  opening (a preposition or subordinator, "Each night,", an inversion such as "Should you…") governs every later
  clause with no lead-in of its own, and each further lead-in after its comma is judged on its own. The bonus is
  yours, the wearer's, or the item's to give; anything else is another creature's and is noted. Only always-on
  phrases, "made with this weapon" and more benefits may follow the bonus: words after the clause's last benefit
  belong to the whole clause ("…and Resistance to Cold damage between dusk and dawn" leaves the AC bonus out too),
  and a bonus joined by "or", or under "either" or "your choice of", is a choice.
- **Limits elsewhere.** A restriction of the item in any main clause of any sentence leaves out every bonus of the
  item (or of its variant): the item as subject (by name, "it", "this <noun>", "the item", perhaps with an aside or
  a second subject before its verb), with a negated verb and a condition, "only" beside a works-verb, a negated
  work or function, a negated protect, help, apply or extend with a condition, "only", or a scope of attacks, hits,
  rolls, saves, spells or a kind of creature ("doesn't protect you from ranged attacks"; a damage type is no scope),
  a failure to work, or a state ("is powerless", "becomes inert", "functions as" or "is treated as a nonmagical
  cloak", with up to three adverbs before the state word: "is magically inert", "is all but useless"; also after a
  colon run-in label that isn't an always-on phrase: "Daytime: The cloak is inert."); or the item as object
  ("Sunlight renders the cloak powerless", "Only sunlight renders…", "Only fire magic renders…", and the
  wearer gaining no benefit from it however the wearer is named: "you", "the wearer", "its bearer", "a creature
  wearing it"). When no subject is found, a clause that names the item before such a predicate is a restriction
  too, its own noun or kind after a preposition included ("A cloak of this kind works only at night", "The threads
  of this cloak unravel…"), and so is "only" up to three words after a works-verb ("…protects you only from
  arrows"). The item's magic or protection as a
  subject ("The cloak's magic fails in sunlight, but…") restricts the item. A reference back to a bonus ("the bonus",
  "this benefit", "these properties", "it") limits it with a condition word, a negation of its working, or a limit
  word; a limit covers its paragraph, what an intro there offers, and the paragraph before it when the limit opens
  its paragraph or, in a paragraph with no bonus of its own, is a reference to a bonus anywhere in it (in a plain
  paragraph, to a benefit, a protection or a ward too), stepping over headings. A reference to an effect, a
  property or a pronoun later in such a paragraph is that paragraph's own and reaches no further (SRD Cloak of
  Invisibility's "The effect ends early if…", Cloak of Displacement's "…the property ceases to function…"). When
  armor worn is the only condition, the AC bonus gets `acOnlyWhen` and the other targets are left out.
- **What limits nothing**, judged per main clause so the clauses beside it are still read: a reuse limit ("can't be
  used again until…"), cut from a limit it is joined to (at ", after which", ", at which point", ", whereupon",
  "and (then) can't be used", or after a ", which …," aside) so that limit is still read; a permanent loss
  ("becomes a nonmagical cloak", "is destroyed", or after a bare use count: "After the tenth time, it cracks and
  becomes useless") where a loss in a place, time or state is a restriction, and so is one after uses that may come
  back ("Once its uses are spent…"); "can't be suppressed", "doesn't stack", "increases to +N", examples and table
  cells; the item only as a preposition's object ("in excess of this number") or inside a leading "If…" clause
  whose main clause is about the other one ("If one of the stones in a pair is destroyed, the other one becomes
  nonmagical.", though a later part of that main clause about the item still counts: "…, the other properties stop
  working and the cloak becomes powerless."); what other creatures gain ("Other creatures gain no benefit from the
  cloak", "A thief gains no benefit…") and what nothing short of a Wish spell, a deity, divine magic or an artifact
  can do ("No mortal magic can render the cloak powerless", "Only a Wish spell can render it inert"); "only" away
  from a works-verb or a condition ("…forged this armor only for
  their kings"); and a spell's, effect's or part's own failing ("the spell doesn't work on Undead", "The strap
  doesn't work loose").
- **Claude readings** get "check it" for a bonus whenever the offline reader doesn't read the same always-on value
  for that target, and an AC bonus whose `acOnlyWhen` differs from the text's condition is noted.
- **Speed.** No regex has nested or overlapping quantifiers, cheap word tests run before costly patterns, and every
  pass is linear in the item's paragraphs; caps fail closed (a sentence with more than 24 bonus phrases is noted, a
  clause with more than 64 places a subject could start is a restriction). Pathological items read in under 100 ms,
  and the whole SRD chapter as one entry in about 60 ms.

**Correcting stored kinds** (`src/data/structured/staleKinds.ts`). Kinds are guessed once, at import. After
startup and before each look through a book, the app corrects the kinds an earlier version stored for entries it
now reads differently: a frozen copy of the first release's rules (`guessKindV1`) recognises what that version
stored, and `misreadBefore` asks whether today's rules read the entry as something else. Only guessed kinds are
corrected: imported text, and "Download book data" files of it, which say so (`kindsGuessed`; a file from a
version that didn't write it is judged by its `bookFingerprint`). An authored JSON file's kinds are its own on every
device, and so are those of a JSON book already in the Library from before `kindsGuessed` was recorded: nothing
tells it apart from an authored one (its book data says `kindsGuessed: false`). A safety net keeps what the first release stored in a shape today's rules don't read whole, because a kept
misreading is the safer side:

- A stored spell is kept when one of its first 16 lines with text (converter marks gone; spaces and their
  references as spaces; links' targets and pandoc spans' attributes dropped, their text and HTML tags' place set off
  by spaces, so "**Casting Time**[Action]{.value}" is a label and its value, but not from a colon or comma after
  them, so "[Casting Time](…):" is "Casting Time:") opens with "Casting Time" after any marks, as the first
  release's test read it, and a casting time stands in its value's place: later on
  that line, past marks, short tags ("(R)", "(ritual)", "(C)") and the card's other labels and fields ("| Casting
  Time | 1 action |", "**Casting Time** (R) 1 minute", a PDF's "CASTING TIME RANGE SCHOOL 1 action 60 feet
  Evocation"); or, when the rest of the line holds only marks, tags, labels and fields (not a column of names), at
  the start of the first line below it that doesn't only draw the table (delimiter rows, pandoc's rules, grid
  borders, fenced-div fences, Org rules, spacer rows and thematic breaks are skipped), or of the line above it (a
  value printed over its label; the entry's name when the label opens the text), or nowhere at all (the label row
  ends the entry's text, or only more lone labels follow it, as when a PDF reader copied a card table's label
  column and the values went to the next entry, whatever stands above them: a Source, Classes or school line, a
  tagline, the previous spell's prose in a copy without headings; so a section's prose over a bare list of the
  labels stays a stored spell, the lesser harm). A run of labels over their values, and a card's table, count too,
  unless the entry opens with a creature's size line.
- A stored magic item is kept when its first two lines print a category (and its parenthetical) and then a rarity:
  after a comma or another separator (";", "/", "|", "·", "•", "—", "–", " - ", pandoc's "--" and "---"), perhaps
  labelled "Rarity:"; after a "Rarity:" label; or in parentheses ("Item Type: Wondrous Item / Rarity: Rare", "Magic
  Item: Armor (Plate) (Uncommon)").
- Still corrected: feats and items that print a granted spell's card, an index's page numbers, a glossary's
  definitions, "Varies", a contents page, a web grid's list of spells, prose about rare armor, "Magic Item Values by
  Rarity", and the first release's "feats" that were rooms, invocations or other class options.

A look through the book uses today's kinds even when that correction couldn't be stored, and an open book page reads
its entries again after one.

**Re-check.** When the offline rules change, `PARSER_VERSION` rises and the book page offers *Re-check for free*, which
looks through the book again (`detectStructure`). It settles only the misreadings the version change
explains (an entry an earlier version took for a spell, monster, magic item or feat that today's rules
read as something else, and a chapter's explanation of a background's or species' parts taken for one: a
section the earlier rules took for one and today's don't, whose Ability Scores and Skill Proficiencies lines
name no ability or skill, or whose Creature Type line names no creature type, before their first full stop),
judged by the entry's text, not by the version a record carries: removed when
nobody worked on them, kept with a note once when someone accepted, edited, re-read with Claude or has a
newer reading waiting, and accepted ones go back to review. A record that already has that note is the
player's to decide, by later versions too (they only stamp themselves on it), and the entry the player has
open is never removed (it gets the note). A reading today's reader names differently ("Elf Traits" is now
"Elf") keeps its record: a reading meets the stored record of its key, else of its kind and name, else of
its kind and first entry when only one record and one reading start there; an accepted record keeps the
name the player accepted. *Re-read on
this device* gives such a record the note instead of reading it again as its old kind, and moves an
accepted one back to review, as Re-check does. Records waiting in a paused Claude job are read again like
any other (their place in the queue is kept); a note takes a record out of the queue, wherever it comes
from (Undo included), the runner never reads a record taken out of its queue, and the paused job is
recounted, so Resume never pays to read a misreading. A job that is reading, or paused only until another
tab lets go or the connection returns, keeps its queue. Undo accepts the moved records again and puts back
the removed ones with the note, never over a record made again meanwhile; its toast stays longer for a
long message and while the pointer rests on it, and the DM hears of an accept only once its Undo is gone. Records the player marked (*Structure as…*, *What it is*)
are never removed, only read again. A look through the book reads the records first and writes at the
end, skipping any record that changed meanwhile (an accept, an edit, a Claude reading). It offers an
offline reading as a "newer reading" only when the reader's reading changed since the record was last
read (`readingHash`), and never over the player's edit merely because the edit differs. No offline
reading, asked for or not, ever replaces a Claude reading waiting as a proposal. Stale text is judged on a
record's own entries. A subclass that takes the feature headings a PDF flattened beside it stops at a
sibling that opens with a Prerequisite line (a class option).

**Running a job** (`src/dm/extract/runner.ts`). One job runs at a time across all books (others wait,
queued). Per kind, the first request's first stream event opens the lane (the kind's cache entry is then
readable); then up to the job's concurrency (1–4, default 3) run at once. A 429 pauses every lane until
`retry-after` and lowers the concurrency. Dispatch holds while a DM turn is running and while a phone's
page is hidden; requests in flight finish. The spending limit is checked before every dispatch against
what was spent, what is in flight and the next request. Pause is graceful (requests in flight finish and
are paid for); Cancel aborts them. A reload leaves the job paused, and nothing resumes a paid job without
the player, except that one paused offline continues when the connection returns in the same tab. The
runner holds the Web Lock `solo-dm:extract-runner`, so another tab neither runs nor "recovers" its job.
Each result is saved as it arrives. Requests set `maxRetries: 0` (the runner owns retries) under a
120-second no-event watchdog, use server-side fallbacks when Settings allow, and retry a `max_tokens`
stop once at double the limit; a refusal keeps whatever the offline reader found and can be retried on
another model.

**Storage** (Dexie version 3, `src/storage/structured.ts`): `libraryRecords` (one row per record, with
the run state of the latest job that touched it) and `libraryJobs`. Neither is part of
`campaignTables()`: like the library, they never leave the device. Every record write keeps the book's
denormalized counts (`LibrarySource.structure`) right in the same transaction; deleting a book removes
its records and jobs and is refused while a job runs.

**Records beside entries.** Nothing writes structure into `libraryEntries` (staleKinds.ts only corrects
kinds the import itself had guessed). `getLibrarySnapshot()` reads
the enabled imports, their entries and their accepted, schema-valid records once per rules-index version;
`materializeEntries` turns accepted records into SRD-shaped index entries on read (a one-entry record keeps
its chunk id; sections and table rows get four-segment ids; replaced chunk ids stay resolvable as
aliases, so old links and `KnownSpell`/`statBlockId` ids keep working); `mergeBuilderData` adds the
accepted options to the builder data without mutating the SRD object (an SRD class that gains a
subclass is cloned). Un-accepting, switching a book off or deleting it reverts every consumer by
construction. Without imports the index contents and the builder data are exactly the SRD's.

**Review.** The book page (`#/library/source/:id`) lists what was found; nothing is used until the
player accepts it. *Accept N confident* takes only clean reads and never classes or subclasses; a
`block` warning disables Accept (with the reason); every bulk action has an Undo; accepted records can
move back to review. The detail shows "What the app and the DM will use" (the stats line below) next to
the source text with the excerpts highlighted; monster and magic-item details start collapsed (no
spoilers). A subclass must be attached to a class (pre-selected: this book, then the SRD, then another
book). Edits are checked with the same `DATA_SCHEMAS`; a re-run never overwrites an edited or accepted
record (it offers the new reading as a diff). Accepting refreshes the index and the builder data once
per batch and tells DMs with a session in progress (names and counts only). Switching a book off or
deleting it says which characters use it ("Used by Ember (The Drowned Lantern)…") and tells their DMs;
importing a book whose fingerprint is already in the Library warns that it looks like the same book.

**Consumers.** Accepted options join the builder data with a book badge, and same-name options coexist
in the data. The lists a player chooses from show one per name (`src/data/options/replaced.ts`): a 2024
book's option stands in for the SRD option of its name, since SRD 5.2.1 is drawn from the 2024 rules.
That holds under the builder's "All" view, in the level-up dialog and its feat panel, for "Let the DM
decide", and for a new class or subclass the DM's `level_up` names. The "SRD" filter and an option
already chosen still show the SRD's. Older-format (2014) options sit beside the SRD's. The builder's cards
and the level-up feat panel badge an SRD option whose name an import shares. A 2024 book's class and the
SRD class of its name share their subclasses (`sharedSubclasses`, offered after the class's own): hiding
the SRD class strands none, and a hero who kept the SRD class (made before the book) meets the book's
subclasses at level-up. Each class keeps its own in `subclasses`, and a lookup by name prefers those, so a
subclass attached to the SRD class never ties with the stand-in's of the same name. A hero's subclass id is
found among every class's (one taken through sharing stays the hero's when the classes stop sharing). An
option whose id moved (another device, a re-import) is looked up by its book's fingerprint first (the same
text, whatever the book is called there), then by source id, then title, then any book's option of its name
(the fingerprint changes when the book's text is read differently; parts without copied text carry none). An older-format
subclass notes its possible overlap on a 2024 book's class as it does on the SRD's. Spell lists show a book's accepted 2024
spell in place of the SRD's, and the SRD's in place of a book's spell not yet reviewed (materialized
spells keep `data.format` for this). Weapon Mastery offers one chip per weapon name, and a feat or spell
counts as taken by name, whichever book's it is: review flags a spell picked in two lists (a pick made before
a Magic Initiate list changed), and Magic Initiate's level 1 spell may repeat only a spell the class or species
grants, whose entry gains the free casting. With the source filter on a book, "Let the DM decide" picks from
that book and falls back to "All" for any list the book leaves short, so the hero ends up complete. Lookups are id-first (`src/data/options/resolve.ts`),
so a hero who chose the SRD option keeps it, and the engine never takes an imported class (`lib:` id)
for an SRD class of the same name for its numbers (hit die, level-up reminders). A 2024 book's class does play
by the SRD class's rules (`rulesClassFor`): the Martial Arts die and a Monk's Dexterity for unarmed strikes and Monk
weapons (`isMonkWeapon`: Simple Melee, or Martial Melee with Light, by the weapon category and type an attack records from
the catalog, else by its SRD name; in armor or with a Shield the Dexterity and Unarmed Strike die the builder stored for
Martial Arts go too, a 2014 book's Monk's included), Unarmored Defense, the Speed of Unarmored Movement, Fast
Movement and Roving, Draconic Resilience's Hit Points, Aura of Protection and the rest. Its option-level ref records
the edition (`ImportedRef.format`), set when the class is taken and kept in step with the book's record on load
and after review (`withClassEditions`, `src/data/options/editions.ts`): by the class's id, and otherwise only filled,
never changed, from a copy of the same text (the book's fingerprint), so another book's class of the name never lends
its edition; a book subclass's ref is kept in step the same way, by the subclass's id, whichever class it was taken
with. An older-edition book's class gets only the rules that go by feature name. When a class's edition is
recorded for the first time (a hero made before refs recorded it) and its book Sorcerer now plays by the SRD's rules,
the Draconic Resilience Hit Points its earlier levels missed are added once, with a notice for that campaign's DM put in
memory with them and saved by the same write (the campaign row carries it). All or nothing: if that write is refused or
fails before the hero's row is stored, both come back out of memory (unless a later write already carries them), so
nothing saves one without the other, and the next load tries again; if the hero's row was stored and the campaign row
then failed (they are two writes), memory keeps both and the notice is saved on its own at once, so a reload or leaving
the table doesn't lose it (`refreshClassEditions`, `hitPointsOwedForEditions`; besides level-ups, Constitution and
the feats' numbers, the maximum changes only by a hand adjustment, whose record the sheet shows, so a mend this top-up
repeats can be taken back). The top-up covers only what the stand-in rules owed. Level-up counts Draconic Resilience's Hit Points by
Sorcerer level in either edition (an older book's Draconic Bloodline gives the same one a level), except on a book's
class whose edition isn't recorded yet, whose levels the top-up pays once it is; the builder counts Tough and a
1st-level Draconic Resilience in a new hero's Hit Points (`startingFeatureHitPoints`), and the level-up dialog gives the
feat it picks to the level-up, so Tough counts at the level it's taken. The dialog shows and applies only a choice its
panel still lists (a subclass change can take the panel away or change its list, and "Decide with my DM" stands
instead), as it lists it now: a style of one name another subclass prints too brings that subclass's text and ref. An Edition
changed in review later adds and takes back nothing, so a round trip never pays twice. That and the text restore write
nothing when the campaign was replaced (a GitHub pull, a save import) while they loaded.
Reference views (Library, the Rules tab, the DM's rules tools) still list both. Review warns about feature names the engine treats
specially (Alert, Tough, Defense…), as the fields stand after each edit (an Edition changed in review decides
Danger Sense's and Remarkable Athlete's). Older-format (2014) options get one coherent set of app-written
adaptations, shown in review, on builder cards, in the DM's stats line and on the sheet. Level-up adds
an imported class's or subclass's features with their text (a feature of the same name from the subclass of the
hero's other class isn't one it already has, while its own under an earlier name is; catching up subclass features a book
prints below the class's subclass level) and offers a feat at Ability Score Improvement, Epic Boon and
Fighting Style levels (the Champion's Additional Fighting Style too, where a style the sheet has, a feat or one the
class prints, can't be taken again: by its name however it's written, "Fighting Style (Defense)" as much as
"Defense" (and a book's own "Fighting Style: …" or "… Fighting Style" name, either way round), from a class, subclass or feat or the DM's homebrew or other entry, never a species trait or a boon's,
item's or background's, one rule with the engine's Defense AC, `isFightingStyle`; a book subclass's own Fighting Style
that prints its styles, an older book's, offers those in place of the class's, beside the Fighting Style feats, and adds
the one chosen as the subclass's feature with that style's ref, `subclassFightingStyle`, its book noting so as a class's
does, fighting-style-inline), with "Decide with my DM" preselected. At an Ability Score Improvement or Epic Boon it offers
every feat the hero qualifies for (SRD 5.2.1: "or another feat of your choice for which you qualify"): General and Origin
feats, Fighting Style feats with a Fighting Style feature (`hasFightingStyleFeature`: a class's, subclass's or the DM's
own feature of the name, however it's written) and Epic Boons from level 19, under a heading per category; of a feat's
prerequisites it checks "Level N+" and a Fighting Style feat's feature. Alert taken at a level-up adds the Proficiency
Bonus to Initiative, as Tough adds its Hit Points. Both are the feat's, on the panel's side of the feat line
(`isFeatNamed`): a species trait, class feature or transformation power of its name brings none and doesn't stop the
feat's (a book species' trait named Tough counted as the feat until it was the feat's alone: what it gave stays), and
import review warns about a feat of either name only. Magic Initiate's
and Skilled's own choices are reminders for the player and the DM. A feat taken there is the feature the level-up
added for it, completed by id: a species trait or class feature of its name, a transformation's power (gone when the
transformation ends), or an earlier taking of a Repeatable feat, stays beside it as it was, and another feat the sheet
holds (a feat, or the DM's boon's, background's, item's, homebrew or other entry of its name; a style as above) is
taken unless Repeatable. The engine's `addFeature` (the DM's features_add too) updates a feature of the same name, keeping where it
came from (its source name, which the DM's "Granted in play" never replaces), its recharge when the DM's features_add
gives uses without one (the default, a Long Rest, goes only to a feature that had no uses; a `recharge` given without
`uses_max` changes nothing unless features_add fills in a counted name's count for it; a level_up `new_features` entry
given `uses_max` without a recharge that the level's merge folds with entries the sheet held of its class's counted
family, Action Surge or Indomitable under any of their names or a feature of the class's named with a use count, leaves
the merged entry the recharge of the entry whose uses the merge keeps (a held entry's own, or the one another
`new_features` entry of the family was given), or, when it keeps those of an entry listed without a recharge (on that
entry, or on a held or listed one that had none), that of the first held entry of that entry's name with uses, else of
the first held with uses, and otherwise takes the default) and the uses it has spent (a number of
uses it changes is the DM's ruling, `FeatureUses.ruled`, which level-ups leave as it is and name to the DM, in the
level_up result and the dialog's notice alike, "Kept your ruling: Second Wind 4 uses" (`keptRulings`); the same number
keeps the feature growing), but never merges a feat with a species trait or class feature (`featOrTrait`; a boon's, background's or homebrew entry updates
either, so the DM's entry for an Epic Boon as a boon rewrites it; its result names the feature as a use or restore
takes it now). The sheet coming to hold the Alert or Tough feat gets what it stores for them, as a
level-up counts it (`joiningNumbers`): Alert's Proficiency Bonus on Initiative and Tough's twice-the-level Hit Points
(a boon's or other entry rewriting a trait of either name makes it the feat); a change that leaves it holding what it
held brings nothing, and nothing in the app takes them back (the DM can, with a lasting `hp_max` or an
`initiative_change`), as nothing takes the feat away: a species trait or class feature of
its name joins beside it rather than rewriting it (`featureToRewrite`; the result names the entry that stays the feat),
so its numbers stay with it and are never paid twice (see the ROADMAP for a feat a rewrite moved to a trait's source
before this). No entry rewrites a transformation's power of its name: it joins
beside it, as the level-up panel's feat does, and outlives the transformation (the result says so). update_character
keeps the AC in step after features_add (Defense); an AC set by hand (its formula says "set by the DM") stays, with a
note of what the gear and features give, even when they now give the same (it may have counted a spell), and that
armor with unknown stats gives nothing to compare; any other AC they didn't give (the app's own from before it counted
SRD magic armor) stays too, never called set by hand, and with nothing said once they give it; an armor_class in the
same call is final. That note, or an AC the check moves, is the DM's one word on the AC for the call's steps before
it: their own kept-AC warnings ("AC kept at 17: it differs from the 16 …", `isKeptAcWarning`) stay in the play log
only, and the AC spells' step after it keeps its own. A species trait or class feature the DM adds (a level_up extra
is one) is a book feat of its name
only by the feat's own words, and only when they outnumber a book part's of its name (see Provenance below): a trait's
own text that shares a sentence with the feat stays the trait's. A rewrite in the words of the feature it rewrites (a
trait or a class's printed fighting style resent as the sheet holds it, or a ruling quoting it) keeps that feature's
own ref. A use or restore by name goes to the same-named feature whose uses fit the amount; a source or source
name in parentheses after the name picks one, as the sheet shows it ("Lantern Luck (Mothkin)", "Lantern Luck (feat)"),
and a result that changed one of several with uses (by the bare name, or by one in parentheses more than one fits)
names it so and says how to name the others (`featureLabel`; the level-up summary tells two takings apart the same
way). Its
reminders name the Additional Fighting Style choice, and say a subclass feature is still to add unless the level-up
added this level's (a feature caught up from an earlier level, by its book's level, doesn't count). Items copy numbers, never text: armor
stats, bonuses and attunement travel on the inventory item, so AC works in the DM's tools and on
another device; an SRD magic armor or shield carries its compendium id and its entry's attunement but no armor
numbers: its armor and its own bonus come from the engine's table by that id (`SRD_MAGIC_ARMOR`). Accepted spells
join spell lists and area templates. A template that comes from a
spell's text is read from the spell's own text, not from a creature's stat block printed inside it (a summoning spell's
spirit or steed).

Name lookups rank this campaign's homebrew, shared homebrew, **reviewed imports** (and a book's own
rules text), the SRD, then **unreviewed imported entities** — so a thin unreviewed duplicate never
shadows an SRD stat block (`search.ts` `sourcePriority`, mirrored by the DM's `findAllowedEntry`).
The DM's lookups put a one-line "Reviewed stats: …" (plus any "Adapted for 2024" note) inside the
imported-content wrapper and say "reviewed" in the heading; `get_entry` names other entries with the same
name. `start_combat` takes AC, HP and initiative from the stat block (the SRD's or a reviewed import's)
when the DM leaves them out, and says where they came from; the battle map takes size, speeds and reach
from it (`data.reachFt` first, then the attack lines, 2014 wording included, clamped to 5–60).

**Deliberate `DM_TOOLS` changes.** The first: `start_combat` / `update_combat add` make `ac`, `hp_max` and
`initiative_bonus` optional (defaulting to the stat block; explicit numbers win; an error names what is
missing), three descriptions say "SRD or reviewed import", and `level_up` gains one sentence about
imported classes. The tools array is sent with every request, so every session in progress at the update
sends a changed prefix once: its first request rewrites the cache for the whole prefix (about $0.25–0.80
on Opus 5.5 for a 50–100K-token session) and its earlier thinking blocks are dropped by the request's
`drop_block` binding — a one-time dip in continuity, never a 400. Within every session afterwards the
array is static again (`definitions.snapshot.test.ts` pins it). Sessions started after the update with
imports get two system-prompt lines: what "reviewed" and "Adapted for 2024" mean, and that left-out
text can be read again with `get_character_sheet` / `get_entry`. Without imports the prompt is
byte-identical. The second, with Hit Point maximum adjustments: `update_character` gains `hp_max`, `hp_max_end`,
`hp.drain` and `initiative_change`, and its description and `take_rest`'s say how they work (the descriptions are sent
with every request, so sessions whose frozen prompt never mentions them learn them too; the DM instructions are
unchanged). Its schema grows to about 8,300 characters, so `update_character` alone may reach 8,500
(`definitions.test.ts`). The cost is the first one's: each session in progress rewrites its cached prefix once and
drops its earlier thinking blocks, never a 400. The third, with spell effects: `update_combat` gains the `concentrate`
action with `spell` and `rounds` (an NPC's or monster's Concentration, which the app counts down, saves for and ends),
`update_character` gains `ac_spells_add` and `ac_spells_end` (Mage Armor and Shield of Faith), the `armor_class`,
`concentration` and condition `source` describes change, and the `update_combat` and `update_character` descriptions
say how both work (sessions whose frozen prompt never mentions them learn them there; new sessions' DM instructions
also gain a sentence in the Concentration and Bonuses lines). `update_character`'s schema grows to about 8,660 characters, so it alone
may reach 8,750 (`definitions.test.ts`). The cost is the first one's: each session in progress rewrites its cached
prefix once and drops its earlier thinking blocks, never a 400.
The fourth, with companions: one new tool, `update_companion`, appended after `consult_oracle` (26 tools),
and the `start_combat` `combatants` describe now leaves out the companions kept with `update_companion` as well
as the hero. The tool's description carries every instruction, so sessions in progress learn it there (no
system note; the DM instructions are unchanged). The cost is the first one's: each session in progress rewrites
its cached prefix once and drops its earlier thinking blocks, never a 400.
The fifth, with two heroes: an optional `hero` (the hero's name) on `request_player_roll`, `update_character`,
`take_rest`, `level_up`, `transform_character` and `get_character_sheet`. With one hero it may only name that hero
(any other name is a tool error) and the DM instructions are unchanged; a session that starts with two heroes gets
instructions that say when to pass it. `update_character`'s schema grows to 8,747 characters, just under its cap
(`definitions.test.ts`), so the field's words stay as they are. The cost is the first one's: each session in
progress rewrites its cached prefix once and drops its earlier thinking blocks, never a 400.

**Provenance, export redaction, restore.** Every copy of book text onto a character (features, traits,
lineages, feats, a background's feature; the DM's words about an imported entry) carries an
`ImportedRef`: the book's title and fingerprint, the option and part, where the text sits and its hash.
The sheet text wraps each copied description whole, as one passage (cut only past `SHEET_TEXT_MAX`,
with the note outside the wrapper), so the DM's frozen prompt can be redacted whole; a wrapper left open
(its closing marker cut off) is redacted to the end of its text. A feature the DM adds under the name of
one of the book's parts or feats (`features_add`, `level_up` extras) gets the ref of the part or feat of its name
whose text holds the most of its description's 40-character runs: an imported class's or subclass's feature or a
style its Fighting Style prints (restore finds those as parts of that class or subclass), a species' trait or lineage, a background's feature (none under a name the SRD prints
too), or a book's feat, a part before a feat and the first book on a tie (two books printing the same part still
leave exports). A species trait or class feature (a level_up extra too) counts a feat's runs only where the SRD
doesn't print them (without the rules index, every run, so the book's words never leave); an entry off the trait side
is the one book feat of its name whatever its words. A rewrite keeps the rewritten feature's own ref when its text
holds at least as many of the runs. The DM's own words under such a name stay its own, so exports keep them and
restore never writes the book's text over them. A spell's notes (`spells_add`) or an item's description (`inventory_add`, `inventory_update`) that repeats
a book's spell or item (either way round: a scroll quoting a spell, notes quoting an item), whatever name it is
given, takes that entry's ref marked copied: two of those 40-character runs (the only one, in a text under 60
characters) found in one entry's own words — not in the SRD's text of any kind, whose words are anyone's to keep,
and not stock wording the books print under several names — compared with typographic quotes and dashes made plain.
A quote shorter than about 80 characters inside the DM's own words can escape (one aligned run), as can a text
written before this version. The sheet then wraps the text and exports replace it, as for the book's own item,
while the DM's own notes stay its own (the check reads the book text, joined once per rules index: about 70 ms for a
few large books, then milliseconds a call); a spell re-added without notes keeps its notes' mark. On the player's
inventory such a ref only marks the words: an SRD or homebrew item still shows its own entry. While a book is in play
(a ref on the sheet, or a book passage in the transcript), exports also replace every text field and long string of
a call the app refused, whatever the tool, as the refusal's preview quotes them, and a description or note in an
earlier call that the sheet no longer holds under that name (removed, renamed, stacked or rewritten). A memory excerpt (`search_memory`) that starts inside a quoted book passage opens its wrapper again. A `level_up` extra naming a copied feature the sheet already has (a name the SRD doesn't print)
adds no second copy (with the builder data loaded), and the result says it was kept as it is; and a call the schema
refuses quotes every text field (and any long string) by its length, never its words.
Exports and GitHub saves (`exportCampaignBundleWithReport`) replace copied descriptions — and the DM's
`level_up` / `update_character` inputs that echo them — with a placeholder sentence (the stored campaign
and transcript are never changed), then remove every wrapped passage; the download toast says what was
left out. Names stay, as titles always have. On a device that has the book, restore fills the text back
in — by option id, then by the book's fingerprint and the text's location (works before the book is
structured, or while it is switched off), then by title, then by a unique hash — only into empty or
placeholder descriptions, and writes the character as is: `updatedAt` and the campaign row don't change,
so sync sees no local edit. It runs after every load (pulls and bundle imports reload), after accepting
or enabling a book, and from the sheet.

**Packs and book data** (`docs/PACKS.md`). A `solo-dm-pack` JSON file carries entries and records;
records always import pending, invalid ones are skipped with their issues. "Download book data" (the book
page's ⋯ menu) writes one with the book's full text and review decisions, so a book moves to another of
the player's devices without structuring it again; on import the records the other device accepted are
offered with an unticked checkbox, never applied. Campaign exports and sync never import the pack module.

**Demo mode and no key**: detection, offline reading, review and packs work; starting a job or
transcribing photos refuses before anything is sent, and the Anthropic client is never created.

Invariants, checked in CI (the definition of done):

- **Unchanged without imports.** With an empty library, the builder data (the SRD object itself), the
  rules index contents, an SRD character's sheet text, the DM system prompt and the DM request bodies
  are byte-identical to before (`src/dm/requestBytes.test.ts` pins the request bytes). The sheet has
  since carried long text whole (above); a sheet whose texts are all one line and within the old
  limits reads byte for byte as before (`sheet-srd-character.md`). The DM instructions have since gained the
  "Bonuses" line (and its exceptions in the order of truth and table talk), an exact Advantage line (what the app
  applies to the hero's rolls; cover isn't Advantage), free castings and rituals beside spell slots, extra damage in a
  sheet attack's `expression`, damage to the hero passed before the Defenses line's resistances, item charges kept as
  a feature with uses, rulings that name an item, rulings kept when homebrew is off, a missed tool call made late
  and said aloud, and the Dying line's stabilization by another creature (`update_character` conditions_add "Stable",
  then 1 HP after 1d4 hours); and the Saving throws line names what every save includes (a Ring or Cloak of Protection, Aura of
  Protection), so those sheets and the prompt differ.
- **Deliberate `DM_TOOLS` changes** only (above: this release's, and the Hit Point maximum adjustments', spell
  effects', companions' and two heroes' since), each reviewed with its cost; otherwise `DM_TOOLS` equals
  `src/dm/tools/__snapshots__/dm-tools.json` (26 tools, same order).
- **No companions, no change.** A campaign without companions has no `companions` key, no `Companions:` line,
  and the same tool results, log lines, rests, fights, saves and exports as before companions.
- **One hero, no change.** A campaign with one hero has no `party` key and gets the same system prompt,
  `<game_state>`, tool results (of calls without `hero`), log lines, notices, rests, fights, saves (format 1) and
  exports as before two heroes (`src/dm/soloBytes.test.ts` pins the prompt and game state bytes).
- **Privacy.** No marker sentence of the test book appears in any exported bundle (the e2e test). Every
  copy of book text onto a character carries an `ImportedRef`; exports replace that text with a
  placeholder, and a device that has the book fills it back in.
- **Records are the only structured state.** Nothing writes structure into `libraryEntries`: their one
  writer stays `saveLibrarySource` (the importer). Un-accepting, switching a book off or deleting it
  reverts every consumer by construction.
- **Extraction stays out of play.** It never touches a DM session, transcript, system prompt or
  `Campaign.usage`; it has its own ledger (`job.usage`, `record.extraction.usage`). Every request it
  sends is built in `src/dm/libraryRequests.ts` under CLAUDE.md rule 4, and none is sent in demo mode or
  without a key.
- **Layering.** `src/test/layering.test.ts` and `src/dm/requestAudit.test.ts` pass: `src/data` never
  imports `src/dm` (except `vision.ts` → the client and `libraryRequests`), nothing outside `src/ui`
  imports it, campaign exports and sync never import the pack module, the request leaves never import
  a barrel, the game store reaches `@/data` only dynamically, and the engine stays pure.
- **No file moves** except the four builder helpers (`classFeatures`, `featureUses`, `leveling`,
  `species`) that moved from `src/ui/builder` to `src/data/options`, each leaving a one-line re-export
  shim, so `src/dm` never imports `src/ui`.
- `npm run typecheck`, `npm test`, `npm run lint` and `npm run build` are green; no
  `dangerouslySetInnerHTML`; theme tokens only.

## Content & licensing

- Bundled rules: SRD 5.2.1, CC-BY-4.0. The attribution statement (in `SRD_ATTRIBUTION`) appears in
  the Library, the README, and ATTRIBUTION.md. Our JSON is a modified (converted) form of the SRD.
- Describe the app as "compatible with fifth edition"; never use Wizards' trademarks in branding.
- Imported content is stored only in IndexedDB on the player's device. Passages the DM looks up from
  imported books are wrapped in `<imported-content>` markers in tool results, and exports / GitHub
  saves redact them (src/lib/importedContent.ts); book text copied onto a character is replaced by a
  placeholder in exports (src/storage/redact.ts) and restored on a device that has the book; the DM's
  own narration may still paraphrase them.
  GitHub sync refuses public and internal repositories.
- One tab at a time per campaign: the play screen holds a Web Lock; a second tab offers "Use this tab
  instead".
- Production builds ship a Content Security Policy: the page talks only to itself,
  api.anthropic.com, api.github.com and api.openai.com (illustrations, only with the player's key).
