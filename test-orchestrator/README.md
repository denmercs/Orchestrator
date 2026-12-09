# @denmercs/test-orchestrator

Runs only the tests a change affects, and says why a test failed. It ships a CLI (`testorch`) and an MCP server (`testorch-mcp`), so an agent or a person can use the same four commands. It works with the Paseo plugin or without it.

Needs Node 22.12 or later, a git repo, and a test runner already set up in that repo.

## Run it

From the root of the repo you want to test:

```sh
npx -p @denmercs/test-orchestrator testorch test
```

Commands: `testorch test`, `testorch explain <failure_id>`, `testorch flake-check`, `testorch coverage`. Run `testorch` with no arguments to see their options. Exit codes: 0 all passed, 1 tests failed, 2 usage or config error.

## Test runners

The package bundles no runner. It uses the one your repo has, and these are optional peer dependencies:

- `vitest` 3 or later
- `jest` 29 or later
- `@playwright/test` 1.40 or later
- `fast-check` 3 or later, for property tests

Install the ones your repo uses; the rest can stay out.

Coverage and Playwright runs load helper files that import `vitest` and `@playwright/test` by name, so they need this package installed in the repo as a dev dependency (`npm install --save-dev @denmercs/test-orchestrator`, then `npx testorch coverage`). Under `npx -p` the package runs from npx's cache, where those imports cannot find your runner. Maestro flows need the `maestro` CLI on your path.

## MCP server

The server runs over stdio, rooted at the repo it starts in, and offers one tool per command (`test_changes`, `explain`, `flake_check`, `coverage_for`).

### Claude Code

```sh
claude mcp add testorch -- npx -y -p @denmercs/test-orchestrator testorch-mcp
```

Or commit a `.mcp.json` at the repo root:

```json
{
  "mcpServers": {
    "testorch": {
      "command": "npx",
      "args": ["-y", "-p", "@denmercs/test-orchestrator", "testorch-mcp"]
    }
  }
}
```

### Cursor

Add this to `.cursor/mcp.json` in the repo (or `~/.cursor/mcp.json` for every repo):

```json
{
  "mcpServers": {
    "testorch": {
      "command": "npx",
      "args": ["-y", "-p", "@denmercs/test-orchestrator", "testorch-mcp"]
    }
  }
}
```

## Develop

From a clone of the Orchestrator repo, `npm run testorch:build` compiles this folder into `test-orchestrator/dist/`. `npm pack` in this folder builds first, then makes the tarball.
