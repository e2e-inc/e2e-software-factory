### 🟢 e2e: 46 passed
33 agent steps · 88 model calls · 503.0k tokens (93% cached) · $0.0103

<details>
<summary>All 46 tests in 4 files</summary>

|  | Test | Agent | Time |
| --- | --- | --- | --- |
| 🟢 | **tests/factory-agents.e2e.ts** · 27 passed |  | 1.0s |
| 🟢 | factory agents › planner runs on GPT-6.2 Astra |  | 47ms |
| 🟢 | factory agents › reviewer runs on Gemini 4 Neon from Vertex |  | 42ms |
| 🟢 | factory agents › merger runs on Opus 5.5 at medium effort |  | 36ms |
| 🟢 | factory agents › reviewer env routes to Vertex through the AI Gateway |  | 40ms |
| 🟢 | factory agents › planner env uses the gateway even with an Anthropic key |  | 38ms |
| 🟢 | factory agents › Claude agents keep the direct Anthropic path |  | 47ms |
| 🟢 | factory agents › gateway agents need AI_GATEWAY_API_KEY |  | 35ms |
| 🟢 | factory agents › review findings reach the implementer |  | 35ms |
| 🟢 | reviewer task › renders the checks, the uncached suite, and explore scoped to the actual base branch |  | 42ms |
| 🟢 | reviewer task › the default config explores with pnpm test:e2e:explore against origin/main |  | 36ms |
| 🟢 | reviewer task › reviewer instructions audit proof, review the diff, then explore adversarially |  | 35ms |
| 🟢 | merge gate › waits for every required check before merging the approved commit once |  | 34ms |
| 🟢 | merge gate › refuses on a failed check that is not in the required list |  | 31ms |
| 🟢 | merge gate › refuses by name when a required check never appears before the deadline |  | 30ms |
| 🟢 | merge gate › does not treat a check name containing a comma as two required names |  | 34ms |
| 🟢 | merge gate › refuses by name when a required check stays pending past the deadline |  | 50ms |
| 🟢 | merge gate › refuses when the head changes while it waits for checks |  | 37ms |
| 🟢 | merge gate › merges with zero checks when requiredChecks is omitted |  | 35ms |
| 🟢 | merge gate › merges with zero checks when requiredChecks is empty |  | 38ms |
| 🟢 | publish › a refused workflow push leaves the issue open and blocked without a pull request |  | 46ms |
| 🟢 | publish › a refused workflow push ends the publish stage as failed with recovery steps in the trace |  | 38ms |
| 🟢 | publish › a refused workflow push shows a failed publish stage and recovery steps on the issue status |  | 34ms |
| 🟢 | publish › a permitted workflow change is pushed intact and opens the pull request for review |  | 36ms |
| 🟢 | publish › an ordinary change pushes once and opens the pull request |  | 38ms |
| 🟢 | publish › an unrelated push rejection keeps its own reason without workflow token advice |  | 39ms |
| 🟢 | workflow change guidance › the planner prefers the existing factory command over an unnecessary workflow edit |  | 37ms |
| 🟢 | workflow change guidance › the README tells an operator which secret and permission to set and how to rerun `#9` |  | 34ms |
| 🟢 | **tests/readme.e2e.ts** · 5 passed |  | 171ms |
| 🟢 | readme › follows the e2e example outline |  | 32ms |
| 🟢 | readme › introduces the factory, e2e, and an example of its output before the first section |  | 36ms |
| 🟢 | readme › links only to files and folders that exist in the checkout |  | 38ms |
| 🟢 | readme › lists only commands this checkout supports in the scripts table |  | 32ms |
| 🟢 | readme › resolves the hero image and both footer logo variants to local assets |  | 33ms |
| 🟢 | **tests/remaining.e2e.ts** · 10 passed | 26 steps · 69 calls | 2m 59s |
| 🟢 | remaining count › counts a new todo as remaining | 1 step · 3 calls | 7.3s |
| 🟢 | remaining count › counts each added todo | 2 steps · 6 calls | 18.9s |
| 🟢 | remaining count › excludes a completed todo | 3 steps · 8 calls | 21.2s |
| 🟢 | remaining count › excludes every completed todo among several | 4 steps · 11 calls | 28.1s |
| 🟢 | remaining count › counts a todo again when it is unchecked | 4 steps · 10 calls | 26.8s |
| 🟢 | remaining count › shows zero when every todo is done | 2 steps · 5 calls | 8.5s |
| 🟢 | remaining count › drops a deleted todo from the count | 3 steps · 8 calls | 15.6s |
| 🟢 | remaining count › keeps the count when a done todo is deleted | 4 steps · 10 calls | 30.7s |
| 🟢 | remaining count › hides the count when the list is empty |  | 826ms |
| 🟢 | remaining count › keeps the count after a reload | 3 steps · 8 calls | 21.3s |
| 🟢 | **tests/todos.e2e.ts** · 4 passed | 7 steps · 19 calls | 48.6s |
| 🟢 | todos › adds a todo to the list | 1 step · 3 calls | 10.4s |
| 🟢 | todos › marks a todo as done | 3 steps · 8 calls | 17.5s |
| 🟢 | todos › deletes a todo | 3 steps · 8 calls | 19.8s |
| 🟢 | todos › ignores an empty submission |  | 936ms |
</details>

<sub>Tested by [e2e](https://e2e.com) 0.26.1 · 3m 1s · web</sub>
