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

# Checks you must run yourself

Run these first, and record each result before you explore:

{{checks}}
- `{{e2eCommand}} --no-cache`

# Then audit, review, and explore

1. Audit the tests against every acceptance criterion above. Missing or ineffective proof (a test that asserts nothing, asserts only the starting state, or would pass without the change) is blocking.
2. Review the diff for bugs, edge cases, and regressions.
3. Probe the change adversarially (edge inputs, empty states, reloads, flows the tests missed):
   - `{{e2eExploreCommand}}`

   A confirmed defect in the changed behavior is blocking; include its reproduction steps and evidence. Say whether exploration ran cleanly, was skipped, or was blocked.

Save your screenshots to `{{evidenceDir}}/`. Finish with the structured output.
