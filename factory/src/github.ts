import { execFileSync } from 'node:child_process';

export type Issue = {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  html_url: string;
  labels: { name: string }[];
  user: { login: string } | null;
  pull_request?: unknown;
};

export type IssueComment = { id: number; body: string; user: { login: string } | null; created_at: string };

export type PullRequest = {
  number: number;
  html_url: string;
  state: 'open' | 'closed';
  merged: boolean;
  mergeable: boolean | null;
  mergeable_state: string;
  head: { ref: string; sha: string };
  base: { ref: string; sha: string };
};

export type ReviewComment = { path: string; line: number; body: string };

export type CheckSummary = { total: number; pending: string[]; failed: string[]; passed: string[] };

/** Minimal GitHub REST client: the handful of calls the factory makes. */
export class GitHub {
  readonly owner: string;
  readonly name: string;
  readonly token: string;
  /** Replaceable in tests; defaults to the real clock. */
  wait: (ms: number) => Promise<void> = sleep;

  constructor(repo: string, token: string) {
    const [owner, name] = repo.split('/');
    if (!owner || !name) throw new Error(`Expected owner/name, got "${repo}"`);
    this.owner = owner;
    this.name = name;
    this.token = token;
  }

  get repo(): string {
    return `${this.owner}/${this.name}`;
  }

  static resolveToken(): string {
    const token = process.env.FACTORY_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (token) return token;
    try {
      return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
    } catch {
      throw new Error('Set GITHUB_TOKEN (or FACTORY_GITHUB_TOKEN), or sign in with `gh auth login`');
    }
  }

  static resolveRepo(configured?: string): string {
    if (configured) return configured;
    if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
    const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote);
    if (!match) throw new Error(`Cannot read a GitHub repository from the origin remote: ${remote}`);
    return match[1]!;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = path.startsWith('https://') ? path : `https://api.github.com/repos/${this.repo}${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'e2e-software-factory',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`GitHub ${method} ${path} failed with ${response.status}: ${await response.text()}`);
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  getIssue(number: number): Promise<Issue> {
    return this.request('GET', `/issues/${number}`);
  }

  async listIssuesWithLabel(label: string): Promise<Issue[]> {
    const issues = await this.request<Issue[]>(
      'GET',
      `/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100&sort=created&direction=asc`,
    );
    return issues.filter((issue) => !issue.pull_request);
  }

  listIssueComments(number: number): Promise<IssueComment[]> {
    return this.request('GET', `/issues/${number}/comments?per_page=100`);
  }

  async addLabels(number: number, labels: string[]): Promise<void> {
    await this.request('POST', `/issues/${number}/labels`, { labels });
  }

  async removeLabel(number: number, label: string): Promise<void> {
    await this.request('DELETE', `/issues/${number}/labels/${encodeURIComponent(label)}`).catch(() => undefined);
  }

  async ensureLabel(name: string, color: string, description: string): Promise<void> {
    await this.request('POST', '/labels', { name, color, description }).catch(() => undefined);
  }

  async comment(number: number, body: string): Promise<IssueComment> {
    return this.request('POST', `/issues/${number}/comments`, { body });
  }

  async updateComment(id: number, body: string): Promise<void> {
    await this.request('PATCH', `/issues/comments/${id}`, { body });
  }

  async closeIssue(number: number): Promise<void> {
    await this.request('PATCH', `/issues/${number}`, { state: 'closed', state_reason: 'completed' });
  }

  async findOpenPullRequest(branch: string): Promise<PullRequest | undefined> {
    const pulls = await this.request<PullRequest[]>(
      'GET',
      `/pulls?state=open&head=${encodeURIComponent(`${this.owner}:${branch}`)}`,
    );
    return pulls[0];
  }

  createPullRequest(input: { title: string; head: string; base: string; body: string }): Promise<PullRequest> {
    return this.request('POST', '/pulls', input);
  }

  async updatePullRequest(number: number, input: { title?: string; body?: string }): Promise<void> {
    await this.request('PATCH', `/pulls/${number}`, input);
  }

  /** Pass `pushedSha` after a push: GitHub can answer with the previous head for a few seconds. */
  async getPullRequest(number: number, pushedSha?: string): Promise<PullRequest> {
    // GitHub computes `mergeable` lazily; poll briefly until it is known.
    for (let attempt = 0; ; attempt++) {
      const pull = await this.request<PullRequest>('GET', `/pulls/${number}`);
      const current = pushedSha === undefined || pull.head.sha === pushedSha;
      if ((current && pull.mergeable !== null) || attempt >= 10) return pull;
      await this.wait(2000);
    }
  }

  async createReview(
    number: number,
    input: { commitId: string; body: string; comments: ReviewComment[] },
  ): Promise<void> {
    // A token cannot approve or request changes on a pull request it opened, so the
    // review is a comment; the factory records the verdict against the reviewed commit.
    const review = { commit_id: input.commitId, body: input.body, event: 'COMMENT' };
    try {
      await this.request('POST', `/pulls/${number}/reviews`, {
        ...review,
        comments: input.comments.map((comment) => ({ ...comment, side: 'RIGHT' })),
      });
    } catch {
      // Inline comments fail when a line is outside the diff; keep them in the body instead.
      const inline = input.comments.map((comment) => `- \`${comment.path}:${comment.line}\` ${comment.body}`);
      await this.request('POST', `/pulls/${number}/reviews`, {
        ...review,
        body: inline.length > 0 ? `${input.body}\n\n**Inline findings**\n${inline.join('\n')}` : input.body,
      });
    }
  }

  async mergePullRequest(number: number, sha: string, title: string): Promise<{ sha: string }> {
    return this.request('PUT', `/pulls/${number}/merge`, { sha, merge_method: 'squash', commit_title: title });
  }

  async checks(sha: string): Promise<CheckSummary> {
    const summary: CheckSummary = { total: 0, pending: [], failed: [], passed: [] };
    const runs = await this.request<{ check_runs: { name: string; status: string; conclusion: string | null }[] }>(
      'GET',
      `/commits/${sha}/check-runs?per_page=100`,
    );
    for (const run of runs.check_runs) {
      summary.total++;
      if (run.status !== 'completed') summary.pending.push(run.name);
      else if (['success', 'neutral', 'skipped'].includes(run.conclusion ?? '')) summary.passed.push(run.name);
      else summary.failed.push(`${run.name} (${run.conclusion})`);
    }
    const statuses = await this.request<{ statuses: { context: string; state: string }[] }>(
      'GET',
      `/commits/${sha}/status`,
    );
    for (const status of statuses.statuses) {
      summary.total++;
      if (status.state === 'pending') summary.pending.push(status.context);
      else if (status.state === 'success') summary.passed.push(status.context);
      else summary.failed.push(`${status.context} (${status.state})`);
    }
    return summary;
  }

  /**
   * Commits files to an orphan branch in one commit and returns the commit SHA.
   * The factory keeps screenshots and videos there, so pull requests can link them
   * without adding binaries to the code history.
   */
  async commitFiles(branch: string, files: { path: string; content: Uint8Array }[], message: string): Promise<string> {
    let parent: string | undefined;
    let baseTree: string | undefined;
    try {
      const ref = await this.request<{ object: { sha: string } }>('GET', `/git/ref/heads/${branch}`);
      parent = ref.object.sha;
      const commit = await this.request<{ tree: { sha: string } }>('GET', `/git/commits/${parent}`);
      baseTree = commit.tree.sha;
    } catch {
      // The branch does not exist yet; the first commit creates it without a parent.
    }
    const tree = [];
    for (const file of files) {
      const blob = await this.request<{ sha: string }>('POST', '/git/blobs', {
        content: Buffer.from(file.content).toString('base64'),
        encoding: 'base64',
      });
      tree.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const newTree = await this.request<{ sha: string }>('POST', '/git/trees', { tree, base_tree: baseTree });
    const commit = await this.request<{ sha: string }>('POST', '/git/commits', {
      message,
      tree: newTree.sha,
      parents: parent ? [parent] : [],
    });
    if (parent) await this.request('PATCH', `/git/refs/heads/${branch}`, { sha: commit.sha, force: false });
    else await this.request('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });
    return commit.sha;
  }

  /** A URL that renders a file from the repository in Markdown, private repositories included. */
  fileUrl(ref: string, path: string): string {
    return `https://github.com/${this.repo}/blob/${ref}/${path.split('/').map(encodeURIComponent).join('/')}?raw=true`;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
