---
name: setup-orchestrator
description: Get a repo ready for the Orchestrator in one pass - link the kit, register the test-orchestrator MCP server, pick model profiles per step role, write a starter .orchestrator/pipeline.json with verify commands and report which optional verification tools are missing. Use when setting up a new repo, or when asked to wire up or re-check the kit. Safe to run again.
---

# Set up a repo for the Orchestrator

Goal: a new repo is ready after one run, and a second run changes nothing and says so.

## When to use

- A repo has no `.orchestrator/pipeline.json` and no `test-orchestrator` MCP entry yet.
- Someone asks to "set up", "wire up" or "check" the kit in a repo.
- Not for installing the kit as a plugin, and not for editing an existing `pipeline.json`.

## Flow

The script never prompts. Ask the human only what it cannot detect, then pass the answers as flags.

1. **Host.** Claude Code and Cursor are detected from the environment. If the run says `host unknown`, ask which one and rerun with `--host claude`, `--host cursor` or `--host both`.
2. **Models.** List the profiles with Paseo `list_profiles` (without Paseo, use the host's model list). For each of plan, implement, review and done, ask which profile to use; a profile carries the model and the thinking level. If no profile has the model and thinking level they want, tell them to create one in Paseo first. Pass each answer as `--profile <phase>=<profile id or name>`. Skip a role they leave as is.
   - Never set a manager profile here. The factory manager's model lives in the manager's own file and is never Sonnet; the script refuses it.
3. **Run it** from the repo root:

```
node .claude/skills/setup-orchestrator/scripts/setup.mjs --profile plan=<profile> --profile review=<profile>
```

   Fallback when the skill is installed globally: `node ~/.claude/skills/setup-orchestrator/scripts/setup.mjs`. With no `--kit`, the kit is the installed Orchestrator plugin checkout, then the checkout the skill sits in. If the run fails with `no Orchestrator kit found`, install the plugin or pass `--kit` with a checkout path. `--home D` changes where links go.

## The six steps

Each prints one line: `done`, `unchanged`, `skipped <why>` or `missing <what>`.

1. **kit**: links the kit's skills and rules into the home folder with the kit's own link script. It does not reimplement linking.
2. **mcp**: builds the kit's `test-orchestrator` once if it has no `dist/` (`npm install`, then `node build.mjs`; needs registry access for its dependencies only), copies a small launcher to `<home>/.orchestrator/testorch-mcp.mjs`, and adds a `test-orchestrator` server running it to `.mcp.json` (Claude Code) or `.cursor/mcp.json` (Cursor), keeping other servers. The launcher finds the installed plugin checkout on every start, so the entry survives `paseo plugin update`; with `--kit` the entry is pinned to that checkout. A key already there, with any value (such as an older `mcp.ts` entry), is left alone: delete it and rerun to replace it. Broken JSON is skipped and untouched. The entry holds this machine's home path, so tell the human before they commit it.
3. **models**: the `--profile` answers, written as `phases.<id>.profile` in the starter pipeline. When a `pipeline.json` already exists the lines are printed to add by hand; the file is never edited.
4. **pipeline**: writes a starter `.orchestrator/pipeline.json` only when none exists: rules picked from `package.json`, the testing skill on, and the default UI globs.
5. **verify**: puts `verify.commands` in the starter `pipeline.json`, taken from the repo's `package.json` scripts: `test`, then `typecheck`, then `lint` when present, run with npm, pnpm or yarn by lockfile. When the mcp step registered testorch in this run (an entry it added, or one already running this launcher; broken JSON or a different entry does not count) and the repo has vitest or jest, the first command is the testorch CLI, `node "<home>/.orchestrator/testorch-mcp.mjs" --cli test` (plus `--kit "<kit>"` when pinned); the launcher has a `--cli` mode for this. That command holds this machine's home path, like the MCP entry, so tell the human before they commit it. No `test` script (or npm's placeholder) prints `missing` naming the `test` script to add; that is not a change. An existing `pipeline.json` is never edited: `unchanged` when it already has `verify`, else `skipped` with the block to add by hand.
6. **tools**: checks Chrome DevTools MCP, Playwright, agent-device or Maestro, and `fast-check`. Each missing one prints what it is for and how to install it. Nothing is installed, and these lines never count as a change.

The last line is `nothing changed` when no step wrote anything. Report the lines to the human, and name any `skipped` or `missing` step they still have to act on.

## Rerun

Running it again is a no-op: every step says `unchanged` and the files stay byte-identical.
