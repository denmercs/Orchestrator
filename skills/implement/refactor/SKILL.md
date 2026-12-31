---
name: refactor
description: Refactor playbook for a refactor-shaped story - pin current behaviour with characterization tests first, commit them alone, then restructure with those tests unchanged and end with no more source lines than you started with.
---

# Refactor

Use this when the work is to change how code is built without changing what it does. The tests that pin today's behaviour come first; the restructuring comes second.

## Steps

1. **Find the code being moved.** Name the files, functions and callers the story touches. Note what already has tests and what does not.
2. **Write characterization tests through the public interface.** Call the code the way its callers do and assert what it returns or does today, even where that looks odd. Do not reach into private helpers; they are about to move.
3. **See them pass.** They describe current behaviour, so they must pass on the untouched code. A failing one means the test is wrong, not the code.
4. **Commit the tests alone, before restructuring.** One commit holding only the new tests, so the diff shows the behaviour was pinned before anything moved.
5. **Restructure in small steps.** Move, rename or split one thing at a time and re-run the pinned tests after each step. Keep every step green.
6. **Never edit an existing assertion.** If a pinned test fails, the restructuring changed behaviour: undo the step. Add new tests freely; leave old assertions as they are.
7. **End net-negative or flat in source lines.** Count non-test source lines before and after. A refactor that grows the code is a feature in disguise; trim it or split it out.

## Proof

Verify enforces the last two rules for a refactor story: the `tests-pinned` check fails if an existing assertion changed, and the `no-growth` check fails if source lines grew. Finish with the repo's gate (tests, typecheck, lint).
