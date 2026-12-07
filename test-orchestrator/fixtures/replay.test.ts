import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

test("temp data folders made by tempDataDir are removed when the process exits", () => {
  // Arrange: a child process that makes a folder and prints its path.
  const repoRoot = resolve(import.meta.dirname, "../..");
  const script = `import { tempDataDir } from "./test-orchestrator/fixtures/replay.ts"; console.log(tempDataDir());`;

  // Act: run it to completion.
  const dir = execFileSync(process.execPath, ["--import", "./test-support/register.mjs", "--input-type=module", "-e", script], { cwd: repoRoot, encoding: "utf8" }).trim();

  // Assert: the child printed a path, and it is gone.
  assert.match(dir, /testorch-data-/);
  assert.equal(existsSync(dir), false);
});
