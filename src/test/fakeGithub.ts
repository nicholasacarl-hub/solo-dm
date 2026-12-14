/**
 * Just enough of GitHub's REST API for shared campaigns (src/storage/party/githubLog.ts, A6): the repository, the
 * poll, contents at a commit, the git data API and the branch's history. Install with vi.stubGlobal('fetch',
 * fake.fetch); nothing here reaches the network.
 */

type Failure = { status: number; headers?: Record<string, string> } | 'network' | 'applied-then-network' | 'lag';

export interface FakeGithub {
  /** Install with vi.stubGlobal('fetch', fake.fetch). */
  fetch: typeof fetch;
  visibility: 'private' | 'public' | 'internal';
  canPush: boolean;
  /** True until the first commit: every git endpoint answers 409. */
  empty: boolean;
  /** Every request, in order. */
  requests: { method: string; path: string; headers: Record<string, string> }[];
  /** The text of every file at a branch's head. */
  files(branch: string): Record<string, string>;
  head(branch: string): string | null;
  /** A commit made as the other device would make it (files merged over the head); moves the branch. */
  push(branch: string, files: Record<string, string>): string;
  /** Point the branch at any commit (a rewritten branch); null deletes it. */
  setHead(branch: string, commit: string | null): void;
  /**
   * The next request whose "METHOD path" matches fails: with a status (and headers), with no response, (a ref
   * PATCH) applied on the server and then lost on the way back, or (a poll or a ref read) answered with the commit
   * before the head, as a lagging read does.
   */
  failNext(match: RegExp, how: Failure): void;
}

interface Commit {
  tree: string;
  parents: string[];
  message: string;
}

const SHA_MEDIA = 'application/vnd.github.sha';

export function createFakeGithub(owner: string, repo: string): FakeGithub {
  const blobs = new Map<string, string>();
  /** Trees as flat maps of path → blob sha (the client only ever sends full paths). */
  const trees = new Map<string, Map<string, string>>();
  const commits = new Map<string, Commit>();
  const refs = new Map<string, string>();
  const failures: { match: RegExp; how: Failure }[] = [];
  let counter = 0;

  const newSha = (kind: string) => `${kind}${String(++counter).padStart(40 - kind.length, '0')}`;

  function putTree(base: Map<string, string> | undefined, files: Record<string, string>): string {
    const tree = new Map(base);
    for (const [path, text] of Object.entries(files)) {
      const blob = newSha('b10b');
      blobs.set(blob, text);
      tree.set(path, blob);
    }
    const sha = newSha('7ee');
    trees.set(sha, tree);
    return sha;
  }

  function putCommit(tree: string, parents: string[], message: string): string {
    const sha = newSha('c0');
    commits.set(sha, { tree, parents, message });
    return sha;
  }

  function filesAt(commit: string | null | undefined): Record<string, string> {
    const tree = commit ? trees.get(commits.get(commit)?.tree ?? '') : undefined;
    return Object.fromEntries([...(tree ?? new Map<string, string>())].map(([path, blob]) => [path, blobs.get(blob) ?? '']));
  }

  // The default branch with one commit, as a new repository with a README has.
  refs.set('main', putCommit(putTree(undefined, { 'README.md': `# ${repo}\n` }), [], 'Initial commit'));

  const json = (status: number, payload: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
  const notFound = () => json(404, { message: 'Not Found' });

  const fake: FakeGithub = {
    visibility: 'private',
    canPush: true,
    empty: false,
    requests: [],
    files: (branch) => filesAt(refs.get(branch)),
    head: (branch) => refs.get(branch) ?? null,
    push(branch, files) {
      const parent = refs.get(branch);
      const base = parent ? trees.get(commits.get(parent)?.tree ?? '') : undefined;
      const commit = putCommit(putTree(base, files), parent ? [parent] : [], 'A move from the other device');
      refs.set(branch, commit);
      fake.empty = false;
      return commit;
    },
    setHead(branch, commit) {
      if (commit === null) refs.delete(branch);
      else refs.set(branch, commit);
    },
    failNext(match, how) {
      failures.push({ match, how });
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = `${decodeURIComponent(url.pathname)}${url.search}`;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      fake.requests.push({ method, path, headers });
      if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');

      const index = failures.findIndex((f) => f.match.test(`${method} ${path}`));
      const failure = index === -1 ? null : failures.splice(index, 1)[0].how;
      if (failure === 'network') throw new TypeError('Failed to fetch');
      if (failure !== null && typeof failure === 'object') {
        return json(failure.status, { message: `Simulated ${failure.status}` }, failure.headers);
      }
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      const response = serve(method, url, body, headers, failure === 'lag');
      if (failure === 'applied-then-network') throw new TypeError('Failed to fetch');
      return response;
    },
  };

  function serve(method: string, url: URL, body: Record<string, unknown>, headers: Record<string, string>, lag: boolean): Response {
    if (url.origin !== 'https://api.github.com') return notFound();
    const prefix = `/repos/${owner}/${repo}`;
    const pathname = decodeURIComponent(url.pathname);
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return notFound();
    const rest = pathname.slice(prefix.length);
    const write = method !== 'GET';
    if (rest === '' && method === 'GET') {
      return json(200, {
        name: repo,
        private: fake.visibility !== 'public',
        visibility: fake.visibility,
        default_branch: 'main',
        permissions: { admin: false, push: fake.canPush, pull: true },
      });
    }
    if (write && !fake.canPush) return json(403, { message: 'Resource not accessible by personal access token' });
    const gitEndpoint = rest.startsWith('/git/') || rest.startsWith('/commits');
    if (gitEndpoint && fake.empty) return json(409, { message: 'Git Repository is empty.' });
    /** The branch's commit as this read sees it (a lagging read: the one before). */
    const seen = (branch: string): string | null => {
      const head = refs.get(branch) ?? null;
      return head && lag ? (commits.get(head)?.parents[0] ?? null) : head;
    };

    let match: RegExpExecArray | null;
    if (method === 'GET' && (match = /^\/commits\/(.+)$/.exec(rest))) {
      const sha = seen(match[1]);
      if (!sha) return json(404, { message: 'Not Found' });
      if (headers['if-none-match'] === `"${sha}"`) return new Response(null, { status: 304, headers: { etag: `"${sha}"` } });
      if (headers.accept === SHA_MEDIA) return new Response(sha, { status: 200, headers: { etag: `"${sha}"` } });
      return json(200, { sha });
    }
    if (method === 'GET' && rest === '/commits') {
      const start = url.searchParams.get('sha') ?? '';
      const perPage = Number(url.searchParams.get('per_page') ?? 30);
      const page = Number(url.searchParams.get('page') ?? 1);
      if (!commits.has(start)) return json(422, { message: 'No commit found for SHA' });
      const history: string[] = [];
      for (let sha: string | undefined = start; sha; sha = commits.get(sha)?.parents[0]) history.push(sha);
      return json(
        200,
        history.slice((page - 1) * perPage, page * perPage).map((sha) => ({ sha, commit: { message: commits.get(sha)?.message } })),
      );
    }
    if (method === 'GET' && (match = /^\/contents\/(.+)$/.exec(rest))) {
      if (fake.empty) return json(404, { message: 'This repository is empty.' });
      const ref = url.searchParams.get('ref') ?? 'main';
      const commit = commits.has(ref) ? ref : refs.get(ref);
      const text = filesAt(commit)[match[1]];
      return text === undefined ? notFound() : new Response(text, { status: 200 });
    }
    if (method === 'GET' && (match = /^\/git\/commits\/([0-9a-f]+)$/.exec(rest))) {
      const commit = commits.get(match[1]);
      if (!commit) return notFound();
      return json(200, { sha: match[1], tree: { sha: commit.tree }, parents: commit.parents.map((sha) => ({ sha })), message: commit.message });
    }
    if (method === 'GET' && (match = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) {
      const sha = seen(match[1]);
      return sha ? json(200, { ref: `refs/heads/${match[1]}`, object: { sha, type: 'commit' } }) : notFound();
    }
    if (method === 'POST' && rest === '/git/blobs') {
      const sha = newSha('b10b');
      blobs.set(sha, String(body.content ?? ''));
      return json(201, { sha });
    }
    if (method === 'POST' && rest === '/git/trees') {
      const base = typeof body.base_tree === 'string' ? trees.get(body.base_tree) : undefined;
      if (typeof body.base_tree === 'string' && !base) return json(422, { message: 'Invalid tree info' });
      const tree = new Map(base);
      for (const item of Array.isArray(body.tree) ? (body.tree as Record<string, unknown>[]) : []) {
        let blob = typeof item.sha === 'string' ? item.sha : null;
        if (blob !== null && !blobs.has(blob)) return json(422, { message: 'Invalid tree info' });
        if (blob === null) {
          blob = newSha('b10b');
          blobs.set(blob, String(item.content ?? ''));
        }
        tree.set(String(item.path), blob);
      }
      const sha = newSha('7ee');
      trees.set(sha, tree);
      return json(201, { sha });
    }
    if (method === 'POST' && rest === '/git/commits') {
      const parents = Array.isArray(body.parents) ? (body.parents as string[]) : [];
      if (!trees.has(String(body.tree)) || parents.some((p) => !commits.has(p))) return json(422, { message: 'Invalid commit' });
      const sha = putCommit(String(body.tree), parents, String(body.message ?? ''));
      return json(201, { sha, tree: { sha: body.tree } });
    }
    if (method === 'POST' && rest === '/git/refs') {
      const branch = String(body.ref ?? '').replace(/^refs\/heads\//, '');
      if (refs.has(branch)) return json(422, { message: 'Reference already exists' });
      if (!commits.has(String(body.sha))) return json(422, { message: 'Object does not exist' });
      refs.set(branch, String(body.sha));
      return json(201, { ref: `refs/heads/${branch}`, object: { sha: body.sha, type: 'commit' } });
    }
    if (method === 'PATCH' && (match = /^\/git\/refs\/heads\/(.+)$/.exec(rest))) {
      const current = refs.get(match[1]);
      const commit = commits.get(String(body.sha));
      if (!current) return json(422, { message: 'Reference does not exist' });
      if (!commit || commit.parents[0] !== current) return json(422, { message: 'Update is not a fast forward' });
      refs.set(match[1], String(body.sha));
      return json(200, { ref: `refs/heads/${match[1]}`, object: { sha: body.sha, type: 'commit' } });
    }
    return notFound();
  }

  return fake;
}
