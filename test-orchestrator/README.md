# @denmercs/test-orchestrator

Runs only the tests a change affects, and says why a test failed. It ships a CLI (`testorch`) and an MCP server (`testorch-mcp`), so an agent or a person can use the same four commands. It is used through the Orchestrator Paseo plugin and is not published to a registry.

Needs Node 22.12 or later, a git repo, and a test runner already set up in that repo.

## Run it

From the root of the repo you want to test:

```sh
node <Orchestrator checkout>/test-orchestrator/dist/bin/testorch.js test
```

The `dist/` folder comes from `npm run testorch:build` in a clone of the Orchestrator repo (see Develop).

Commands: `testorch test`, `testorch explain <failure_id>`, `testorch flake-check`, `testorch coverage`. Run `testorch` with no arguments to see their options. Exit codes: 0 all passed, 1 tests failed, 2 usage or config error.

## Test runners

The package bundles no runner. It uses the one your repo has, and these are optional peer dependencies:

- `vitest` 3 or later
- `jest` 29 or later
- `@playwright/test` 1.40 or later
- `fast-check` 3 or later, for property tests

Install the ones your repo uses; the rest can stay out.

Coverage and Playwright runs load helper files that import `vitest` and `@playwright/test` by name, so they need this package installed in the repo as a dev dependency, from a tarball made with `npm pack` (see Develop), so those imports can find your runner. Maestro flows need the `maestro` CLI on your path.

## MCP server

The server runs over stdio, rooted at the repo it starts in, and offers one tool per command (`test_changes`, `explain`, `flake_check`, `coverage_for`).

Register it with the `setup-orchestrator` skill. It copies a small launcher to `~/.orchestrator/testorch-mcp.mjs` and writes a `test-orchestrator` entry into `.mcp.json` (Claude Code) or `.cursor/mcp.json` (Cursor):

```json
{
  "mcpServers": {
    "test-orchestrator": {
      "command": "node",
      "args": ["<home>/.orchestrator/testorch-mcp.mjs"]
    }
  }
}
```

On each start the launcher finds the installed Orchestrator plugin checkout (`$PASEO_HOME/config.json` `plugins.orchestrator.path`, else the newest `plugins/orchestrator/<install id>/checkout`), so it keeps working after `paseo plugin update` changes the install id. It runs `dist/bin/testorch-mcp.js`; when the checkout has no `dist/`, it first runs `npm install` and `node build.mjs` in `test-orchestrator/` once. If the build fails, it warns and runs `mcp.ts` instead. To pin a checkout, add `"--kit", "<checkout>"` to `args`; setup does that when you pass `--kit`.

## Develop

From a clone of the Orchestrator repo, `npm run testorch:build` compiles this folder into `test-orchestrator/dist/`. `npm pack` in this folder builds first, then makes the tarball.
