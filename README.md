# e2e software factory

A software factory where **no human writes code and no human reviews code**. You write a GitHub issue and add the `factory` label. Four agents carry it to a merged pull request, and the pull request proves the change works with e2e tests, screenshots, and recordings.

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

| Agent        | Default model                          | Job                                                                                                                                                                           |
| ------------ | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Planner      | GPT-6.2 Astra, high effort             | Reads the issue and the code, writes the plan, the acceptance criteria, and how each one will be proven. Asks the author a question when the issue can't be built as written. |
| Implementer  | Claude Opus 5.5, medium effort         | Writes the code and the e2e tests, runs them, and saves screenshots and recordings as proof.                                                                                  |
| Reviewer     | Gemini 4 Neon (Vertex AI), high effort | A separate agent in a fresh sandbox. Re-runs every check and the whole e2e suite with `--no-cache`, walks the app itself, and approves or requests changes.                   |
| Merger       | Claude Opus 5.5, medium effort         | Lands the exact commit the reviewer approved, once CI is green. Resolves merge conflicts, which sends the change back to review.                                              |
| e2e verifier | GPT-6 Luna, high reasoning             | Runs every `agent.act` and `agent.assert` step in the e2e tests in a real browser.                                                                                            |

## How it works

- **Claude Agent SDK on the host, Claude Code in E2B.** Each agent is a `query()` from `@anthropic-ai/claude-agent-sdk`. Through `spawnClaudeCodeProcess`, the Claude Code process runs inside an [E2B](https://e2b.dev) sandbox, so every shell command and file edit happens there, while the SDK, the traces, and the tools that hold credentials stay on the host. See [`factory/src/sandbox.ts`](factory/src/sandbox.ts).
- **Any model, through the AI Gateway.** A frontmatter `model` written as `provider/model` (such as `openai/gpt-6.2-astra`) runs Claude Code against the Vercel AI Gateway's `/claude-code` endpoint with `AI_GATEWAY_API_KEY`, even when `ANTHROPIC_API_KEY` is set. `providerOptions` in the frontmatter is sent as the request's gateway provider options, for example `gateway: { only: [vertex] }` to pin the provider. Claude model IDs such as `claude-opus-5-5` keep the direct Anthropic path. Claude Code prices tokens from its own table, so the cost (and `maxBudgetUsd`) shown for non-Claude agents may be zero or wrong. See [`factory/src/agent.ts`](factory/src/agent.ts).
- **Review feedback goes back to the implementer.** When the reviewer requests changes, the factory sends its summary, every check with its result, and every finding (severity, `path:line`, body) to the implementer's own session ([`fix-review.md`](factory/prompts/implementer/fix-review.md)), runs the checks again, and starts a new review round.
- **One sandbox per role.** The planner and implementer share a workspace sandbox. Each review round and the merge get a fresh clone in a new sandbox, so the reviewer can't lean on the implementer's state.
- **Browsers in E2B too.** e2e tests lease Chromium from E2B with [`e2bBrowsers()`](https://docs.e2b.dev/agents/e2e). The browser opens the app through the workspace sandbox's private URL, using the sandbox's traffic access token.
- **Rules in code, not in prompts.** The factory runs `pnpm lint` (oxlint), `pnpm fmt:check` (oxfmt), and `pnpm typecheck` itself, and requires a changed e2e test and at least one screenshot or recording before it opens a pull request. The merger's `merge_pull_request` tool refuses any commit except the one the reviewer approved, and waits for CI.
- **No GitHub token in the sandbox.** Clones, fetches, and pushes pass the token to that single git command. The merger's GitHub actions are host-side MCP tools.
- **Structured hand-offs.** Each agent ends with JSON that matches a schema ([`factory/src/schemas.ts`](factory/src/schemas.ts)), so the pipeline never parses prose.

## Prompts

Every prompt is Markdown under [`factory/prompts/`](factory/prompts). Edit them freely:

```
factory/prompts/
  planner/      system.md  task.md
  implementer/  system.md  task.md  fix-checks.md  fix-review.md
  reviewer/     system.md  task.md
  merger/       system.md  task.md
  e2e-verifier.md
```

- `system.md` is the agent's system prompt, appended to Claude Code's. Its frontmatter sets the agent's `model`, `effort`, `maxTurns`, `maxBudgetUsd`, `disallowedTools`, and `providerOptions` (AI Gateway provider options for `provider/model` IDs).
- The other files are the task the agent receives. `{{issue.title}}`-style placeholders are filled in at run time; an unknown placeholder fails the run instead of sending an empty string.
- `e2e-verifier.md` is the system prompt of the GPT-6 Luna agent inside e2e tests. Its frontmatter sets the model and the reasoning effort. `e2e.config.ts` reads it.

Pipeline settings (labels, sandbox template, checks, retry limits) live in [`factory.config.ts`](factory.config.ts).

## Observability

Every run is traced three ways:

1. **Live in the terminal**: one line per message and tool call, color-coded by agent.
2. **Local trace viewer**: `pnpm factory traces` serves http://localhost:4400 with every run: a timeline of stages, each agent's full transcript (prompts, tool calls and results, structured output), cost and tokens per stage, the e2e reports and GPT-6 Luna traces, and the screenshots and videos. Each run is also a self-contained `.factory/runs/<run>/index.html`. In GitHub Actions, the folder is uploaded as the `factory-trace-*` artifact.
3. **OpenTelemetry** (optional): set `OTEL_EXPORTER_OTLP_ENDPOINT` (and `OTEL_EXPORTER_OTLP_HEADERS`) to send each run to any OTLP backend as **one trace**: a `factory.run` span, a span per stage, and nested under each agent's stage the `claude_code.interaction`, `claude_code.llm_request`, and `claude_code.tool` spans that Claude Code exports from inside the sandbox, with prompts and tool content included. Set `FACTORY_OTEL_REDACT=1` to leave the content out. For Langfuse, for example:

   ```bash
   OTEL_EXPORTER_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel
   OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic $(printf '%s' "$LANGFUSE_PUBLIC_KEY:$LANGFUSE_SECRET_KEY" | base64)"
   ```

The issue also gets a status comment that the factory edits as it goes, with each stage's model, time, cost, and result.

## Setup

Requires Node.js 24.8+ and pnpm.

```bash
pnpm install
cp .env.example .env        # then fill in the keys
pnpm factory template       # build the E2B templates once: e2e-factory and e2e-chromium
pnpm factory doctor         # check keys, prompts, the repository, and the templates
pnpm factory smoke          # run this checkout's e2e suite in E2B, the way the agents do
```

| Variable             | Used for                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`  | The Claude agents (implementer, merger). Without it, they reach Claude through the Vercel AI Gateway with `AI_GATEWAY_API_KEY`.         |
| `AI_GATEWAY_API_KEY` | The planner (GPT-6.2 Astra), the reviewer (Gemini 4 Neon on Vertex), and GPT-6 Luna for e2e agent steps, through the Vercel AI Gateway. |
| `E2B_API_KEY`        | Sandboxes for the agents and the browsers.                                                                                              |
| `GITHUB_TOKEN`       | Optional locally (falls back to `gh auth token`). Needs contents, issues, and pull requests write access.                               |

### Run it from GitHub (recommended)

1. Add `ANTHROPIC_API_KEY`, `AI_GATEWAY_API_KEY`, and `E2B_API_KEY` as repository secrets.
2. Optional: add `FACTORY_GITHUB_TOKEN`, a fine-grained token or GitHub App token. Pull requests opened with the default `GITHUB_TOKEN` don't trigger other workflows, so without it CI doesn't run on factory pull requests and the merger relies on the reviewer's own verification.
3. Write an issue and add the `factory` label. [`.github/workflows/factory.yml`](.github/workflows/factory.yml) does the rest.

### Run it locally

```bash
pnpm factory run 12     # one issue
pnpm factory watch      # pick up labeled issues as they come
pnpm factory traces     # browse the traces
```

## Issue labels

| Label                 | Meaning                                                                                       |
| --------------------- | --------------------------------------------------------------------------------------------- |
| `factory`             | You: build this.                                                                              |
| `factory:in-progress` | A run is working on it.                                                                       |
| `factory:needs-info`  | The planner asked a question in a comment. Answer it, remove the label, and re-add `factory`. |
| `factory:blocked`     | The run stopped. The status comment and the trace say why.                                    |
| `factory:done`        | Merged and closed.                                                                            |

## Repository layout

```
factory/
  prompts/            Agent prompts and settings (Markdown)
  src/
    cli.ts            pnpm factory <command>
    pipeline.ts       planner → implementer → checks → reviewer → merger
    agent.ts          One Claude Agent SDK run in a sandbox
    sandbox.ts        E2B workspace and the Claude Code process adapter
    tools.ts          Host-side merge tools with the merge rules
    github.ts         GitHub REST client
    schemas.ts        Structured outputs of each agent
    trace/            Recorder, console output, OpenTelemetry, trace viewer
  template/build.ts   E2B templates
factory.config.ts     Pipeline settings
src/, index.html      The app the factory builds
tests/                e2e tests
e2e.config.ts         e2e: GPT-6 Luna, E2B browsers
```
