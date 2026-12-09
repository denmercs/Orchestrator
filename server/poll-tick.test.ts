import assert from "node:assert/strict";
import { test } from "node:test";
import { pollTick } from "./poll-tick.ts";

// A rejection that escapes pollTick would surface as an unhandledRejection in the live plugin.
async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await run();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", listener);
  }
  return seen;
}

test("pollTick logs a rejecting merged-PR poll and still runs the initiative tick", async () => {
  // Arrange: the rejecting fake stands in for a failing `paseo.agents.list` during the merged-PR prompt.
  const boom = new Error("agents.list failed");
  const warnings: unknown[][] = [];
  let ticked = 0;
  // Act: run one poll tick.
  const unhandled = await unhandledDuring(() =>
    pollTick(
      { pollMergedPrs: () => Promise.reject(boom) },
      { tick: async () => void ticked++ },
      (...args) => void warnings.push(args),
    ),
  );
  // Assert: the failure is logged, the other job still ran, and nothing went unhandled.
  assert.deepEqual(warnings, [["orchestrator: merged-PR poll failed", boom]]);
  assert.equal(ticked, 1);
  assert.deepEqual(unhandled, []);
});

test("pollTick logs a rejecting initiative tick and still polls merged PRs", async () => {
  // Arrange: the rejecting fake stands in for an initiative tick that fails, e.g. on a failing `paseo.agents.list`.
  const boom = new Error("tick failed");
  const warnings: unknown[][] = [];
  let polled = 0;
  // Act: run one poll tick.
  const unhandled = await unhandledDuring(() =>
    pollTick(
      { pollMergedPrs: async () => void polled++ },
      { tick: () => Promise.reject(boom) },
      (...args) => void warnings.push(args),
    ),
  );
  // Assert: the failure is logged, the merged-PR poll still ran, and nothing went unhandled.
  assert.deepEqual(warnings, [["orchestrator: initiative loop tick failed", boom]]);
  assert.equal(polled, 1);
  assert.deepEqual(unhandled, []);
});
