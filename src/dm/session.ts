/**
 * Session lifecycle and the DmController: begin / resume a session (freezing the system prompt),
 * player turns, regenerate, retry, cancel, and ending a session with a recap.
 *
 * Transcript rules (see docs/DESIGN.md): every message goes through appendTranscript and is never
 * edited. Only the END is ever trimmed — to regenerate the last response, or to set aside a player
 * turn that never got a reply (cancelled, refused or failed) before a new turn is appended. The
 * words of a turn set aside that way go to the DM again inside the next turn (unless Claude refused
 * them), so nothing the player sees in the log is silently dropped.
 */
import type { BetaMessageParam, BetaTextBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { DmStatus, GameStore } from '@/state/gameStore';
import { heroName, isAway, magicWeaponAttackLines, stampMapTold } from '@/engine';
import { loggedMoveId, turnHeroId, whoseMove } from '@/engine/whoseMove';
import { freezeAnswered, isSeqAnswered, SEEN_SEQ } from '@/lib/answered';
import { TurnRefusal, type SharedTable, type TurnRequest } from '@/state/shareStore';
import type { AppSettings, Campaign, Character, Session, SessionRequest, TranscriptMessage, UsageTotals } from '@/types';
import { AgentFailure, answerUnfinishedToolCalls, MAX_ITERATIONS, MAX_MAPPED_ITERATIONS, NOTES, runAgentLoop, type LoopResult } from './agent';
import { deps as currentDeps, type DmDeps } from './deps';
import { describeError, isAbortError, TURN_TAKEN } from './errors';
import { mapNote, mapStateLines, newSinceText } from './mapText';
import { createMockClient } from './mock';
import { battleMapsMode, illustrationMode, isModeNotice, modeNotices, modesTold, transformationsMode, type TableModes } from './modes';
import { isOoc, isXCard, parseWrapUp, partyTurnText, playerTextForModel } from './narration';
import { buildSystemPrompt, MAGIC_WEAPON_RULE } from './prompts';
import { buildGameState } from './state';
import { READ_ONLY_TOOLS } from './tools/definitions';
import {
  appRequestKind,
  endsWithSystem,
  isTurnUnanswered,
  lastDmNarration,
  lastTurnStartIndex,
  noticesAfterLastTurn,
  owesReply,
  systemNotes,
  toolsInLastResponse,
  turnWords,
} from './transcript';

// ---------------------------------------------------------------------------
// App-authored turns
// ---------------------------------------------------------------------------

export function openingRequest(sessionNumber: number): string {
  if (sessionNumber <= 1) {
    return `<app_request type="session_start" session="1">
This is the first session of the campaign. Open the adventure from the premise:
- Set the opening scene with set_scene (new_scene: true) and build on its result.
- Bring the hero into the situation through their senses, with a clear hook tied to the premise and, where you can, to their background or bonds.
- Record any named NPC, place or faction you introduce with update_journal. Start a clock for the main threat with update_clocks, and a quest or rumor with update_quest if one is clear.
- If the sheet lacks personal details (personality, backstory), you may ask about one of them briefly, out of character, at the very end.
End at a decision point.
</app_request>`;
  }
  return `<app_request type="session_start" session="${sessionNumber}">
Session ${sessionNumber} begins. Open with a short "Previously…" of two to four sentences drawn from the story so far, then resume play where the last session left off (call set_scene if the scene has changed). End at a decision point.
</app_request>`;
}

export const WRAP_UP_REQUEST = `<app_request type="session_end">
The player is ending the session now. Don't continue the story or ask the player anything.
1. First save anything not yet recorded: update_journal for new or changed NPCs, places, factions, items and rulings; update_quest for quest progress; update_clocks for threats that moved.
2. Then write exactly these two sections:

## Recap
A player-facing summary of this session in 80–200 words: second person, past tense — the key events, discoveries and choices, and where the hero stands now. Nothing the hero doesn't know.

## DM Notes
Private notes for your future self (the player won't see them): your plans, the secrets and truths behind the mysteries, NPC motives, what each active clock is building toward, loose threads, and where to pick up next session.
</app_request>`;

const NOTICE_HEADER = 'Notes from the app since your last turn (take them into account; mention them only if the story needs to):';
/** At a session start: changes made since the last session (the new prompt may reflect some of them). */
const SESSION_NOTICE_HEADER =
  'Notes from the app since the last session (the campaign notes above may already reflect some of them; take them into account, and act on any veto or table-rule change):';

export function formatNotices(notices: readonly string[], opts: { sessionStart?: boolean } = {}): string {
  return `${opts.sessionStart ? SESSION_NOTICE_HEADER : NOTICE_HEADER}\n${notices.map((n) => `- ${n}`).join('\n')}`;
}

/** Recover the individual notices from formatNotices() text. */
export function parseNotices(text: string): string[] {
  const header = [NOTICE_HEADER, SESSION_NOTICE_HEADER].find((h) => text.startsWith(h));
  if (!header) return [text.trim()].filter(Boolean);
  return text
    .slice(header.length)
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
}

/** Opens the one-time note for a session whose frozen prompt predates the app counting a magic weapon's +N. */
export const MAGIC_WEAPONS_NOTE = 'App update, magic weapons:';

export function isMagicWeaponsNote(text: string): boolean {
  return text.startsWith(MAGIC_WEAPONS_NOTE);
}

/**
 * The one-time note for a session started before the app counted a magic weapon's +N: its frozen prompt lacks
 * MAGIC_WEAPON_RULE, so its Bonuses rule leaves that +N to the DM and its sheet's attack lines leave it out. Given once
 * a sheet attack counts one (`lines`: magicWeaponAttackLines) and no earlier note of this session (`notes`) gave it.
 */
export function magicWeaponsNote(systemPrompt: string, notes: readonly string[], lines: readonly string[]): string | null {
  if (!lines.length || systemPrompt.includes(MAGIC_WEAPON_RULE) || notes.some(isMagicWeaponsNote)) return null;
  return `${MAGIC_WEAPONS_NOTE} the app now adds a magic weapon's +N to the attack and damage rolls of the hero's sheet attack of the same weapon while it is equipped or attuned, so the attack lines of the sheet in your instructions leave it out. Now: ${lines.join('; ')}. Don't fold that +N into the dc or add it to a damage expression built on these numbers; the roll result names it, with the total without it for an attack made with another weapon of its kind.`;
}

/** Opens the app note that brings the DM up to date with map moves made after the message it answers (D6). */
export const LATE_MOVES_NOTE = 'The player moved on the battle map after sending the message you are answering. The map now:';

function isLateMovesNote(text: string): boolean {
  return text.startsWith(LATE_MOVES_NOTE);
}

const UNANSWERED_OPEN = '<unanswered_turn>';
const UNANSWERED_CLOSE = '</unanswered_turn>';
const UNANSWERED_NOTE =
  'The player sent this before their message below, but your reply was stopped (or failed) before you answered it. Take both into account; where they disagree, the newer message wins.';

/** The words of turns that never got a reply, carried into the next turn (oldest first). */
export function unansweredBlock(messages: readonly string[]): string {
  return `${UNANSWERED_OPEN}\n${UNANSWERED_NOTE}\n\n${messages.join('\n\n')}\n${UNANSWERED_CLOSE}`;
}

/** Unwrap an unansweredBlock() back into its messages (plain words come back as they are). */
export function unansweredMessages(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith(UNANSWERED_OPEN) || !trimmed.endsWith(UNANSWERED_CLOSE)) return [trimmed].filter(Boolean);
  let inner = trimmed.slice(UNANSWERED_OPEN.length, -UNANSWERED_CLOSE.length).trim();
  if (inner.startsWith(UNANSWERED_NOTE)) inner = inner.slice(UNANSWERED_NOTE.length).trim();
  return inner ? [inner] : [];
}

const NO_RECAP = 'The session ended before the DM wrote a recap.';

const zeroUsage = (): UsageTotals => ({
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estimatedCostUsd: 0,
});

/** A shared campaign's request settings, frozen on its session when it starts: this device's at that moment (B1). */
function frozenRequest(settings: AppSettings): SessionRequest {
  const { model, effort, thinkingDisplay, cacheTtl, useFallbacks } = settings;
  return { model, effort, thinkingDisplay, cacheTtl, useFallbacks };
}

const BUSY = 'The DM is still working on the last turn. Wait for it to finish, or press Stop.';

const IDLE: Partial<DmStatus> = { phase: 'idle', activity: null, error: null, retryable: false };

/** Shared campaigns (S16): the status while the turn is taken, and while the move is published. */
const TAKING_TURN = 'Checking GitHub for the latest move…';
const SAVING_FOR_BOTH = 'Saving for both players…';

/** The turn of a run that isn't a player's message or the X-card (a session start, Retry, Regenerate, the recap). */
const OTHER_TURN: TurnRequest = { kind: 'other', hero: null, words: '' };

/** How long a new request waits for a stopped run to unwind before reporting BUSY. */
const SETTLE_TIMEOUT_MS = 10_000;

type GameStoreLog = ReturnType<DmDeps['store']>['log'];

// ---------------------------------------------------------------------------
// The controller
// ---------------------------------------------------------------------------

type Operation = (signal: AbortSignal) => Promise<void>;

interface Failure {
  retry: Operation;
  /** Log entries to remove before retrying: the error itself and any partial narration. */
  logIds: string[];
}

/** Don't hold up a new session for long if the library is slow to read. */
const SOURCE_NAMES_TIMEOUT_MS = 5000;

/** The imported books switched on in the player's Library (the DM searches them), for the prompt. */
async function libraryImports(d: DmDeps): Promise<{ id: string; name: string }[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), SOURCE_NAMES_TIMEOUT_MS);
  });
  try {
    return (await Promise.race([d.libraryImports(), timeout])) ?? [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Two heroes: the hero whose player sends `words` (by id, else the hero in focus, else the first); null with one hero
 * and for the X-card, which speaks for the table. An away hero can't speak. Shared campaigns: only a hero played on
 * this device speaks (another's id is refused with S1, and the fallbacks skip it); with none, the words speak for the
 * table.
 */
function speakingHero(store: GameStore, heroId: string | undefined, words: string, table: SharedTable | null): Character | null {
  if (store.party.length < 2 || isXCard(words)) return null;
  const here = (h: Character) => table === null || table.playsHere(h.id);
  const asked = store.party.find((h) => h.id === heroId);
  if (asked && table && !here(asked)) throw new TurnRefusal(playedOnOtherDevice(store, asked, table));
  const hero = asked ?? store.party.find((h) => h.id === store.character?.id && here(h)) ?? store.party.find(here);
  if (!hero) return null;
  const name = heroName(hero);
  if (isAway(store.campaign, hero.id)) throw new Error(`${name} is away: bring ${name} back in the Party section first.`);
  return hero;
}

/** S1: "Rook is played on the other device. Speak as Ash, or turn on Both here." (Ash: this device's seat). */
function playedOnOtherDevice(store: GameStore, hero: Character, table: SharedTable): string {
  const mine = store.party.find((h) => h.id === table.seat) ?? store.party.find((h) => table.playsHere(h.id));
  const lead = `${heroName(hero)} is played on the other device.`;
  return mine ? `${lead} Speak as ${heroName(mine)}, or turn on Both here.` : lead;
}

/** Whose move after this one (head.next): the fight's turn, else the log's, never an away or dead hero (A9). */
function nextMove(s: GameStore): string | null {
  if (!s.campaign) return null;
  const logged = loggedMoveId(s.log, s.party, isOoc);
  return whoseMove(s.party, s.campaign.party, turnHeroId(s.combat), logged)?.hero.id ?? null;
}

/** The run in progress: its abort switch, and a promise that settles once it has fully unwound. */
interface CurrentRun {
  controller: AbortController;
  done: Promise<void>;
}

export class DmSessionController {
  private busy = false;
  private current: CurrentRun | null = null;
  private failure: Failure | null = null;

  constructor(private readonly getDeps: () => DmDeps = currentDeps) {}

  private get d(): DmDeps {
    return this.getDeps();
  }

  isBusy(): boolean {
    return this.busy;
  }

  // -- running operations ----------------------------------------------------

  /**
   * Run one operation at a time. The phase reads busy for the whole run, and the final status
   * ('idle' or 'error') is published only after the run has fully unwound and `busy` is false, so a
   * caller that waits for the DM to go idle (the X-card, Send right after Stop) can always start
   * the next turn.
   *
   * Shared campaigns (B2): a run this device can't start is refused before anything changes; the run takes the turn
   * first and, once it holds it, publishes the move and releases the turn as it ends, failed or stopped too, unless
   * another device took the turn (TURN_TAKEN: nothing of the run is kept or published). A refusal reaches the caller.
   */
  private async run(op: Operation, retry: Operation, turn: TurnRequest = OTHER_TURN): Promise<void> {
    await this.settleStopped();
    if (this.busy) throw new Error(BUSY);
    const table = this.d.shared?.() ?? null;
    const why = table?.cannotRun({ xCard: turn.kind === 'xcard' }) ?? null;
    if (why) throw new TurnRefusal(why);
    this.busy = true;
    const controller = new AbortController();
    let unwound!: () => void;
    const done = new Promise<void>((resolve) => {
      unwound = resolve;
    });
    this.current = { controller, done };
    // Busy from the first moment: never 'idle' (or a stale 'error') while a run is in progress.
    this.d.store().setDmStatus({ phase: 'thinking', activity: table ? TAKING_TURN : null, error: null, retryable: false });
    let status: Partial<DmStatus> | null = null;
    let refused: TurnRefusal | null = null;
    let took = false;
    try {
      if (table) {
        await table.take(turn, controller.signal);
        took = true;
        this.d.store().setDmStatus({ activity: null });
      }
      await op(controller.signal);
      this.failure = null;
      status = IDLE;
    } catch (err) {
      if (err instanceof TurnRefusal) {
        refused = err;
        status = IDLE;
      } else if (controller.signal.aborted || isAbortError(err)) status = IDLE;
      else status = await this.recordFailure(err, retry, table);
    } finally {
      // Never waits on the run itself: finish() returns 'lost' at once while a lost turn's listeners run (A10).
      if (table && took && controller.signal.reason !== TURN_TAKEN) {
        this.d.store().setDmStatus({ activity: SAVING_FOR_BOTH });
        const s = this.d.store();
        await table.finish(nextMove(s)).catch((e: unknown) => console.error('[dm] finish', e));
      }
      this.busy = false;
      if (this.current?.controller === controller) this.current = null;
      if (status) this.d.store().setDmStatus(status);
      unwound();
    }
    if (refused) throw refused;
  }

  /**
   * Wait for a run the player stopped to finish unwinding (it saves what it streamed first). Bounded,
   * in case the run waits on something that can't be aborted: the caller then reports BUSY as before.
   */
  private async settleStopped(): Promise<void> {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    while (this.busy && this.current?.controller.signal.aborted) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.current.done, new Promise<void>((resolve) => (timer = setTimeout(resolve, left)))]);
      clearTimeout(timer);
    }
  }

  /**
   * Log the failure (with Retry) and return the status to publish once the run has unwound. Shared campaigns: the
   * entry, which both players read, says whose device failed (S15); this device's status bar shows the error alone.
   */
  private async recordFailure(err: unknown, retry: Operation, table: SharedTable | null = null): Promise<Partial<DmStatus>> {
    const cause = err instanceof AgentFailure ? err.error : err;
    const partial = err instanceof AgentFailure ? err.partialLogIds : [];
    const friendly = describeError(cause);
    const store = this.d.store();
    const logIds = [...partial];
    const seated = table ? store.party.find((h) => h.id === table.seat) : undefined;
    const text = seated ? `On ${heroName(seated)}'s device: ${friendly.text}` : friendly.text;
    try {
      if (store.campaign) logIds.push((await store.appendLog({ kind: 'error', text, retryable: friendly.retryable })).id);
    } catch {
      // The status bar still shows the error.
    }
    this.failure = { retry, logIds };
    return { phase: 'error', activity: null, error: friendly.text, retryable: friendly.retryable };
  }

  private loop(signal: AbortSignal, mode: 'play' | 'ending' = 'play', waitingText?: string): Promise<LoopResult> {
    const d = this.d;
    // A shared run never uses the demo DM, not even for the X-card (B1).
    const client = d.settings().mockMode && !d.shared?.() ? createMockClient(d) : d.client();
    // A mapped round moves every creature before it acts: more requests while the fight is on a battle map (D52).
    // Read before every request, so a map set up mid-turn raises the cap; it never drops within a run, so the DM
    // still gets to narrate after end_combat or update_map remove late in a long enemy phase.
    let cap = MAX_ITERATIONS;
    const maxIterations = () => {
      const combat = d.store().combat;
      cap = Math.max(cap, combat?.active && combat.map ? MAX_MAPPED_ITERATIONS : MAX_ITERATIONS);
      return cap;
    };
    return runAgentLoop(d, { client, signal, mode, waitingText, maxIterations });
  }

  // -- transcript upkeep -------------------------------------------------------

  /**
   * Make the transcript ready for a new turn: answer tool calls left hanging by a closed tab, and
   * set aside a turn that never got a reply (trimming from the end and putting its notices back
   * ahead of any queued since, in the same write, so the DM hears them in the order they happened
   * and a tab closed in between can't lose them). Returns the words of a set-aside player turn, to
   * send again inside the next turn — unless Claude refused them (the player was asked to rephrase).
   * An unanswered session opening is kept, so the DM still opens the session; only app notes after
   * it are set aside (a user turn can't follow a system message) and put back for the next turn.
   */
  private async prepareForNewTurn(): Promise<string[]> {
    await answerUnfinishedToolCalls(this.d);
    const store = this.d.store();
    const transcript = store.transcript;
    if (!isTurnUnanswered(transcript)) {
      await this.setAsideTrailingNotes();
      return [];
    }
    const start = lastTurnStartIndex(transcript);
    const kind = appRequestKind(transcript[start].param);
    // A late-moves note isn't queued again: the next <game_state> reports those moves itself.
    const notices = noticesAfterLastTurn(transcript).flatMap(parseNotices).filter((n) => !isLateMovesNote(n));
    if (kind === 'session_start') {
      if (!endsWithSystem(transcript)) return [];
      await store.truncateTranscriptAfter(transcript[start].seq, { putBack: notices });
      return [];
    }
    const carried = kind === null && !this.lastTurnRefused() ? turnWords(transcript[start].param).flatMap(unansweredMessages) : [];
    await store.truncateTranscriptAfter(transcript[start].seq - 1, { putBack: notices });
    return carried;
  }

  /**
   * A user turn can't follow a system message. After a turn the DM has answered, the only one that can trail is a
   * late-moves note whose request then failed mid-turn: set it aside (the next <game_state> reports those moves).
   */
  private async setAsideTrailingNotes(): Promise<void> {
    const store = this.d.store();
    const transcript = store.transcript;
    if (!endsWithSystem(transcript)) return;
    let last = transcript.length - 1;
    while (last >= 0 && transcript[last].param.role === 'system') last--;
    if (last < 0) return;
    const notices = systemNotes(transcript.slice(last + 1)).flatMap(parseNotices).filter((n) => !isLateMovesNote(n));
    await store.truncateTranscriptAfter(transcript[last].seq, { putBack: notices });
  }

  /**
   * Before the DM answers the transcript as it stands (Retry, a resumed opening, Regenerate), the player may have
   * moved the hero since the message it answers was sent (moving is allowed after a failed request or a reply). Those
   * moves and a stop go to the DM in an appended app note, stamped with its seq, so they are never lost — not even
   * when the DM then ends the turn (D6, D48). Moves a message in the transcript already carries are left to it.
   */
  private async reportLateMapMoves(): Promise<void> {
    const store = this.d.store();
    const combat = store.combat;
    const transcript = store.transcript;
    if (!combat?.active || !combat.map || !owesReply(transcript)) return;
    const carried = (seq: number) => seq === SEEN_SEQ || transcript.some((m) => m.seq === seq);
    if (!newSinceText(combat, store.character, carried)) return;
    const note = await this.appendSystemNote([LATE_MOVES_NOTE, ...mapStateLines(combat, store.character, carried)].join('\n'));
    if (!note) return;
    try {
      await store.updateCombat((c) => stampMapTold(c, note.seq, carried));
    } catch (err) {
      // Best effort: unstamped, they are reported again with the next turn.
      console.warn("[dm] Couldn't mark the map moves as reported:", err);
    }
  }

  /**
   * Append an app note as a system message. A system message must follow a user message, not another system message,
   * so a note still trailing the last user message (it was never answered: its request failed) is folded into one
   * message with the new one — trimmed from the end and appended again in one write, as one text block each; nothing
   * before it changes.
   */
  private async appendSystemNote(text: string): Promise<TranscriptMessage | undefined> {
    const store = this.d.store();
    const transcript = store.transcript;
    let last = transcript.length - 1;
    while (last >= 0 && transcript[last].param.role === 'system') last--;
    const trailing = last >= 0 ? systemNotes(transcript.slice(last + 1)) : [];
    if (trailing.length === 0) return (await store.appendTranscript([{ role: 'system', content: text }]))[0];
    const content: BetaTextBlockParam[] = [...trailing, text].map((t) => ({ type: 'text', text: t }));
    // Trimmed and appended in one write: a tab closed in between can't lose the notes being folded in.
    return (await store.appendTranscript([{ role: 'system', content }], { trimAfter: transcript[last].seq }))[0];
  }

  /** Log entries of the active session since its last player message (or since it started). */
  private logSinceLastTurn(): GameStoreLog {
    const store = this.d.store();
    const sessionId = store.activeSession?.id;
    const log = store.log;
    let i = log.length - 1;
    while (i >= 0 && !(log[i].sessionId === sessionId && (log[i].kind === 'player' || log[i].kind === 'session'))) i--;
    return log.slice(i + 1).filter((e) => e.sessionId === sessionId);
  }

  /** Claude refused the latest turn: its words were set aside for the player to rephrase. */
  private lastTurnRefused(): boolean {
    return this.logSinceLastTurn().some((e) => e.kind === 'system' && e.text === NOTES.refusedTurn);
  }

  /** The player stopped the DM's reply mid-stream since their last message. */
  private stoppedSinceLastTurn(): boolean {
    return this.logSinceLastTurn().some((e) => e.kind === 'system' && e.text === NOTES.stopped);
  }

  /**
   * The transformations and battle-maps rules and the illustrations setting as they stand now. A shared campaign's
   * pictures are always off ('shared', B6), so its mode never changes and no illustrations note is sent in one.
   */
  private currentModes(campaign: Campaign): TableModes {
    return {
      transformations: transformationsMode(campaign.settings),
      illustrations: this.d.shared?.() ? 'shared' : illustrationMode(this.d.settings(), this.d.images.available),
      battleMaps: battleMapsMode(campaign.settings),
    };
  }

  /** Has the DM answered the user message `seq` (it exists and an assistant message follows it)? */
  private answered(seq: number): boolean {
    return isSeqAnswered(this.d.store().transcript, seq);
  }

  /**
   * Mark the player's map moves (and a pending stop) that `<game_state>` just reported with the seq of the message
   * that carried them (D48, D68). They count as seen once the DM replies to it; a turn that fails and is set aside
   * leaves the stamp pointing at a message that no longer exists, so they are reported and stamped again.
   */
  private async stampMapMoves(seq: number): Promise<void> {
    const store = this.d.store();
    if (!store.combat?.map) return;
    try {
      await store.updateCombat((c) => stampMapTold(c, seq, (s) => this.answered(s)));
    } catch (err) {
      // Best effort: an unstamped move is simply reported again with the next turn.
      console.warn("[dm] Couldn't mark the map moves as reported:", err);
    }
  }

  /**
   * Before a session ends: the map moves and the stop the DM has answered stay seen (D48). Their stamps are seqs of
   * this session's transcript, which restarts with the next session, so they are frozen as seen for good.
   */
  private async freezeMapSeen(): Promise<void> {
    const store = this.d.store();
    if (!store.combat?.map) return;
    try {
      await store.updateCombat((c) => freezeAnswered(c, (seq) => this.answered(seq)));
    } catch (err) {
      // Best effort: the next session then reports them again.
      console.warn("[dm] Couldn't keep the map moves marked as seen:", err);
    }
  }

  /**
   * Before the DM answers the transcript as it stands (Retry, a resumed opening, Regenerate): the one-time magic
   * weapons note, when the turn it answers went without it (sent before the update, or before a +N counted). It goes
   * before the late-moves note, whose seq stamps the moves, so that note is written last (a fold would keep its seq
   * anyway: the store numbers the folded message from the trim).
   */
  private async reportMagicWeapons(): Promise<void> {
    if (!owesReply(this.d.store().transcript)) return;
    for (const note of this.magicWeaponsNotes()) await this.appendSystemNote(note);
  }

  /** The one-time magic weapons note, for a session whose frozen prompt predates the app counting their +N. */
  private magicWeaponsNotes(): string[] {
    const store = this.d.store();
    const session = store.activeSession;
    if (!session || !store.character) return [];
    const notes = systemNotes(store.transcript).flatMap(parseNotices);
    const note = magicWeaponsNote(session.systemPrompt, notes, magicWeaponAttackLines(store.character));
    return note ? [note] : [];
  }

  /** Notes for the modes that changed since the DM was last told (by the frozen prompt or a note). */
  private modeChangeNotices(campaign: Campaign): string[] {
    const store = this.d.store();
    const session = store.activeSession;
    if (!session) return [];
    const told = modesTold(session.systemPrompt, systemNotes(store.transcript).flatMap(parseNotices));
    return modeNotices(told, this.currentModes(campaign));
  }

  /**
   * Append a turn: the <game_state> block, the words of any turn that never got a reply, the new
   * words, then the pending app notices (plus `extraNotices`, plus a note for any table mode that
   * changed) as a system message. A mode note put back from a set-aside turn is replaced by a
   * fresh one, so the DM never gets a stale or duplicate one.
   */
  private async appendTurn(
    text: string,
    playerText: string,
    withNotices: boolean,
    opts: { carried?: readonly string[]; extraNotices?: readonly string[]; sessionStart?: boolean } = {},
  ): Promise<void> {
    const store = this.d.store();
    const campaign = store.campaign;
    if (!campaign) throw new Error('No campaign is loaded.');
    const carried = opts.carried ?? [];
    const gameState = buildGameState({
      campaign,
      character: store.character,
      combat: store.combat,
      clocks: store.clocks,
      journal: store.journal,
      playerText: [...carried, playerText].filter(Boolean).join('\n'),
      previousNarration: lastDmNarration(store.transcript),
      answered: (seq) => this.answered(seq),
      heroes: store.party,
    });
    const content: BetaTextBlockParam[] = [{ type: 'text', text: gameState }];
    if (carried.length > 0) content.push({ type: 'text', text: unansweredBlock(carried) });
    content.push({ type: 'text', text });
    const messages: BetaMessageParam[] = [{ role: 'user', content }];
    const pending = withNotices ? store.takeDmNotices().filter((n) => !isModeNotice(n) && !isMagicWeaponsNote(n)) : [];
    const notices = [...pending, ...(opts.extraNotices ?? []), ...this.modeChangeNotices(campaign), ...this.magicWeaponsNotes()];
    if (notices.length > 0) messages.push({ role: 'system', content: formatNotices(notices, { sessionStart: opts.sessionStart }) });
    const appended = await store.appendTranscript(messages);
    if (appended[0]) await this.stampMapMoves(appended[0].seq);
  }

  // -- sessions ----------------------------------------------------------------

  private async startSession(signal: AbortSignal): Promise<void> {
    const d = this.d;
    d.store().setDmStatus({ phase: 'starting', activity: 'Preparing the session…', error: null, retryable: false });
    const campaign = d.store().campaign;
    if (!campaign) throw new Error('No campaign is loaded.');
    const imports = await libraryImports(d);
    if (signal.aborted) return;
    const s = d.store();
    const current = s.campaign ?? campaign;
    const number = current.sessionCount + 1;
    // Shared campaigns freeze the request settings on the session, so both devices send the same bytes (B1).
    const table = d.shared?.() ?? null;
    const request = table ? frozenRequest(d.settings()) : null;
    const systemPrompt = buildSystemPrompt({
      campaign: current,
      character: s.character,
      sessions: s.sessions,
      sessionNumber: number,
      quests: s.quests,
      journal: s.journal,
      clocks: s.clocks,
      homebrew: s.homebrew,
      combat: s.combat,
      librarySources: imports,
      illustrations: this.currentModes(current).illustrations,
      heroes: s.party,
      shared: table !== null,
    });
    const session: Session = {
      id: d.newId(),
      campaignId: campaign.id,
      number,
      status: 'active',
      model: request ? request.model : d.settings().model,
      systemPrompt,
      startedAt: d.now(),
      endedAt: null,
      recap: null,
      dmNotes: null,
      usage: zeroUsage(),
      contextTokens: 0,
      ...(request ? { request } : {}),
    };
    await d.store().startSession(session);
    await d.store().appendLog({ kind: 'session', event: 'start', sessionNumber: number });
    // Pending notices go with the opening: the new prompt doesn't reflect all of them (a homebrew
    // veto, for one, leaves the entry listed as in play until the DM retires it).
    await this.appendTurn(openingRequest(number), '', true, { sessionStart: true });
    await this.loop(signal, 'play', number === 1 ? 'The DM is setting the scene…' : 'The DM is recalling the story so far…');
  }

  async beginOrResume(opts: { arrival?: boolean } = {}): Promise<void> {
    const store = this.d.store();
    if (!store.campaign) throw new Error('No campaign is loaded.');
    await this.settleStopped();
    if (this.busy) return;
    // A shared campaign never starts a session or answers anything on arrival: the other device may hold the turn.
    const table = this.d.shared?.() ?? null;
    if (table && opts.arrival) return this.recoverTurn(table);
    // An active session needs nothing — unless its opening never got a reply (the page reloaded or
    // the table closed mid-opening). Other unanswered turns wait for Retry or the player's next words.
    if (store.activeSession && !this.openingUnanswered()) return;
    const op: Operation = async (signal) => {
      if (this.d.store().activeSession) await this.respondToTranscript(signal);
      else await this.startSession(signal);
    };
    await this.run(op, op);
  }

  /** Arriving at a shared table: finish this device's own unfinished turn (a closed tab or a crash), nothing else. */
  private async recoverTurn(table: SharedTable): Promise<void> {
    if (!table.holds()) return;
    const transcript = this.d.store().transcript;
    if (table.cannotRun({ xCard: false }) !== null || !owesReply(transcript) || this.lastTurnRefused()) {
      await table.finish(nextMove(this.d.store()));
      return;
    }
    const op: Operation = (signal) => this.respondToTranscript(signal);
    await this.run(op, op); // take() returns at once: this device holds the turn
  }

  async sendPlayerMessage(text: string, heroId?: string, opts: { first?: () => Promise<void> } = {}): Promise<void> {
    const words = text.trim();
    if (!words) return;
    if (!this.d.store().campaign) throw new Error('No campaign is loaded.');
    const hero = speakingHero(this.d.store(), heroId, words, this.d.shared?.() ?? null);
    // Shared campaigns: the turn this run takes (the X-card's carries no words). Unused otherwise.
    const xCard = isXCard(words);
    const turn: TurnRequest = { kind: xCard ? 'xcard' : 'message', hero: hero?.id ?? null, words: xCard ? '' : words };
    await this.run(
      async (signal) => {
        await opts.first?.();
        if (!this.d.store().activeSession) {
          await this.startSession(signal);
          if (signal.aborted) return;
        }
        const carried = await this.prepareForNewTurn();
        const stopped = this.stoppedSinceLastTurn();
        // The hero's map moves this turn ride on the player's bubble (D51), from the same unseen items as <game_state>.
        const store = this.d.store();
        const note = mapNote(store.combat, store.character, (seq) => this.answered(seq));
        await store.appendLog({ kind: 'player', text: words, ...(hero ? { characterId: hero.id } : {}), ...(note ? { mapNote: note } : {}) });
        await this.appendTurn(hero ? partyTurnText(heroName(hero), playerTextForModel(words)) : playerTextForModel(words), words, true, {
          carried,
          extraNotices: stopped ? [NOTES.stoppedNotice] : [],
        });
        await this.loop(signal);
      },
      (signal) => this.respondToTranscript(signal),
      turn,
    );
  }

  /** True when the active session's opening request is still waiting for the DM's first reply. */
  private openingUnanswered(): boolean {
    const transcript = this.d.store().transcript;
    if (!isTurnUnanswered(transcript) || !owesReply(transcript)) return false;
    const start = lastTurnStartIndex(transcript);
    return start >= 0 && appRequestKind(transcript[start].param) === 'session_start';
  }

  /** Run the DM against the transcript as it stands (retry after a failure or a reload). */
  private async respondToTranscript(signal: AbortSignal): Promise<void> {
    const transcript = this.d.store().transcript;
    const start = lastTurnStartIndex(transcript);
    if (start >= 0 && appRequestKind(transcript[start].param) === 'session_end') {
      await this.finishEnding(signal);
      return;
    }
    // Tool calls left hanging get their results first: a note can't sit between a call and its result.
    await answerUnfinishedToolCalls(this.d);
    await this.reportMagicWeapons();
    await this.reportLateMapMoves();
    await this.loop(signal);
  }

  async retry(): Promise<void> {
    await this.settleStopped();
    if (this.busy) throw new Error(BUSY);
    if (this.d.shared?.()) return this.retryShared();
    const store = this.d.store();
    const failure = this.failure;
    if (failure) {
      this.failure = null;
      if (failure.logIds.length) await store.removeLog(failure.logIds);
      await this.run(failure.retry, failure.retry);
      return;
    }
    // No failure in memory (e.g. after a reload): answer the transcript if the DM owes a reply.
    if (!store.activeSession) {
      await this.beginOrResume();
      return;
    }
    if (!owesReply(store.transcript)) return;
    await this.removeStaleError();
    const op: Operation = (signal) => this.respondToTranscript(signal);
    await this.run(op, op);
  }

  /**
   * Retry at a shared table (B4): all of it runs inside one turn, so the log removals come after the take (a write
   * before it would race the turn). The failure in memory counts only while its error entry is still the session's
   * newest log entry; otherwise the other device has moved since, and the transcript decides, as after a reload.
   */
  private async retryShared(): Promise<void> {
    const failure = this.failure;
    const startOrAnswer: Operation = async (signal) => {
      if (this.d.store().activeSession) await this.respondToTranscript(signal);
      else await this.startSession(signal);
    };
    let again: Operation = (signal) => this.respondToTranscript(signal);
    const op: Operation = async (signal) => {
      const store = this.d.store();
      if (failure && this.isNewestEntry(failure.logIds.at(-1))) {
        if (failure.logIds.length) await store.removeLog(failure.logIds);
        again = failure.retry;
        await failure.retry(signal);
        return;
      }
      if (!store.activeSession) {
        again = startOrAnswer;
        await startOrAnswer(signal);
        return;
      }
      if (!owesReply(store.transcript)) return;
      await this.removeStaleError();
      await this.respondToTranscript(signal);
    };
    await this.run(op, (signal) => again(signal));
  }

  /** Is `id` the newest log entry of the active session (or of the campaign between sessions)? */
  private isNewestEntry(id: string | undefined): boolean {
    const store = this.d.store();
    const sessionId = store.activeSession?.id ?? null;
    return id !== undefined && store.log.findLast((e) => e.sessionId === sessionId)?.id === id;
  }

  /** Retry without a failure in memory: the session's error entry goes when it is newer than any words. */
  private async removeStaleError(): Promise<void> {
    const store = this.d.store();
    const staleError = [...store.log].reverse().find((e) => e.sessionId === store.activeSession?.id && (e.kind === 'error' || e.kind === 'dm' || e.kind === 'player'));
    if (staleError?.kind === 'error') await store.removeLog([staleError.id]);
  }

  /** Why the last DM response can't be regenerated right now, or null when it can. */
  regenerateProblem(): string | null {
    if (this.busy) return BUSY;
    const store = this.d.store();
    if (!store.activeSession) return 'There is no session in progress to regenerate.';
    const transcript = store.transcript;
    const start = lastTurnStartIndex(transcript);
    if (start < 0 || !transcript.slice(start + 1).some((m) => m.param.role === 'assistant')) {
      return "There's no DM response to regenerate yet.";
    }
    if (appRequestKind(transcript[start].param) === 'session_end') return "The session recap can't be regenerated.";
    const changing = [...new Set(toolsInLastResponse(transcript).filter((name) => !READ_ONLY_TOOLS.has(name)))];
    if (changing.length > 0) {
      return `Can't regenerate this response: the DM already changed the game in it (${changing.join(', ')}), and those results stand. Continue the story instead.`;
    }
    return null;
  }

  async regenerate(): Promise<void> {
    await this.settleStopped();
    const problem = this.regenerateProblem();
    if (problem) throw new Error(problem);
    const store = this.d.store();
    const session = store.activeSession;
    if (!session) return;
    const transcript = store.transcript;
    const start = lastTurnStartIndex(transcript);
    const kind = appRequestKind(transcript[start].param);
    let keep = start;
    while (transcript[keep + 1]?.param.role === 'system') keep++;
    const keepSeq = transcript[keep].seq;
    const anchorKind = kind === 'session_start' ? 'session' : 'player';
    this.failure = null;
    await this.run(
      async (signal) => {
        await this.d.store().truncateTranscriptAfter(keepSeq);
        await this.removeLogAfterLast(anchorKind, session.id);
        await this.reportMagicWeapons();
        await this.reportLateMapMoves();
        await this.loop(signal);
      },
      (signal) => this.respondToTranscript(signal),
    );
  }

  /** Remove the display-log entries of the response being regenerated. */
  private async removeLogAfterLast(anchorKind: 'player' | 'session', sessionId: string): Promise<void> {
    const log = this.d.store().log;
    let anchor = -1;
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].sessionId === sessionId && log[i].kind === anchorKind) {
        anchor = i;
        break;
      }
    }
    if (anchor < 0) return;
    const ids = log.slice(anchor + 1).filter((e) => e.sessionId === sessionId).map((e) => e.id);
    if (ids.length) await this.d.store().removeLog(ids);
  }

  /**
   * Stop the run in progress. The status stays busy ("Stopping…") until the run has unwound — it
   * saves what it streamed first — and run() then publishes 'idle'; a send made meanwhile waits for
   * it instead of failing.
   */
  cancel(): void {
    this.current?.controller.abort();
    const store = this.d.store();
    const pending = store.interaction;
    if (pending) store.cancelInteraction(pending.id, 'cancelled');
    if (this.busy) store.setDmStatus({ activity: 'Stopping…' });
  }

  /** Shared campaigns: another device took the turn. Stop the run; nothing of it is kept or published. */
  abandonTurn(): void {
    this.current?.controller.abort(TURN_TAKEN);
    const store = this.d.store();
    const pending = store.interaction;
    if (pending) store.cancelInteraction(pending.id, 'cancelled');
  }

  async endSession(): Promise<void> {
    await this.settleStopped();
    if (this.busy) throw new Error(BUSY);
    if (!this.d.store().activeSession) return;
    this.failure = null;
    await this.run(
      async (signal) => {
        await this.prepareForNewTurn();
        // Before the wrap-up: anything first reported in it (the DM is told not to act on it) stays unseen and is
        // reported again in the next session.
        await this.freezeMapSeen();
        const store = this.d.store();
        if (!store.transcript.some((m) => m.param.role === 'assistant')) {
          // Nothing was played in this session: close it without a recap.
          await this.closeSession(null, null);
          return;
        }
        store.setDmStatus({ phase: 'ending-session', activity: 'The DM is wrapping up the session…', error: null, retryable: false });
        await this.appendTurn(WRAP_UP_REQUEST, '', true);
        await this.finishEnding(signal);
      },
      (signal) => this.finishEnding(signal),
    );
  }

  private async finishEnding(signal: AbortSignal): Promise<void> {
    const result = await this.loop(signal, 'ending', 'The DM is writing the session recap…');
    if (result.outcome === 'cancelled' || signal.aborted) return;
    // All of the DM's text since the wrap-up request: the recap may come before its last tool calls.
    const { recap, dmNotes } = parseWrapUp(lastDmNarration(this.d.store().transcript) || result.finalText);
    await this.closeSession(recap || NO_RECAP, dmNotes);
  }

  private async closeSession(recap: string | null, dmNotes: string | null): Promise<void> {
    const store = this.d.store();
    const session = store.activeSession;
    if (!session) return;
    if (recap) await store.appendLog({ kind: 'recap', sessionNumber: session.number, text: recap });
    await store.appendLog({ kind: 'session', event: 'end', sessionNumber: session.number });
    await this.d.store().endActiveSession({ recap, dmNotes });
  }
}
