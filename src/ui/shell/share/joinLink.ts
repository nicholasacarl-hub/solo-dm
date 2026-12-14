/**
 * The join link of a shared campaign (docs/DESIGN.md, Two devices): the repository and the campaign's branch, never
 * a token, and the link to GitHub's token page.
 */

export interface JoinParts {
  owner: string;
  repo: string;
  branch: string;
}

/** A GitHub organization, account or repository name as a join link may carry it. */
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
/** party-<campaign id> (format.ts branchFor). */
const BRANCH = /^party-[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** `${appUrl}#/join?owner=…&repo=…&branch=…` (encodeURIComponent each). It never holds a token. */
export function joinLink(parts: JoinParts, appUrl: string): string {
  const query = (['owner', 'repo', 'branch'] as const).map((key) => `${key}=${encodeURIComponent(parts[key])}`).join('&');
  return `${appUrl}#/join?${query}`;
}

/** The parts of a join link's query (the Join page's own URL, or a pasted link), or null unless every part fits. */
export function joinPartsOf(params: URLSearchParams): JoinParts | null {
  const owner = params.get('owner') ?? '';
  const repo = params.get('repo') ?? '';
  const branch = params.get('branch') ?? '';
  return NAME.test(owner) && NAME.test(repo) && BRANCH.test(branch) ? { owner, repo, branch } : null;
}

/**
 * A full link or its `#/join?…` part; null unless owner and repo fit /^[A-Za-z0-9._-]{1,100}$/
 * and the branch is party-<id>.
 */
export function parseJoinLink(text: string): JoinParts | null {
  const trimmed = text.trim();
  const at = trimmed.indexOf('#/join?');
  if (at < 0) return null;
  return joinPartsOf(new URLSearchParams(trimmed.slice(at + '#/join?'.length)));
}

/** GitHub's new fine-grained token page, filled in for `owner`. */
export function tokenLink(owner: string): string {
  return (
    'https://github.com/settings/personal-access-tokens/new?name=Solo+DM+shared+campaign' +
    `&target_name=${encodeURIComponent(owner)}&expires_in=366&contents=write`
  );
}

/** The address of this app, without its route: what a join link starts with. */
export function appUrl(): string {
  return window.location.href.split('#')[0];
}
