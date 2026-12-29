import assert from "node:assert/strict";
import { test } from "node:test";
import { createOrchestrator } from "./core.ts";
import { env, fakeCodeHash, fakeGit, root, tempDir } from "./fixtures/replay.ts";
import { historyStore } from "./history.ts";
import type { Layer, RunnerAdapter } from "./types.ts";

// A fake runner: each spec is one test with the functions it ran, failing when `fails` holds the assertion message.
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

// Passing tests that run only `fn` (default `label`), which sets how widely a function is run across the map.
const fillers = (count: number, fn = "cart.js#label"): Spec[] =>
  Array.from({ length: count }, (_, i) => ({ file: "filler.spec.js", line: i + 1, name: `filler ${i}`, functions: [fn] }));

const unitFail: Spec = { file: "cart.spec.js", line: 14, name: "cart applies a ten percent discount", functions: ["cart.js#applyDiscount"], fails: "expected +0 to be 180" };
const checkout = (line: number, name: string, functions: string[]): Spec => ({ file: "e2e/checkout.spec.ts", line, name, functions, fails: "expected 'x' to be 'y'" });
const core = (unit: Spec[], e2e: Spec[], dataDir = tempDir()) => createOrchestrator({ root, dataDir, adapters: [fake("unit", unit), fake("e2e", e2e)], env });
const run = (unit: Spec[], e2e: Spec[]) => core(unit, e2e).testChanges();
const idAt = (summary: { failures: { id: string }[] }, at: number) => summary.failures[at].id;

test("a unit failure and two e2e failures that run the same function print as one root cause with two high links", async () => {
  // Arrange: all three failures run applyDiscount, which 3 of 15 tests run (under the 25% shared threshold).
  const e2e = [checkout(8, "checkout shows the discount", ["cart.js#applyDiscount"]), checkout(20, "checkout totals the order", ["cart.js#applyDiscount"])];

  // Act
  const summary = await run([unitFail, ...fillers(12)], e2e);

  // Assert: one root cause anchored on the unit failure, with both e2e failures as high links.
  assert.equal(summary.rootCauses.length, 1);
  const [cause] = summary.rootCauses;
  assert.equal(cause.failure, summary.failures[0].id);
  assert.deepEqual(cause.functions, ["cart.js#applyDiscount"]);
  assert.deepEqual(cause.links.map((l) => [l.failure, l.confidence, l.via]), summary.failures.slice(1).map((f) => [f.id, "high", ["cart.js#applyDiscount"]]));
  // Assert: the text is one ROOT CAUSE block, the unit FAIL line and two explains lines, in that order.
  const lines = summary.text.split("\n");
  const at = lines.indexOf("ROOT CAUSE  cart.js#applyDiscount");
  assert.ok(at >= 0);
  assert.match(lines[at + 1], /^FAIL {2}cart\.spec\.js:14 cart applies a ten percent discount \[f\w+\]$/);
  assert.equal(lines[at + 2], "      expected 180, got +0");
  assert.equal(lines[at + 3], `  explains (high) e2e/checkout.spec.ts:8 checkout shows the discount [${summary.failures[1].id}]`);
  assert.equal(lines[at + 4], `  explains (high) e2e/checkout.spec.ts:20 checkout totals the order [${summary.failures[2].id}]`);
  assert.equal(lines.filter((l) => l.startsWith("FAIL")).length, 1);
  assert.equal(summary.failed, 3);
  assert.equal(lines.at(-1), "Failed: 3");
});

test("a failure linked only through a shared utility prints as a low link", async () => {
  // Arrange: both failures run only total, which 14 of 15 tests run (over the 25% threshold).
  const unit: Spec = { ...unitFail, functions: ["cart.js#total"] };

  // Act
  const summary = await run([unit, ...fillers(12, "cart.js#total")], [checkout(8, "checkout shows the total", ["cart.js#total"])]);

  // Assert: the link is low, and the text says so.
  assert.deepEqual(summary.rootCauses.map((c) => c.links.map((l) => [l.confidence, l.via])), [[["low", ["cart.js#total"]]]]);
  assert.ok(summary.text.includes(`  explains (low) e2e/checkout.spec.ts:8 checkout shows the total [${idAt(summary, 1)}]`));
});

test("an e2e failure that links high to one unit failure and low to another links high", async () => {
  // Arrange: the earlier unit failure only shares total (shared); the later one runs applyDiscount (not shared).
  const lowAnchor: Spec = { file: "cart.spec.js", line: 5, name: "cart sums the items", functions: ["cart.js#total"], fails: "expected 1 to be 2" };
  const e2e = [checkout(8, "checkout totals with a discount", ["cart.js#total", "cart.js#applyDiscount"])];

  // Act
  const summary = await run([lowAnchor, unitFail, ...fillers(12, "cart.js#total")], e2e);

  // Assert: one root cause, anchored on the later unit failure (failures[1]), with a high link.
  assert.equal(summary.rootCauses.length, 1);
  assert.equal(summary.rootCauses[0].failure, idAt(summary, 1));
  assert.deepEqual(summary.rootCauses[0].links.map((l) => [l.confidence, l.via]), [["high", ["cart.js#applyDiscount"]]]);
});

test("an e2e failure with no function in common stays its own FAIL block, and every failure id is in the text", async () => {
  // Arrange: one linked pair, and one e2e failure that runs authHeader only.
  const e2e = [checkout(8, "checkout shows the discount", ["cart.js#applyDiscount"]), checkout(30, "login sends the token", ["cart.js#authHeader"])];

  // Act
  const summary = await run([unitFail, ...fillers(12)], e2e);

  // Assert: the unrelated failure is a plain block and in no root cause.
  const lines = summary.text.split("\n");
  assert.ok(lines.includes(`FAIL  e2e/checkout.spec.ts:30 login sends the token [${idAt(summary, 2)}]`));
  assert.deepEqual(summary.rootCauses.flatMap((c) => [c.failure, ...c.links.map((l) => l.failure)]), [idAt(summary, 0), idAt(summary, 1)]);
  // Assert: nothing is dropped, in the text or the failures.
  assert.equal(summary.failures.length, 3);
  for (const failure of summary.failures) assert.ok(summary.text.includes(`[${failure.id}]`));
  assert.equal(lines.at(-1), "Failed: 3");
});

test("an explicit run with no coverage still links failures from the test map", async () => {
  // Arrange: a first run builds the map into one data dir.
  const dataDir = tempDir();
  const unit = [unitFail, ...fillers(12)];
  const e2e = [checkout(8, "checkout shows the discount", ["cart.js#applyDiscount"])];
  await core(unit, e2e, dataDir).testChanges();

  // Act: an explicit run naming a spec in each layer, which asks for no coverage, so the adapters send none.
  const summary = await core(unit, e2e, dataDir).testChanges({ tests: ["cart.spec.js", "e2e/checkout.spec.ts"] });

  // Assert: the links come from the map's entries.
  assert.deepEqual(summary.rootCauses.map((c) => c.links.map((l) => l.confidence)), [["high"]]);
  assert.ok(summary.text.includes("ROOT CAUSE  cart.js#applyDiscount"));
});

test("a token budget shortens low links first and keeps every id and the high links", async () => {
  // Arrange: one high link (applyDiscount) and one low link (total, a shared utility) with a long name.
  const unit: Spec = { ...unitFail, functions: ["cart.js#applyDiscount", "cart.js#total"] };
  const e2e = [
    checkout(8, "checkout shows the discount", ["cart.js#applyDiscount"]),
    checkout(20, "checkout recomputes the order total after every single line item changes", ["cart.js#total"]),
  ];
  const specs = [unit, ...fillers(12, "cart.js#total")];
  const full = await run(specs, e2e);
  const [, high, low] = full.failures;

  // Act: a budget one token under the full text.
  const fitted = await core(specs, e2e).testChanges({ tokenBudget: Math.ceil(full.text.length / 4) - 1 });

  // Assert: the low line is cut to its id, the high line stays whole, and nothing else was cut.
  const lines = fitted.text.split("\n");
  assert.ok(lines.includes(`  explains (low) [${low.id}]`));
  assert.ok(lines.includes(`  explains (high) e2e/checkout.spec.ts:8 checkout shows the discount [${high.id}]`));
  assert.ok(lines.includes("      expected 180, got +0"));
  assert.ok(!fitted.text.includes("Over budget"));
});

test("an e2e failure that links high to two unit failures is anchored on the earlier one", async () => {
  // Arrange: two unit failures and one e2e failure all run applyDiscount (3 of 15 tests, not shared).
  const second: Spec = { ...unitFail, line: 30, name: "cart discount survives a refund" };
  const e2e = [checkout(8, "checkout shows the discount", ["cart.js#applyDiscount"])];

  // Act
  const summary = await run([unitFail, second, ...fillers(12)], e2e);

  // Assert: one root cause on the first unit failure, which explains the e2e failure; the second stays a plain FAIL.
  assert.deepEqual(summary.rootCauses.map((c) => [c.failure, c.links.map((l) => l.failure)]), [[idAt(summary, 0), [idAt(summary, 2)]]]);
  assert.ok(summary.text.includes(`FAIL  cart.spec.js:30 cart discount survives a refund [${idAt(summary, 1)}]`));
});

test("in a map of fewer than four tests every function counts as shared, so links are low", async () => {
  // Arrange: two tests in all (one unit, one e2e); applyDiscount is run by 2 of 2, over the 25% threshold (literal d6).
  const e2e = [checkout(8, "checkout shows the discount", ["cart.js#applyDiscount"])];

  // Act
  const summary = await run([unitFail], e2e);

  // Assert: the same overlap that is high in a large map is low here.
  assert.deepEqual(summary.rootCauses.map((c) => c.links.map((l) => l.confidence)), [["low"]]);
});

test("a flaky unit failure is no root cause, so the e2e failures it would explain still print as FAIL lines", async () => {
  // Arrange: history holds a pass of the unit test at this code hash, so its failure now is flaky.
  const dataDir = tempDir();
  const at = "2026-01-01T00:00:00.000Z";
  historyStore(dataDir).appendRun({ at, kind: "changes", commit: fakeCodeHash, codeHash: fakeCodeHash, base: "main", results: [{ testId: `${unitFail.file} > ${unitFail.name}`, status: "passed" }] });
  const e2e = [checkout(8, "checkout shows the discount", ["cart.js#applyDiscount"])];
  const orchestrator = createOrchestrator({ root, dataDir, adapters: [fake("unit", [unitFail, ...fillers(12)]), fake("e2e", e2e)], env, git: fakeGit() });

  // Act
  const summary = await orchestrator.testChanges();

  // Assert: no root cause; the unit test is a FLAKY line and the e2e failure is its own FAIL line.
  assert.deepEqual(summary.rootCauses, []);
  assert.equal(summary.failed, 1);
  const lines = summary.text.split("\n");
  assert.ok(lines.includes(`FLAKY ${unitFail.file} > ${unitFail.name} 1/2 (ignored)`));
  assert.ok(lines.some((l) => l.startsWith("FAIL  e2e/checkout.spec.ts:8 checkout shows the discount [")));
  assert.ok(!summary.text.includes("ROOT CAUSE"));
});
