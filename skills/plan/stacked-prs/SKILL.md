---
name: stacked-prs
description: >
  Size and order pull requests (PRs) so each one is one idea a reviewer can hold: about 500 source lines,
  tests excluded, with a justification or a split above 1,000. Covers planning a stack of PRs, testing at
  the tip, moving fixes to their layer, restacking after a squash-merge, and the PR body. Use when planning a
  story or epic, when a branch grows past one idea, or as an Orchestrator Plan extra.
---

# Stacked PRs

## The size rule

**One idea per PR.** An idea is one concept a reviewer has to understand to approve the PR: a new data
model, a new screen, a refactor of one module. If the description needs "and also", it is two ideas.

Count **source lines only**, added plus deleted:

- About **500** per PR is the target.
- Above **1,000**, the PR body must say why this is still one idea, or the PR is split.
- Tests, snapshots, lockfiles and generated files never count.

Count with the skill's helper (it reads `git diff --numstat <base>...<head>`). If the first path is missing, use `~/.claude/skills/stacked-prs/scripts/count-lines.mjs`:

```sh
node .claude/skills/stacked-prs/scripts/count-lines.mjs origin/main HEAD
node .claude/skills/stacked-prs/scripts/count-lines.mjs origin/main HEAD --skip "*.svg" --skip "fixtures/**"
```

It prints source, tests and skipped lines, a verdict against 500 and 1,000, and the five largest source
files. `--skip` adds patterns of your own to the skipped group (fixtures, vendored code, icons).

Two screens built with the same pattern are one idea. If together they pass 1,000 source lines, split them
anyway: the first PR carries the shared groundwork with the first screen, and the second is a small "same
pattern" PR.

## Plan the stack before writing code

When you plan a story or epic, estimate the source lines. If the work is more than one idea or likely past
about 1,000 source lines, plan it as a stack: a chain of branches, each based on the one below, each opened
as its own PR. Each branch in the stack is a layer; the top branch, which holds every layer, is the tip.

The commands in [WORKING.md](WORKING.md) need git 2.38 or later for `--update-refs`. `<main>` stands for the main branch as you
last fetched it, for example `origin/main`.

Order the layers so each one makes sense alone:

1. **Shared groundwork ships with its first caller.** Never open a PR that adds code nothing in the PR uses.
   A reviewer cannot judge a helper without seeing it used. (A caller that sits behind a switch that is still
   off counts: see rule 3.)
2. **A change visible on a surface that already ships gets its own PR.** If phone users will see a
   difference, that change is reviewed on its own, not buried in the new layout.
3. **The enable switch goes last.** The feature flag or config that turns the work on is the top layer, so
   every earlier layer merges to the main branch as dead code that changes nothing for users. The code in
   those layers is called; it just is not reachable until the switch is on.

### In an Orchestrator Plan step

The Plan step's prompt names no skills, so this part tells it what to add. When the estimate goes past one
idea or about 1,000 source lines, write a `## Slices` checklist in `.harness/state.md` right after
`## Cycles`:

```markdown
## Slices
- [ ] Slice 1 — <idea>: <what a reviewer sees> (~<source lines> source lines)
- [ ] Slice 2 — <idea>: <what a reviewer sees> (~<source lines> source lines)
- [ ] Slice 3 — enable switch: <flag or config> (~<source lines> source lines)
```

End each line in `## Cycles` with the slice it belongs to, for example `(slice 2)`. Show the slices to the
human with the rest of the plan; they approve them together. Nothing ticks the slice boxes today: they record
the agreed split, not progress.

Today the plugin runs one story as one branch and one PR on the base branch, so the slices are a proposal:
they tell the human how the work would split, and they keep the cycles in an order that could split. Opening
each slice as its own PR is not built yet.

## Once the stack exists

Testing at the tip, moving review fixes to their layer, restacking after a squash-merge, a PR stacked on yours, restructuring, and the PR body are in [WORKING.md](WORKING.md). Read it when you open, fix or restack a stack, not while planning.
