# S7 — Check a step's output format at turn end

## Status
plan-done
Check a step's output format at turn end and retry bad output

## Plan

A pure check, `checkStepOutput(step, state, finished?)` in `shared/step-output.ts` (new), lists a finished step's format
problems in plain words. A server wrapper, `stepOutputProblems` in `server/step-output.ts` (new), adds the one check that
needs git: changed files outside the plan that no `## Scope changes` bullet names by full repo-relative path with a
reason. `reconcile` in `server/initiative-loop/turn-end.ts` calls it once the step's turn is over.

**Files:**
- `shared/step-output.ts` (new)
- `shared/step-output.test.ts` (new)
- `server/step-output.ts` (new)
- `server/initiative-loop/turn-end.ts` (call sites only)
- `docs/agent-loop-gaps.md` (EXEC-2 row → done, PR link)

**Calls:**
- `readMarker`, `readSection`, `readCycles`, `MARKERS` — `shared/story-method.ts`

**Out of scope:**
- Review's `## Review findings` format.

## Open decisions

- Signature: the acceptance names `checkStepOutput(step, state)`, but "unticked cycles" needs the cycle the agent owned.

## Cycles

- [ ] Cycle 1 — Plan and Cycles format: `shared/step-output.test.ts` with real malformed plan samples → `shared/step-output.ts` `checkStepOutput` for `plan`/`diagnose`. Run: `.harness/bin/brief node --import ./test-support/register.mjs --test shared/step-output.test.ts`
- [ ] Cycle 2 — Wrong-step marker and unticked cycles: tests for Implement writing `review-done` → add those checks and the `finished` arg.
