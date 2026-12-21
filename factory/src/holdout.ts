import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { FactoryConfig } from './config.ts';
import type { Workspace } from './sandbox.ts';

const text = z.string().trim().min(1);
const scenario = z.strictObject({ before: text, after: text, action: text.optional() });
const testPath = 'tests/issue-holdout.e2e.ts';

export type Holdout = { base: string; source: string; input: string };

/** Identify malformed opening fences without treating prose mentions as an opt-in. */
function holdoutFences(lines: string[]): number[] {
  return lines.flatMap((line, index) => {
    if (!/^\s*(?:`{3,}|~{3,})\s*e2e-holdout\b/i.test(line)) return [];
    if (line.trim() !== '```e2e-holdout') throw new Error('Use three backticks followed by e2e-holdout');
    return [index];
  });
}

/** Freeze the issue data and the host's test before the implementer starts. */
export async function freezeHoldout(body: string | null, workspace: Workspace): Promise<Holdout | undefined> {
  const lines = body?.split(/\r?\n/) ?? [];
  const starts = holdoutFences(lines);
  const start = starts[0];
  if (start === undefined) return;
  const end = lines.findIndex((line, index) => index > start && line.trim() === '```');
  if (starts.length !== 1 || end < 0) throw new Error('Expected one closed e2e-holdout block');
  const input = scenario.parse(JSON.parse(lines.slice(start + 1, end).join('\n')));
  if (input.before.replace(/\s+/g, ' ') === input.after.replace(/\s+/g, ' ')) {
    throw new Error('The holdout needs distinct before and after text');
  }
  const base = (await workspace.execOrThrow('git rev-parse HEAD')).trim();
  return {
    base,
    source: readFileSync(new URL('../holdout.ts', import.meta.url), 'utf8'),
    input: JSON.stringify(input),
  };
}

/** Reject mixed inputs before applying the proposed app to the base checkout. */
async function restoreApp(workspace: Workspace, head: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error('Expected a full pull request commit SHA');
  // Compare both trees directly. A rename out of the app must also report its destination.
  const paths = await workspace.execOrThrow(`git diff --no-renames --name-only -z HEAD ${head} --`);
  const unsupported = paths
    .split('\0')
    .some(
      (path) => path !== '' && path !== 'index.html' && !path.startsWith('src/') && !/^tests\/.+\.e2e\.ts$/.test(path),
    );
  if (unsupported) {
    throw new Error('Changes outside the holdout scope. Only index.html, src/ and tests/*.e2e.ts may change.');
  }
  await workspace.execOrThrow(`git restore --source=${head} --worktree -- index.html src/`);
}

/** Keep the runner, config and dependencies on the original base. Only the todo app changes. */
export async function verifyHoldout(
  workspace: Workspace,
  config: FactoryConfig,
  holdout: Holdout,
  head?: string,
): Promise<void> {
  const base = (await workspace.execOrThrow('git rev-parse HEAD')).trim();
  if (base !== holdout.base) throw new Error('The holdout base moved. Restart the factory on the new base.');
  if (head !== undefined) await restoreApp(workspace, head);
  await workspace.execOrThrow('mkdir -p .e2e && rm -f .e2e/holdout-result');
  await workspace.sandbox.files.write(`${workspace.repoDir}/${testPath}`, holdout.source);
  const result = await workspace.exec(`${config.e2e.command} ${testPath} --no-cache --retries 0`, {
    envs: {
      FACTORY_HOLDOUT: holdout.input,
      APP_URL: workspace.appUrl,
      APP_PORT: String(config.e2e.appPort),
      APP_TRAFFIC_TOKEN: workspace.trafficToken,
      E2E_BROWSER: config.e2e.browsers,
      E2B_API_KEY: process.env.E2B_API_KEY ?? '',
      AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY ?? '',
    },
  });
  if (result.exitCode !== 0) throw new Error(`Holdout could not verify the app (e2e exit ${result.exitCode})`);
  const observed = new TextDecoder().decode(await workspace.readFile('.e2e/holdout-result'));
  const expected = head === undefined ? 'before' : 'after';
  if (observed !== expected) throw new Error(`Holdout expected the "${expected}" text on ${head ?? base}`);
}
