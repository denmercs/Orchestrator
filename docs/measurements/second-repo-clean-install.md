# Clean-install check on the second repo (SC-5, SC-8)

The result of `node scripts/clean-install-check.mjs <second repo>` (see [docs/second-repo.md](../second-repo.md)). The
second repo is named nowhere in this repo: its path was typed on the command line only, and each "names the repo"
finding is written here as "names the second repo by name".

- Date: 2027-01-01
- Orchestrator commit: `c41e7a1` (plus this story's uncommitted check); list rerun after OG-S17 at `60c3d3d` plus that story's change, after OG-S13 on its branch, and after OG-S18 on this branch merged with main (20), after OG-S15 on its branch (18), and after OG-S16 on its branch (17)
- Pipeline file: the second repo's own committed `.orchestrator/pipeline.json`
- Target left untouched: the check cloned it with `git clone --local` into a scratch folder and deleted the folder after.

## Steps

All seven steps of the walk passed on the clone:

```
Steps:
  ok   pipeline read
  ok   plan prompt
  ok   verify
  ok   lint
  ok   memory
  ok   telemetry
  ok   factory read
```

## Needed changes (17)

The two `server/harness-architect.ts` lines (53, 54) are fixed by open-gaps OG-S11: the architect prompt names
`CONTEXT.md` and `docs/context/` only when the repo has them, and the check treats a file that tests for a path with
`existsSync(` before naming it as fine. A new run no longer lists them, so the count drops to 26.

The two `server/factory-e2e-full-schedule.ts` lines (51, 52) are fixed by open-gaps OG-S17: the full-suite slice ids are
built from the mission (`<prefix>-e2e-full-new-failures`, prefix from `e2e_full_slice_prefix`, default the mission id).
A rerun no longer lists the file, so the count drops to 24.

Three more lines are fixed by open-gaps OG-S12 ([#565](https://github.com/denmercs/Orchestrator/pull/565)): the two name
constants in `server/mission-models.ts` (9, 10) and the duplicate in `server/factory-manager.ts` (20) now come from one
seam, `server/mission-hooks.ts`. The seam's own two registration lines (13, 14) name the missions and are listed
instead: one line per mission, the only lines outside the mission module that register one. The count drops to 23.

Three more lines are fixed by open-gaps OG-S13: `server/factory-tick.ts` (83, 464, 863) no longer imports the mission
module; the tick calls the seam's factory hooks (`seatLines`, `proofGuard`, `startGate`, `onQaTurnEnded`, `noteQaSpawn`,
`setupWorktree`). The seam registers them, which adds one line: its import of the mission module (13), listed instead.
A rerun no longer lists `server/factory-tick.ts`, so the count drops to 21.

The `server/jira.ts` line (19) is fixed by open-gaps OG-S18: the Jira project key and board name are read from
`JIRA_PROJECT_KEY` and `JIRA_BOARD_NAME` on the daemon, and a board with neither set says Jira is not configured. The
file no longer names the second repo (`grep` finds nothing). A rerun on the second repo no longer lists it, so the
count drops to 20.

One more line is fixed by open-gaps OG-S14: `server/factory-phases.ts` (43) no longer imports the mission module nor
compares the mission name. Its scout, build-seat, test-failure, review-gate, max-fixes and dead-Fix branches call the
seam's hooks (`isScout`, `usesBuildSeat`, `scoutPackProblems`, `filterTestFailures`, `reviewGate`, `maxFixes`,
`keepDeadFix`), registered in `server/mission-hooks.ts`. The seam's three listed lines move to 22, 67 and 68 (its one import grew by the hooks' helpers) and no line is added. A rerun no longer lists `server/factory-phases.ts`, so the count drops to 19. (The check's own run needs the second
repo's path, which is not on this machine; the count follows from the file holding no mission import or name.)

One more line is fixed by open-gaps OG-S15: `server/factory-seat-launch.ts` (24) no longer imports the mission module nor
compares the mission name. Its seat-prompt lines come from the seam's `seatLines` hook, and Review round 2 keeping the
provider a mission pinned over its reviewer model comes from one new hook, `reviewR2Provider`, registered in
`server/mission-hooks.ts` on the one mission that uses it. The seam's listed registration lines move to 69 and 70 (the
hook's type gained two lines above them) and none is added. A rerun no longer lists `server/factory-seat-launch.ts`, so
the count drops to 18. (As above, the second repo's path is not on this machine; the count follows from the file
holding no mission import or name.)

One more line is fixed by open-gaps OG-S16: `server/factory-pack-guard.ts` (10) no longer imports the mission module.
The mission's evidence folder comes from one new hook, `packEvidenceRel`, registered once in the seam's shared scout
hooks, so both missions keep their folder. A slice with no `evidence:` and no mission folder now gets the problem "no
evidence path known" instead of guarding nothing. The seam's listed lines move to 23, 72 and 73 (an import and the hook's
type sit above them) and none is added. A rerun no longer lists `server/factory-pack-guard.ts`, so the count drops to 17.
(As above, the second repo's path is not on this machine; the count follows from the file holding no mission import or
name.)

Orchestrator `file:line` only. All 17 special-case the second repo by name (3 of them the seam's registration).

- server/mission-hooks.ts:23 — names the second repo by name (registration: import of the mission module)
- server/mission-hooks.ts:72 — names the second repo by name (registration)
- server/mission-hooks.ts:73 — names the second repo by name (registration)
- One server module whose file name itself names the second repo, lines 25, 27, 154, 205, 286, 295, 440, 444, 445,
  461, 470, 514, 534, 697 (14 findings) — names the second repo by name

Each needed change is a candidate follow-up story (OG-S11 onward), filed by the manager, not here.

## What this does and does not show

The walk proves the plugin's own step code runs on a fresh clone of the second repo with only its pipeline file added:
no model was called, no Verify command was run and nothing was installed. SC-8 ("no code change") is not met yet: the
list above is the code change still needed. SC-5 also needs SC-1 to SC-4 measured on the second repo, which this check
does not do.

For comparison, the same check on this Orchestrator checkout (`node scripts/clean-install-check.mjs .`) passes all
seven steps with `Needed changes: none`.
