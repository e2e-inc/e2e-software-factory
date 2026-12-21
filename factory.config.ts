import { defineFactoryConfig } from './factory/src/config.ts';

export default defineFactoryConfig({
  baseBranch: 'main',
  label: 'factory',
  sandbox: {
    template: 'e2e-factory',
    timeoutMs: 60 * 60 * 1000,
    repoDir: '/home/user/repo',
    setup: ['pnpm install --frozen-lockfile'],
  },
  checks: {
    lint: 'pnpm lint',
    format: 'pnpm fmt:check',
    typecheck: 'pnpm typecheck',
  },
  e2e: {
    command: 'pnpm test:e2e',
    exploreCommand: 'pnpm test:e2e:explore',
    browsers: 'e2b',
    appPort: 5173,
  },
  limits: {
    checkAttempts: 3,
    reviewRounds: 3,
    ciWaitMs: 15 * 60 * 1000,
    // List required jobs only when CI runs on factory pull requests. With an empty list, the
    // sandbox checks still have to pass and any pending or failed GitHub check blocks the merge.
    // requiredChecks: ['Lint, format, typecheck', 'e2e'],
    requiredChecks: [],
  },
  git: {
    branchPrefix: 'factory/',
    evidenceBranch: 'factory-evidence',
  },
  labels: {
    inProgress: 'factory:in-progress',
    done: 'factory:done',
    blocked: 'factory:blocked',
    needsInfo: 'factory:needs-info',
  },
});
