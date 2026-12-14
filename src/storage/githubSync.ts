/**
 * Optional cloud saves in the player's own PRIVATE GitHub repository (REST contents API).
 * Each campaign is one file, {path}/{campaignId}.solodm.json. Public repositories are refused by
 * every operation, because save files contain the player's story and notes.
 */
import { heroIds } from '@/engine/party';
import type { Campaign, GithubSyncSettings, SharedRepoSettings } from '@/types';
import {
  BUNDLE_EXTENSION,
  BUNDLE_FORMAT,
  exportCampaignBundle,
  importBundle,
  parseCampaignBundle,
  serializeBundle,
} from './backup';
import { db } from './db';
import { SHARED_CAMPAIGN_ERROR, isSharedCampaign, sharedCampaignIds } from './party/shareState';
import {
  loadTargetState,
  saveTargetState,
  syncTargetKey,
  type CampaignSyncEntry,
  type RemoteSaveMeta,
  type TargetSyncState,
} from './syncState';
import type { RemoteSave, SyncReport } from './types';

const API_ROOT = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const JSON_MEDIA = 'application/vnd.github+json';
const RAW_MEDIA = 'application/vnd.github.raw+json';
/** The contents API inlines file content only for files up to 1 MB; larger ones are fetched raw. */
const INLINE_CONTENT_LIMIT = 1_000_000;

export const PUBLIC_REPO_ERROR =
  'Saves can only sync to a PRIVATE repository. Make this repository private on GitHub, or choose a private one.';

/** Internal repositories are readable by everyone in the enterprise, so they are refused too. */
export const INTERNAL_REPO_ERROR =
  'This is an internal repository: everyone in your enterprise can read it. Saves can only sync to a PRIVATE repository, so choose a private one.';

export const READ_ONLY_TOKEN_ERROR =
  'This token can read the repository but not write to it. Give it "Contents: Read and write" permission.';

/** request()'s failure when GitHub gave no answer at all (the network, or its time ran out). */
export const UNREACHABLE_ERROR = 'Could not reach GitHub. Check your internet connection and try again.';

export class GithubSyncError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'GithubSyncError';
    this.status = status;
  }
}

/** GitHub's copy has fewer heroes than this device's: the sync reports a conflict instead of pulling it. */
export class FewerHeroesError extends GithubSyncError {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// UTF-8 safe base64 (btoa/atob only handle Latin-1)
// ---------------------------------------------------------------------------

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToUtf8(base64: string): string {
  const binary = atob(base64.replace(/\s/g, ''));
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export interface Credentials {
  token: string;
  owner: string;
  repo: string;
  /** May be empty: the repository's default branch is used. */
  branch: string;
  /** Saves folder without leading/trailing slashes ('' = repository root). */
  dir: string;
}

interface RepoContext extends Credentials {
  branch: string;
  stateKey: string;
}

function readSettings(settings: GithubSyncSettings): Credentials {
  const token = settings.token.trim();
  const owner = settings.owner.trim();
  const repo = settings.repo.trim().replace(/\.git$/i, '');
  if (!token) throw new GithubSyncError('Add a GitHub personal access token first.');
  if (!owner || !repo) throw new GithubSyncError('Enter the owner and name of your private saves repository.');
  return { token, owner, repo, branch: settings.branch.trim(), dir: settings.path.trim().replace(/^\/+|\/+$/g, '') };
}

const enc = encodeURIComponent;

export function repoPath(c: Pick<Credentials, 'owner' | 'repo'>): string {
  return `/repos/${enc(c.owner)}/${enc(c.repo)}`;
}

function contentsPath(c: RepoContext, filePath: string, withRef = true): string {
  const encoded = filePath.split('/').filter(Boolean).map(enc).join('/');
  return `${repoPath(c)}/contents${encoded ? `/${encoded}` : ''}${withRef ? `?ref=${enc(c.branch)}` : ''}`;
}

export interface GithubRequestInit {
  method?: 'GET' | 'PUT' | 'POST' | 'PATCH';
  body?: unknown;
  accept?: string;
  /** Added after the standard headers. */
  headers?: Record<string, string>;
  /** Aborting it rejects the request with the abort itself (never "Could not reach GitHub"). */
  signal?: AbortSignal;
  /** Abort the fetch after this long: GitHub couldn't be reached. */
  timeoutMs?: number;
}

/** One request to the GitHub API with the standard headers. Throws GithubSyncError when GitHub can't be reached. */
export async function request(c: Pick<Credentials, 'owner' | 'repo' | 'token'>, path: string, init: GithubRequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${c.token}`,
    Accept: init.accept ?? JSON_MEDIA,
    'X-GitHub-Api-Version': API_VERSION,
  };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  Object.assign(headers, init.headers);
  // One signal for the caller's abort and the timeout (only made when either is asked for).
  const stop = init.signal || init.timeoutMs !== undefined ? new AbortController() : null;
  const abort = () => stop?.abort(init.signal?.reason);
  if (init.signal?.aborted) abort();
  else init.signal?.addEventListener('abort', abort);
  const timer = stop && init.timeoutMs !== undefined ? setTimeout(() => stop.abort(), init.timeoutMs) : undefined;
  try {
    return await fetch(`${API_ROOT}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      // GitHub marks API responses cacheable; a cached listing would hide a save pushed seconds ago.
      cache: 'no-store',
      ...(stop && { signal: stop.signal }),
    });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new GithubSyncError(UNREACHABLE_ERROR);
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', abort);
  }
}

async function failure(res: Response, subject: string): Promise<GithubSyncError> {
  let detail = '';
  try {
    const body: unknown = await res.json();
    if (isRecord(body) && typeof body.message === 'string') detail = body.message;
  } catch {
    // No JSON body.
  }
  const suffix = detail ? `: ${detail}` : '';
  switch (res.status) {
    case 401:
      return new GithubSyncError('GitHub rejected the token (401). Check that it is correct and has not expired.', 401);
    case 403:
    case 429:
      if (res.status === 429 || res.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(detail)) {
        return new GithubSyncError('GitHub rate limit reached. Wait a few minutes, then try again.', res.status);
      }
      return new GithubSyncError(
        'GitHub denied access (403). The token needs "Contents: Read and write" permission on this repository.',
        403,
      );
    case 404:
      return new GithubSyncError(
        `${subject} was not found on GitHub (404). Check the owner, repository name and branch, and that the token can access the repository.`,
        404,
      );
    case 409:
      return new GithubSyncError('The save changed on GitHub during the sync (409). Sync again.', 409);
    default:
      return new GithubSyncError(`GitHub error ${res.status}${suffix}.`, res.status);
  }
}

export async function readJson(res: Response): Promise<unknown> {
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new GithubSyncError('GitHub sent a response Solo DM could not read.');
  }
}

// ---------------------------------------------------------------------------
// Repository access
// ---------------------------------------------------------------------------

export interface RepoInfo {
  /** 'private', 'internal' (readable across the enterprise) or 'public'; only 'private' may hold saves. */
  visibility: string;
  defaultBranch: string;
  /** Whether the token's user may push (null when GitHub doesn't say). */
  canPush: boolean | null;
}

export async function fetchRepo(c: Pick<Credentials, 'owner' | 'repo' | 'token'>, timeoutMs?: number): Promise<RepoInfo> {
  const res = await request(c, repoPath(c), { timeoutMs });
  if (!res.ok) throw await failure(res, `The repository ${c.owner}/${c.repo}`);
  return readRepoInfo(await readJson(res));
}

/** GitHub's answer for a repository (`GET /repos/{owner}/{repo}`) as RepoInfo. Throws GithubSyncError. */
export function readRepoInfo(body: unknown): RepoInfo {
  if (!isRecord(body)) throw new GithubSyncError('GitHub sent a response Solo DM could not read.');
  const permissions = isRecord(body.permissions) ? body.permissions : null;
  // `private` is also true for internal repositories, so the visibility field decides; `private`
  // is only a fallback for responses without it.
  const visibility =
    typeof body.visibility === 'string' && body.visibility
      ? body.visibility.toLowerCase()
      : body.private === true
        ? 'private'
        : 'public';
  return {
    visibility,
    defaultBranch: typeof body.default_branch === 'string' && body.default_branch ? body.default_branch : 'main',
    canPush: typeof permissions?.push === 'boolean' ? permissions.push : null,
  };
}

/** Why saves can't go to this repository (anything but a private one), or null. */
export function visibilityError(info: RepoInfo): string | null {
  if (info.visibility === 'private') return null;
  return info.visibility === 'internal' ? INTERNAL_REPO_ERROR : PUBLIC_REPO_ERROR;
}

/** Resolve the settings to a repository context, refusing anything that isn't private. */
async function openRepo(settings: GithubSyncSettings): Promise<RepoContext> {
  const c = readSettings(settings);
  const info = await fetchRepo(c);
  const refusal = visibilityError(info);
  if (refusal) throw new GithubSyncError(refusal);
  const branch = c.branch || info.defaultBranch;
  return { ...c, branch, stateKey: syncTargetKey(c.owner, c.repo, branch, c.dir) };
}

interface RemoteFile {
  name: string;
  path: string;
  sha: string;
  size: number;
}

async function listSaveFiles(ctx: RepoContext): Promise<RemoteFile[]> {
  const res = await request(ctx, contentsPath(ctx, ctx.dir));
  // A missing folder (or an empty repository) simply has no saves yet.
  if (res.status === 404) return [];
  if (!res.ok) throw await failure(res, `The saves folder "${ctx.dir || '/'}"`);
  const body = await readJson(res);
  if (!Array.isArray(body)) {
    throw new GithubSyncError(`"${ctx.dir}" in the repository is a file, not a folder. Choose a folder for your saves.`);
  }
  return body.flatMap((item: unknown): RemoteFile[] =>
    isRecord(item) &&
    item.type === 'file' &&
    typeof item.name === 'string' &&
    item.name.endsWith(BUNDLE_EXTENSION) &&
    typeof item.path === 'string' &&
    typeof item.sha === 'string'
      ? [{ name: item.name, path: item.path, sha: item.sha, size: typeof item.size === 'number' ? item.size : 0 }]
      : [],
  );
}

/** Download a file's text: inline base64 for small files, the raw media type for large ones. */
async function readFileText(ctx: RepoContext, file: { path: string; size?: number }): Promise<{ text: string; sha?: string }> {
  const subject = `The save file ${file.path}`;
  if ((file.size ?? 0) <= INLINE_CONTENT_LIMIT) {
    const res = await request(ctx, contentsPath(ctx, file.path));
    if (!res.ok) throw await failure(res, subject);
    const body = await readJson(res);
    if (isRecord(body) && body.encoding === 'base64' && typeof body.content === 'string') {
      return { text: base64ToUtf8(body.content), sha: typeof body.sha === 'string' ? body.sha : undefined };
    }
  }
  const raw = await request(ctx, contentsPath(ctx, file.path), { accept: RAW_MEDIA });
  if (!raw.ok) throw await failure(raw, subject);
  return { text: await raw.text() };
}

function readSaveMeta(text: string, path: string): RemoteSaveMeta {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new GithubSyncError(`${path} is not valid JSON.`);
  }
  const campaign = isRecord(value) && value.format === BUNDLE_FORMAT && isRecord(value.campaign) ? value.campaign : null;
  if (!campaign || typeof campaign.id !== 'string' || !campaign.id || typeof campaign.name !== 'string' || typeof campaign.updatedAt !== 'number') {
    throw new GithubSyncError(`${path} is not a Solo DM save file.`);
  }
  return { campaignId: campaign.id, name: campaign.name, updatedAt: campaign.updatedAt };
}

/**
 * List the saves in the folder, reading each one's campaign name and updatedAt. Metadata is cached
 * by blob sha (in the sync state), so unchanged saves are never downloaded twice. Texts downloaded
 * here are kept in `downloaded` for a pull in the same run.
 */
async function listSaves(
  ctx: RepoContext,
  state: TargetSyncState,
  downloaded: Map<string, string>,
): Promise<{ saves: RemoteSave[]; errors: string[] }> {
  const files = await listSaveFiles(ctx);
  const saves: RemoteSave[] = [];
  const errors: string[] = [];
  const meta: Record<string, RemoteSaveMeta> = {};
  for (const file of files) {
    try {
      let sha = file.sha;
      let info = state.remoteMeta[sha];
      if (!info) {
        const read = await readFileText(ctx, file);
        sha = read.sha ?? sha;
        info = readSaveMeta(read.text, file.path);
        downloaded.set(sha, read.text);
      }
      meta[sha] = info;
      saves.push({ ...info, path: file.path, sha });
    } catch (error) {
      errors.push(`${file.name}: ${errorMessage(error)}`);
    }
  }
  state.remoteMeta = meta;
  return { saves, errors };
}

/** One save per campaign; when a campaign has several files, the canonical file name wins. */
function savesByCampaign(saves: RemoteSave[]): Map<string, RemoteSave> {
  const byId = new Map<string, RemoteSave>();
  for (const save of saves) {
    const current = byId.get(save.campaignId);
    const canonical = save.path.endsWith(`/${save.campaignId}${BUNDLE_EXTENSION}`) || save.path === `${save.campaignId}${BUNDLE_EXTENSION}`;
    if (!current || canonical) byId.set(save.campaignId, save);
  }
  return byId;
}

async function pushOne(
  ctx: RepoContext,
  state: TargetSyncState,
  campaignId: string,
  existing?: { path: string; sha: string },
): Promise<void> {
  const bundle = await exportCampaignBundle(campaignId);
  const path = existing?.path ?? [ctx.dir, `${campaignId}${BUNDLE_EXTENSION}`].filter(Boolean).join('/');
  const res = await request(ctx, contentsPath(ctx, path, false), {
    method: 'PUT',
    body: {
      message: `${existing ? 'Update' : 'Add'} save: ${bundle.campaign.name}`,
      content: utf8ToBase64(serializeBundle(bundle)),
      branch: ctx.branch,
      ...(existing && { sha: existing.sha }),
    },
  });
  if (!res.ok) throw await failure(res, 'The save file');
  const body = await readJson(res);
  const sha = isRecord(body) && isRecord(body.content) && typeof body.content.sha === 'string' ? body.content.sha : null;
  if (!sha) throw new GithubSyncError('GitHub did not confirm the upload. Sync again.');
  const { name, updatedAt } = bundle.campaign;
  state.campaigns[campaignId] = { remoteSha: sha, localUpdatedAt: updatedAt, syncedAt: Date.now() };
  state.remoteMeta[sha] = { campaignId, name, updatedAt };
}

async function pullOne(ctx: RepoContext, state: TargetSyncState, save: RemoteSave, text?: string, minHeroes = 0): Promise<Campaign> {
  const content = text ?? (await readFileText(ctx, save)).text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    throw new GithubSyncError(`${save.path} is not valid JSON.`);
  }
  const bundle = parseCampaignBundle(parsed);
  // A pull never drops a hero silently (an older app can push a one-hero copy of a two-hero campaign).
  if ((bundle.character ? 1 : 0) + (bundle.otherHeroes?.length ?? 0) < minHeroes) {
    throw new FewerHeroesError("GitHub's copy has fewer heroes than this device's.");
  }
  // Pulls keep the save's ids so this device and GitHub keep matching; a clash is an error, not a copy.
  const campaign = await importBundle(bundle, 'replace', 'fail');
  state.campaigns[campaign.id] = { remoteSha: save.sha, localUpdatedAt: campaign.updatedAt, syncedAt: Date.now() };
  return campaign;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function testGithubConnection(
  settings: GithubSyncSettings,
): Promise<{ ok: boolean; private?: boolean; error?: string }> {
  try {
    const c = readSettings(settings);
    const info = await fetchRepo(c);
    // An internal repository is neither public nor private: report the specific reason only.
    if (info.visibility === 'internal') return { ok: false, error: INTERNAL_REPO_ERROR };
    if (info.visibility !== 'private') return { ok: false, private: false, error: PUBLIC_REPO_ERROR };
    if (info.canPush === false) return { ok: false, private: true, error: READ_ONLY_TOKEN_ERROR };
    if (c.branch && c.branch !== info.defaultBranch) {
      const res = await request(c, `${repoPath(c)}/branches/${enc(c.branch)}`);
      if (res.status === 404) {
        return {
          ok: false,
          private: true,
          error: `Branch "${c.branch}" doesn't exist in this repository (its default branch is "${info.defaultBranch}").`,
        };
      }
      if (!res.ok) throw await failure(res, `Branch "${c.branch}"`);
    }
    return { ok: true, private: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/**
 * Saves in the repository folder, most recently updated first. Unreadable files are skipped (and logged), and so are
 * the saves of campaigns shared on two devices here (their copy lives on their own branch).
 */
export async function listRemoteSaves(settings: GithubSyncSettings): Promise<RemoteSave[]> {
  const ctx = await openRepo(settings);
  const state = loadTargetState(ctx.stateKey);
  const { saves, errors } = await listSaves(ctx, state, new Map());
  saveTargetState(ctx.stateKey, state);
  for (const error of errors) console.warn('[storage] Skipped a GitHub save:', error);
  const shared = new Set(sharedCampaignIds());
  return saves.filter((save) => !shared.has(save.campaignId)).sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Upload the campaign, replacing its save on GitHub. */
export async function pushCampaignToGithub(campaignId: string, settings: GithubSyncSettings): Promise<void> {
  if (isSharedCampaign(campaignId)) throw new GithubSyncError(SHARED_CAMPAIGN_ERROR);
  const ctx = await openRepo(settings);
  const state = loadTargetState(ctx.stateKey);
  const fileName = `${campaignId}${BUNDLE_EXTENSION}`;
  const existing = (await listSaveFiles(ctx)).find((f) => f.name === fileName);
  await pushOne(ctx, state, campaignId, existing);
  saveTargetState(ctx.stateKey, state);
}

/** Download a save, replacing the local campaign with the same id (if any). */
export async function pullCampaignFromGithub(save: RemoteSave, settings: GithubSyncSettings): Promise<Campaign> {
  if (isSharedCampaign(save.campaignId)) throw new GithubSyncError(SHARED_CAMPAIGN_ERROR);
  const ctx = await openRepo(settings);
  const state = loadTargetState(ctx.stateKey);
  const campaign = await pullOne(ctx, state, save);
  saveTargetState(ctx.stateKey, state);
  return campaign;
}

// ---------------------------------------------------------------------------
// The shared campaigns' repository (docs/DESIGN.md, Two devices; the requests themselves are party/githubLog.ts)
// ---------------------------------------------------------------------------

/** Join's words for a repository GitHub doesn't show this token (a 404): what to check. */
export function cantSeeSharedRepo(repo: Pick<SharedRepoSettings, 'owner' | 'repo'>): string {
  const owner = repo.owner.trim();
  const name = repo.repo.trim();
  return (
    `GitHub can't see ${owner}/${name} with this token. Check that the token includes ${name} (Repository access → ` +
    `Only select repositories), that you accepted the invitation to ${owner}, and, if ${owner} asks to approve tokens, ` +
    'that the owner approved it.'
  );
}

/**
 * Open the shared repository: it must exist, be private, and let this token push. Throws GithubSyncError
 * (UNREACHABLE_ERROR when GitHub gives no answer within `timeoutMs`, if given).
 */
export async function openSharedRepo(repo: SharedRepoSettings, timeoutMs?: number): Promise<{ defaultBranch: string }> {
  const c = { owner: repo.owner.trim(), repo: repo.repo.trim(), token: repo.token.trim() };
  if (!c.owner || !c.repo || !c.token) throw new GithubSyncError('Enter the organization, the repository and your token first.');
  const info = await fetchRepo(c, timeoutMs);
  const refusal = sharedRepoRefusal(info);
  if (refusal) throw new GithubSyncError(refusal);
  return { defaultBranch: info.defaultBranch };
}

/** Why shared campaigns can't use this repository (it isn't private, or this token can't push), or null. */
export function sharedRepoRefusal(info: RepoInfo): string | null {
  return visibilityError(info) ?? (info.canPush === false ? READ_ONLY_TOKEN_ERROR : null);
}

/** Share's "Check" and the token dialog (C4): the same checks, as words (Join's words for a 404, A8). */
export async function testSharedRepo(repo: SharedRepoSettings): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await openSharedRepo(repo);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: sharedRepoWords(error, repo) };
  }
}

/** Join's words for a token that can only read the shared repository. */
export const JOIN_READ_ONLY_ERROR =
  'Your GitHub account can only read this repository. Ask the player who sent you the link to give you Write access.';
/** Join's words for a token GitHub refused (401). */
export const JOIN_TOKEN_ERROR = 'GitHub refused this token: it may have expired.';

/**
 * Join's words for a failed check of the shared repository (A8): a 404 gives the access checklist, a read-only token
 * and a refused one their own words, anything else its own message.
 */
export function sharedRepoWords(error: unknown, repo: Pick<SharedRepoSettings, 'owner' | 'repo'>): string {
  if (error instanceof GithubSyncError) {
    if (error.status === 404) return cantSeeSharedRepo(repo);
    if (error.status === 401) return JOIN_TOKEN_ERROR;
    if (error.message === READ_ONLY_TOKEN_ERROR) return JOIN_READ_ONLY_ERROR;
  }
  return errorMessage(error);
}

export type SyncDecision = 'push' | 'pull' | 'conflict' | 'in-sync' | 'skip';

/**
 * What to do with one campaign. Without a record of an earlier sync the newer side wins;
 * with one, a side changed if its updatedAt (local) or blob sha (remote) moved since then.
 */
export function decideSync(
  local: Pick<Campaign, 'updatedAt'> | undefined,
  remote: Pick<RemoteSave, 'sha' | 'updatedAt'> | undefined,
  last: CampaignSyncEntry | undefined,
): SyncDecision {
  if (local && !remote) return 'push';
  if (!local && remote) {
    const deletedHere = last?.deletedAt !== undefined && last.remoteSha === remote.sha;
    return deletedHere ? 'skip' : 'pull';
  }
  if (!local || !remote) return 'skip';
  if (!last || last.deletedAt !== undefined) {
    if (local.updatedAt === remote.updatedAt) return 'in-sync';
    return local.updatedAt > remote.updatedAt ? 'push' : 'pull';
  }
  const localChanged = local.updatedAt !== last.localUpdatedAt;
  const remoteChanged = remote.sha !== last.remoteSha;
  if (localChanged && remoteChanged) return local.updatedAt === remote.updatedAt ? 'in-sync' : 'conflict';
  if (localChanged) return 'push';
  if (remoteChanged) return 'pull';
  return 'skip';
}

/**
 * Two-way sync. Pushes local-only and locally changed campaigns, pulls remote-only and remotely
 * changed ones, and reports campaigns changed on both sides since the last sync as conflicts
 * (neither side is overwritten). Per-campaign failures are collected in `errors`; problems with
 * the repository itself (bad token, public repo...) throw. Campaigns shared on two devices are left out on both
 * sides: never pushed, pulled or reported, and their entries in the sync state are kept as they are.
 */
export async function syncWithGithub(settings: GithubSyncSettings): Promise<SyncReport> {
  const ctx = await openRepo(settings);
  const state = loadTargetState(ctx.stateKey);
  const downloaded = new Map<string, string>();
  const report: SyncReport = { pushed: [], pulled: [], skipped: [], conflicts: [], errors: [] };
  try {
    const listing = await listSaves(ctx, state, downloaded);
    report.errors.push(...listing.errors);
    const shared = new Set(sharedCampaignIds());
    const remoteById = savesByCampaign(listing.saves.filter((save) => !shared.has(save.campaignId)));
    const localById = new Map((await db.campaigns.toArray()).filter((c) => !shared.has(c.id)).map((c) => [c.id, c]));
    // Forget campaigns that are gone from both sides (old tombstones included).
    for (const id of Object.keys(state.campaigns)) {
      if (!shared.has(id) && !localById.has(id) && !remoteById.has(id)) delete state.campaigns[id];
    }
    for (const id of new Set([...localById.keys(), ...remoteById.keys()])) {
      const local = localById.get(id);
      const remote = remoteById.get(id);
      const conflict = () =>
        report.conflicts.push({
          campaignId: id,
          name: local?.name ?? remote?.name ?? id,
          localUpdatedAt: local?.updatedAt ?? 0,
          remoteUpdatedAt: remote?.updatedAt ?? 0,
        });
      try {
        switch (decideSync(local, remote, state.campaigns[id])) {
          case 'push':
            await pushOne(ctx, state, id, remote);
            report.pushed.push(id);
            break;
          case 'pull':
            if (remote) await pullOne(ctx, state, remote, downloaded.get(remote.sha), heroIds(local).length);
            report.pulled.push(id);
            break;
          case 'conflict':
            conflict();
            break;
          case 'in-sync':
            if (local && remote) {
              state.campaigns[id] = { remoteSha: remote.sha, localUpdatedAt: local.updatedAt, syncedAt: Date.now() };
            }
            report.skipped.push(id);
            break;
          case 'skip':
            report.skipped.push(id);
            break;
        }
      } catch (error) {
        // GitHub's copy would drop a hero: keeping this device's copy or GitHub's is the player's choice.
        if (error instanceof FewerHeroesError) conflict();
        else report.errors.push(`${local?.name ?? remote?.name ?? id}: ${errorMessage(error)}`);
      }
    }
  } finally {
    saveTargetState(ctx.stateKey, state);
  }
  return report;
}
