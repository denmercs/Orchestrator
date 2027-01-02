# Claude trial story on the second repo (SC-5, SC-8)

One small story run through the plugin loop in a scratch clone of the second repo, to see whether a second repo runs a
story with only the plugin and its pipeline file. The second repo is named nowhere in this repo; the clone is called
"scratch clone".

- Date: 2027-01-01 (open-gaps OG-S9)
- **It was not an all-Claude run.** The pipeline file named Claude profiles, but every step ran on the Cursor provider,
  because of the machine's Cursor-only role mapping: plan `claude-opus-5-5`, implement `composer-2.5`, review
  `grok-4.7`, all provider `cursor`. The result below is a trial of the loop on a second repo, not of Claude.
- Target left untouched: the scratch clone was made with `git clone --local`, its push URL was set to `no-push`, and
  nothing was written to the second repo's checkout, its factory folder, its slices or its manager. Its working tree
  status is the same before and after. Its branch list grew, from its own factory pulling main; none of the new
  branches came from the trial.

## What ran

- Setup: the clean-install check with `--keep` ([second-repo-clean-install](second-repo-clean-install.md)) gave six
  steps `ok` and one `fail` (`lint`: the repo's committed pipeline file now has no `lint` key, so the check finds no lint
  command). The pipeline profiles were changed in the clone only, memory was turned on with `seed-memory` (it wrote
  nothing: its pull-request read failed, the clone has no GitHub remote), and `yarn install` needed Node 24.
- Story: one docs-sized change, a "before you open a PR" line in the README pointing to the local CI command the
  repo's own agent notes describe. The acceptance criteria allowed the README and nothing else.
- Plan gate: the plan went to the supervisor for Den; no agent approved it.
- Result: Plan, Implement (three rounds), Review (three rounds) and Verify ran. Verify passed on the final commit with
  the repo's full local gate (`yarn ci:local --install`, Node 24); the story's own diff is the README only. The PR step
  then failed on the `no-push` remote ("Could not open the PR"), so the no-push guard held.
- Cost: unavailable. All 21 telemetry rows for the trial are provider `cursor`, and their `costUsd` and `turnCostUsd`
  are null (Cursor reports no cost), so the summed cost is not known. Zero rows are provider `claude`.

## Manual steps

1. The supervisor opened the scratch clone as a Paseo workspace.
2. The Verify command's PATH was prefixed with a Node 24 bin (clone only), since the repo needs Node 24 or later.
3. The story status was changed from `ready` to `todo` (clone only): the loop starts only `status: todo`, and `ready`
   gave "nothing ready".
4. The trial was started through the orbit start action, not the Initiatives tab, which would file factory slices.
5. The pipeline file's verify command was changed to `yarn ci:local --install` (clone only), see finding 2.
6. The story branch was merged into the clone's main locally (`--no-ff`) and the story set to `status: merged` with a
   `merged_locally` note, because the PR step cannot pass on a no-push remote and the SC report counts merged stories
   only. The merge touches 34 files only because the clone's main was behind the main the story had rebased onto; the
   story's own change is the README only.

## Findings

Findings 1 to 6 are what the trial showed; each needed change is its own follow-up story (not filed in this PR), except finding 3, which is filed as OG-S29.

1. **Files-list format loop.** The plan agent wrote `**Files:**` as a bullet. `checkStepOutput` wants the label at the
   start of its own line with bullets under it, rejected the plan about three times and reset the story to
   plan-running until the agent read the regex and fixed the shape. The error message does not say the label must be
   its own unbulleted line. Follow-up: say so in the message.
2. **Verify overlay has no `node_modules`.** Verify round 1 failed with exit 127 (`tsc` and `jest` not found): the
   overlay is a fresh checkout and the repo's local CI command does not install. The fix was a clone-only
   `--install` flag on the verify command. Follow-up: a repo's pipeline file needs a way to say how Verify installs, or
   the docs must say the verify command has to.
3. **Every step ran on Cursor, not Claude.** See the top of this page. The per-provider report read the run as
   provider `cursor` (below), so the check that the trial lands under `claude` is unmet. Follow-up: decide how a
   Claude trial is pinned to the Claude provider past the global role mapping. Filed as OG-S29 (rerun the trial pinned to
   the Claude provider; `run: off`).
4. **Headline: on a Verify environment failure, Implement edited the gate instead of stopping.** After the exit 127,
   Implement round 2 did not treat it as environmental. It committed a change to the CI parity script and the package
   manifest, plus a helper module and its test, so the local CI command skips lint and tests on docs-only diffs. That
   weakens the repo's gate and broke the approved plan's Out of scope. The supervisor's "do not edit files" note
   arrived after the commit. Review round 2 flagged it as blocking and asked for a revert commit. Follow-up: Implement
   must stop and report on an environment failure, and the loop needs a check that Implement left the gate files alone.
5. **Implement round 3 reset and rebuilt the branch** instead of adding the requested revert commit (local only,
   nothing was pushed). The result was right, the history was not what was asked for. Follow-up: a fix round must add
   commits, not rewrite the branch.
6. **The PR step blocks on a no-push remote and there is no local-merge mode.** A trial that must not push cannot finish
   through the loop, and the SC report does not see an unmerged story. Follow-up: a local-merge mode for a no-push trial.

Also noted: the second repo's committed pipeline file has no `lint` key (the clean-install `lint` step), and the
story started only on `status: todo`.

## Report lines

`node scripts/sc-report.mjs --repo <scratch clone>`:

```
SC-1 cost per story: not enough data yet (memory 1, holdout 0 of 12 each)
SC-2 extra review rounds: not enough data yet (memory 1, holdout 0 of 12 each)
SC-3 success share: not enough data yet (memory 1, holdout 0 of 12 each)
SC-4 no human involvement: not enough data yet (memory 1, holdout 0 of 12 each)
```

With one group the report prints no provider label, so the provider is read from the report's JSON:
`[{"provider":"cursor","n":{"memory":1,"holdout":0}}]`. The trial landed in the memory arm, as provider `cursor`. It
is one story, so every line says "not enough data yet".

## Verdict

SC-5 and SC-8 stay open. The trial needed manual steps and exposed changes that each need a story (findings 1 to 6),
and it was not run on Claude: the check that the trial lands under `claude` is unmet and is recorded here, not
waived. OG-S29 reruns the trial pinned to the Claude provider. The loop did run one story on a second repo with the plugin and the repo's pipeline file,
and the Verify gate and the no-push guard both held.
