import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from 'e2e';
import { freezeHoldout, verifyHoldout } from '../factory/src/holdout.ts';
import type { Workspace } from '../factory/src/sandbox.ts';
import config from '../factory.config.ts';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const input = { before: 'Nothing to do yet.', after: 'Your list is empty.' };
const issue = ['```e2e-holdout', JSON.stringify(input), '```'].join('\r\n');

/** Record what the host sends to a fresh verifier and supply a controlled browser outcome. */
function verifier(observed: string, exitCode = 0, revision = base) {
  const calls: string[] = [];
  const workspace = {
    repoDir: '/repo',
    execOrThrow(command: string) {
      calls.push(command);
      return command === 'git rev-parse HEAD' ? revision : '';
    },
    sandbox: {
      files: {
        write(path: string, source: string) {
          calls.push(path, source);
        },
      },
    },
    exec(command: string, options: { envs: Record<string, string> }) {
      calls.push(command, options.envs.FACTORY_HOLDOUT!);
      return { exitCode };
    },
    readFile() {
      return new TextEncoder().encode(observed);
    },
  } as unknown as Workspace;
  return { calls, workspace };
}

test.describe('factory holdout', () => {
  test('ordinary issues do no extra work', async () => {
    const { workspace, calls } = verifier('');
    expect(await freezeHoldout(null, workspace)).toBeUndefined();
    expect(await freezeHoldout('Change the heading', workspace)).toBeUndefined();
    expect(await freezeHoldout('Explain `e2e-holdout` in the docs.', workspace)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test('rejects malformed, duplicate and indistinguishable scenarios', async () => {
    const { workspace } = verifier('');
    for (const body of [
      issue.slice(0, -3),
      issue.replace('e2e-holdout', 'e2e-holdout json'),
      issue.replaceAll('```', '~~~'),
      issue + '\n' + issue,
      issue.replace('Your list is empty.', 'Nothing  to do yet.'),
      issue.replace('after', 'unknown'),
      issue.replace('Your list is empty.', ' '),
    ]) {
      await assert.rejects(freezeHoldout(body, workspace));
    }
  });

  test('uses the same test and action on the base and the exact proposed app', async () => {
    const original = verifier('before');
    const proposed = verifier('after');
    const action = 'Add a todo named "Buy milk"';
    const data = JSON.stringify({ ...input, action });
    const frozen = (await freezeHoldout(issue.replace(JSON.stringify(input), data), original.workspace))!;
    await verifyHoldout(original.workspace, config, frozen);
    await verifyHoldout(proposed.workspace, config, frozen, head);

    const run = [
      '/repo/tests/issue-holdout.e2e.ts',
      frozen.source,
      'pnpm test:e2e tests/issue-holdout.e2e.ts --no-cache --retries 0',
      data,
    ];
    expect(original.calls.slice(-4)).toEqual(run);
    expect(proposed.calls.slice(-4)).toEqual(run);
    expect(proposed.calls).toContain(`git restore --source=${head} --worktree -- index.html src/`);
  });

  test('restores the proposed app but refuses a different runner or build input', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'factory-holdout-'));
    const run = (command: string) => execSync(command, { cwd, encoding: 'utf8' });
    const write = (path: string, value: string) => writeFileSync(join(cwd, path), value);
    const tree = () => run('git add index.html src tests vite.config.ts && git write-tree').trim();
    try {
      run('git init -q');
      mkdirSync(join(cwd, 'src'));
      mkdirSync(join(cwd, 'tests'));
      write('index.html', 'original');
      write('src/main.ts', 'original');
      write('vite.config.ts', 'original');
      tree();
      run('git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm base');
      const { workspace } = verifier('after');
      workspace.execOrThrow = async (command) => run(command);
      const frozen = (await freezeHoldout(issue, workspace))!;

      write('index.html', 'proposed');
      write('tests/example.e2e.ts', 'new test');
      const app = tree();
      write('vite.config.ts', 'changed');
      const mixed = tree();
      run('git restore --source=HEAD --staged --worktree -- .');

      await assert.rejects(verifyHoldout(workspace, config, frozen, mixed), /outside the holdout/);
      expect(readFileSync(join(cwd, 'index.html'), 'utf8')).toBe('original');
      await verifyHoldout(workspace, config, frozen, app);
      expect(readFileSync(join(cwd, 'index.html'), 'utf8')).toBe('proposed');
      expect(readFileSync(join(cwd, 'vite.config.ts'), 'utf8')).toBe('original');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('blocks an already satisfied issue, an unchanged app and an inconclusive run', async () => {
    const frozen = (await freezeHoldout(issue, verifier('').workspace))!;
    await assert.rejects(verifyHoldout(verifier('after').workspace, config, frozen), /expected the "before"/);
    await assert.rejects(verifyHoldout(verifier('before').workspace, config, frozen, head), /expected the "after"/);
    const missing = verifier('').workspace;
    missing.readFile = async () => {
      throw new Error('Missing result');
    };
    await assert.rejects(verifyHoldout(missing, config, frozen, head), /Missing result/);
    await assert.rejects(verifyHoldout(verifier('before', 3).workspace, config, frozen), /e2e exit 3/);
    await assert.rejects(verifyHoldout(verifier('after', 1).workspace, config, frozen, head), /e2e exit 1/);
    await assert.rejects(verifyHoldout(verifier('after', 0, head).workspace, config, frozen, head), /base moved/);
  });
});
