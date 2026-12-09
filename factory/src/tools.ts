import { createSdkMcpServer, tool, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { FactoryConfig } from './config.ts';
import { sleep, type CheckSummary, type GitHub } from './github.ts';
import type { Workspace } from './sandbox.ts';

export type MergeState = { pushedSha?: string; mergedSha?: string };

export type CheckGateResult =
  | { status: 'ready' }
  | { status: 'failed'; message: string }
  | { status: 'waiting'; message: string };

/** Evaluates GitHub check status against optional required check names before merging. */
export function evaluateMergeChecks(checks: CheckSummary, requiredChecks: readonly string[] = []): CheckGateResult {
  if (checks.failed.length > 0) {
    return { status: 'failed', message: `Refused: failing checks: ${checks.failed.join(', ')}.` };
  }
  const missing = requiredChecks.filter((name) => !checks.passed.includes(name));
  if (checks.pending.length > 0 || missing.length > 0) {
    const reasons: string[] = [];
    if (checks.pending.length > 0) reasons.push(`checks still pending: ${checks.pending.join(', ')}`);
    if (missing.length > 0) reasons.push(`required checks not yet passed: ${missing.join(', ')}`);
    return { status: 'waiting', message: `Refused: ${reasons.join('; ')}.` };
  }
  return { status: 'ready' };
}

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
    'Squash-merge the pull request. Refused unless the head is the approved commit, the pull request is mergeable, and no CI check failed. Waits for pending checks.',
    { reason: z.string().describe('Why the pull request is ready to merge.') },
    async ({ reason }) => {
      const deadline = Date.now() + config.limits.ciWaitMs;
      for (;;) {
        const pull = await github.getPullRequest(pullNumber);
        if (pull.merged) return text('Already merged.');
        if (pull.head.sha !== approvedSha) {
          return text(`Refused: head ${pull.head.sha} is not the approved commit ${approvedSha}.`);
        }
        if (pull.mergeable === false)
          return text(`Refused: GitHub reports the pull request as ${pull.mergeable_state}.`);
        const checks = await github.checks(pull.head.sha);
        const gate = evaluateMergeChecks(checks, config.limits.requiredChecks);
        if (gate.status === 'failed') return text(gate.message);
        if (gate.status === 'waiting') {
          if (Date.now() > deadline) return text(gate.message);
          await sleep(20_000);
          continue;
        }
        const merged = await github.mergePullRequest(pullNumber, approvedSha, `${options.title} (#${pullNumber})`);
        state.mergedSha = merged.sha;
        return text(`Merged as ${merged.sha}. Reason: ${reason}`);
      }
    },
  );

  return {
    factory: createSdkMcpServer({ name: 'factory', version: '1.0.0', tools: [status, push, merge] }),
  };
}
