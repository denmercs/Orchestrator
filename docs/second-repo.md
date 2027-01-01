# Put a second repo on the loop

Before a new repo runs stories, check how it fares on a clean install. The check is read-only: it finds what would
break and where Orchestrator's code assumes its own repo, and changes nothing.

## Run the check

```
node scripts/clean-install-check.mjs <path to the repo> [--pipeline <file>] [--keep]
```

It clones the repo's committed state with `git clone --local` into a scratch folder under the OS temp dir, drops the
clone's `.harness/` and `.orchestrator/`, and writes back only `.orchestrator/pipeline.json`: the repo's own committed
one, or the file given with `--pipeline`, or `{}` with a note when it has none. `--keep` leaves the scratch folder in
place so you can look at it. Exit 0 means the check ran, findings or not; exit 1 means it could not run (no such
folder, the clone failed).

## Read the steps

Each step calls the plugin's real code on the clone, with no model and no host:

- **pipeline read**: the pipeline file parses and applies.
- **plan prompt**: every file or command Plan's prompt names exists in the clone (`npm test` needs `package.json`).
- **verify**: the `verify` block has commands, and each command's first word is a file in the clone or a program on
  PATH. The commands are not run.
- **lint**: the top-level `lint` command exists and resolves the same way.
- **memory**: the repo analyzer seeds `.harness/memory` with no model, and Implement's paths keep a real file.
- **telemetry**: a step-end row lands under the right initiative, written to a scratch file.
- **factory read**: the factory readers run on a repo with no factory.

A failed step says why. Fix it in the repo (usually its pipeline file) and run the check again.

## Read the needed changes

`Needed changes (N):` lists Orchestrator's own code lines, as `file:line — why`, that will not hold for the repo:
lines that assume `package.json`, `CONTEXT.md` or `docs/context/` when the repo lacks them, and lines that name the
repo itself (its folder or origin repo name), which special-case it. Comment lines are skipped. Each one is a change
to Orchestrator, not to the repo; file them as stories. `Needed changes: none` means a new repo needs only the
plugin and its pipeline file (SC-8 in [agent-loop-gaps.md](agent-loop-gaps.md)).

## Out of scope

The check runs no model, no Verify command, no Paseo host and no plugin install; nothing is installed globally. The
repo's checkout is never written to. It does not measure whether the loop does well on the repo (SC-1 to SC-4); that
needs real stories.

The last run on the second repo: [measurements/second-repo-clean-install.md](measurements/second-repo-clean-install.md).
