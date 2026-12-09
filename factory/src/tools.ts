import { createSdkMcpServer, tool, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { FactoryConfig } from './config.ts';
import { sleep, type GitHub } from './github.ts';
import type { Workspace } from './sandbox.ts';

export type MergeState = { pushedSha?: string; mergedSha?: string };

function text(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  };
}

/**
 * Host-side tools for the merger. They hold the GitHub token, which never enters the
 * sandbox, and they enforce the merge rules in code: the merger can only merge the exact
 * commit the reviewer approved, and only once CI is green.
 */
export function mergerTools(options: {
  github: GitHub;
  workspace: Workspace;
  config: FactoryConfig;
  pullNumber: number;
  branch: string;
  approvedSha: string;
  title: string;
  state: MergeState;
}): Record<string, McpServerConfig> {
  const { github, workspace, config, pullNumber, branch, approvedSha, state } = options;

  const status = tool(
    'pull_request_status',
    'Mergeability, head commit, approved commit, and CI checks of the pull request.',
    {},
    async () => {
      const pull = await github.getPullRequest(pullNumber);
      const checks = await github.checks(pull.head.sha);
      return text({
        number: pull.number,
        state: pull.state,
        merged: pull.merged,
        mergeable: pull.mergeable,
        mergeableState: pull.mergeable_state,
        headSha: pull.head.sha,
        approvedSha,
        headIsApproved: pull.head.sha === approvedSha,
        checks,
      });
    },
    { annotations: { readOnlyHint: true } },
  );

  const push = tool(
    'push_branch',
    `Push the sandbox's current HEAD to ${branch} without force. A pushed commit was not reviewed, so the pull request goes back to the reviewer and cannot be merged in this run.`,
    {},
    async () => {
      await workspace.gitRemote(`push origin HEAD:refs/heads/${branch}`);
      state.pushedSha = (await workspace.execOrThrow('git rev-parse HEAD')).trim();
      return text(`Pushed ${state.pushedSha}. Report merged: false so the reviewer checks it.`);
    },
  );

  const merge = tool(
    'merge_pull_request',
    'Squash-merge the pull request. Refused unless the head is the approved commit, the pull request is mergeable, no CI check failed, and every required check passed. Waits for pending and missing required checks.',
    { reason: z.string().describe('Why the pull request is ready to merge.') },
    async ({ reason }) =>
      text(
        await mergeWhenReady({
          github,
          pullNumber,
          approvedSha,
          title: options.title,
          reason,
          requiredChecks: config.limits.requiredChecks,
          ciWaitMs: config.limits.ciWaitMs,
          state,
        }),
      ),
  );

  return {
    factory: createSdkMcpServer({ name: 'factory', version: '1.0.0', tools: [status, push, merge] }),
  };
}

/**
 * The merge gate behind `merge_pull_request`. Polls the pull request until the head is still the
 * approved commit, it is mergeable, no check failed, none is pending, and every required check name
 * has passed; then merges the approved commit once. Refuses on a failure, a changed head, or when
 * `ciWaitMs` runs out, naming what it waited for.
 */
export async function mergeWhenReady(options: {
  github: Pick<GitHub, 'getPullRequest' | 'checks' | 'mergePullRequest'>;
  pullNumber: number;
  approvedSha: string;
  title: string;
  reason: string;
  /** Omitted or empty: no check name is required. */
  requiredChecks?: string[];
  ciWaitMs: number;
  state: MergeState;
  /** Injectable for tests; defaults to the real clock and a 20-second poll. */
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}): Promise<string> {
  const { github, pullNumber, approvedSha, state } = options;
  const requiredChecks = options.requiredChecks ?? [];
  const now = options.now ?? Date.now;
  const wait = options.wait ?? sleep;
  const deadline = now() + options.ciWaitMs;
  for (;;) {
    const pull = await github.getPullRequest(pullNumber);
    if (pull.merged) return 'Already merged.';
    if (pull.head.sha !== approvedSha) {
      return `Refused: head ${pull.head.sha} is not the approved commit ${approvedSha}.`;
    }
    if (pull.mergeable === false) return `Refused: GitHub reports the pull request as ${pull.mergeable_state}.`;
    const checks = await github.checks(pull.head.sha);
    if (checks.failed.length > 0) return `Refused: failing checks: ${checks.failed.join(', ')}.`;
    const missing = requiredChecks.filter((name) => !checks.passed.includes(name) && !checks.pending.includes(name));
    if (checks.pending.length > 0 || missing.length > 0) {
      if (now() > deadline) {
        const waiting = [
          checks.pending.length > 0 ? `checks still pending: ${checks.pending.join(', ')}` : '',
          missing.length > 0 ? `required checks never reported: ${missing.join(', ')}` : '',
        ];
        return `Refused: ${waiting.filter(Boolean).join('; ')}.`;
      }
      await wait(20_000);
      continue;
    }
    const merged = await github.mergePullRequest(pullNumber, approvedSha, `${options.title} (#${pullNumber})`);
    state.mergedSha = merged.sha;
    return `Merged as ${merged.sha}. Reason: ${options.reason}`;
  }
}
