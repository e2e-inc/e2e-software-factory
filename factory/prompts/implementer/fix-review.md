The reviewer agent requested changes. Your work is already pushed; the factory pulls nothing new into this sandbox, so your working tree is the pull request.

{{review}}

Reproduce each failed check and fix its cause, even if the reviewer listed no blocking finding. Fix every **blocking** finding. Apply a suggestion when it is right and cheap. Otherwise explain in `notes` why you left it. Re-run the affected tests and the checks, and record new evidence when the visible behavior changed.

Finish with the structured output, covering the whole change: all tests and all current evidence.
