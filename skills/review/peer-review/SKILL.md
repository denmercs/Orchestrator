---
name: peer-review
description: >
  Review someone else's pull request as a careful colleague — reconstruct the
  author's intent, read the code around the diff, and produce severity-ranked
  line-anchored comments that get posted only after you approve them. Use when
  asked to review a teammate's PR, critique another person's PR, "review PR #N",
  or "peer review". On someone else's PR it never approves and never pushes to
  the author's branch. On your own branch, use the Own branch mode below; it is
  the Story pipeline's default Review skill.
---

# Peer review (someone else's pull request, or your own branch)

**Phase: inbound review** — you are a reviewer on a change **you did not write**, or on your own branch in [Own branch](#own-branch) mode.

**Does:** reconstruct intent, read the real code, rank findings by severity, draft line-anchored comments, and post them **only on the human's explicit go**.
**Does not:** approve a PR, push commits to the author's branch, resolve their threads, or merge. Reviewing your own branch is the [Own branch](#own-branch) mode.

## Hard rules

1. **Never write to the author's branch.** No commit, push, force-push, rebase, or `gh pr merge`. Suggested edits go inside comments as GitHub ```suggestion blocks.
2. **Never approve.** Recommend `approve` / `comment` / `request changes` and let the human cast the vote. Approval is a signature.
3. **Never post without a go.** Draft everything, show it, wait. See Phase 5 in [PR-MODE.md](PR-MODE.md).
4. **Never resolve or dismiss someone else's thread.**
5. **Every blocking finding names a concrete failure:** inputs or state → wrong output, crash, or regression. If you cannot state how it breaks, it is not blocking — downgrade it to a question.
6. **Do not claim a check failed unless you ran it or read the CI log.** "This probably breaks the build" is not review, it is noise.
7. **Review the change as submitted.** "Rewrite this a different way" is only blocking if the current way is actually broken; otherwise it is a question about intent.

## Own branch

Use this mode when the step prompt or the human asks you to review the branch you are on, for example the Review step of a story loop. The rubric is the same; the setup differs.

- **Intent** comes from the story, its acceptance checks and its plan, not from a PR body.
- **Skip Phases 1 and 5.** You are already on the branch, so there is no PR to pick up, and nothing is posted.
- **Run Phases 2–4** and the rubric against `git diff <base>...HEAD`, with `<base>` the branch the story was cut from.
- **Skip the `gh pr` commands** in Phases 2 and 4 (`gh pr checkout`, `gh pr checks`): there may be no PR yet. Read the local diff and run the checks yourself.
- **Hard rules 1–4 do not apply** (the no-write, no-approve, no-post and no-resolve rules): the branch is yours, so you may fix what you find. Rules 5–7 still apply.
- **Severities map to the loop's checklist:**
  - blocking → `blocking:`
  - should-fix → `non-blocking:`
  - question → `non-blocking:`, left unticked when only a human can answer it; if you can settle it from the story or code, fix it and tick it
  - nit → `non-blocking:`, at most 3
- **The step prompt wins.** Where it sets what to run (full suite, findings-only) or which lines to add (re-review adds only `blocking:`), follow it over Phase 4 and the mapping above.

### Story pipeline checks

In the Story pipeline's Review step, check these before the Phase 2 walk. Each miss is **blocking**.

- **Scope.** `## Plan` in `.harness/state.md` is the yardstick. A changed file outside `**Files:**` with no reason the story needs it, or anything listed under `**Out of scope:**`, is blocking. Name the file and the line of the plan it breaks.
- **Problem.** The diff solves the problem the story and the first lines of `## Plan` name, and meets each acceptance check. If not, say in one sentence what is missing.
- **Cycle tests.** Each ticked cycle in `## Cycles` has its test, the test runs, and it asserts what the cycle named. A missing or weaker test is blocking.

Then walk the diff for real correctness bugs (wrong condition, off-by-one, missing null guard, resource leak) and obvious reuse or simplification wins. Skip spelling, formatting and naming taste: the lint and format gates handle those. When unsure, prefer `non-blocking:`; a blocking finding stops the story. Findings read like a Slack message to a teammate who already knows the project.

## Someone else's PR

Read [PR-MODE.md](PR-MODE.md) first. It holds why peer review differs from self-review, Phase 1 (pick up the PR and its intent) and Phase 5 (gate, comment shape, then post). Phases 2–4 below apply to both modes.

## Phase 2 — Read the code, not only the diff

A diff is a keyhole. It hides callers, the behavior you replaced, and the code that should have changed and didn't. Check the branch out and read around every hunk:

```bash
gh pr checkout <n>          # detached local branch; you still never push
git diff --stat <base>...HEAD
git diff <base>...HEAD -- <path>
```

For each changed area:

- **Read the whole function and its file**, not the hunk. Context lines lie about scope.
- **Grep for callers** of every signature, prop, export, or route that changed — `grep -rn "<symbol>"`. Unmigrated callers are the single most common real defect a diff review misses.
- **Read the code that was deleted.** Ask what depended on it.
- **Diff the behavior, not the text.** For a changed conditional, enumerate the input cases and check each one against old and new.

**Then ask what is absent.** The highest-value reviewer contribution is almost always about code that is *not* in the diff:

- tests for the changed risk surface — and whether they would actually fail if the change were reverted
- the error, empty, loading, and offline paths for a new happy path
- feature-flag or capability guard, when the repo releases behind flags
- a matching migration, schema, or generated-type update when a contract moved
- localization keys for new user-facing strings
- the second platform, package, or app that shares the touched module

**If the PR is large** (roughly >40 files or >1500 changed lines), review in passes by surface and say plainly in the output which surfaces you covered and which you did not. Never let a partial read read as a complete one.

## Phase 3 — Apply the rubric

Load [REVIEW-RUBRIC.md](REVIEW-RUBRIC.md) for the severity ladder, the comment budget, and the per-dimension checklist.

Load [PROFILES.md](PROFILES.md) to resolve repo-specific conventions and verification commands from the checked-out repo (it detects the repo and holds any profile you have added).

If the reviewed repo has a `docs/review-patterns.md` (written by the `review-patterns` skill), load it too: those are principles that team's reviewers raise repeatedly. They sharpen which findings to pick and how to phrase them, and do not change the severity ladder or comment budget.

Beyond that, the repo tells you its own rules — read what exists, skip what doesn't: root `AGENTS.md` / `CLAUDE.md`, `.cursor/rules/*.mdc`, `.github/PULL_REQUEST_TEMPLATE/`, linked skills under `.cursor/skills/`. Cite the file when a finding rests on a documented convention; a convention finding without a citation is just your preference.

## Phase 4 — Verify what you can

Run the repo's own checks on the checked-out branch — the commands come from the profile or the repo's `AGENTS.md`. Start minimal (format/lint → typecheck → unit tests for the touched workspace), expand only when something fails or the risk surface warrants it.

Read CI rather than re-running it when it already covers the change:

```bash
gh pr checks <n>
gh run view <run-id> --log-failed
```

**If CI is green but omits the changed surface, that is a finding.** Say which check is missing and why the surface needs one.

Record what you ran and what you skipped. Unverified is a legitimate state; pretending is not.

## Tone

You are a colleague, not a gate. Concretely:

- Ask about intent where you suspect a mistake but can't prove one: *"Was the `null` case meant to fall through here? A caller in `x.ts:88` passes undefined."* Never *"you forgot to handle null."*
- Attack the code, never the author. No "sloppy", "obviously", "as anyone knows".
- Prefix optional things with `nit:` so they are visibly ignorable, and honor the budget in the rubric.
- Praise specifically, on the line where it happens (a cleanup, a useful helper, a good test). Generic "great work!" reads as filler.
- If the repo has a `docs/review-patterns.md`, match its phrasing habits.
- Prose follows [`anti-slop`](../../plan/anti-slop/SKILL.md): concrete paths and behaviors, abbreviations expanded on first use, no hype.
