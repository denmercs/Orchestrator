---
name: story-impl
description: >
  Default Implement phase for the Story pipeline. Adds implementation
  judgment to the step prompt, which owns the cycle steps, the tests to run
  and the marker: follow the plan, no re-planning, no bonus refactors, and
  non-code stories do the named edit. Not for debugging-heavy work (use
  bugfix) or UI parity (use visual-parity-check).
---

# story-impl

The Implement phase for one Story-pipeline story. The step prompt gives the cycle to work, the red-green steps, which tests to run and the marker that ends the step. Follow it. This skill only says how to stay on the plan.

## The plan is the contract

`## Plan` and `## Cycles` in `.harness/state.md` are the contract. Don't re-plan. If the plan is wrong (a path that doesn't fit, a decision nobody made), end with the blocked marker the step prompt names and say why on the next line. The human re-plans.

## Red

Write the test the cycle names. Watch it fail for the right reason, not a syntax error or a missing import. If it passes at once, the test is wrong: fix the test, not the code.

## Green

The smallest change that passes. Touch only the files `**Files:**` names, plus what they truly need. Nothing listed under `**Out of scope:**`. No bonus refactors, no "while I'm here".

## Refactor

Only when the change you just made added obvious duplication or an obviously ugly shape. One pass, then stop. Not a style audit.

## Non-code stories

If the cycle names a file and an edit instead of a test (docs, config, prose), skip Red and Green. Make the edit and check it by rereading the file end to end.

## Voice

Notes in `.harness/state.md` read like a Slack message to a teammate who already knows the project. Short sentences, concrete nouns, no "we will leverage" or "this ensures".
