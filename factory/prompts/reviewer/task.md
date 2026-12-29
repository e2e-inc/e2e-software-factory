Review the pull request for issue #{{issue.number}} at commit `{{headSha}}` (review round {{round}}). The base branch is `{{baseBranch}}`; see the change with `git diff origin/{{baseBranch}}...HEAD`.

# Issue #{{issue.number}}: {{issue.title}}

{{issue.body}}

# Plan

{{plan}}

# What the implementer claims

```json
{{implementation}}
```

# Previous review

{{previousReview}}

# Factory results for `{{headSha}}`

The factory ran these commands in this checkout. Each line shows its exit code. The end of each failed command's output follows the list.

{{checks}}

Inspect the suite report in `.e2e/` before exploration replaces it. Do not repeat these commands. Report your own verification in `checks`.

# Then audit, review, and explore

1. Audit the tests against every acceptance criterion above. Missing or ineffective proof (a test that asserts nothing, asserts only the starting state, or would pass without the change) is blocking.
2. Review the diff for bugs, edge cases, and regressions.
3. Probe the change adversarially (edge inputs, empty states, reloads, flows the tests missed):
   - `{{e2eExploreCommand}} --changed-since origin/{{baseBranch}}`

   A confirmed defect in the changed behavior is blocking. Include its reproduction steps and evidence. If explore returns `skipped` because there is no user-visible change, explain the skip in `summary` and omit exploration from `checks`. Do the same if it exits with `AUTOMATION_UNSUPPORTED` and "exploration concluded nothing", and the diff changes nothing the app shows or does. Any other blocked or failed run counts as a failed check.

Save your screenshots to `{{evidenceDir}}/`. Finish with the structured output.
