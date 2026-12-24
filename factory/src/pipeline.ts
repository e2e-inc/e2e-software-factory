import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { runAgent, type AgentError } from './agent.ts';
import type { FactoryConfig } from './config.ts';
import type { GitHub, Issue } from './github.ts';
import { loadAgentPrompt, renderTask } from './prompts.ts';
import { shellQuote, tail, Workspace, type ExecResult } from './sandbox.ts';
import {
  implementationSchema,
  mergeSchema,
  planSchema,
  reviewSchema,
  type Evidence,
  type Implementation,
  type MergeOutcome,
  type Plan,
  type Review,
} from './schemas.ts';
import { mergerTools, type MergeState } from './tools.ts';
import { Telemetry } from './trace/otel.ts';
import { RunTrace, type StageTrace } from './trace/recorder.ts';

const EVIDENCE_DIR = 'evidence';

class StopRun extends Error {
  readonly label: string;
  constructor(message: string, label: string) {
    super(message);
    this.label = label;
  }
}

/** Runs the whole factory for one issue: plan, implement, review, merge. */
export async function runIssue(options: {
  config: FactoryConfig;
  github: GitHub;
  issueNumber: number;
}): Promise<RunTrace> {
  const { config, github } = options;
  const issue = await github.getIssue(options.issueNumber);
  if (issue.pull_request) throw new Error(`#${issue.number} is a pull request, not an issue`);
  if (issue.state !== 'open') throw new Error(`#${issue.number} is closed`);

  const telemetry = new Telemetry();
  const runId = `${issue.number}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  telemetry.startRun({ 'factory.run_id': runId, 'factory.issue': issue.number, 'factory.repo': github.repo });
  const trace = new RunTrace(
    { id: runId, repo: github.repo, issue: { number: issue.number, title: issue.title, url: issue.html_url } },
    telemetry,
  );
  const factory = new Factory(config, github, issue, trace);

  try {
    await factory.attempt(() => factory.run());
  } finally {
    await factory.cleanup();
    telemetry.endRun(trace.data.status);
    await telemetry.shutdown();
    console.log(`\nTrace: ${join(trace.dir, 'index.html')}  (pnpm factory traces)`);
  }
  return trace;
}

/** What a test hands the factory in place of the stages that ran before the one it exercises. */
export type FactoryState = { workspace?: Workspace; plan?: Plan; implementation?: Implementation };

export class Factory {
  private readonly config: FactoryConfig;
  private readonly github: GitHub;
  private readonly issue: Issue;
  private readonly trace: RunTrace;
  private readonly branch: string;
  private readonly status: StatusComment;
  private readonly workspaces: Workspace[] = [];
  private workspace: Workspace | undefined;
  private plan: Plan | undefined;
  private implementation: Implementation | undefined;
  private implementerSession: string | undefined;
  private pullNumber: number | undefined;
  /** The commit the factory or its merger last pushed. */
  private pushedSha: string | undefined;

  constructor(config: FactoryConfig, github: GitHub, issue: Issue, trace: RunTrace, state: FactoryState = {}) {
    this.config = config;
    this.github = github;
    this.issue = issue;
    this.trace = trace;
    this.branch = `${config.git.branchPrefix}${issue.number}-${slug(issue.title)}`;
    this.status = new StatusComment(github, issue.number, trace);
    this.workspace = state.workspace;
    if (state.workspace) this.workspaces.push(state.workspace);
    this.plan = state.plan;
    this.implementation = state.implementation;
  }

  /** Runs `step` and finishes the trace. A failure blocks the issue and shows the reason on its status comment. */
  async attempt(step: () => Promise<void>): Promise<void> {
    try {
      await step();
      this.trace.finish('passed');
    } catch (error) {
      this.trace.finish('failed');
      await this.fail(error as Error);
    }
  }

  async run(): Promise<void> {
    const { labels } = this.config;
    for (const [name, color, description] of [
      [this.config.label, '5319e7', 'Hand this issue to the software factory'],
      [labels.inProgress, 'fbca04', 'The factory is working on this issue'],
      [labels.done, '0e8a16', 'The factory merged a pull request for this issue'],
      [labels.blocked, 'b60205', 'The factory could not finish this issue'],
      [labels.needsInfo, 'd876e3', 'The factory needs an answer from the issue author'],
    ] as const) {
      await this.github.ensureLabel(name, color, description);
    }
    await this.github.addLabels(this.issue.number, [labels.inProgress]);
    for (const label of [labels.blocked, labels.needsInfo]) await this.github.removeLabel(this.issue.number, label);
    await this.status.update('Starting');

    this.workspace = await this.openWorkspace('workspace', this.config.baseBranch);
    await this.workspace.execOrThrow(`git checkout -B ${shellQuote(this.branch)}`);

    await this.planStage();
    await this.implementStage();

    // Review until approved, then merge. If the merger has to push (for example to bring the
    // branch up to date), its commit was not reviewed, so the loop reviews again.
    for (let round = 1; ; round++) {
      const approvedSha = await this.reviewLoop();
      const merged = await this.mergeStage(approvedSha);
      if (merged) break;
      if (round >= this.config.limits.reviewRounds) {
        throw new StopRun('The pull request could not be merged after repeated reviews', labels.blocked);
      }
    }

    await this.github.closeIssue(this.issue.number);
    await this.github.removeLabel(this.issue.number, labels.inProgress);
    await this.github.addLabels(this.issue.number, [labels.done]);
    await this.status.update('Merged');
  }

  async fail(reason: Error): Promise<void> {
    const label = reason instanceof StopRun ? reason.label : this.config.labels.blocked;
    this.trace.event(`Stopped: ${reason.message}`);
    console.error(reason);
    await this.github.removeLabel(this.issue.number, this.config.labels.inProgress).catch(() => undefined);
    await this.github.addLabels(this.issue.number, [label]).catch(() => undefined);
    await this.status.update(
      label === this.config.labels.needsInfo ? 'Waiting for an answer' : 'Stopped',
      reason.message,
    );
  }

  async cleanup(): Promise<void> {
    await Promise.all(this.workspaces.map((workspace) => workspace.kill()));
  }

  private async openWorkspace(purpose: string, ref: string): Promise<Workspace> {
    const stage = this.trace.stage(`sandbox-${purpose}`);
    try {
      const workspace = await Workspace.create({
        config: this.config,
        repo: this.github.repo,
        githubToken: this.github.token,
        metadata: { factoryRun: this.trace.data.id, issue: String(this.issue.number), purpose },
      });
      this.workspaces.push(workspace);
      stage.update({ sandboxId: workspace.id });
      await workspace.clone(ref);
      for (const command of this.config.sandbox.setup) {
        const result = await workspace.exec(command, { timeoutMs: 20 * 60 * 1000 });
        stage.log(`$ ${command}\n${result.stdout}${result.stderr}`);
        if (result.exitCode !== 0)
          throw new Error(`Setup \`${command}\` failed:\n${tail(result.stderr || result.stdout)}`);
      }
      stage.end('passed', { summary: `${workspace.id} on ${ref}, app at ${workspace.appUrl}` });
      return workspace;
    } catch (error) {
      stage.end('failed', { error: (error as Error).message });
      throw error;
    }
  }

  private async planStage(): Promise<void> {
    const stage = this.trace.stage('plan');
    await this.status.update('Planning');
    const comments = await this.github.listIssueComments(this.issue.number);
    const discussion = comments
      .filter((comment) => !comment.body.includes(STATUS_MARKER))
      .map((comment) => `**${comment.user?.login ?? 'someone'}** wrote:\n${comment.body}`)
      .join('\n\n---\n\n');
    const { output, sessionId } = await this.agent<Plan>(stage, 'planner', 'task', planSchema, {
      issue: { ...this.issue, body: this.issue.body ?? '(no description)' },
      discussion: discussion || '(no comments)',
      baseBranch: this.config.baseBranch,
    });
    this.plan = output;
    stage.end('passed', { output, sessionId, summary: output.summary });

    if (!output.actionable) {
      await this.github.comment(this.issue.number, `**The factory needs more information.**\n\n${output.question}`);
      throw new StopRun(`Needs an answer from the author: ${output.question}`, this.config.labels.needsInfo);
    }
    await this.github.comment(this.issue.number, renderPlan(output));
    this.trace.event('Posted the plan on the issue');
  }

  private async implementStage(): Promise<void> {
    const stage = this.trace.stage('implement');
    await this.status.update('Implementing');
    const { output, sessionId } = await this.agent<Implementation>(stage, 'implementer', 'task', implementationSchema, {
      issue: { ...this.issue, body: this.issue.body ?? '' },
      plan: renderPlan(this.plan!),
      branch: this.branch,
      baseBranch: this.config.baseBranch,
      evidenceDir: EVIDENCE_DIR,
      checks: renderChecks(this.config),
      e2eCommand: this.config.e2e.command,
    });
    this.implementerSession = sessionId;
    this.implementation = output;
    stage.end('passed', { output, sessionId, summary: output.summary });
    await this.collectE2eArtifacts(this.workspace!, stage);
    await this.gate();
    await this.publish();
  }

  /** Deterministic checks between the implementer and the reviewer. Failures go back to the implementer. */
  private async gate(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const stage = this.trace.stage('checks');
      const problems = await this.findProblems(stage);
      if (problems.length === 0) {
        stage.end('passed', { summary: 'Lint, format, typecheck, tests, and evidence are in place' });
        return;
      }
      stage.end('failed', { error: problems.join('\n\n') });
      if (attempt > this.config.limits.checkAttempts) {
        throw new StopRun(
          `Checks still fail after ${attempt - 1} fixes:\n${problems.join('\n')}`,
          this.config.labels.blocked,
        );
      }
      const fix = this.trace.stage('implement-fix');
      await this.status.update('Fixing checks');
      const { output } = await this.agent<Implementation>(
        fix,
        'implementer',
        'fix-checks',
        implementationSchema,
        { problems: problems.join('\n\n') },
        this.implementerSession,
      );
      this.implementation = mergeImplementation(this.implementation!, output);
      fix.end('passed', { output, sessionId: this.implementerSession, summary: output.summary });
    }
  }

  private async findProblems(stage: StageTrace): Promise<string[]> {
    const workspace = this.workspace!;
    const problems: string[] = [];
    for (const [name, command] of Object.entries(this.config.checks)) {
      const result = await workspace.exec(command);
      stage.log(`$ ${command} (exit ${result.exitCode})\n${result.stdout}${result.stderr}`);
      if (result.exitCode !== 0) {
        problems.push(
          `\`${command}\` (${name}) failed:\n\`\`\`\n${tail(`${result.stdout}\n${result.stderr}`, 60)}\n\`\`\``,
        );
      }
    }
    const implementation = this.implementation!;
    const changed = (
      await workspace.execOrThrow(
        `git status --porcelain -uall && git diff --name-only origin/${this.config.baseBranch}...HEAD`,
      )
    )
      .split('\n')
      .map((line) => line.replace(/^.. /, '').trim())
      .filter(Boolean);
    if (implementation.tests.length === 0) problems.push('No e2e test proves the change. Add one under tests/.');
    for (const test of implementation.tests) {
      if (!changed.some((path) => path === test.file))
        problems.push(`The e2e test file ${test.file} was not added or changed.`);
    }
    if (!implementation.evidence.some((item) => item.kind === 'screenshot' || item.kind === 'video')) {
      problems.push(`No screenshot or video proves the change. Save them under ${EVIDENCE_DIR}/.`);
    }
    for (const item of implementation.evidence) {
      if ((await workspace.exec(`test -s ${shellQuote(item.path)}`)).exitCode !== 0) {
        problems.push(`Evidence file ${item.path} does not exist or is empty.`);
      }
    }
    return problems;
  }

  /** Commits, pushes, uploads the evidence, and opens or updates the pull request. */
  async publish(): Promise<void> {
    const stage = this.trace.stage('publish');
    try {
      await this.pushAndOpenPullRequest(stage);
    } catch (error) {
      // End the stage before the run stops, so the trace and the status comment don't show it as running.
      stage.end('failed', { error: (error as Error).message });
      throw error;
    }
  }

  private async pushAndOpenPullRequest(stage: StageTrace): Promise<void> {
    const workspace = this.workspace!;
    await workspace.execOrThrow('git add -A');
    const staged = await workspace.exec('git diff --cached --quiet');
    if (staged.exitCode !== 0) {
      const message = `${this.plan!.title}\n\nPart of #${this.issue.number}. Written by the e2e software factory.`;
      await workspace.execOrThrow(`git commit -q -m ${shellQuote(message)}`);
    }
    try {
      await workspace.gitRemote(`push --force origin HEAD:refs/heads/${shellQuote(this.branch)}`);
    } catch (error) {
      const refusal = workflowPushRefusal((error as Error).message, this.issue.number, this.config.baseBranch);
      if (refusal) throw new StopRun(refusal, this.config.labels.blocked);
      throw error;
    }
    const sha = (await workspace.execOrThrow('git rev-parse HEAD')).trim();
    this.pushedSha = sha;

    const evidence = await this.uploadEvidence(workspace, this.implementation!.evidence, 'implementer', stage);
    const body = renderPullRequest({
      issue: this.issue,
      plan: this.plan!,
      implementation: this.implementation!,
      evidence,
      trace: this.trace,
    });
    const existing = this.pullNumber ?? (await this.github.findOpenPullRequest(this.branch))?.number;
    if (existing) {
      await this.github.updatePullRequest(existing, { title: this.plan!.title, body });
      this.pullNumber = existing;
    } else {
      const pull = await this.github.createPullRequest({
        title: this.plan!.title,
        head: this.branch,
        base: this.config.baseBranch,
        body,
      });
      this.pullNumber = pull.number;
    }
    const url = `https://github.com/${this.github.repo}/pull/${this.pullNumber}`;
    this.trace.data.pullRequest = { number: this.pullNumber, url };
    this.trace.event(`Pushed ${sha.slice(0, 7)} to pull request #${this.pullNumber}`, url);
    stage.end('passed', { summary: `${sha} on #${this.pullNumber}` });
  }

  /** Reviews in a fresh sandbox until the reviewer approves. Returns the approved commit. */
  private async reviewLoop(): Promise<string> {
    let previous = '';
    for (let round = 1; round <= this.config.limits.reviewRounds; round++) {
      const pull = await this.github.getPullRequest(this.pullNumber!, this.pushedSha);
      const headSha = pull.head.sha;
      const reviewWorkspace = await this.openWorkspace(`review-${round}`, this.branch);
      const stage = this.trace.stage('review', { sandboxId: reviewWorkspace.id });
      await this.status.update(`Reviewing (round ${round})`);
      try {
        await reviewWorkspace.gitRemote(`fetch origin ${shellQuote(this.config.baseBranch)}`);
        const { checks, failures, suitePassed } = await this.runReviewChecks(reviewWorkspace, stage, headSha);
        // Save a failed suite before the reviewer's exploration replaces its report.
        if (!suitePassed) await this.collectE2eArtifacts(reviewWorkspace, stage, 'suite');
        const { output: report, sessionId } = await this.agent<Review>(
          stage,
          'reviewer',
          'task',
          reviewSchema,
          {
            issue: { ...this.issue, body: this.issue.body ?? '' },
            plan: renderPlan(this.plan!),
            implementation: this.implementation!,
            baseBranch: this.config.baseBranch,
            headSha,
            round,
            previousReview: previous || '(this is the first review)',
            evidenceDir: EVIDENCE_DIR,
            checks: [list(checks.map((check) => `\`${check.name}\` (${check.details})`)), ...failures].join('\n\n'),
            e2eExploreCommand: this.config.e2e.exploreCommand,
          },
          undefined,
          reviewWorkspace,
        );
        // The reviewer may write local probes after the factory has checked the clean commit.
        await assertReviewHead(reviewWorkspace, headSha, { allowProbes: true });
        const output = checkedReview(report, checks);
        const approved = output.verdict === 'approve';
        stage.end('passed', {
          output,
          sessionId,
          summary: `${approved ? 'Approved' : 'Changes requested'}: ${output.summary}`,
        });
        await this.collectE2eArtifacts(reviewWorkspace, stage);
        const evidence = await this.uploadEvidence(reviewWorkspace, output.evidence, `reviewer-${round}`, stage);
        await this.github.createReview(this.pullNumber!, {
          commitId: headSha,
          body: renderReview(output, approved, evidence),
          comments: output.findings
            .filter((finding) => finding.path && finding.line > 0)
            .map((finding) => ({
              path: finding.path,
              line: finding.line,
              body: `**${finding.severity}**: ${finding.body}`,
            })),
        });
        this.trace.event(`Review round ${round}: ${approved ? 'approved' : 'changes requested'}`, pull.html_url);
        if (approved) return headSha;

        previous = renderReview(output, approved, '');
        const fix = this.trace.stage('implement-review');
        await this.status.update(`Addressing review (round ${round})`);
        const fixed = await this.agent<Implementation>(
          fix,
          'implementer',
          'fix-review',
          implementationSchema,
          { review: previous },
          this.implementerSession,
        );
        this.implementation = mergeImplementation(this.implementation!, fixed.output);
        fix.end('passed', { output: fixed.output, summary: fixed.output.summary });
        await this.collectE2eArtifacts(this.workspace!, fix);
        await this.gate();
        await this.publish();
      } catch (error) {
        if (stage.data.status === 'running') stage.end('failed', { error: (error as Error).message });
        throw error;
      } finally {
        await reviewWorkspace.kill();
      }
    }
    throw new StopRun(
      `Not approved after ${this.config.limits.reviewRounds} review rounds`,
      this.config.labels.blocked,
    );
  }

  /** Verify the clean pull request commit before the reviewer can edit the checkout. */
  private async runReviewChecks(workspace: Workspace, stage: StageTrace, headSha: string) {
    const checks: Review['checks'] = [];
    const failures: string[] = [];
    const record = (command: string, { exitCode, stdout, stderr }: ExecResult) => {
      const passed = exitCode === 0;
      // The review on GitHub shows exit codes only. The trace and the reviewer also get a failed
      // command's output, redacted because the suite runs with browser and model credentials.
      const output = passed ? '' : workspace.redact(`${stdout}\n${stderr}`).trim() || '(no output)';
      stage.log(`$ ${command} (exit ${exitCode})${output && `\n${output}`}`);
      if (!passed) failures.push(`\`${command}\` failed:\n\`\`\`\n${tail(output, 60).slice(-8000)}\n\`\`\``);
      checks.push({ name: command, passed, details: `exit ${exitCode}` });
      return passed;
    };
    await assertReviewHead(workspace, headSha);
    for (const command of Object.values(this.config.checks)) {
      record(command, await workspace.exec(command));
      await assertReviewHead(workspace, headSha);
    }
    const suite = await workspace.runE2e();
    const suitePassed = record(suite.command, suite);
    await assertReviewHead(workspace, headSha);
    return { checks, failures, suitePassed };
  }

  /** Returns true when merged, false when the branch changed and needs another review. */
  private async mergeStage(approvedSha: string): Promise<boolean> {
    const mergeWorkspace = await this.openWorkspace('merge', this.branch);
    const stage = this.trace.stage('merge');
    await this.status.update('Merging');
    try {
      await mergeWorkspace.gitRemote(`fetch origin ${shellQuote(this.config.baseBranch)}`);
      const state: MergeState = {};
      const { output, sessionId } = await this.agent<MergeOutcome>(
        stage,
        'merger',
        'task',
        mergeSchema,
        {
          pullNumber: this.pullNumber!,
          branch: this.branch,
          baseBranch: this.config.baseBranch,
          approvedSha,
          checks: renderChecks(this.config),
        },
        undefined,
        mergeWorkspace,
        mergerTools({
          github: this.github,
          workspace: mergeWorkspace,
          config: this.config,
          pullNumber: this.pullNumber!,
          branch: this.branch,
          approvedSha,
          title: this.plan!.title,
          state,
        }),
      );
      // Trust GitHub, not the agent's report.
      const pull = await this.github.getPullRequest(this.pullNumber!);
      stage.end(pull.merged ? 'passed' : 'failed', { output, sessionId, summary: output.reason });
      if (pull.merged) {
        this.trace.event(
          `Merged #${this.pullNumber} as ${state.mergedSha?.slice(0, 7) ?? 'a squash commit'}`,
          pull.html_url,
        );
        return true;
      }
      if (state.pushedSha) {
        this.pushedSha = state.pushedSha;
        this.trace.event(`The merger pushed ${state.pushedSha.slice(0, 7)}; reviewing again`);
        // Keep the implementer's sandbox on the same commit for later fixes.
        await this.workspace!.gitRemote(`fetch origin ${shellQuote(this.branch)}`);
        await this.workspace!.execOrThrow(`git reset --hard origin/${shellQuote(this.branch)}`);
        return false;
      }
      throw new StopRun(`The merger did not merge: ${output.reason}`, this.config.labels.blocked);
    } finally {
      await mergeWorkspace.kill();
    }
  }

  private async agent<T>(
    stage: StageTrace,
    name: 'planner' | 'implementer' | 'reviewer' | 'merger',
    template: string,
    schema: Record<string, unknown>,
    vars: Record<string, unknown>,
    resume?: string,
    workspace: Workspace = this.workspace!,
    tools?: Parameters<typeof runAgent>[0]['tools'],
  ) {
    try {
      return await runAgent<T>({
        agent: loadAgentPrompt(name),
        task: renderTask(name, template, vars),
        workspace,
        config: this.config,
        stage,
        schema,
        resume,
        tools,
      });
    } catch (error) {
      stage.end('failed', { error: (error as Error).message, sessionId: (error as AgentError).sessionId });
      throw error;
    }
  }

  /** Copies the e2e report, traces, and videos of the latest run into the stage's artifacts. */
  private async collectE2eArtifacts(workspace: Workspace, stage: StageTrace, subdir = ''): Promise<void> {
    try {
      const copied = await workspace.download(
        ['.e2e/report.json', '.e2e/results', '.e2e/summary.md'],
        join(stage.artifactsDir, subdir),
      );
      if (copied) stage.addArtifacts([join('artifacts', stage.data.id, subdir, '.e2e')]);
    } catch (error) {
      stage.log(`Could not copy e2e artifacts: ${(error as Error).message}`);
    }
  }

  /**
   * Uploads evidence to the evidence branch and the local trace. Videos also get a GIF
   * preview, because GitHub only plays videos uploaded through its web interface.
   * Returns Markdown that shows each file.
   */
  private async uploadEvidence(
    workspace: Workspace,
    evidence: Evidence[],
    label: string,
    stage: StageTrace,
  ): Promise<string> {
    const files: { path: string; content: Uint8Array; item: Evidence; preview?: string }[] = [];
    const prefix = `issue-${this.issue.number}/${this.trace.data.id}/${label}`;
    for (const item of evidence) {
      if ((await workspace.exec(`test -s ${shellQuote(item.path)}`)).exitCode !== 0) continue;
      const name = basename(item.path);
      files.push({ path: `${prefix}/${name}`, content: await workspace.readFile(item.path), item });
      if (item.kind === 'video') {
        const gif = `/tmp/${name}.gif`;
        const converted = await workspace.exec(
          `ffmpeg -y -loglevel error -i ${shellQuote(item.path)} -vf "fps=8,scale=960:-1:flags=lanczos" -t 30 ${gif}`,
        );
        if (converted.exitCode === 0) {
          files.push({
            path: `${prefix}/${name}.gif`,
            content: await workspace.readFile(gif),
            item: { ...item, kind: 'screenshot', caption: `${item.caption} (preview)` },
            preview: `${prefix}/${name}`,
          });
        }
      }
    }
    if (files.length === 0) return '_No evidence files._';

    const localDir = join(stage.artifactsDir, 'evidence');
    mkdirSync(localDir, { recursive: true });
    for (const file of files) writeFileSync(join(localDir, basename(file.path)), file.content);
    stage.addArtifacts(files.map((file) => `artifacts/${stage.data.id}/evidence/${basename(file.path)}`));

    const ref = this.config.git.evidenceBranch;
    await this.github.commitFiles(
      ref,
      files.map(({ path, content }) => ({ path, content })),
      `Evidence for #${this.issue.number} (${label})`,
    );
    return files
      .map(({ path, item }) => {
        const url = this.github.fileUrl(ref, path);
        return item.kind === 'screenshot'
          ? `**${item.caption}**\n\n![${item.caption}](${url})`
          : `**${item.caption}**: [${basename(path)}](${url})`;
      })
      .join('\n\n');
  }
}

export const STATUS_MARKER = '<!-- e2e-factory-status -->';

/** One issue comment that the factory edits as the run progresses. */
class StatusComment {
  private readonly github: GitHub;
  private readonly issueNumber: number;
  private readonly trace: RunTrace;
  private id: number | undefined;

  constructor(github: GitHub, issueNumber: number, trace: RunTrace) {
    this.github = github;
    this.issueNumber = issueNumber;
    this.trace = trace;
  }

  async update(phase: string, detail?: string): Promise<void> {
    const run = this.trace.data;
    const icon = { running: '⏳', passed: '✅', failed: '❌', skipped: '⏭️' } as const;
    const rows = run.stages
      .filter((stage) => !stage.name.startsWith('sandbox'))
      .map((stage) => {
        const seconds = stage.endedAt ? (Date.parse(stage.endedAt) - Date.parse(stage.startedAt)) / 1000 : undefined;
        const cost = stage.costUsd ? `$${stage.costUsd.toFixed(2)}` : '';
        const summary = (stage.summary ?? stage.error ?? '').split('\n')[0]!.slice(0, 140);
        return `| ${icon[stage.status]} ${stage.name} | ${stage.model ?? ''} | ${seconds ? `${Math.round(seconds)}s` : ''} | ${cost} | ${summary.replaceAll('|', '\\|')} |`;
      });
    const actions = process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : undefined;
    const body = [
      STATUS_MARKER,
      `### 🏭 Factory: ${phase}`,
      detail ? `\n> ${detail.split('\n').join('\n> ')}\n` : '',
      rows.length ? '| Stage | Model | Time | Cost | Result |\n| --- | --- | --- | --- | --- |' : '',
      ...rows,
      '',
      `Run \`${run.id}\`, total $${run.costUsd.toFixed(2)}.` +
        (run.pullRequest ? ` Pull request #${run.pullRequest.number}.` : '') +
        (actions ? ` [Workflow run and trace artifact](${actions}).` : ' Trace: `pnpm factory traces`.') +
        (run.otel ? ` OpenTelemetry trace \`${run.otel.traceId}\`.` : ''),
    ].join('\n');
    try {
      if (this.id) await this.github.updateComment(this.id, body);
      else this.id = (await this.github.comment(this.issueNumber, body)).id;
    } catch (error) {
      console.warn(`Could not update the status comment: ${(error as Error).message}`);
    }
  }
}

/**
 * GitHub refuses a push that creates or updates a file under `.github/workflows/` unless the
 * token may write workflows. Turns that refusal, from the already-redacted git error, into
 * instructions for the operator. Returns undefined for every other failure.
 */
export function workflowPushRefusal(gitError: string, issueNumber: number, baseBranch: string): string | undefined {
  const refusal =
    /refusing to allow an? .+? to create or update workflow `([^`]+)` without `workflows?` (?:permission|scope)/;
  const line = gitError.split('\n').find((text) => refusal.test(text));
  const path = line && refusal.exec(line)?.[1];
  if (!line || !path) return undefined;
  return [
    `GitHub refused to push \`${path}\`: the factory's GitHub token lacks Workflows write permission, which changing a workflow file requires.`,
    `To retry, a repository administrator sets the \`FACTORY_GITHUB_TOKEN\` secret to a fine-grained token or GitHub App token with Workflows: write in addition to the factory's other permissions, then starts a fresh Factory workflow run on \`${baseBranch}\` for issue ${issueNumber} (or runs \`pnpm factory run ${issueNumber}\` with that token). The new run plans and implements the issue again; it does not resume this push.`,
    `GitHub said: ${line.trim()}`,
  ].join('\n');
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40)
      .replace(/-$/, '') || 'task'
  );
}

function list(items: string[]): string {
  return items.length ? items.map((item) => `- ${item}`).join('\n') : '- (none)';
}

/** Reject a moved branch or uncommitted edits left by setup or an earlier check. */
async function assertReviewHead(workspace: Workspace, expected: string, { allowProbes = false } = {}): Promise<void> {
  const command = allowProbes ? 'git rev-parse HEAD' : 'git rev-parse HEAD && git status --porcelain';
  const [actual, changes] = (await workspace.execOrThrow(command)).trimEnd().split('\n', 2);
  if (actual !== expected) {
    throw new Error(
      `Review checkout ${actual} differs from pull request head ${expected}. Retry on the latest commit.`,
    );
  }
  if (changes) {
    throw new Error(`Review checkout at ${expected} has uncommitted changes. Check setup and verification commands.`);
  }
}

/** The host's results cannot substitute for the reviewer's independent checks, or vice versa. */
function checkedReview(report: Review, hostChecks: Review['checks']): Review {
  const reported =
    Array.isArray(report.checks) && report.checks.length > 0
      ? report.checks
      : [{ name: 'Review', passed: false, details: 'No reviewer checks were reported. Verification is required.' }];
  const checks = [...hostChecks, ...reported];
  const failed = checks.filter((check) => check.passed !== true);
  const approved =
    report.verdict === 'approve' &&
    failed.length === 0 &&
    !report.findings.some((finding) => finding.severity === 'blocking');
  const summary = failed.length
    ? `Verification failed for ${failed.map((check) => `\`${check.name}\``).join(', ')}.\n\n${report.summary}`
    : report.summary;
  return { ...report, checks, summary, verdict: approved ? 'approve' : 'request_changes' };
}

function renderChecks(config: FactoryConfig): string {
  return Object.values(config.checks)
    .map((command) => `- \`${command}\``)
    .join('\n');
}

function renderPlan(plan: Plan): string {
  return [
    `## 🗺️ Plan: ${plan.title}`,
    plan.summary,
    `**Approach.** ${plan.approach}`,
    `**Steps**\n${plan.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}`,
    `**Files**\n${list(plan.files.map((file) => `\`${file}\``))}`,
    `**Acceptance criteria**\n${list(plan.acceptanceCriteria)}`,
    `**How the change will be proven**\n${list(plan.verification)}`,
    `**Risks**\n${list(plan.risks)}`,
  ].join('\n\n');
}

function byPath<T extends { path?: string; file?: string }>(items: T[]): T[] {
  return [...new Map(items.map((item) => [item.path ?? item.file, item])).values()];
}

function mergeImplementation(previous: Implementation, next: Implementation): Implementation {
  return {
    summary: next.summary || previous.summary,
    changes: byPath([...previous.changes, ...next.changes]),
    tests: [...new Map([...previous.tests, ...next.tests].map((test) => [`${test.file}#${test.name}`, test])).values()],
    evidence: next.evidence.length > 0 ? next.evidence : previous.evidence,
    commands: next.commands.length > 0 ? next.commands : previous.commands,
    notes: next.notes || previous.notes,
  };
}

function renderPullRequest(input: {
  issue: Issue;
  plan: Plan;
  implementation: Implementation;
  evidence: string;
  trace: RunTrace;
}): string {
  const { implementation } = input;
  return [
    `Closes #${input.issue.number}`,
    '> Written, tested, reviewed, and merged by the e2e software factory. No human wrote or reviewed this code.',
    `## Summary\n${implementation.summary}`,
    `## Changes\n${list(implementation.changes.map((change) => `\`${change.path}\`: ${change.description}`))}`,
    `## Proof\n### e2e tests\n${list(implementation.tests.map((test) => `\`${test.file}\` › ${test.name}: ${test.behavior}`))}`,
    `### Commands run\n${list(implementation.commands.map((command) => `\`${command.command}\`: ${command.outcome}`))}`,
    `### Screenshots and recordings\n${input.evidence}`,
    `## Acceptance criteria\n${list(input.plan.acceptanceCriteria)}`,
    implementation.notes ? `## Notes for the reviewer\n${implementation.notes}` : '',
    `<sub>Factory run \`${input.trace.data.id}\`</sub>`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function renderReview(review: Review, approved: boolean, evidence: string): string {
  return [
    `## ${approved ? '✅ Approved' : '🔁 Changes requested'} by the reviewer agent`,
    review.summary,
    `### Verified\n${list(review.checks.map((check) => `${check.passed === true ? '✅' : '❌'} **${check.name}**: ${check.details}`))}`,
    review.findings.length
      ? `### Findings\n${list(review.findings.map((f) => `**${f.severity}**${f.path ? ` \`${f.path}${f.line ? `:${f.line}` : ''}\`` : ''}: ${f.body}`))}`
      : '',
    evidence ? `### Reviewer evidence\n${evidence}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
