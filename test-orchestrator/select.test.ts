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
const t = (id: string, file: string, line: number) => ({ id, file, line });

test("a changed function selects exactly the tests that run it, once each", () => {
  const result = select(map, [{ file: "cart.js", functions: ["applyDiscount"] }]);

  assert.deepEqual(result, {
    tests: [t("cart.spec.js > discount", "cart.spec.js", 13), t("cart.spec.js > totals", "cart.spec.js", 20)],
    uncovered: [],
    changedFunctions: 1,
  });
});

test("a changed function no test runs is uncovered, with its line range, and selects nothing", () => {
  const result = select(map, [{ file: "cart.js", functions: ["shippingFee"] }]);

  assert.deepEqual(result, {
    tests: [],
    uncovered: [{ file: "cart.js", name: "shippingFee", start: 5, end: 7 }],
    changedFunctions: 1,
  });
});

test("a function the map has never seen is uncovered with unknown lines as 0-0", () => {
  const result = select(map, [{ file: "new.js", functions: ["fresh"] }]);

  assert.deepEqual(result, { tests: [], uncovered: [{ file: "new.js", name: "fresh", start: 0, end: 0 }], changedFunctions: 1 });
});

test("a module-level change selects every test that runs any function in that file", () => {
  const result = select(map, [{ file: "user.js", functions: ["<module>"] }]);

  assert.deepEqual(result, {
    tests: [t("cart.spec.js > totals", "cart.spec.js", 20), t("user.spec.js > login", "user.spec.js", 4)],
    uncovered: [],
    changedFunctions: 1,
  });
});

test("a module-level change in a file no test runs is uncovered", () => {
  const result = select(map, [{ file: "other.js", functions: ["<module>"] }]);

  assert.deepEqual(result, { tests: [], uncovered: [{ file: "other.js", name: "<module>", start: 0, end: 0 }], changedFunctions: 1 });
});

test("a changed spec selects all its tests and does not count as a changed function", () => {
  const result = select(map, [{ file: "cart.spec.js", functions: ["helper"] }]);

  assert.deepEqual(result, {
    tests: [t("cart.spec.js > discount", "cart.spec.js", 13), t("cart.spec.js > totals", "cart.spec.js", 20)],
    uncovered: [],
    changedFunctions: 0,
  });
});

test("a new spec file the map does not know forces a full run", () => {
  const result = select(map, [{ file: "new.spec.js", functions: ["<module>"] }]);

  assert.deepEqual(result, { fullRun: "new test file new.spec.js is not in the test map" });
});

test("a non-code file forces a full run that names it", () => {
  const result = select(map, [
    { file: "cart.js", functions: ["applyDiscount"] },
    { file: "package.json", functions: [] },
  ]);

  assert.deepEqual(result, { fullRun: "package.json is not JS or TS, so any test may depend on it" });
});

test("with no map every change is a full run, with the reason", () => {
  assert.deepEqual(select(undefined, [{ file: "cart.js", functions: ["applyDiscount"] }]), { fullRun: "no test map yet" });
});

test("changes across files merge: tests are de-duplicated and functions counted once", () => {
  const result = select(map, [
    { file: "cart.js", functions: ["applyDiscount", "shippingFee"] },
    { file: "user.js", functions: ["login"] },
  ]);

  assert.deepEqual(result, {
    tests: [
      t("cart.spec.js > discount", "cart.spec.js", 13),
      t("cart.spec.js > totals", "cart.spec.js", 20),
      t("user.spec.js > login", "user.spec.js", 4),
    ],
    uncovered: [{ file: "cart.js", name: "shippingFee", start: 5, end: 7 }],
    changedFunctions: 3,
  });
});
