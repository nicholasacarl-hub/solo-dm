/**
 * Public data shapes of the storage module (re-exported from '@/storage').
 */
import type {
  Campaign,
  CampaignSettings,
  Character,
  Clock,
  CombatState,
  HomebrewEntry,
  JournalEntry,
  LogEntry,
  Quest,
  Session,
  TranscriptMessage,
} from '@/types';

/** A hero on a save-slot card. */
export type HeroSummary = Pick<Character, 'id' | 'name' | 'species' | 'classes' | 'portrait' | 'hp' | 'xp'>;

export interface CampaignSummary {
  campaign: Campaign;
  character: HeroSummary | null;
  /** Two heroes: the other hero (seat order). Absent with one. */
  otherHeroes?: HeroSummary[];
  /** Total character level (0 when there is no character yet). */
  level: number;
}

export interface NewCampaignInput {
  name: string;
  premise: string;
  settings: CampaignSettings;
  coverEmoji?: string;
  coverColor?: string;
  /** Made for two heroes: it waits for the second (Campaign.party is []). */
  twoHeroes?: true;
}

/** A change to a session's DM transcript, saved with its campaign record: messages trimmed from the end, then added. */
export interface TranscriptChange {
  /** Delete the session's messages with seq > `seq`. */
  trimAfter?: { sessionId: string; seq: number };
  /** Then store these. */
  append?: TranscriptMessage[];
}

export interface CampaignRecords {
  campaign: Campaign;
  character: Character | null;
  /** Two heroes: the other seats' sheets, in seat order. Absent with one hero. */
  otherHeroes?: Character[];
  sessions: Session[];
  /** Transcript of the active session only. */
  transcript: TranscriptMessage[];
  log: LogEntry[];
  combat: CombatState | null;
  journal: JournalEntry[];
  quests: Quest[];
  clocks: Clock[];
  /** Campaign homebrew plus shared homebrew. */
  homebrew: HomebrewEntry[];
}

/** Everything that belongs to one campaign (the payload of a bundle). */
export interface CampaignData {
  campaign: Campaign;
  character: Character | null;
  /** Two heroes: the other seats' sheets, in seat order. Absent with one hero. */
  otherHeroes?: Character[];
  sessions: Session[];
  /** Transcripts of all sessions. */
  transcript: TranscriptMessage[];
  log: LogEntry[];
  combat: CombatState | null;
  journal: JournalEntry[];
  quests: Quest[];
  clocks: Clock[];
  /** Campaign-scoped homebrew only. */
  homebrew: HomebrewEntry[];
}

export interface CampaignBundle extends CampaignData {
  format: 'solo-dm-campaign';
  version: 1 | 2;
  exportedAt: number;
}

export interface RemoteSave {
  campaignId: string;
  name: string;
  updatedAt: number;
  path: string;
  sha: string;
}

export interface SyncReport {
  /** Ids of campaigns uploaded to GitHub. */
  pushed: string[];
  /** Ids of campaigns downloaded from GitHub (they replaced the local copy, if any). */
  pulled: string[];
  /** Ids of campaigns that needed no transfer (already in sync, or deleted on this device since the last sync). */
  skipped: string[];
  conflicts: { campaignId: string; name: string; localUpdatedAt: number; remoteUpdatedAt: number }[];
  /** Readable per-campaign problems; the rest of the sync still ran. */
  errors: string[];
}
