# e2e-software-factory

A software factory where no human writes or reviews code: label a GitHub issue `factory`, and four agents carry it to a merged pull request that proves the change works with [e2e](https://www.npmjs.com/package/e2e) tests, screenshots, and recordings.

![The todo app showing "2 remaining" under three todos, one of them done: the remaining count the factory built and proved for issue #1](docs/screenshot.png)

## How it works

The factory changes the small Vite + TypeScript todo app in this repository (`index.html`, `src/`). The app is the example; the factory lives in `factory/`. The screenshot above is the implementer's own proof for issue #1, which added the remaining count.

```mermaid
flowchart LR
  issue[Issue labeled factory] --> planner
  planner -->|plan comment| implementer
  implementer --> checks{oxlint, oxfmt, tsc, proof}
  checks -->|fail| implementer
  checks -->|pass| pr[Pull request + evidence]
  pr --> reviewer
  reviewer -->|changes requested| implementer
  reviewer -->|approved commit| merger
  merger -->|pushed a fix| reviewer
  merger --> merged[Merged, issue closed]
```

| Agent        | Default model                          | Job                                                                                                                                                                                                                                                                                    |
| ------------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Planner      | GPT-6.2 Astra, high effort             | Reads the issue and the code, writes the plan, the acceptance criteria, and how each one will be proven. Asks the author a question when the issue can't be built as written.                                                                                                          |
| Implementer  | Claude Opus 5.5, medium effort         | Writes the code and the e2e tests, runs them, and saves screenshots and recordings as proof.                                                                                                                                                                                           |
| Reviewer     | Gemini 4 Neon (Vertex AI), high effort | A separate agent in a fresh sandbox. Re-runs every check and the whole e2e suite with `--no-cache`, audits the tests against each acceptance criterion, reviews the diff, then runs `e2e explore --changed-since origin/<base>` to probe the change, and approves or requests changes. |
| Merger       | Claude Opus 5.5, medium effort         | Lands the exact commit the reviewer approved, once CI is green. Resolves merge conflicts, which sends the change back to review.                                                                                                                                                       |
| e2e verifier | GPT-6 Luna, high reasoning             | Runs every `agent.act` and `agent.assert` step in the e2e tests in a real browser.                                                                                                                                                                                                     |

- **Proof gate.** The factory runs `pnpm lint` (oxlint), `pnpm fmt:check` (oxfmt), and `pnpm typecheck` itself, and requires a changed e2e test and at least one screenshot or recording before it opens a pull request. The merger's `merge_pull_request` tool refuses any commit except the one the reviewer approved, refuses on any failed check, and waits for pending checks and for every name in `limits.requiredChecks`.
- **Adversarial review.** After the checks, the reviewer treats tests that assert nothing, assert only the starting state, or would pass without the change as blocking. Then it runs `pnpm test:e2e:explore --changed-since origin/<base>` (the `e2e.exploreCommand` in [`factory.config.ts`](factory.config.ts)), which drives the app through what the branch changed: edge inputs, empty states, reloads, and flows the tests missed. A confirmed defect in the changed behavior blocks the merge.
- **Review loop.** When the reviewer requests changes, the factory sends its summary, every check with its result, and every finding (severity, `path:line`, body) to the implementer's own session ([`fix-review.md`](factory/prompts/implementer/fix-review.md)), runs the checks again, and starts a new review round. Retry limits live in [`factory.config.ts`](factory.config.ts).
- **Claude Agent SDK on the host, Claude Code in E2B.** Each agent is a `query()` from `@anthropic-ai/claude-agent-sdk` whose Claude Code process runs inside an [E2B](https://e2b.dev) sandbox, while the SDK, the traces, and the tools that hold credentials stay on the host ([`factory/src/sandbox.ts`](factory/src/sandbox.ts)). The planner and implementer share a workspace sandbox; each review round and the merge get a fresh clone in a new one. e2e tests lease Chromium from E2B with [`e2bBrowsers()`](https://docs.e2b.dev/agents/e2e).
- **Any model, through the AI Gateway.** A `provider/model` ID (such as `openai/gpt-6.2-astra`) runs Claude Code against the Vercel AI Gateway's `/claude-code` endpoint with `AI_GATEWAY_API_KEY`, even when `ANTHROPIC_API_KEY` is set; `providerOptions` such as `gateway: { only: [vertex] }` pin the provider. Claude model IDs such as `claude-opus-5-5` keep the direct Anthropic path. Claude Code prices tokens from its own table, so the cost (and `maxBudgetUsd`) shown for non-Claude agents may be zero or wrong ([`factory/src/agent.ts`](factory/src/agent.ts)).
- **No GitHub token in the sandbox.** Clones, fetches, and pushes pass the token to that single git command. The merger's GitHub actions are host-side MCP tools.
- **Structured hand-offs.** Each agent ends with JSON that matches a schema ([`factory/src/schemas.ts`](factory/src/schemas.ts)), so the pipeline never parses prose.

### Check a visible change independently

For a change to the todo app, add one block like this to the GitHub issue.

```e2e-holdout
{"before":"Nothing to do yet.","after":"Your list is empty."}
```

The factory freezes the issue data and [e2e test](factory/holdout.ts) before coding. In a fresh sandbox, the test opens `/` and looks for exactly one of the two texts. The factory requires the old text on the original base and the new text on each pull request commit it reviews. A missing result or failed run stops the factory. Each verifier checks the base commit when it starts. If the base has moved, restart the run. The base can still change between verification and merge. Check the holdout stages in the run trace.

For a flow, add an optional `"action"` string such as `"Add a todo named Buy milk"`. e2e runs that goal with `agent.act` before checking the text. Choose an action that already works on the base. Each comparison adds a sandbox and browser run per side, plus model calls for actions.

The issue is public to the implementer. The verifier uses the original runner and dependencies and takes only `index.html` and `src/` from the proposed commit. The check also allows changes to `tests/*.e2e.ts`, which run separately in the usual suite. Any other changed path stops the comparison, including a new dependency or build setting. Leave out the block for other issues. The usual tests and review still apply.

### Prompts and settings

Every prompt is Markdown under [`factory/prompts/`](factory/prompts):

```
factory/prompts/
  planner/      system.md  task.md
  implementer/  system.md  task.md  fix-checks.md  fix-review.md
  reviewer/     system.md  task.md
  merger/       system.md  task.md
  e2e-verifier.md
```

- `system.md` is the agent's system prompt, appended to Claude Code's. Its frontmatter sets `model`, `effort`, `maxTurns`, `maxBudgetUsd`, `disallowedTools`, and `providerOptions`.
- The other files are the task the agent receives. `{{issue.title}}`-style placeholders are filled in at run time; an unknown placeholder fails the run instead of sending an empty string.
- [`e2e-verifier.md`](factory/prompts/e2e-verifier.md) is the system prompt of the GPT-6 Luna agent inside e2e tests; [`e2e.config.ts`](e2e.config.ts) reads it.

Pipeline settings (labels, sandbox template, checks, retry limits) live in [`factory.config.ts`](factory.config.ts).

### Issue labels

| Label                 | Meaning                                                                                       |
| --------------------- | --------------------------------------------------------------------------------------------- |
| `factory`             | You: build this.                                                                              |
| `factory:in-progress` | A run is working on it.                                                                       |
| `factory:needs-info`  | The planner asked a question in a comment. Answer it, remove the label, and re-add `factory`. |
| `factory:blocked`     | The run stopped. The status comment and the trace say why.                                    |
| `factory:done`        | Merged and closed.                                                                            |

### Evidence and traces

Each pull request carries the implementer's screenshots and recordings, and the issue gets a status comment that the factory edits as it goes, with each stage's model, time, cost, and result. Every run is also traced:

1. **Live in the terminal**: one line per message and tool call, color-coded by agent.
2. **Trace viewer**: `pnpm factory traces` serves http://localhost:4400 with every run: a timeline of stages, each agent's full transcript, cost and tokens per stage, the e2e reports and GPT-6 Luna traces, and the screenshots and videos. Each run is also a self-contained `.factory/runs/<run>/index.html`. In GitHub Actions, the folder is uploaded as the `factory-trace-*` artifact.
3. **OpenTelemetry** (optional): set `OTEL_EXPORTER_OTLP_ENDPOINT` (and `OTEL_EXPORTER_OTLP_HEADERS`) to send each run to any OTLP backend as one trace, with a span per stage and Claude Code's own spans nested under each agent. Set `FACTORY_OTEL_REDACT=1` to leave prompts and tool content out. For Langfuse, for example:

   ```bash
   OTEL_EXPORTER_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel
   OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic $(printf '%s' "$LANGFUSE_PUBLIC_KEY:$LANGFUSE_SECRET_KEY" | base64)"
   ```

## Getting started

Requires Node.js 24.8+ and pnpm.

### Run the todo app

```bash
pnpm install
pnpm dev
```

Open [http://localhost:5173](http://localhost:5173). The app needs no keys.

### Set up the factory

```bash
cp .env.example .env        # then fill in the keys
pnpm factory template       # build the E2B templates once: e2e-factory and e2e-chromium
pnpm factory doctor         # check keys, prompts, the repository, and the templates
```

| Variable             | Used for                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`  | Optional. The Claude agents (implementer, merger). Without it, they reach Claude through the Vercel AI Gateway with `AI_GATEWAY_API_KEY`. |
| `AI_GATEWAY_API_KEY` | The planner (GPT-6.2 Astra), the reviewer (Gemini 4 Neon on Vertex), and GPT-6 Luna for e2e agent steps, through the Vercel AI Gateway.   |
| `E2B_API_KEY`        | Sandboxes for the agents and the browsers.                                                                                                |
| `GITHUB_TOKEN`       | Optional locally (falls back to `gh auth token`). Needs contents, issues, and pull requests write access.                                 |

### Run it from GitHub (recommended)

1. Add `ANTHROPIC_API_KEY`, `AI_GATEWAY_API_KEY`, and `E2B_API_KEY` as repository secrets.
2. Optional: add `FACTORY_GITHUB_TOKEN`, a fine-grained token or GitHub App token. Pull requests opened with the default `GITHUB_TOKEN` don't trigger other workflows, so without it CI doesn't run on factory pull requests and the merger relies on the reviewer's own verification. With the token set, also list the CI job names in `limits.requiredChecks` in [`factory.config.ts`](factory.config.ts), such as `['Lint, format, typecheck', 'e2e']`: the merger then waits until every listed check has appeared and passed, instead of merging while no check has reported yet. The default `[]` merges once nothing is pending or failing, even when no check ran; a listed name that never reports (no CI-triggering token, or a workflow name instead of the job name) makes the merge time out after `ciWaitMs`.
3. Write an issue and add the `factory` label. [`.github/workflows/factory.yml`](.github/workflows/factory.yml) does the rest and uploads the trace as an artifact.

#### When GitHub refuses a workflow change

GitHub rejects a push that creates or updates a file under `.github/workflows/` unless the token may write workflows. The factory then stops before opening a pull request, labels the issue `factory:blocked`, and its status comment names the refused file. `contents: write` or `actions: write` on the built-in `GITHUB_TOKEN` is no substitute. To recover:

1. A repository administrator sets or replaces the `FACTORY_GITHUB_TOKEN` repository secret with a repository-scoped fine-grained personal access token or GitHub App installation token that has Workflows write permission in addition to contents, issues, and pull requests write.
2. Start a fresh run: dispatch the Factory workflow on `main` with the issue number (for example `9`), or run `pnpm factory run 9` locally with that token as `FACTORY_GITHUB_TOKEN`. The new run plans and implements the issue again; re-running the old workflow run may use an older revision and does not resume the rejected push.

### Run it locally

```bash
pnpm factory run 12     # one issue
pnpm factory watch      # pick up labeled issues as they come
pnpm factory traces     # browse the traces
```

## End-to-end tests

The todo app's tests are [`tests/todos.e2e.ts`](tests/todos.e2e.ts) (adding, completing, and deleting todos) and [`tests/remaining.e2e.ts`](tests/remaining.e2e.ts) (the remaining count).

By default, GPT-6 Luna drives the page with `agent.act`. On pull requests from forks, [CI](.github/workflows/ci.yml) sets `E2E_FORK_PR=true`. In that mode, [the todo fixture](tests/todo-actions.ts) uses role locators in Chromium without a model key. The tests use the same assertions in every run.

[`tests/factory-agents.e2e.ts`](tests/factory-agents.e2e.ts) checks the factory's own agent settings, model routing, reviewer task, and merge gate without a browser, and [`tests/readme.e2e.ts`](tests/readme.e2e.ts) checks this README's outline, links, and images.

Locally, Chromium runs on your machine. Install it once (add `--with-deps` on a bare Linux machine), then run the suite:

```bash
pnpm exec e2e-web install chromium
pnpm test:e2e
```

[`e2e.config.ts`](e2e.config.ts) starts the Vite dev server itself, so there's nothing else to start. Agent steps need `AI_GATEWAY_API_KEY` in `.env`. Run one test with `pnpm test:e2e tests/<file>.e2e.ts:<line>`, and add `--no-cache` to make GPT-6 Luna run every agent step live instead of replaying the cache.

To explore what your branch changed instead of running a test file, run `pnpm test:e2e:explore --changed-since origin/main`: GPT-6 Luna plans and drives flows through the change and reports each defect with a screenshot. The reviewer runs the same command against the pull request's base branch.

To run the suite the way the agents do, with the app in an E2B workspace sandbox and Chromium in its own E2B sandbox, run `pnpm factory smoke`. It needs `E2B_API_KEY` and the templates from `pnpm factory template`.

## Scripts

| Command                    | Description                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `pnpm dev`                 | Start the todo app's dev server on port 5173                                              |
| `pnpm build`               | Build the todo app for production                                                         |
| `pnpm lint`                | Lint with oxlint                                                                          |
| `pnpm fmt`                 | Format with oxfmt (`pnpm fmt:check` to check only)                                        |
| `pnpm typecheck`           | Type-check with tsc                                                                       |
| `pnpm check`               | Run lint, format check, and typecheck                                                     |
| `pnpm test:e2e`            | Run the e2e tests                                                                         |
| `pnpm test:e2e:explore`    | Explore the app for bugs; add `--changed-since origin/main` to focus on a branch's change |
| `pnpm factory run <issue>` | Plan, implement, review, and merge one issue                                              |
| `pnpm factory watch`       | Pick up open issues labeled `factory`, one at a time                                      |
| `pnpm factory traces`      | Browse the traces of every run on port 4400                                               |
| `pnpm factory template`    | Build the E2B templates (workspace, chromium, or both)                                    |
| `pnpm factory doctor`      | Check keys, prompts, the repository, and the E2B templates                                |
| `pnpm factory smoke`       | Run this checkout's e2e suite in an E2B sandbox, as the agents do                         |

<a href="https://e2e.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/e2e-logo-white.png">
    <img src="docs/e2e-logo-black.png" alt="e2e" width="160">
  </picture>
</a>
