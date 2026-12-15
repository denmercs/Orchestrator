---
name: agent-compatibility
description: Score how ready a repo is for agents, out of 100, with each failing check and its one-line fix. Reads the HEAD commit only, no model, no network. Use when asked how agent-ready a repo is, or before and after running setup-orchestrator.
---

# Agent compatibility

Run it on a repo to see what is missing before agents work there (fallback when the skill is installed globally: `node ~/.claude/skills/agent-compatibility/scripts/score.mjs [dir]`):

```
node .claude/skills/agent-compatibility/scripts/score.mjs [dir]
```

It prints `score N/100 at <short sha>`, then one line per failing check with its fix. Exit code 1 means an error, for example the folder is not a git repo. A repo with no commit scores 0. Add `--json` to print `{ commit, score, checks }` as JSON instead.

It reads the `HEAD` commit through `git`, never the working tree, so the same commit always gives the same score. Fix a failing check, commit, and run it again.

## Checks

| Check | Passes when | Weight |
|-------|-------------|--------|
| Agent notes | `AGENTS.md` or `CLAUDE.md` at the root | 20 |
| Vocabulary index | `CONTEXT.md` at the root, or a README heading with "vocabulary", "glossary" or "terms" | 10 |
| Test command | package.json `test` script (not npm's stub) or a Makefile `test:` target | 20 |
| Typecheck or lint command | package.json `typecheck` or `lint`, or a Makefile target | 10 |
| Pipeline verify block | `.orchestrator/pipeline.json` parses and has `verify` | 15 |
| testorch registered | `test-orchestrator` in `.mcp.json` or `.cursor/mcp.json` | 5 |
| CI workflow | a `.github/workflows/*.yml` (or `.gitlab-ci.yml`) | 10 |
| Largest source file under 1,000 lines | no source file has 1,000 lines or more | 10 |

Most gaps are closed by `setup-orchestrator`. The weights live in one table in `.claude/skills/agent-compatibility/scripts/score.mjs`.
