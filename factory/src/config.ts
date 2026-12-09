import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type FactoryConfig = {
  /** GitHub repository as `owner/name`. Defaults to GITHUB_REPOSITORY, then the `origin` remote. */
  repo?: string;
  /** Branch that factory pull requests target. */
  baseBranch: string;
  /** The label that hands an issue to the factory. */
  label: string;
  sandbox: {
    /** E2B template name built by `pnpm factory template`. */
    template: string;
    /** Sandbox lifetime in ms. E2B caps it by plan (1 hour on Hobby, 24 hours on Pro). */
    timeoutMs: number;
    /** Where the repository is cloned inside the sandbox. */
    repoDir: string;
    /** Commands that prepare a fresh clone, run in order. */
    setup: string[];
  };
  /** Deterministic quality gates. Every command must exit 0 before a PR is opened or merged. */
  checks: Record<string, string>;
  e2e: {
    /** Runs the e2e suite inside the sandbox. */
    command: string;
    /** Runs `e2e explore`; the reviewer adds `--changed-since origin/<baseBranch>`. */
    exploreCommand: string;
    /** `e2b` leases Chromium sandboxes through e2bBrowsers(); `local` uses the Chromium in the workspace. */
    browsers: 'e2b' | 'local';
    /** Port the app's dev server listens on inside the workspace sandbox. */
    appPort: number;
  };
  limits: {
    /** How often the implementer may retry after failing checks. */
    checkAttempts: number;
    /** Review rounds before the factory gives up on an issue. */
    reviewRounds: number;
    /** How long the merger waits for pending CI checks, in ms. */
    ciWaitMs: number;
    /**
     * CI check names (check-run names or status contexts) that must appear and pass before a merge.
     * Omitted or empty: merge once nothing is pending or failing, even if no check ran.
     */
    requiredChecks?: string[];
  };
  git: {
    branchPrefix: string;
    /** Orphan branch that stores screenshots and videos linked from pull requests. */
    evidenceBranch: string;
  };
  labels: {
    inProgress: string;
    done: string;
    blocked: string;
    needsInfo: string;
  };
};

export function defineFactoryConfig(config: FactoryConfig): FactoryConfig {
  return config;
}

export const ROOT = resolve(import.meta.dirname, '../..');

export async function loadFactoryConfig(): Promise<FactoryConfig> {
  const file = resolve(ROOT, 'factory.config.ts');
  if (!existsSync(file)) throw new Error(`Missing ${file}`);
  const mod = (await import(pathToFileURL(file).href)) as { default: FactoryConfig };
  return mod.default;
}

export function loadEnv(): void {
  const file = resolve(ROOT, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} in the environment or in .env`);
  return value;
}
