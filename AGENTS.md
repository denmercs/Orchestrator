# Orchestrator: agent notes

## Kit

`skills/` and `rules/` are the kit. `npm test` runs the guard test `skills/kit.test.mjs`. It fails on forbidden strings and on any script a `SKILL.md` names that is missing, and on a `SKILL.md` missing its `name` or `description` frontmatter.

- Kit content must stay public-safe: no employer names, ticket keys, device ids or personal paths. Fix the content, never add an allowlist entry.
- A skill carries its scripts in its own `scripts/` folder, because the worktree copy copies only skill folders.

## Vocabulary

`CONTEXT.md` is a short index of the names the code uses: one line per term, naming its file in `docs/context/`. Look the term up in the index, then open that file and read only that section; never read a whole area file.

## Gap register

If a story closes or narrows a gap in `docs/agent-loop-gaps.md`, update that row (status, link the PR) in the same PR.

## Checks

- Light type-check: `.harness/bin/brief npm run typecheck` (`tsc --noEmit` over the whole project; it is fast).
- Changed-files lint: `npx biome check --changed --error-on-warnings` (whole repo: `npm run lint`). Config is `biome.json`; warnings fail, formatter and assist are off. It also holds the import boundaries (see "Import boundaries" in `docs/context/loop.md`). `style/noNonNullAssertion` is an error: no `x!`, use a narrowing check or `must(x, "name")` from `shared/must.ts` (`test-orchestrator/` may not import `shared/`, so it checks locally). A `biome.json` override turns it off in `**/*.test.*` until the follow-up slices fix those sites and remove the override. Verify runs the same lint on the story's changed files (the `lint` key in `.orchestrator/pipeline.json`) alongside `verify.commands`.
- Dead code: `.harness/bin/brief npm run deadcode` (knip over the whole repo, config `knip.json`, then `knip --production --include files`, so a file only tests reach fails; list test-only helpers as entries without `!`, like `test-support/*`). A file loaded only by path at runtime needs an `entry` in `knip.json`; fix a finding by deleting the code, not by ignoring it.
