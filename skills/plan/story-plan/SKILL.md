---
name: story-plan
description: >
  Default Plan phase for the Story pipeline. Adds planning judgment to the
  step prompt, which owns the .harness/state.md sections and the marker:
  a tight approach, a real Out of scope list, a first cycle that names the
  failing test, and a split when the story is too big. Not for architecture
  (use arch-plan) or multi-epic roadmaps (use major-feature-roadmap).
---

# story-plan

The Plan phase for one Story-pipeline story. The step prompt says which sections of `.harness/state.md` to write (`## Plan` with its labelled lines, `## Open decisions`, `## Cycles`) and which marker ends the step. Follow it. This skill only says how to write them well.

## Approach

The first lines of `## Plan`: the user's problem in one sentence, in their words rather than the ticket title, then the shortest path that solves it. No alternatives, no "we could also".

## Out of scope

`**Out of scope:**` is the line that keeps Implement from wandering. Name the nearby work a reasonable agent would be tempted to do and this story does not do.

## First cycle

Cycle 1 is where Implement starts, so make it concrete:

- A code change: the first failing test, with its file, test name and one-sentence assertion.
- Not code (docs, config, prose): the file to open and the exact edit, with how to check it.

## Proof

`## Proof` is the one command that shows the change works when run for real, not just in tests. Pick a command that exercises the changed path end to end and exits 0 only when it works, such as a CLI call with `--help` or a small script run. Make `**Expect:**` a short string the output only contains when the change is live, not one that any output would match. UI stories and docs-only stories write `**Exempt:** ui` or `**Exempt:** docs` instead.

## Too big

The plan should fit in roughly twenty lines plus its cycles. If it will not, don't write a vague plan. Say so to the human in your summary, name what to split, and propose the smaller story. Splitting beats a plan the Implement phase will misread.

## Voice

Write it like a Slack message to a teammate who already knows the project. Short sentences, concrete nouns, no "we will leverage" or "this ensures". If a sentence could open a product blog, cut it.
