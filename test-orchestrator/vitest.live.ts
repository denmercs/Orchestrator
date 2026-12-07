import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createOrchestrator } from "./core.ts";
import { env, orchestrator, root } from "./fixtures/replay.ts";

// Live check of the spawn half (decision 4). Run with `npm run test:live`; never part of `npm test` or CI.
const installed = existsSync(join(root, "node_modules", "vitest"));

test(
  "the real spawn on the fixture app returns the same failing test names as the recording",
  { skip: installed ? false : "fixture app has no node_modules/vitest; run `npm install` in test-orchestrator/fixtures/vitest-app" },
  async () => {
    // Arrange: the recorded run is the expected answer.
    const recorded = await orchestrator().testChanges();

    // Act: run the real Vitest with the default adapter (real spawn).
    const live = await createOrchestrator({ root, env: { ...process.env, ...env } }).testChanges();

    // Assert: same failing names, so a broken spawn (no report, wrong args) cannot pass.
    assert.ok(live.failures.length > 0);
    assert.deepEqual(live.failures.map((f) => f.name), recorded.failures.map((f) => f.name));
  },
);

const determinismRoot = resolve(import.meta.dirname, "fixtures", "determinism-app");
const determinismInstalled = existsSync(join(determinismRoot, "node_modules", "vitest"));
const skipDeterminism = determinismInstalled ? false : "determinism app has no node_modules/vitest; run `npm install` in test-orchestrator/fixtures/determinism-app";

test("two default runs of the determinism app pass: clock, random, zone and locale are pinned", { skip: skipDeterminism }, async () => {
  // Act: run the real Vitest twice with default controls.
  const orchestrator = createOrchestrator({ root: determinismRoot });
  const first = await orchestrator.testChanges();
  const second = await orchestrator.testChanges();

  // Assert: every test passes both times, so the app read the same values each run.
  assert.equal(first.total, 4);
  assert.deepEqual([first.failed, second.failed], [0, 0]);
  assert.match(first.text, /Pinned: seed 1 /);
});

test("a different seed fails only the random test", { skip: skipDeterminism }, async () => {
  // Act: replay with seed 42.
  const summary = await createOrchestrator({ root: determinismRoot }).testChanges({ controls: { seed: 42 } });

  // Assert: the seed changed random values and nothing else.
  assert.deepEqual(summary.failures.map((f) => f.name), ["random values follow the seed"]);
});
