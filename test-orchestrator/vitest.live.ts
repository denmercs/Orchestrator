import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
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
