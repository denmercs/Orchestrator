import assert from "node:assert/strict";
import { test } from "node:test";
import { createOrchestrator } from "./core.ts";
import { env, fakeGit, root, tempDir } from "./fixtures/replay.ts";
import { loadMap } from "./map.ts";
import type { Layer, RunnerAdapter, TestChangesRequest } from "./types.ts";

// A fake runner: each spec is one test with the functions it ran, passing or failing.
type Spec = { file: string; line: number; name: string; functions: string[]; fails?: string };
const fake = (layer: Layer, specs: Spec[]): RunnerAdapter => ({
  name: `fake-${layer}`,
  layer,
  detect: async () => true,
  run: async (request) => ({
    results: specs.map((s) => ({ file: s.file, line: s.line, name: s.name, status: s.fails ? ("failed" as const) : ("passed" as const), durationMs: 1, message: s.fails })),
    // Coverage only when the core asks for it, as a real runner does.
    coverage: !request.coverage ? undefined : specs.map((s) => ({ id: `${s.file} > ${s.name}`, file: s.file, line: s.line, functions: s.functions })),
  }),
});

const unitSpec: Spec = { file: "cart.spec.js", line: 14, name: "cart applies a discount", functions: ["cart.js#applyDiscount"] };
const e2eSpec: Spec = { file: "e2e/checkout.spec.ts", line: 8, name: "checkout shows the discount", functions: ["cart.js#applyDiscount"] };
const core = (unit: Spec[], e2e: Spec[], dataDir: string) => createOrchestrator({ root, dataDir, adapters: [fake("unit", unit), fake("e2e", e2e)], env });

test("a full run saves each test in the map with the layer of the adapter that ran it", async () => {
  // Arrange
  const dataDir = tempDir();

  // Act
  await core([unitSpec], [e2eSpec], dataDir).testChanges();
  const loaded = await loadMap(dataDir);

  // Assert: the e2e test is marked e2e, and the unit test unit, so later runs can tell them apart.
  assert.ok("map" in loaded);
  assert.equal(loaded.map.tests["e2e/checkout.spec.ts > checkout shows the discount"].layer, "e2e");
  assert.equal(loaded.map.tests["cart.spec.js > cart applies a discount"].layer, "unit");
});

test("the e2e adapter starts only after the unit adapter has finished, even when listed first", async () => {
  // Arrange: the unit adapter is slow, and the e2e adapter comes first in the list.
  const events: string[] = [];
  const logged = (adapter: RunnerAdapter, delayMs: number): RunnerAdapter => ({
    ...adapter,
    run: async (request) => {
      events.push(`${adapter.layer} start`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const outcome = await adapter.run(request);
      events.push(`${adapter.layer} end`);
      return outcome;
    },
  });
  const orchestrator = createOrchestrator({
    root,
    dataDir: tempDir(),
    adapters: [logged(fake("e2e", [e2eSpec]), 0), logged(fake("unit", [unitSpec]), 50)],
    env,
  });

  // Act
  await orchestrator.testChanges();

  // Assert: unit ran to the end before e2e began (a fast failure should be able to save the slow layer).
  assert.deepEqual(events, ["unit start", "unit end", "e2e start", "e2e end"]);
});

// A -U0 diff against the fixture's cart.js: applyDiscount is lines 5-7, shippingFee 17-19.
const diffAt = (hunk: string) => async () => ["diff --git a/cart.js b/cart.js", "--- a/cart.js", "+++ b/cart.js", hunk, ""].join("\n");
const inApplyDiscount = diffAt("@@ -6 +6 @@");
const inShippingFee = diffAt("@@ -18 +18 @@");
const unitOnly: Spec = { ...unitSpec, functions: ["cart.js#applyDiscount"] };
const e2eOnly: Spec = { ...e2eSpec, functions: ["cart.js#shippingFee"] };

// Builds the map with a full run, then runs `diff` and returns the filters each layer's adapter was asked for (undefined = never called).
async function filtersAfter(diff: () => Promise<string>) {
  const dataDir = tempDir();
  const asked: Record<Layer, string[] | undefined> = { unit: undefined, e2e: undefined };
  const recorded = (adapter: RunnerAdapter): RunnerAdapter => ({
    ...adapter,
    run: async (request) => {
      asked[adapter.layer] = request.tests;
      return adapter.run(request);
    },
  });
  const adapters = [recorded(fake("unit", [unitOnly])), recorded(fake("e2e", [e2eOnly]))];
  await createOrchestrator({ root, dataDir, adapters, env }).testChanges();
  asked.unit = asked.e2e = undefined; // forget the full run that built the map
  await createOrchestrator({ root, dataDir, adapters, env, diff }).testChanges();
  return asked;
}

test("a diff that selects only unit tests never calls the e2e adapter", async () => {
  // Act
  const asked = await filtersAfter(inApplyDiscount);

  // Assert: the unit adapter got its own test; an empty list would mean "run all", so e2e must not be called at all.
  assert.deepEqual(asked.unit, ["cart.spec.js:14"]);
  assert.equal(asked.e2e, undefined);
});

test("a diff that selects only e2e tests hands the e2e adapter just its test and never calls the unit adapter", async () => {
  // Act
  const asked = await filtersAfter(inShippingFee);

  // Assert
  assert.deepEqual(asked.e2e, ["e2e/checkout.spec.ts:8"]);
  assert.equal(asked.unit, undefined);
});

// Like a real runner, run only the tests the filters name (`file` or `file:line`).
const honoringFilters = (adapter: RunnerAdapter): RunnerAdapter => ({
  ...adapter,
  run: async (request) => {
    const wanted = (request.tests ?? []).length ? new Set(request.tests) : undefined;
    const outcome = await adapter.run(request);
    const keep = (file: string, line: number) => !wanted || wanted.has(`${file}:${line}`) || wanted.has(file);
    return { ...outcome, results: outcome.results.filter((r) => keep(r.file, r.line)), coverage: outcome.coverage?.filter((c) => keep(c.file, c.line)) };
  },
});

// Builds a map of 13 tests, then runs a diff that selects the failing unit test and three e2e tests, two of which run the failing function.
// applyDiscount is run by 3 of the 13 (under the 25% "shared" line), so it can explain; label is shared filler.
async function failingRun(scope?: TestChangesRequest["scope"], hunks = ["@@ -6 +6 @@", "@@ -18 +18 @@"]) {
  const filler: Spec[] = Array.from({ length: 9 }, (_, i) => ({ file: "label.spec.js", line: 10 + i, name: `label case ${i}`, functions: ["cart.js#label"] }));
  const e2eA: Spec = { file: "e2e/a.spec.ts", line: 5, name: "a shows the discount", functions: ["cart.js#applyDiscount"] };
  const e2eB: Spec = { file: "e2e/b.spec.ts", line: 6, name: "b applies the discount", functions: ["cart.js#applyDiscount"] };
  const e2eC: Spec = { file: "e2e/c.spec.ts", line: 7, name: "c shows the shipping fee", functions: ["cart.js#shippingFee"] };
  const dataDir = tempDir();
  const asked: string[][] = [];
  const calls: Layer[] = [];
  const recorded = (layer: Layer, specs: Spec[]): RunnerAdapter => ({
    ...honoringFilters(fake(layer, specs)),
    run: async (request) => {
      calls.push(layer);
      if (layer === "e2e") asked.push(request.tests ?? []);
      return honoringFilters(fake(layer, specs)).run(request);
    },
  });
  const e2eSpecs = [e2eA, e2eB, e2eC];
  await createOrchestrator({ root, dataDir, adapters: [recorded("unit", [unitSpec, ...filler]), recorded("e2e", e2eSpecs)], env, git: fakeGit() }).testChanges();
  asked.length = calls.length = 0; // forget the full run that built the map

  // The diff touches applyDiscount and shippingFee, so the unit test and all three e2e tests are selected, and the unit test now fails.
  const diff = async () =>
    ["diff --git a/cart.js b/cart.js", "--- a/cart.js", "+++ b/cart.js", ...hunks, ""].join("\n");
  const failingUnit: Spec = { ...unitSpec, fails: "expected 90, got 100" };
  const adapters = [recorded("unit", [failingUnit, ...filler]), recorded("e2e", e2eSpecs)];
  // The diff edited cart.js, so the code hash moved: the unit test's earlier pass is on other code and does not make it flaky.
  const edited = { ...fakeGit(), codeHash: () => "e0e0e00000000000000000000000000000000004" };
  const summary = await createOrchestrator({ root, dataDir, adapters, env, diff, git: edited }).testChanges({ scope });
  return { summary, asked, calls, dataDir };
}

test("e2e tests that run a failing unit test's function are skipped and reported, the others still run", async () => {
  // Act
  const { summary, asked, dataDir } = await failingRun();

  // Assert: the e2e adapter is asked only for the third test, and the two dependents are listed with the function they run.
  assert.deepEqual(asked, [["e2e/c.spec.ts:7"]]);
  assert.deepEqual(summary.skipped, [
    { id: "e2e/a.spec.ts > a shows the discount", functions: ["cart.js#applyDiscount"] },
    { id: "e2e/b.spec.ts > b applies the discount", functions: ["cart.js#applyDiscount"] },
  ]);
  assert.ok(summary.text.includes("SKIPPED 2 e2e (depend on failing code)"));
  assert.equal(summary.failed, 1);
  // The skipped tests did not run, and stay in the map for the next run.
  assert.equal(summary.total, 2);
  const loaded = await loadMap(dataDir);
  assert.ok("map" in loaded);
  assert.ok(loaded.map.tests["e2e/a.spec.ts > a shows the discount"]);
});

test('scope "all" runs the dependent e2e tests too, with no SKIPPED line', async () => {
  // Act
  const { summary, asked } = await failingRun("all");

  // Assert: all three selected e2e tests run even though the unit test failed.
  assert.deepEqual(asked, [["e2e/a.spec.ts:5", "e2e/b.spec.ts:6", "e2e/c.spec.ts:7"]]);
  assert.deepEqual(summary.skipped, []);
  assert.ok(!summary.text.includes("SKIPPED"));
  assert.equal(summary.total, 4);
});

test('scope "e2e" runs the e2e tests and never calls the unit adapter', async () => {
  // Act
  const { summary, calls, asked } = await failingRun("e2e");

  // Assert: no unit pass, so nothing failed and nothing is skipped; every selected e2e test ran.
  assert.deepEqual(calls, ["e2e"]);
  assert.deepEqual(asked, [["e2e/a.spec.ts:5", "e2e/b.spec.ts:6", "e2e/c.spec.ts:7"]]);
  assert.equal(summary.total, 3);
  assert.deepEqual(summary.skipped, []);
});

test('scope "unit" runs the unit tests and never calls the e2e adapter', async () => {
  // Act
  const { summary, calls } = await failingRun("unit");

  // Assert: the failing unit test ran, and the e2e layer was left alone.
  assert.deepEqual(calls, ["unit"]);
  assert.equal(summary.total, 1);
  assert.equal(summary.failed, 1);
});

test("a full run in a single-layer scope keeps the other layer's tests in the map", async () => {
  // Arrange: a map built from both layers.
  const dataDir = tempDir();
  await core([unitSpec], [e2eSpec], dataDir).testChanges();

  // Act: a non-JS file in the diff falls back to running everything, but only the e2e layer is in scope.
  const readme = async () => ["diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md", "@@ -1 +1 @@", ""].join("\n");
  const summary = await createOrchestrator({ root, dataDir, adapters: [fake("unit", [unitSpec]), fake("e2e", [e2eSpec])], env, diff: readme }).testChanges({ scope: "e2e" });
  const loaded = await loadMap(dataDir);

  // Assert: only the e2e test ran, yet the unit test is still in the map.
  assert.equal(summary.total, 1);
  assert.ok("map" in loaded);
  assert.ok(loaded.map.tests["cart.spec.js > cart applies a discount"]);
  assert.ok(loaded.map.tests["e2e/checkout.spec.ts > checkout shows the discount"]);
});

test("when every selected e2e test depends on failing code, the e2e adapter is not called and all are listed as skipped", async () => {
  // Act: the diff touches only applyDiscount, so the failing unit test and the two dependent e2e tests are selected.
  const { summary, calls, asked } = await failingRun(undefined, ["@@ -6 +6 @@"]);

  // Assert: an empty filter list would mean "run all", so the e2e adapter must not be called at all.
  assert.deepEqual(calls, ["unit"]);
  assert.deepEqual(asked, []);
  assert.deepEqual(
    summary.skipped.map((s) => s.id),
    ["e2e/a.spec.ts > a shows the discount", "e2e/b.spec.ts > b applies the discount"],
  );
  assert.ok(summary.text.includes("SKIPPED 2 e2e (depend on failing code)"));
});

test("an unknown scope is rejected by name instead of reporting that no runner was detected", async () => {
  // Act
  const run = core([unitSpec], [e2eSpec], tempDir()).testChanges({ scope: "E2E" as TestChangesRequest["scope"] });

  // Assert
  await assert.rejects(run, (error: Error) => error.name === "OrchestratorConfigError" && /unknown scope: E2E/.test(error.message));
});

test("a full run in a single-layer scope drops that layer's removed tests from the map", async () => {
  // Arrange: a map from both layers.
  const dataDir = tempDir();
  await core([unitSpec], [e2eSpec], dataDir).testChanges();
  const renamed: Spec = { ...e2eSpec, name: "checkout shows the new discount" };

  // Act: a full e2e run where the old e2e test no longer exists.
  const readme = async () => ["diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md", "@@ -1 +1 @@", ""].join("\n");
  await createOrchestrator({ root, dataDir, adapters: [fake("unit", [unitSpec]), fake("e2e", [renamed])], env, diff: readme }).testChanges({ scope: "e2e" });
  const loaded = await loadMap(dataDir);

  // Assert: the stale e2e entry is gone, the new one and the unit one are there.
  assert.ok("map" in loaded);
  assert.equal(loaded.map.tests["e2e/checkout.spec.ts > checkout shows the discount"], undefined);
  assert.ok(loaded.map.tests["e2e/checkout.spec.ts > checkout shows the new discount"]);
  assert.ok(loaded.map.tests["cart.spec.js > cart applies a discount"]);
});
