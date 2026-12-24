# AGENTS.md

This repository is run by a software factory: AI agents write, test, review, and merge every change. Humans write GitHub issues; they don't write or review code.

## The app

A small Vite + TypeScript todo app.

- `index.html`: the page shell.
- `src/main.ts`: rendering and event handlers.
- `src/todos.ts`: pure functions over the todo list. Keep state changes here.
- `src/style.css`: styles.
- `tests/*.e2e.ts`: end-to-end tests.

## Commands

| Task              | Command                                                                   |
| ----------------- | ------------------------------------------------------------------------- |
| Dev server        | `pnpm dev` (port 5173)                                                    |
| Lint (oxlint)     | `pnpm lint`                                                               |
| Format (oxfmt)    | `pnpm fmt`, check with `pnpm fmt:check`                                   |
| Typecheck         | `pnpm typecheck`                                                          |
| All static checks | `pnpm check`                                                              |
| e2e tests         | `pnpm test:e2e`, one test with `pnpm test:e2e tests/<file>.e2e.ts:<line>` |
| e2e explore       | `pnpm test:e2e:explore --changed-since origin/main`                       |

Every change must pass `pnpm check` and `pnpm test:e2e`.

## e2e tests

End-to-end tests use e2e; read .agents/skills/e2e/SKILL.md before writing or running one.

- Agent steps run on GPT-6 Luna with high reasoning (`e2e.config.ts`). Its system prompt is `factory/prompts/e2e-verifier.md`.
- The config starts the dev server itself. In the factory, Chromium runs in an E2B sandbox and reaches the app through `APP_URL`.

## Conventions

- TypeScript in strict mode, ES modules, `.ts` extensions in relative imports.
- Accessible markup first: every control has a label or an accessible name, so tests and users can find it by role.
- Keep changes small and focused on the issue.
- Proof files (screenshots, recordings) go in `evidence/`, which is not committed.

## The factory itself

`factory/` holds the harness: prompts in `factory/prompts/`, code in `factory/src/`. Change it only when an issue asks for a change to the factory.

- In each fresh review sandbox, the factory runs the static checks and `pnpm test:e2e --no-cache` on the pull request commit. The reviewer audits the tests against each acceptance criterion and reviews the diff. The reviewer also runs `pnpm test:e2e:explore --changed-since origin/<base>` (`e2e.exploreCommand` in `factory.config.ts`). Write tests that fail without your change. Tests that assert nothing or only the starting state block review.
- `limits.requiredChecks` in `factory.config.ts` lists CI job names that must appear and pass before `merge_pull_request` merges. With the default `[]`, the merger still waits for pending checks and refuses failed checks. List jobs such as `['Lint, format, typecheck', 'e2e']` only if CI runs on factory pull requests. A missing job makes the merge time out.
