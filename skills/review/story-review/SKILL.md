---
name: story-review
description: >
  Default Review phase for the Story pipeline. Adds review judgment to the
  step prompt, which owns the checklist format and the marker: scope against
  the plan, the story's problem solved, each cycle's test real, then a
  correctness walk. No nits. Not for team peer review (use peer-review)
  or security sweeps (use security-plan).
---

# story-review

The Review phase for one Story-pipeline story. The step prompt says how to write `## Review findings` (one `blocking:` or `non-blocking:` checkbox per problem), what to run and which marker ends the step. Follow it. This skill only says what to look for. Adversarial on scope and correctness, nothing else.

## Scope

`## Plan` in `.harness/state.md` is the yardstick. A changed file outside `**Files:**` with no reason the story needs it, or anything listed under `**Out of scope:**`, is **blocking**. Name the file and the line of the plan it breaks.

## Problem

Does the diff solve the problem the story and the first lines of `## Plan` name, and meet each acceptance check? If not, **blocking**, with one sentence on what is missing.

## Cycle tests

Each ticked cycle in `## Cycles` has its test, the test runs, and it asserts what the cycle named. Missing or weaker is **blocking**.

## Walk

Read the diff for real correctness bugs (wrong condition, off-by-one, missing null guard, resource leak) and obvious reuse or simplification wins (two near-identical blocks, a loop that is one map call). Not a style audit.

## No nits

Spelling, formatting, naming taste: skip. The lint and format gates handle those. Prefer `non-blocking:` when unsure; a blocking finding stops the story.

## Voice

Findings read like a Slack message to a teammate who already knows the project. Short sentences, concrete nouns, no "we will leverage" or "this ensures".
