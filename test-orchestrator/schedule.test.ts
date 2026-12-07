import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestMap } from "./map.ts";
import { dependents, failingFunctions, filtersByLayer } from "./schedule.ts";

const map: TestMap = {
  version: 1,
  tests: {
    "cart.spec.js > applies a discount": { line: 14, functions: ["cart.js#applyDiscount"], layer: "unit" },
    "e2e/checkout.spec.ts > shows the discount": { line: 8, functions: ["cart.js#applyDiscount"], layer: "e2e" },
    "e2e/checkout.spec.ts > shows the fee": { line: 20, functions: ["cart.js#shippingFee"], layer: "e2e" },
    "old.spec.js > from before layers": { line: 3, functions: ["cart.js#total"] },
  },
  functions: {},
};

test("filters split into unit and e2e lists by the layer of the spec file in the map", () => {
  // Act
  const split = filtersByLayer(["cart.spec.js:14", "e2e/checkout.spec.ts:8", "e2e/checkout.spec.ts:20"], map);

  // Assert
  assert.deepEqual(split, { unit: ["cart.spec.js:14"], e2e: ["e2e/checkout.spec.ts:8", "e2e/checkout.spec.ts:20"] });
});

test("a changed spec (bare file filter) goes to the layer its tests are mapped under", () => {
  assert.deepEqual(filtersByLayer(["e2e/checkout.spec.ts"], map), { unit: [], e2e: ["e2e/checkout.spec.ts"] });
});

test("a spec whose map entries have no layer counts as unit", () => {
  assert.deepEqual(filtersByLayer(["old.spec.js:3", "old.spec.js"], map), { unit: ["old.spec.js:3", "old.spec.js"], e2e: [] });
});

test("failing functions are the non-shared functions the failed unit tests ran", () => {
  // Arrange: util.js#round is shared, so it must not count as a cause
  const ran: Record<string, string[]> = { "a > x": ["cart.js#total", "util.js#round"], "b > y": ["cart.js#total", "cart.js#shippingFee"] };

  // Act
  const failing = failingFunctions(["a > x", "b > y", "c > unknown"], (id) => ran[id], new Set(["util.js#round"]));

  // Assert
  assert.deepEqual([...failing].sort(), ["cart.js#shippingFee", "cart.js#total"]);
});

test("dependents drop e2e filters whose test runs a failing function, and keep the rest", () => {
  // Act
  const result = dependents(["e2e/checkout.spec.ts:8", "e2e/checkout.spec.ts:20"], new Set(["cart.js#applyDiscount"]), map);

  // Assert
  assert.deepEqual(result.kept, ["e2e/checkout.spec.ts:20"]);
  assert.deepEqual(result.skipped, [{ id: "e2e/checkout.spec.ts > shows the discount", functions: ["cart.js#applyDiscount"] }]);
});

test("a bare-file filter (changed spec) is never dropped, even when its tests run a failing function", () => {
  const result = dependents(["e2e/checkout.spec.ts"], new Set(["cart.js#applyDiscount"]), map);
  assert.deepEqual(result, { kept: ["e2e/checkout.spec.ts"], skipped: [] });
});

test("with no failing functions nothing is dropped", () => {
  const result = dependents(["e2e/checkout.spec.ts:8"], new Set(), map);
  assert.deepEqual(result, { kept: ["e2e/checkout.spec.ts:8"], skipped: [] });
});
