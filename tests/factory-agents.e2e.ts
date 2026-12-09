import { test as base, expect } from 'e2e';
import factoryConfig from '../factory.config.ts';
import { agentAuthEnv, claudeAuthEnv } from '../factory/src/agent.ts';
import { renderReview } from '../factory/src/pipeline.ts';
import { loadAgentPrompt, renderTask } from '../factory/src/prompts.ts';
import type { Review } from '../factory/src/schemas.ts';
import { evaluateMergeChecks } from '../factory/src/tools.ts';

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

  test('reviewer task includes e2e explore against the base branch diff', () => {
    const task = renderTask('reviewer', 'task', {
      issue: { number: 1, title: 'Show remaining', body: 'Show remaining count.' },
      plan: 'Add counter.',
      implementation: '{}',
      baseBranch: factoryConfig.baseBranch,
      headSha: 'abc1234',
      round: 1,
      previousReview: '(this is the first review)',
      evidenceDir: 'evidence',
      checks: '- `pnpm check`',
      e2eCommand: factoryConfig.e2e.command,
      e2eExploreCommand: `${factoryConfig.e2e.exploreCommand} --changed-since origin/${factoryConfig.baseBranch}`,
    });

    expect(factoryConfig.e2e.exploreCommand).toBe('pnpm test:e2e:explore');
    expect(task).toContain('pnpm test:e2e --no-cache');
    expect(task).toContain('pnpm test:e2e:explore --changed-since origin/main');
  });

  test('merge check gate enforces configured required checks', () => {
    const empty = { total: 0, pending: [], failed: [], passed: [] };
    const partial = { total: 1, pending: [], failed: [], passed: ['Lint, format, typecheck'] };
    const complete = { total: 2, pending: [], failed: [], passed: ['Lint, format, typecheck', 'e2e'] };
    const failing = { total: 2, pending: [], failed: ['e2e (failure)'], passed: ['Lint, format, typecheck'] };

    expect(evaluateMergeChecks(empty, [])).toEqual({ status: 'ready' });
    expect(evaluateMergeChecks(empty, ['Lint, format, typecheck', 'e2e'])).toEqual({
      status: 'waiting',
      message: 'Refused: required checks not yet passed: Lint, format, typecheck, e2e.',
    });
    expect(evaluateMergeChecks(partial, ['Lint, format, typecheck', 'e2e'])).toEqual({
      status: 'waiting',
      message: 'Refused: required checks not yet passed: e2e.',
    });
    expect(evaluateMergeChecks(complete, ['Lint, format, typecheck', 'e2e'])).toEqual({ status: 'ready' });
    expect(evaluateMergeChecks(failing, ['Lint, format, typecheck', 'e2e'])).toEqual({
      status: 'failed',
      message: 'Refused: failing checks: e2e (failure).',
    });
  });
});
