import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMap } from "./map.ts";
import { select } from "./select.ts";
import type { TestCoverage } from "./types.ts";

const ranges = [
  { file: "cart.js", name: "applyDiscount", start: 2, end: 4 },
  { file: "cart.js", name: "shippingFee", start: 5, end: 7 },
  { file: "user.js", name: "login", start: 1, end: 3 },
];
const coverage: TestCoverage[] = [
  { id: "cart.spec.js > discount", file: "cart.spec.js", line: 13, functions: ["cart.js#applyDiscount"] },
  { id: "cart.spec.js > totals", file: "cart.spec.js", line: 20, functions: ["cart.js#applyDiscount", "user.js#login"] },
  { id: "user.spec.js > login", file: "user.spec.js", line: 4, functions: ["user.js#login"] },
];
const map = buildMap(coverage, ranges);
const t = (id: string, file: string, line: number) => ({ id, file, line, layer: "unit" });

// A changed function with its current range, as the core hands it over.
const f = (name: string, start = 1, end = 1) => ({ name, start, end });

test("a changed function selects exactly the tests that run it, once each", () => {
  const result = select(map, [{ file: "cart.js", functions: [f("applyDiscount")] }]);

  assert.deepEqual(result, {
    tests: [t("cart.spec.js > discount", "cart.spec.js", 13), t("cart.spec.js > totals", "cart.spec.js", 20)],
    filters: { unit: ["cart.spec.js:13", "cart.spec.js:20"], e2e: [] },
    uncovered: [],
    changedFunctions: 1,
  });
});

test("a changed function no test runs is uncovered, with its current line range, and selects nothing", () => {
  const result = select(map, [{ file: "cart.js", functions: [f("shippingFee", 9, 12)] }]);

  assert.deepEqual(result, {
    tests: [],
    filters: { unit: [], e2e: [] },
    uncovered: [{ file: "cart.js", name: "shippingFee", start: 9, end: 12 }],
    changedFunctions: 1,
  });
});

test("a function the map has never seen is uncovered with the range it has now, not 0-0", () => {
  const result = select(map, [{ file: "new.js", functions: [f("fresh", 3, 5)] }]);

  assert.deepEqual(result, { tests: [], filters: { unit: [], e2e: [] }, uncovered: [{ file: "new.js", name: "fresh", start: 3, end: 5 }], changedFunctions: 1 });
});

test("a module-level change selects every test that runs any function in that file", () => {
  const result = select(map, [{ file: "user.js", functions: [f("<module>")] }]);

  assert.deepEqual(result, {
    tests: [t("cart.spec.js > totals", "cart.spec.js", 20), t("user.spec.js > login", "user.spec.js", 4)],
    filters: { unit: ["cart.spec.js:20", "user.spec.js:4"], e2e: [] },
    uncovered: [],
    changedFunctions: 1,
  });
});

test("a module-level change in a file no test runs is uncovered", () => {
  const result = select(map, [{ file: "other.js", functions: [f("<module>", 2, 4)] }]);

  assert.deepEqual(result, { tests: [], filters: { unit: [], e2e: [] }, uncovered: [{ file: "other.js", name: "<module>", start: 2, end: 4 }], changedFunctions: 1 });
});

test("a changed spec runs as the whole file, since its edit may have moved or added tests, and is not a changed function", () => {
  const result = select(map, [{ file: "cart.spec.js", functions: [f("helper")] }]);

  assert.deepEqual(result, {
    tests: [t("cart.spec.js > discount", "cart.spec.js", 13), t("cart.spec.js > totals", "cart.spec.js", 20)],
    filters: { unit: ["cart.spec.js"], e2e: [] },
    uncovered: [],
    changedFunctions: 0,
  });
});

test("a changed spec beside a changed function: its file runs whole and its stored lines are not also passed", () => {
  const result = select(map, [
    { file: "cart.spec.js", functions: [f("<module>")] },
    { file: "user.js", functions: [f("login")] },
  ]);

  assert.deepEqual("filters" in result && result.filters.unit, ["cart.spec.js", "user.spec.js:4"]);
});

test("a deleted spec selects nothing and is not a full run", () => {
  const result = select(map, [{ file: "user.spec.js", functions: [], removed: true }]);

  assert.deepEqual(result, { tests: [], filters: { unit: [], e2e: [] }, uncovered: [], changedFunctions: 0 });
});

test("a deleted spec's tests are never picked, even when a function they covered also changed", () => {
  // Arrange: user.spec.js is deleted and login, which its test ran, changes in the same diff.
  const result = select(map, [
    { file: "user.spec.js", functions: [], removed: true },
    { file: "user.js", functions: [f("login")] },
  ]);

  // Assert: only the surviving spec's test is filtered; no filter names the missing file.
  assert.deepEqual(result, { tests: [t("cart.spec.js > totals", "cart.spec.js", 20)], filters: { unit: ["cart.spec.js:20"], e2e: [] }, uncovered: [], changedFunctions: 1 });
});

test("a deleted source file counts as a module change: every test that ran it is selected", () => {
  const result = select(map, [{ file: "user.js", functions: [], removed: true }]);

  assert.deepEqual(result, {
    tests: [t("cart.spec.js > totals", "cart.spec.js", 20), t("user.spec.js > login", "user.spec.js", 4)],
    filters: { unit: ["cart.spec.js:20", "user.spec.js:4"], e2e: [] },
    uncovered: [],
    changedFunctions: 1,
  });
});

test("a deleted source file no test ran is uncovered", () => {
  const result = select(map, [{ file: "other.js", functions: [], removed: true }]);

  assert.deepEqual(result, { tests: [], filters: { unit: [], e2e: [] }, uncovered: [{ file: "other.js", name: "<module>", start: 1, end: 1 }], changedFunctions: 1 });
});

test("a new spec file the map does not know forces a full run", () => {
  const result = select(map, [{ file: "new.spec.js", functions: [f("<module>")] }]);

  assert.deepEqual(result, { fullRun: "new test file new.spec.js is not in the test map" });
});

test("a file the runner lists as a spec is a new test file, and without that listing it is a source change", () => {
  const change = [{ file: "e2e/checkout.e2e.js", functions: [f("<module>")] }];

  assert.deepEqual(select(map, change, new Set(["e2e/checkout.e2e.js"])), { fullRun: "new test file e2e/checkout.e2e.js is not in the test map" });
  assert.deepEqual(select(map, change), {
    tests: [],
    filters: { unit: [], e2e: [] },
    uncovered: [{ file: "e2e/checkout.e2e.js", name: "<module>", start: 1, end: 1 }],
    changedFunctions: 1,
  });
});

test("a non-code file forces a full run that names it", () => {
  const result = select(map, [
    { file: "cart.js", functions: [f("applyDiscount")] },
    { file: "package.json", functions: [] },
  ]);

  assert.deepEqual(result, { fullRun: "package.json is not JS or TS, so any test may depend on it" });
});

test("with no map every change is a full run, with the reason", () => {
  assert.deepEqual(select(undefined, [{ file: "cart.js", functions: [f("applyDiscount")] }]), { fullRun: "no test map yet" });
});

test("changes across files merge: tests are de-duplicated and functions counted once", () => {
  const result = select(map, [
    { file: "cart.js", functions: [f("applyDiscount"), f("shippingFee", 5, 7)] },
    { file: "user.js", functions: [f("login")] },
  ]);

  assert.deepEqual(result, {
    tests: [
      t("cart.spec.js > discount", "cart.spec.js", 13),
      t("cart.spec.js > totals", "cart.spec.js", 20),
      t("user.spec.js > login", "user.spec.js", 4),
    ],
    filters: { unit: ["cart.spec.js:13", "cart.spec.js:20", "user.spec.js:4"], e2e: [] },
    uncovered: [{ file: "cart.js", name: "shippingFee", start: 5, end: 7 }],
    changedFunctions: 3,
  });
});

test("a function run by a unit test and an e2e test selects both, each tagged with its layer and filtered per layer", () => {
  // Arrange: one unit and one e2e test cover the same function.
  const layered = buildMap(
    [
      { id: "price.spec.js > unit", file: "price.spec.js", line: 3, functions: ["price.js#formatPrice"], layer: "unit" },
      { id: "e2e/shop.e2e.js > e2e", file: "e2e/shop.e2e.js", line: 5, functions: ["price.js#formatPrice"], layer: "e2e" },
    ],
    [{ file: "price.js", name: "formatPrice", start: 1, end: 3 }],
  );

  // Act
  const result = select(layered, [{ file: "price.js", functions: [f("formatPrice")] }]);

  // Assert: each runner would get only its own filters.
  assert.deepEqual(result, {
    tests: [
      { id: "price.spec.js > unit", file: "price.spec.js", line: 3, layer: "unit" },
      { id: "e2e/shop.e2e.js > e2e", file: "e2e/shop.e2e.js", line: 5, layer: "e2e" },
    ],
    filters: { unit: ["price.spec.js:3"], e2e: ["e2e/shop.e2e.js:5"] },
    uncovered: [],
    changedFunctions: 1,
  });
});
