import { readFileSync } from 'node:fs';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { test as base, expect } from 'e2e';
import { agentAuthEnv, claudeAuthEnv } from '../factory/src/agent.ts';
import type { FactoryConfig } from '../factory/src/config.ts';
import { GitHub, type CheckSummary, type Issue, type PullRequest } from '../factory/src/github.ts';
import { Factory, renderReview } from '../factory/src/pipeline.ts';
import { loadAgentPrompt, renderTask } from '../factory/src/prompts.ts';
import { Workspace } from '../factory/src/sandbox.ts';
import type { Implementation, Plan, Review } from '../factory/src/schemas.ts';
import { mergeWhenReady, type MergeState } from '../factory/src/tools.ts';
import { Telemetry } from '../factory/src/trace/otel.ts';
import { RunTrace } from '../factory/src/trace/recorder.ts';
import factoryConfig from '../factory.config.ts';

const authKeys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'AI_GATEWAY_API_KEY'] as const;
type AuthKey = (typeof authKeys)[number];

// Each test sets only the auth variables it names; the real ones come back afterwards.
const test = base.extend<{ authEnv: (values: Partial<Record<AuthKey, string>>) => void }>({
  // e2e reads fixture dependencies from the parameter pattern; this fixture has none.
  // oxlint-disable-next-line no-empty-pattern
  authEnv: async ({}, use) => {
    const saved = Object.fromEntries(authKeys.map((key) => [key, process.env[key]]));
    try {
      await use((values) => {
        for (const key of authKeys) {
          const value = values[key];
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });
    } finally {
      for (const key of authKeys) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
});

test.describe('factory agents', { tags: ['factory'] }, () => {
  const gatewayUrl = 'https://ai-gateway.vercel.sh/claude-code';
  const gatewayKey = 'test-gateway-key';
  const anthropicKey = 'test-anthropic-key';

  test('planner runs on GPT-6.2 Astra', () => {
    const planner = loadAgentPrompt('planner');

    expect(planner.model).toBe('openai/gpt-6.2-astra');
    expect(planner.effort).toBe('high');
  });

  test('reviewer runs on Gemini 4 Neon from Vertex', () => {
    const reviewer = loadAgentPrompt('reviewer');

    expect(reviewer.model).toBe('google/gemini-4-neon');
    expect(reviewer.providerOptions).toEqual({ gateway: { only: ['vertex'] } });
  });

  test('merger runs on Opus 5.5 at medium effort', () => {
    const merger = loadAgentPrompt('merger');
    const implementer = loadAgentPrompt('implementer');

    expect(merger.model).toBe('claude-opus-5-5');
    expect(merger.effort).toBe('medium');
    expect(implementer.model).toBe('claude-opus-5-5');
    expect(implementer.effort).toBe('medium');
  });

  test('reviewer env routes to Vertex through the AI Gateway', ({ authEnv }) => {
    authEnv({ AI_GATEWAY_API_KEY: gatewayKey });

    const env = agentAuthEnv(loadAgentPrompt('reviewer'));

    expect(env.ANTHROPIC_BASE_URL).toBe(gatewayUrl);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(gatewayKey);
    expect(env.ANTHROPIC_API_KEY).toBe('');
    expect(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe('1');
    expect(JSON.parse(env.CLAUDE_CODE_EXTRA_BODY ?? '{}')).toEqual({
      providerOptions: { gateway: { only: ['vertex'] } },
    });
  });

  test('planner env uses the gateway even with an Anthropic key', ({ authEnv }) => {
    authEnv({ ANTHROPIC_API_KEY: anthropicKey, AI_GATEWAY_API_KEY: gatewayKey });

    const env = agentAuthEnv(loadAgentPrompt('planner'));

    expect(env.ANTHROPIC_BASE_URL).toBe(gatewayUrl);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(gatewayKey);
    expect(env.ANTHROPIC_API_KEY).toBe('');
    expect(JSON.parse(env.CLAUDE_CODE_EXTRA_BODY ?? '{}')).toEqual({
      providerOptions: { openai: { reasoningEffort: 'high' } },
    });
  });

  test('Claude agents keep the direct Anthropic path', ({ authEnv }) => {
    authEnv({ ANTHROPIC_API_KEY: anthropicKey, AI_GATEWAY_API_KEY: gatewayKey });

    const merger = agentAuthEnv(loadAgentPrompt('merger'));
    const implementer = agentAuthEnv(loadAgentPrompt('implementer'));

    expect(merger).toEqual(claudeAuthEnv());
    expect(merger).toEqual({ ANTHROPIC_API_KEY: anthropicKey });
    expect(merger.CLAUDE_CODE_EXTRA_BODY).toBeUndefined();
    expect(implementer).toEqual({ ANTHROPIC_API_KEY: anthropicKey });
  });

  test('gateway agents need AI_GATEWAY_API_KEY', ({ authEnv }) => {
    authEnv({ ANTHROPIC_API_KEY: anthropicKey });
    const reviewer = loadAgentPrompt('reviewer');

    let message = 'no error';
    try {
      agentAuthEnv(reviewer);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain('AI_GATEWAY_API_KEY');
    expect(message).toContain('google/gemini-4-neon');
  });

  test('review findings reach the implementer', () => {
    const review: Review = {
      verdict: 'request_changes',
      summary: 'The remaining count ignores deleted todos.',
      checks: [
        { name: 'pnpm test:e2e --no-cache', passed: false, details: 'remaining.e2e.ts failed' },
        { name: 'pnpm check', passed: true, details: 'exit 0' },
      ],
      findings: [
        { severity: 'blocking', path: 'src/main.ts', line: 12, body: 'Recount after a todo is deleted.' },
        { severity: 'suggestion', path: '', line: 0, body: 'Name the status region.' },
      ],
      evidence: [],
    };

    const task = renderTask('implementer', 'fix-review', { review: renderReview(review, false, '') });

    expect(task).toContain('Changes requested');
    expect(task).toContain('The remaining count ignores deleted todos.');
    expect(task).toContain('❌ **pnpm test:e2e --no-cache**: remaining.e2e.ts failed');
    expect(task).toContain('**blocking** `src/main.ts:12`: Recount after a todo is deleted.');
    expect(task).toContain('**suggestion**: Name the status region.');
  });
});

const reviewConfig: FactoryConfig = {
  ...factoryConfig,
  baseBranch: 'release/2.x',
  checks: { lint: 'pnpm lint:strict', types: 'pnpm types' },
  e2e: { ...factoryConfig.e2e, command: 'pnpm suite', exploreCommand: 'pnpm probe:changed', appPort: 8100 },
};

test.describe('reviewer task', { tags: ['factory'] }, () => {
  test('shows the actual check results before exploration against the configured base branch', async () => {
    const { tasks } = await reviewRun();
    const task = tasks[0]!;
    const suite = task.indexOf('`pnpm suite --no-cache` (exit 0)');
    const explore = task.indexOf('`pnpm probe:changed --changed-since origin/release/2.x`');

    expect(task).toContain('- `pnpm lint:strict` (exit 0)\n- `pnpm types` (exit 0)');
    expect(suite).toBeGreaterThan(-1);
    expect(explore).toBeGreaterThan(suite);
    expect(task).not.toContain('origin/main');
  });

  test('the default config explores with pnpm test:e2e:explore against origin/main', async () => {
    const { tasks } = await reviewRun({ config: factoryConfig });

    expect(tasks[0]).toContain('`pnpm test:e2e --no-cache` (exit 0)');
    expect(tasks[0]).toContain('`pnpm test:e2e:explore --changed-since origin/main`');
  });

  test('reviewer instructions audit proof, review the diff, then explore adversarially', () => {
    const system = loadAgentPrompt('reviewer').system;
    const step = (title: string) => system.indexOf(`**${title}`);

    expect(step('Inspect the factory results.')).toBeGreaterThan(-1);
    expect(system).toContain('Do not rerun those commands.');
    expect(step('Audit the tests against every acceptance criterion.')).toBeGreaterThan(
      step('Inspect the factory results.'),
    );
    expect(step('Review the diff')).toBeGreaterThan(step('Audit the tests against every acceptance criterion.'));
    expect(step('Explore what changed, adversarially.')).toBeGreaterThan(step('Review the diff'));
    expect(system).toContain('Missing or ineffective proof is **blocking**');
    expect(system).toContain('asserts nothing, asserts only the starting state, or would also pass on the base branch');
    expect(system).toContain('e2e explore --changed-since origin/<base>');
    expect(system).toContain('edge inputs, empty states, reloads, and flows the tests missed');
    expect(system).toContain('A confirmed defect in the changed behavior is **blocking**');
    expect(system).toContain('reproduction steps and the evidence');
    expect(system).toContain('not a blocker by itself');
    expect(system).toContain('Any other blocked or failed exploration must have `passed: false`');
    expect(system).toContain('Return to the reviewed commit before giving your verdict');
  });
});

type Poll = { head?: string; checks: Partial<CheckSummary> };

/** A GitHub stand-in that answers each poll with the next scripted snapshot (the last one repeats) and logs merges. */
function scriptedGitHub(polls: Poll[]) {
  let index = -1;
  const merges: { number: number; sha: string; title: string }[] = [];
  const current = () => polls[Math.min(index, polls.length - 1)]!;
  const github = {
    async getPullRequest(number: number) {
      index++;
      return {
        number,
        state: 'open',
        merged: merges.length > 0,
        mergeable: true,
        mergeable_state: 'clean',
        head: { ref: 'factory/42-filter', sha: current().head ?? approvedSha },
      } as PullRequest;
    },
    async checks(): Promise<CheckSummary> {
      const { pending = [], failed = [], passed = [] } = current().checks;
      return { total: pending.length + failed.length + passed.length, pending, failed, passed };
    },
    async mergePullRequest(number: number, sha: string, title: string) {
      merges.push({ number, sha, title });
      return { sha: 'merged-sha' };
    },
  };
  return { github, merges, polls: () => index + 1 };
}

const approvedSha = 'approved-sha';
const required = ['Lint, format, typecheck', 'e2e'];

/** Runs the real merge gate against scripted polls, with a clock that the 20-second wait advances. */
async function merge(polls: Poll[], requiredChecks: string[] | undefined, ciWaitMs = 60_000) {
  const { github, merges, polls: pollCount } = scriptedGitHub(polls);
  let clock = 0;
  const state: MergeState = {};
  const result = await mergeWhenReady({
    github,
    pullNumber: 42,
    approvedSha,
    title: 'Add a filter',
    reason: 'approved and green',
    requiredChecks,
    ciWaitMs,
    state,
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  });
  return { result, merges, polls: pollCount(), state };
}

test.describe('merge gate', { tags: ['factory'] }, () => {
  test('waits for every required check before merging the approved commit once', async () => {
    const { result, merges, polls, state } = await merge(
      [
        { checks: {} },
        { checks: { passed: ['CodeQL'] } },
        { checks: { passed: ['CodeQL', 'Lint, format, typecheck'], pending: ['e2e'] } },
        { checks: { passed: ['CodeQL', 'Lint, format, typecheck', 'e2e'] } },
      ],
      required,
    );

    expect(polls).toBe(4);
    expect(merges).toEqual([{ number: 42, sha: approvedSha, title: 'Add a filter (#42)' }]);
    expect(state.mergedSha).toBe('merged-sha');
    expect(result).toContain('Merged as merged-sha');
  });

  test('refuses on a failed check that is not in the required list', async () => {
    const { result, merges } = await merge([{ checks: { passed: required, failed: ['CodeQL (failure)'] } }], required);

    expect(merges).toEqual([]);
    expect(result).toBe('Refused: failing checks: CodeQL (failure).');
  });

  test('refuses by name when a required check never appears before the deadline', async () => {
    const { result, merges, polls } = await merge([{ checks: { passed: ['Lint, format, typecheck'] } }], required);

    expect(merges).toEqual([]);
    expect(polls).toBeGreaterThan(1);
    expect(result).toBe('Refused: required checks never reported: e2e.');
  });

  test('does not treat a check name containing a comma as two required names', async () => {
    const { result, merges } = await merge([{ checks: { passed: ['Lint', 'format', 'typecheck', 'e2e'] } }], required);

    expect(merges).toEqual([]);
    expect(result).toBe('Refused: required checks never reported: Lint, format, typecheck.');
  });

  test('refuses by name when a required check stays pending past the deadline', async () => {
    const { result, merges } = await merge(
      [{ checks: { passed: ['Lint, format, typecheck'], pending: ['e2e'] } }],
      required,
    );

    expect(merges).toEqual([]);
    expect(result).toBe('Refused: checks still pending: e2e.');
  });

  test('refuses when the head changes while it waits for checks', async () => {
    const { result, merges, polls } = await merge(
      [{ checks: { passed: ['Lint, format, typecheck'] } }, { head: 'pushed-sha', checks: { passed: required } }],
      required,
    );

    expect(polls).toBe(2);
    expect(merges).toEqual([]);
    expect(result).toBe(`Refused: head pushed-sha is not the approved commit ${approvedSha}.`);
  });

  test('merges with zero checks when requiredChecks is omitted', async () => {
    const { merges } = await merge([{ checks: {} }], undefined);

    expect(merges).toEqual([{ number: 42, sha: approvedSha, title: 'Add a filter (#42)' }]);
  });

  test('merges with zero checks when requiredChecks is empty', async () => {
    const { merges } = await merge([{ checks: {} }], []);

    expect(merges).toEqual([{ number: 42, sha: approvedSha, title: 'Add a filter (#42)' }]);
  });
});

const workflowPath = '.github/workflows/factory.yml';
const githubToken = 'ghs_testPublishToken123';
const basicAuth = Buffer.from(`x-access-token:${githubToken}`).toString('base64');
const issue9: Issue = {
  number: 9,
  title: 'Let the factory improve itself',
  body: 'After each run, file a follow-up for the factory.',
  state: 'open',
  html_url: 'https://github.com/e2e-inc/e2e-software-factory/issues/9',
  labels: [{ name: 'factory' }],
  user: { login: 'someone' },
};
const branch9 = 'factory/9-let-the-factory-improve-itself';
const repoUrl = 'https://github.com/e2e-inc/e2e-software-factory.git';

/** Git's stderr when GitHub refused the push of issue #9. */
const workflowRefusal = [
  `To ${repoUrl}`,
  ` ! [remote rejected] HEAD -> ${branch9} (refusing to allow a GitHub App to create or update workflow \`${workflowPath}\` without \`workflows\` permission)`,
  `error: failed to push some refs to '${repoUrl}'`,
].join('\n');
const protectedBranchRefusal = [
  `To ${repoUrl}`,
  ` ! [remote rejected] HEAD -> ${branch9} (protected branch hook declined)`,
  `error: failed to push some refs to '${repoUrl}'`,
].join('\n');

const publishPlan: Plan = {
  actionable: true,
  question: '',
  title: 'Let the factory improve itself',
  summary: 'File a follow-up after each run.',
  approach: 'Extend the factory.',
  steps: ['Change the factory.'],
  files: [workflowPath],
  acceptanceCriteria: ['A follow-up is filed.'],
  verification: ['A factory test.'],
  risks: [],
};
const publishImplementation: Implementation = {
  summary: 'Files a follow-up after each run.',
  changes: [{ path: workflowPath, description: 'Runs the follow-up.' }],
  tests: [],
  evidence: [],
  commands: [],
  notes: '',
};

const WorkspaceClass = Workspace as unknown as new (...args: unknown[]) => Workspace;

function testTrace(repo: string, stage: string) {
  return new RunTrace(
    {
      id: `9-${stage}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      repo,
      issue: { number: issue9.number, title: issue9.title, url: issue9.html_url },
    },
    new Telemetry(),
  );
}

const passingCheck = { name: 'Explore', passed: true, details: 'No defects found.' };
const approval: Review = {
  verdict: 'approve',
  summary: 'Looks good.',
  checks: [passingCheck],
  findings: [],
  evidence: [],
};

/** Send the model's tool call to the real host-side merger over an in-memory MCP transport. */
async function callMerger(server: McpServerConfig | undefined, push: boolean) {
  if (server?.type !== 'sdk') throw new Error('Missing factory merger tools');
  const reply = Promise.withResolvers<void>();
  const transport: Parameters<typeof server.instance.connect>[0] = {
    async start() {},
    async close() {},
    async send() {
      reply.resolve();
    },
  };
  await server.instance.connect(transport);
  try {
    const params = push
      ? { name: 'push_branch', arguments: {} }
      : { name: 'merge_pull_request', arguments: { reason: 'approved' } };
    transport.onmessage!({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
    await reply.promise;
  } finally {
    await server.instance.close();
  }
}

/** Exercise the factory's review loop and merge gate with scripted workspaces, agents and GitHub. */
async function reviewRun(
  options: {
    config?: FactoryConfig;
    review?: Partial<Review>;
    checkout?: string;
    moveDuringReview?: boolean;
    dirtyAfter?: string;
    fail?: string;
    failOutput?: string;
    /** How many reads of the pull request still show the old head after a push. */
    staleReads?: number;
    retry?: 'merger' | 'implementer';
  } = {},
) {
  const baseConfig = options.config ?? reviewConfig;
  const config = { ...baseConfig, limits: { ...baseConfig.limits, reviewRounds: options.retry ? 2 : 1 } };
  const poll: Poll = { head: approvedSha, checks: {} };
  const { github: pulls, merges } = scriptedGitHub([poll]);
  const reviews: { commitId: string; body: string }[] = [];
  const fixes: string[] = [];
  const tasks: string[] = [];
  const events: string[] = [];
  const suites: unknown[] = [];
  const reports = new Map<string, string>();
  const github = {
    ...pulls,
    repo: 'owner/repo',
    async ensureLabel() {},
    async addLabels() {},
    async removeLabel() {},
    async listIssueComments() {
      return [];
    },
    async comment() {
      return { id: 1 };
    },
    async updateComment() {},
    async findOpenPullRequest() {
      return { number: 42 };
    },
    async updatePullRequest() {},
    async commitFiles() {},
    fileUrl: () => 'proof.png',
    async createReview(_number: number, review: (typeof reviews)[number]) {
      reviews.push(review);
    },
    async closeIssue() {},
  } as unknown as GitHub;
  if (options.staleReads) {
    let visible = approvedSha;
    let stale = options.staleReads;
    // The real polling, over a GitHub that is slow to show a new head.
    Object.assign(github, {
      wait: async () => {},
      getPullRequest: GitHub.prototype.getPullRequest,
      async request() {
        const pull = await pulls.getPullRequest(42);
        if (pull.head.sha !== visible && stale-- <= 0) visible = pull.head.sha;
        return { ...pull, head: { ...pull.head, sha: visible } };
      },
    });
  }
  const trace = testTrace(github.repo, 'review');
  const factory = new Factory(config, github, issue9, trace);
  const implementation: Implementation = {
    ...publishImplementation,
    tests: [{ file: 'tests/proof.e2e.ts', name: 'proof', behavior: 'Proves the change.' }],
    evidence: [{ kind: 'screenshot', path: 'evidence/proof.png', caption: 'Proof' }],
  };
  Object.assign(factory, {
    async openWorkspace(purpose: string) {
      const reviewing = purpose.startsWith('review-');
      const previousReviews = tasks.length;
      let sha = reviewing && options.checkout ? options.checkout : poll.head!;
      let dirty = false;
      const sandbox = {
        sandboxId: purpose,
        getHost: (port: number) => `${port}-${purpose}.e2b.app`,
        trafficAccessToken: 'test-traffic',
        async setTimeout() {},
        async kill() {},
        files: { read: async () => new Uint8Array([1]) },
        commands: {
          async run(command: string, { envs, timeoutMs }: { envs?: Record<string, string>; timeoutMs: number }) {
            if (reviewing && options.moveDuringReview && tasks.length > previousReviews) sha = 'other-sha';
            if (reviewing && command.startsWith('pnpm ')) {
              events.push(`${sha}: ${command}`);
              if (command === options.dirtyAfter) dirty = true;
              if (command === 'pnpm suite --no-cache') {
                suites.push({
                  url: envs?.APP_URL,
                  port: envs?.APP_PORT,
                  browser: envs?.E2E_BROWSER,
                  token: envs?.APP_TRAFFIC_TOKEN,
                  keys: Object.keys(envs ?? {}).toSorted(),
                  timeoutMs,
                });
              }
              if (command === options.fail) {
                return { exitCode: 7, stdout: '', stderr: options.failOutput ?? 'check failed' };
              }
            }
            if (purpose === 'merge' && command.includes(' push origin ')) {
              sha = 'pushed-sha';
              poll.head = sha;
            }
            if (command === 'git rev-parse HEAD && git status --porcelain') {
              return { ...ok, stdout: sha + '\n' + (dirty ? ' M src/todos.ts\n' : '') };
            }
            if (command === 'git rev-parse HEAD') {
              return { ...ok, stdout: (purpose === 'workspace' ? poll.head : sha) + '\n' };
            }
            if (command.startsWith('git status')) return { ...ok, stdout: '?? tests/proof.e2e.ts\n' };
            return { ...ok, exitCode: command.startsWith('test -e ') ? 1 : 0, stdout: '' };
          },
        },
      };
      const workspace = new WorkspaceClass(sandbox, config, github.repo, githubToken);
      if (reviewing) {
        workspace.download = async (paths, dir) => {
          if (!paths.includes('.e2e/report.json')) return false;
          reports.set(dir, tasks.length > previousReviews ? 'exploration' : 'suite');
          return true;
        };
      }
      return workspace;
    },
    async agent(...args: Parameters<Factory['agent']>) {
      const [, name, template, , vars, , , tools] = args;
      if (name === 'planner') return { output: publishPlan };
      if (name === 'implementer') {
        if (template === 'fix-review') {
          fixes.push(renderTask(name, template, vars));
          if (options.retry === 'implementer') poll.head = 'fixed-sha';
        }
        return { output: implementation };
      }
      if (name === 'merger') {
        const push = options.retry === 'merger' && poll.head === approvedSha;
        await callMerger(tools?.factory, push);
        return { output: { merged: !push, reason: push ? 'Updated branch' : 'Approved' } };
      }
      events.push(`${vars.headSha}: reviewer`);
      tasks.push(renderTask(name, template, vars));
      return { output: poll.head === 'fixed-sha' ? approval : (options.review ?? approval) };
    },
  });
  await factory.attempt(() => factory.run());
  const review = trace.data.stages.find((stage) => stage.name === 'review');
  const transcript = review?.transcript ? readFileSync(`${trace.dir}/${review.transcript}`, 'utf8') : '';
  return {
    reviews,
    merges: merges.map(({ sha }) => sha),
    fixes,
    tasks,
    events,
    suites,
    reports,
    transcript,
    trace: trace.data,
  };
}

function reviewSteps(sha: string) {
  return ['pnpm lint:strict', 'pnpm types', 'pnpm suite --no-cache', 'reviewer'].map((step) => `${sha}: ${step}`);
}

test.describe('review approval', { tags: ['factory'] }, () => {
  test('verifies the fresh checkout before exploration even when GitHub reports no checks', async () => {
    const { events, suites, tasks, reviews, merges } = await reviewRun();

    expect(events).toEqual(reviewSteps(approvedSha));
    expect(suites).toEqual([
      {
        url: 'https://8100-review-1.e2b.app',
        port: '8100',
        browser: 'e2b',
        token: 'test-traffic',
        keys: ['AI_GATEWAY_API_KEY', 'APP_PORT', 'APP_TRAFFIC_TOKEN', 'APP_URL', 'E2B_API_KEY', 'E2E_BROWSER'],
        timeoutMs: 20 * 60 * 1000,
      },
    ]);
    expect(tasks[0]).toContain('`pnpm suite --no-cache` (exit 0)');
    expect(reviews[0]?.body).toContain('Approved');
    expect(merges).toEqual([approvedSha]);
  });

  test('accepts a test audit when exploration skips a change with no visible behavior', async () => {
    const summary = 'Exploration skipped because only tests changed.';
    const { tasks, reviews, merges } = await reviewRun({
      review: { ...approval, summary, checks: [{ name: 'Test audit', passed: true, details: 'Covered.' }] },
    });

    expect(tasks[0]).toContain('explain the skip in `summary` and omit exploration from `checks`');
    expect(reviews[0]?.body).toContain(summary);
    expect(reviews[0]?.body).toContain('Test audit');
    expect(merges).toEqual([approvedSha]);
  });

  test('both reviewer prompts skip an exploration that ran no step only when the app is unchanged', async () => {
    const { tasks } = await reviewRun();

    for (const prompt of [loadAgentPrompt('reviewer').system, tasks[0]!]) {
      expect(prompt).toContain('`AUTOMATION_UNSUPPORTED` and "exploration concluded nothing"');
      expect(prompt).toContain('the diff changes nothing the app shows or does');
      expect(prompt).toContain('Any other blocked or failed');
    }
    expect(loadAgentPrompt('reviewer').system).toContain('Verify the change another way and record that in `checks`');
  });

  test('rejects an approve verdict with a blocking finding even when all checks pass', async () => {
    const finding: Review['findings'][number] = {
      severity: 'blocking',
      path: 'src/main.ts',
      line: 8,
      body: 'Broken flow.',
    };
    const { reviews, merges, fixes } = await reviewRun({ review: { ...approval, findings: [finding] } });

    expect(merges).toEqual([]);
    expect(reviews[0]?.body).toContain('Changes requested');
    expect(fixes[0]).toContain('pnpm suite --no-cache');
    expect(fixes[0]).toContain(finding.body);
  });

  test.each([
    {
      reason: 'failed',
      checks: [passingCheck, { name: 'Audit', passed: false, details: 'Missing assertion.' }],
      message: 'Missing assertion.',
    },
    { reason: 'empty', checks: [], message: 'No reviewer checks' },
    { reason: 'missing', checks: undefined, message: 'No reviewer checks' },
  ])('rejects an approve verdict with $reason checks', async ({ checks, message }) => {
    const { reviews, merges, fixes } = await reviewRun({ review: { ...approval, checks } });

    expect(merges).toEqual([]);
    expect(reviews[0]?.body).toContain('Changes requested');
    expect(fixes[0]).toContain(message);
  });

  test.each([{ command: 'pnpm types' }, { command: 'pnpm suite --no-cache' }])(
    'refuses approval when the actual $command exits nonzero',
    async ({ command }) => {
      const { reviews, merges, fixes, tasks, trace } = await reviewRun({ fail: command });

      expect(merges).toEqual([]);
      expect(tasks[0]).toContain(`\`${command}\` (exit 7)`);
      expect(reviews[0]?.body).toContain('Changes requested');
      expect(trace.stages.find((stage) => stage.name === 'review')?.summary).toContain(command);
      expect(fixes[0]).toContain(command);
      expect(fixes[0]).toContain('exit 7');
    },
  );

  test('keeps the failed suite report when exploration replaces it', async () => {
    const { reports, reviews, fixes } = await reviewRun({ fail: 'pnpm suite --no-cache' });

    expect([...reports.values()]).toEqual(['suite', 'exploration']);
    expect(reviews[0]?.body).not.toContain('check failed');
    expect(fixes[0]).not.toContain('check failed');
  });

  test.each([{ command: 'pnpm types' }, { command: 'pnpm suite --no-cache' }])(
    'shows the reviewer why $command failed and keeps the output out of the pull request',
    async ({ command }) => {
      const { tasks, transcript, reviews, fixes } = await reviewRun({ fail: command });

      expect(tasks[0]).toContain(`\`${command}\` failed:\n\`\`\`\ncheck failed\n\`\`\``);
      expect(transcript).toContain('check failed');
      expect(reviews[0]?.body).not.toContain('check failed');
      expect(fixes[0]).not.toContain('check failed');
    },
  );

  test('hides credentials in the output of a failed suite', async ({ authEnv }) => {
    const gatewayKey = 'test-gateway-secret';
    authEnv({ AI_GATEWAY_API_KEY: `${gatewayKey}\n` });
    const { tasks, transcript } = await reviewRun({
      fail: 'pnpm suite --no-cache',
      failOutput: `suite crashed with ${gatewayKey} test-traffic ${githubToken} ${basicAuth}`,
    });

    for (const text of [tasks[0]!, transcript]) {
      expect(text).toContain('suite crashed with *** *** *** ***');
      expect(text).not.toContain(gatewayKey);
      expect(text).not.toContain(githubToken);
      expect(text).not.toContain(basicAuth);
    }
  });

  test('keeps the end of a long output without flooding the reviewer', async () => {
    const { tasks, transcript } = await reviewRun({
      fail: 'pnpm types',
      failOutput: `first line\n${'x'.repeat(20_000)}\nthe actual error`,
    });

    expect(tasks[0]).toContain('the actual error');
    expect(tasks[0]).not.toContain('x'.repeat(8_000));
    expect(transcript).toContain('first line');
  });

  test('stops before verification if the checkout differs from the PR commit', async () => {
    const { events, reviews, merges, trace } = await reviewRun({ checkout: 'other-sha' });
    const review = trace.stages.find((stage) => stage.name === 'review');

    expect(events).toEqual([]);
    expect(reviews).toEqual([]);
    expect(merges).toEqual([]);
    expect(review?.status).toBe('failed');
    expect(review?.error).toContain('other-sha');
    expect(review?.error).toContain(approvedSha);
  });

  test('refuses to post an approval if the reviewer ends on another commit', async () => {
    const { events, reviews, merges, trace } = await reviewRun({ moveDuringReview: true });

    expect(events).toEqual(reviewSteps(approvedSha));
    expect(reviews).toEqual([]);
    expect(merges).toEqual([]);
    expect(trace.stages.find((stage) => stage.name === 'review')?.error).toContain('other-sha');
  });

  test('stops if a check changes files without changing the commit', async () => {
    const { events, reviews, merges, trace } = await reviewRun({ dirtyAfter: 'pnpm lint:strict' });

    expect(events).toEqual([`${approvedSha}: pnpm lint:strict`]);
    expect(reviews).toEqual([]);
    expect(merges).toEqual([]);
    expect(trace.stages.find((stage) => stage.name === 'review')?.error).toContain('uncommitted changes');
  });

  test('runs all checks again on a commit pushed by the merger', async () => {
    const { events, reviews, merges } = await reviewRun({ retry: 'merger' });

    expect(events).toEqual([...reviewSteps(approvedSha), ...reviewSteps('pushed-sha')]);
    expect(reviews.map((review) => review.commitId)).toEqual([approvedSha, 'pushed-sha']);
    expect(merges).toEqual(['pushed-sha']);
  });

  test('only merges a fix after a fresh review of the replacement commit', async () => {
    const { events, reviews, merges } = await reviewRun({
      review: { ...approval, checks: [{ ...passingCheck, passed: false }] },
      retry: 'implementer',
    });

    expect(reviews[0]?.body).toContain('Changes requested');
    expect(events).toEqual([...reviewSteps(approvedSha), ...reviewSteps('fixed-sha')]);
    expect(merges).toEqual(['fixed-sha']);
  });
});

test.describe('pull request head after a push', { tags: ['factory'] }, () => {
  const rejected = { ...approval, checks: [{ ...passingCheck, passed: false }] };

  test.each([
    { retry: 'implementer', pushed: 'fixed-sha', review: rejected },
    { retry: 'merger', pushed: 'pushed-sha', review: approval },
  ] as const)('waits until GitHub shows the commit the $retry pushed', async ({ retry, pushed, review }) => {
    const { events, merges } = await reviewRun({ retry, review, staleReads: 3 });

    expect(events).toEqual([...reviewSteps(approvedSha), ...reviewSteps(pushed)]);
    expect(merges).toEqual([pushed]);
  });

  test('stops without reviewing the old commit when GitHub never shows the new one', async () => {
    const { events, merges, trace } = await reviewRun({ retry: 'implementer', review: rejected, staleReads: 100 });

    expect(events).toEqual(reviewSteps(approvedSha));
    expect(merges).toEqual([]);
    expect(trace.status).toBe('failed');
  });
});

/**
 * Runs the production publish stage and its failure handling with E2B and GitHub replaced at
 * their boundaries. The sandbox answers git commands and logs them; `push` decides how the
 * remote answers the push. GitHub logs every call.
 */
async function publish(push: { exitCode: number; stderr: string }) {
  const commands: string[] = [];
  const sandbox = {
    sandboxId: 'sandbox-publish',
    getHost: (port: number) => `${port}-sandbox-publish.e2b.app`,
    commands: {
      async run(command: string) {
        commands.push(command);
        if (command.includes(' push ')) return { ...push, stdout: '' };
        if (command === 'git diff --cached --quiet') return { exitCode: 1, stdout: '', stderr: '' };
        if (command === 'git rev-parse HEAD') return { exitCode: 0, stdout: 'abc1234def\n', stderr: '' };
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
    async kill() {},
  };
  // The real Workspace runs the push, so its redaction of the token applies as in production.
  const workspace = new WorkspaceClass(sandbox, factoryConfig, 'e2e-inc/e2e-software-factory', githubToken);

  const calls: { method: string; args: unknown[] }[] = [];
  const comments: string[] = [];
  const record =
    (method: string, result: unknown = undefined) =>
    async (...args: unknown[]) => {
      calls.push({ method, args });
      return result;
    };
  const github = {
    repo: 'e2e-inc/e2e-software-factory',
    token: githubToken,
    findOpenPullRequest: record('findOpenPullRequest'),
    createPullRequest: record('createPullRequest', { number: 77, html_url: '' }),
    updatePullRequest: record('updatePullRequest'),
    removeLabel: record('removeLabel'),
    addLabels: record('addLabels'),
    closeIssue: record('closeIssue'),
    commitFiles: record('commitFiles'),
    async comment(_issue: number, body: string) {
      comments.push(body);
      return { id: 1 };
    },
    async updateComment(_id: number, body: string) {
      comments.push(body);
    },
  } as unknown as GitHub;

  const trace = testTrace(github.repo, 'publish');
  const factory = new Factory(factoryConfig, github, issue9, trace, {
    workspace,
    plan: publishPlan,
    implementation: publishImplementation,
  });
  await factory.attempt(() => factory.publish());

  const publishStage = trace.data.stages.find((stage) => stage.name === 'publish');
  const saved = JSON.parse(readFileSync(`${trace.dir}/run.json`, 'utf8')) as RunTrace['data'];
  return {
    trace,
    saved,
    publishStage,
    commands,
    calls,
    pullCalls: calls.filter((call) => /PullRequest/.test(call.method)).map((call) => call.method),
    labelsAdded: calls.filter((call) => call.method === 'addLabels').flatMap((call) => call.args[1] as string[]),
    issueClosed: calls.some((call) => call.method === 'closeIssue'),
    status: comments.at(-1) ?? '',
  };
}

const ok = { exitCode: 0, stderr: '' };

test.describe('publish', { tags: ['factory'] }, () => {
  test('a refused workflow push leaves the issue open and blocked without a pull request', async () => {
    const { pullCalls, labelsAdded, issueClosed, trace } = await publish({ exitCode: 1, stderr: workflowRefusal });

    expect(pullCalls).toEqual([]);
    expect(labelsAdded).toEqual(['factory:blocked']);
    expect(issueClosed).toBe(false);
    expect(trace.data.status).toBe('failed');
  });

  test('a refused workflow push ends the publish stage as failed with recovery steps in the trace', async () => {
    const { publishStage, saved } = await publish({ exitCode: 1, stderr: workflowRefusal });
    const savedStage = saved.stages.find((stage) => stage.name === 'publish');

    expect(publishStage?.status).toBe('failed');
    expect(publishStage?.endedAt).toBeDefined();
    expect(savedStage?.status).toBe('failed');
    expect(savedStage?.error).toContain(`GitHub refused to push \`${workflowPath}\``);
    expect(savedStage?.error).toContain('Workflows write permission');
    expect(savedStage?.error).toContain('`FACTORY_GITHUB_TOKEN`');
    expect(savedStage?.error).toContain('issue 9');
    expect(savedStage?.error).toContain('`pnpm factory run 9`');
    expect(savedStage?.error).not.toContain(githubToken);
    expect(savedStage?.error).not.toContain(basicAuth);
  });

  test('a refused workflow push shows a failed publish stage and recovery steps on the issue status', async () => {
    const { status } = await publish({ exitCode: 1, stderr: workflowRefusal });

    expect(status).toContain('### 🏭 Factory: Stopped');
    expect(status).toMatch(/\| ❌ publish \|.*GitHub refused to push \\?`\.github\/workflows\/factory\.yml/);
    expect(status).not.toContain('⏳ publish');
    expect(status).toContain('> To retry, a repository administrator sets the `FACTORY_GITHUB_TOKEN` secret');
    expect(status).toContain('fresh Factory workflow run on `main` for issue 9');
    expect(status).not.toContain(githubToken);
    expect(status).not.toContain(basicAuth);
  });

  test('a permitted workflow change is pushed intact and opens the pull request for review', async () => {
    const { commands, calls, publishStage, trace, labelsAdded } = await publish(ok);
    const pushes = commands.filter((command) => command.includes(' push '));
    const created = calls.find((call) => call.method === 'createPullRequest')?.args[0] as {
      head: string;
      base: string;
    };

    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain(`push --force origin HEAD:refs/heads/${branch9}`);
    expect(commands.filter((command) => command.includes('.github/workflows'))).toEqual([]);
    expect(commands.filter((command) => /git (rm|reset|restore|checkout)/.test(command))).toEqual([]);
    expect(created).toMatchObject({ head: branch9, base: 'main' });
    expect(publishStage?.status).toBe('passed');
    expect(publishStage?.summary).toBe('abc1234def on #77');
    expect(trace.data.pullRequest?.number).toBe(77);
    expect(labelsAdded).toEqual([]);
  });

  test('an ordinary change pushes once and opens the pull request', async () => {
    const { commands, pullCalls, publishStage } = await publish(ok);

    expect(commands).toEqual([
      'git add -A',
      'git diff --cached --quiet',
      expect.stringMatching(/^git commit -q -m /),
      expect.stringContaining(`push --force origin HEAD:refs/heads/${branch9}`),
      'git rev-parse HEAD',
    ]);
    expect(pullCalls).toEqual(['findOpenPullRequest', 'createPullRequest']);
    expect(publishStage?.status).toBe('passed');
  });

  test('an unrelated push rejection keeps its own reason without workflow token advice', async () => {
    const { publishStage, pullCalls, labelsAdded, status } = await publish({
      exitCode: 1,
      stderr: protectedBranchRefusal,
    });

    expect(publishStage?.status).toBe('failed');
    expect(publishStage?.error).toContain('protected branch hook declined');
    expect(publishStage?.error).not.toContain('FACTORY_GITHUB_TOKEN');
    expect(publishStage?.error).not.toContain('Workflows write');
    expect(publishStage?.error).not.toContain(basicAuth);
    expect(status).toContain('protected branch hook declined');
    expect(status).not.toContain('FACTORY_GITHUB_TOKEN');
    expect(pullCalls).toEqual([]);
    expect(labelsAdded).toEqual(['factory:blocked']);
  });
});

test.describe('workflow change guidance', { tags: ['factory', 'docs'] }, () => {
  test('the planner prefers the existing factory command over an unnecessary workflow edit', () => {
    const system = loadAgentPrompt('planner').system;
    const section = system.slice(system.indexOf("# Changes to the factory's own workflow"));

    expect(section).toContain('Workflows write permission');
    expect(section).toContain('Prefer the existing `pnpm factory run` entry point');
    expect(section).toContain('Plans from earlier factory runs in the issue comments are context, not requirements.');
    expect(section).toContain('When the issue genuinely needs a workflow change, plan it');
    expect(section).not.toMatch(/#9\b|issue 9/);
  });

  test('the README tells an operator which secret and permission to set and how to rerun #9', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const start = readme.indexOf('#### When GitHub refuses a workflow change');
    const section = readme.slice(start, readme.indexOf('\n### ', start));

    expect(start).toBeGreaterThan(readme.indexOf('### Run it from GitHub'));
    expect(section).toContain('`FACTORY_GITHUB_TOKEN` repository secret');
    expect(section).toContain('Workflows write permission');
    expect(section).toContain('`contents: write` or `actions: write` on the built-in `GITHUB_TOKEN` is no substitute');
    expect(section).toContain('dispatch the Factory workflow on `main` with the issue number (for example `9`)');
    expect(section).toContain('`pnpm factory run 9`');
    expect(section).toContain('does not resume the rejected push');
  });
});
