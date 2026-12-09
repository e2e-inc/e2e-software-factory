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
    // Set to ['Lint, format, typecheck', 'e2e'] once FACTORY_GITHUB_TOKEN is configured so CI runs on factory PRs.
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
