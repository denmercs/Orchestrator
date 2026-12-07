import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createOrchestrator } from "./core.ts";
import { env, orchestrator, root, tempDir } from "./fixtures/replay.ts";
import { parseCoverageDump, vitestAdapter } from "./vitest.ts";

// Live check of the spawn half (decision 4). Run with `npm run test:live`; never part of `npm test` or CI.
const installed = existsSync(join(root, "node_modules", "vitest"));

test(
  "the real spawn on the fixture app returns the same failing test names as the recording",
  { skip: installed ? false : "fixture app has no node_modules/vitest; run `npm install` in test-orchestrator/fixtures/vitest-app" },
  async () => {
    // Arrange: the recorded run is the expected answer.
    const recorded = await orchestrator().testChanges();

    // Act: run the real Vitest with the default adapter (real spawn).
    const live = await createOrchestrator({ root, dataDir: tempDir(), env: { ...process.env, ...env } }).testChanges();

    // Assert: same failing names, so a broken spawn (no report, wrong args) cannot pass.
    assert.ok(live.failures.length > 0);
    assert.deepEqual(live.failures.map((f) => f.name), recorded.failures.map((f) => f.name));
  },
);

const skip = installed ? false : "fixture app has no node_modules/vitest; run `npm install` in test-orchestrator/fixtures/vitest-app";
const names = (coverage: { id: string; functions: string[] }[]) =>
  Object.fromEntries(coverage.map((c) => [c.id, [...c.functions].sort()]));

test("real per-test coverage on the fixture app records the same function sets per test as the recording", { skip }, async () => {
  // Arrange: the recorded dump is the expected answer.
  const recorded = parseCoverageDump(readFileSync(join(import.meta.dirname, "fixtures", "vitest-coverage.json"), "utf8"));

  // Act: a real full run with coverage through the default adapter.
  const live = await vitestAdapter().run({ root, tests: [], env: { ...process.env, ...env }, coverage: true });

  // Assert: same test ids and same functions per id, so a broken setup file or wrapper config cannot pass.
  assert.ok(recorded.length > 0);
  assert.deepEqual(names(live.coverage ?? []), names(recorded));
});

test("a file:line selection runs only the test that starts on that line", { skip }, async () => {
  // Act: line 13 of cart.spec.js is the discount test.
  const live = await vitestAdapter().run({ root, tests: ["cart.spec.js:13"], env: { ...process.env, ...env } });

  // Assert: exactly that one test ran (whatever its outcome); the rest are reported skipped.
  assert.deepEqual(live.results.filter((r) => r.status !== "skipped").map((r) => r.name), ["cart applies a ten percent discount"]);
});
