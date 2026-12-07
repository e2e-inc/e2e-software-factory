import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { claudeAuthEnv } from './agent.ts';
import { loadEnv, loadFactoryConfig, requireEnv, ROOT } from './config.ts';
import { GitHub, sleep } from './github.ts';
import { runIssue } from './pipeline.ts';
import { loadAgentPrompt } from './prompts.ts';
import { RUNS_DIR } from './trace/recorder.ts';
import { Workspace } from './sandbox.ts';
import { serveTraces } from './trace/viewer.ts';

const HELP = `e2e software factory

Usage:
  pnpm factory run <issue>        Plan, implement, review, and merge one issue
  pnpm factory watch              Pick up open issues labeled "factory", one at a time
  pnpm factory traces [--port]    Browse the traces of every run (default port 4400)
  pnpm factory template [name]    Build the E2B templates (workspace, chromium, or both)
  pnpm factory doctor             Check keys, prompts, the repository, and the E2B templates
  pnpm factory smoke              Run this checkout's e2e suite in an E2B sandbox, as the agents do
`;

loadEnv();
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', default: '4400' },
    interval: { type: 'string', default: '60' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [command, argument] = positionals;

if (values.help || !command) {
  console.log(HELP);
  process.exit(0);
}

const config = await loadFactoryConfig();

switch (command) {
  case 'run': {
    const issueNumber = Number(argument);
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) throw new Error('Usage: pnpm factory run <issue number>');
    const trace = await runIssue({ config, github: github(), issueNumber });
    process.exitCode = trace.data.status === 'passed' ? 0 : 1;
    break;
  }
  case 'watch':
    await watch(Number(values.interval) * 1000);
    break;
  case 'traces':
    serveTraces(RUNS_DIR, Number(values.port));
    break;
  case 'template':
    execFileSync('node', ['factory/template/build.ts', ...(argument ? [argument] : [])], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    break;
  case 'doctor':
    await doctor();
    break;
  case 'smoke':
    await smoke();
    break;
  default:
    console.log(HELP);
    process.exitCode = 1;
}

function github(): GitHub {
  return new GitHub(GitHub.resolveRepo(config.repo), GitHub.resolveToken());
}

/** Polls for issues labeled for the factory that no run has claimed yet. */
async function watch(intervalMs: number): Promise<void> {
  const client = github();
  const claimed = Object.values(config.labels);
  console.log(`Watching ${client.repo} for issues labeled "${config.label}" every ${intervalMs / 1000}s`);
  for (;;) {
    const issues = await client.listIssuesWithLabel(config.label);
    const next = issues.find((issue) => !issue.labels.some((label) => claimed.includes(label.name)));
    if (next) {
      console.log(`\nPicking up #${next.number}: ${next.title}`);
      await runIssue({ config, github: client, issueNumber: next.number }).catch((error: Error) =>
        console.error(error),
      );
      continue;
    }
    await sleep(intervalMs);
  }
}

function ok(label: string): void {
  console.log(`\x1b[32m✓\x1b[0m ${label}`);
}

function bad(label: string, error: unknown): void {
  console.log(`\x1b[31m✗\x1b[0m ${label}: ${(error as Error).message ?? error}`);
  process.exitCode = 1;
}

async function check(label: string, fn: () => unknown): Promise<void> {
  try {
    const detail = await fn();
    ok(detail ? `${label}: ${detail}` : label);
  } catch (error) {
    bad(label, error);
  }
}

async function doctor(): Promise<void> {
  await check('Claude credentials', () => {
    const env = claudeAuthEnv();
    return env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY' : `token for ${env.ANTHROPIC_BASE_URL ?? 'ANTHROPIC_BASE_URL'}`;
  });
  await check('Claude API answers', async () => {
    const env = claudeAuthEnv();
    const base = env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com';
    const headers: Record<string, string> = { 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
    if (env.ANTHROPIC_API_KEY) headers['x-api-key'] = env.ANTHROPIC_API_KEY;
    else headers.authorization = `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`;
    const model = loadAgentPrompt('merger').model;
    const response = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: 'ping' }] }),
    });
    if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
    return `${model} via ${base}`;
  });
  await check(
    'AI_GATEWAY_API_KEY (planner, reviewer, and GPT-6 Luna for e2e agent steps)',
    () => requireEnv('AI_GATEWAY_API_KEY') && '',
  );
  await check('E2B_API_KEY', () => requireEnv('E2B_API_KEY') && '');
  for (const agent of ['planner', 'implementer', 'reviewer', 'merger'] as const) {
    await check(`Prompt ${agent}`, () => {
      const prompt = loadAgentPrompt(agent);
      return `${prompt.model}${prompt.effort ? ` (${prompt.effort})` : ''}`;
    });
  }
  await check('GitHub repository', async () => {
    const client = github();
    const repo = await client.request<{ full_name: string; default_branch: string; permissions?: { push: boolean } }>(
      'GET',
      `https://api.github.com/repos/${client.repo}`,
    );
    if (repo.permissions && !repo.permissions.push) throw new Error('the token cannot push');
    await client.request('GET', `/branches/${config.baseBranch}`);
    return `${repo.full_name}, base branch ${config.baseBranch}`;
  });
  await check(`E2B template ${config.sandbox.template}`, async () => {
    const { Template } = await import('e2b');
    if (!(await Template.exists(config.sandbox.template))) throw new Error('missing; run `pnpm factory template`');
    return '';
  });
  if (config.e2e.browsers === 'e2b') {
    await check('E2B template e2e-chromium', async () => {
      const { Template } = await import('e2b');
      if (!(await Template.exists('e2e-chromium'))) throw new Error('missing; run `pnpm factory template chromium`');
      return '';
    });
  }
}

/** Uploads this working tree to a workspace sandbox and runs the e2e suite there, without GitHub. */
async function smoke(): Promise<void> {
  const workspace = await Workspace.create({
    config,
    repo: 'local/smoke',
    githubToken: '',
    metadata: { purpose: 'smoke' },
  });
  console.log(`Sandbox ${workspace.id}, app at ${workspace.appUrl}`);
  const archive = join(RUNS_DIR, '..', 'smoke.tgz');
  mkdirSync(RUNS_DIR, { recursive: true });
  try {
    execFileSync('sh', ['-c', `git ls-files -co --exclude-standard | tar czf ${archive} -T -`], {
      cwd: ROOT,
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    await workspace.sandbox.files.write('/tmp/repo.tgz', readFileSync(archive).buffer);
    await workspace.execOrThrow(`mkdir -p ${workspace.repoDir} && tar xzf /tmp/repo.tgz -C ${workspace.repoDir}`, {
      cwd: '/home/user',
    });
    for (const setup of config.sandbox.setup) await workspace.execOrThrow(setup);
    const result = await workspace.exec(`${config.e2e.command} --no-cache`, {
      timeoutMs: 20 * 60 * 1000,
      envs: {
        APP_URL: workspace.appUrl,
        APP_PORT: String(config.e2e.appPort),
        APP_TRAFFIC_TOKEN: workspace.trafficToken,
        E2E_BROWSER: config.e2e.browsers,
        E2B_API_KEY: process.env.E2B_API_KEY ?? '',
        AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY ?? '',
      },
    });
    console.log(result.stdout, result.stderr);
    process.exitCode = result.exitCode;
  } finally {
    rmSync(archive, { force: true });
    await workspace.kill();
  }
}
