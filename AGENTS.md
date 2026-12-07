# Orchestrator: agent notes

## Kit

`skills/` and `rules/` are the kit. `npm test` runs the guard test `skills/kit.test.mjs`. It fails on forbidden strings and on any script a `SKILL.md` names that is missing, and on a `SKILL.md` missing its `name` or `description` frontmatter.

- Kit content must stay public-safe: no employer names, ticket keys, device ids or personal paths. Fix the content, never add an allowlist entry.
- A skill carries its scripts in its own `scripts/` folder, because the worktree copy copies only skill folders.

## Vocabulary

`CONTEXT.md` defines the names the code uses and is long (over 130 KB). Search it for the term you need and read only that section; never read it whole.

## Checks

- Light type-check: `.harness/bin/brief npm run typecheck` (`tsc --noEmit` over the whole project; it is fast).
- Changed-files lint: none. The repo has no linter.
