import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultControls } from "./controls.ts";
import { replay, root } from "./fixtures/replay.ts";
import type { RunRequest } from "./types.ts";
import { vitestAdapter } from "./vitest.ts";

const cartTest = "cart.spec.js > cart applies a ten percent discount";

test("a replayed run with coverage on returns each test's functions, and the filters reach the spawn as file:line", async () => {
  // Arrange: record what the adapter asks the spawn for, then replay the recorded run.
  const requests: RunRequest[] = [];
  const spawn = async (request: RunRequest) => {
    requests.push(request);
    return replay(request);
  };

  // Act: ask for one test by its file:line, with coverage.
  const outcome = await vitestAdapter({ spawn }).run({ root, tests: ["cart.spec.js:13"], env: {}, controls: defaultControls, coverage: true });

  // Assert: the spawn saw the filter and the flag untouched; the outcome carries one entry per recorded test.
  assert.deepEqual(requests[0].tests, ["cart.spec.js:13"]);
  assert.equal(requests[0].coverage, true);
  assert.equal(outcome.coverage?.length, 6);
  const covering = (fn: string) => outcome.coverage?.filter((test) => test.functions.includes(fn)).map((test) => test.id);
  assert.deepEqual(covering("cart.js#applyDiscount"), [cartTest]);
  assert.deepEqual(covering("cart.js#shippingFee"), []);
  // The coverage ids are the ids of the report's tests, so a map can join them.
  const reported = outcome.results.map((result) => `${result.file} > ${result.name}`).sort();
  assert.deepEqual(outcome.coverage?.map((test) => test.id).sort(), reported);
});

test("a run without coverage returns no coverage", async () => {
  // Act
  const outcome = await vitestAdapter({ spawn: replay }).run({ root, tests: [], env: {}, controls: defaultControls });

  // Assert: the report still parses, and nothing is invented.
  assert.equal(outcome.results.length, 6);
  assert.equal(outcome.coverage, undefined);
});
