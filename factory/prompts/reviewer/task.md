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

{{checks}}
- `{{e2eCommand}} --no-cache`
- `{{e2eExploreCommand}}`

Save your screenshots to `{{evidenceDir}}/`. Finish with the structured output.
