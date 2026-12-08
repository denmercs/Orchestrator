import assert from "node:assert/strict";
import { test } from "node:test";
import { changedFunctions, functionsIn, innermost, MODULE } from "./functions.ts";

const source = [
  "import { x } from 'y';", // 1
  "export function applyDiscount(total) {", // 2
  "  return total * 0.9;", // 3
  "}", // 4
  "const shippingFee = (w) => {", // 5
  "  return w * 2;", // 6
  "};", // 7
  "export class Cart {", // 8
  "  add(item) {", // 9
  "    const inner = () => item;", // 10
  "    return inner();", // 11
  "  }", // 12
  "}", // 13
  "const total = 1;", // 14
].join("\n");

test("a declaration, a const arrow and a class method each give a named range with 1-based inclusive lines", () => {
  const names = functionsIn("cart.ts", source).filter((f) => f.name !== "inner");

  assert.deepEqual(names, [
    { name: "applyDiscount", start: 2, end: 4 },
    { name: "shippingFee", start: 5, end: 7 },
    { name: "add", start: 9, end: 12 },
  ]);
});

test("a line maps to its innermost named function, and a top-level line maps to <module>", () => {
  const fns = functionsIn("cart.ts", source);

  // line 3: applyDiscount; 10: nested arrow beats its method; 11: the method only; 1 and 14: top level
  assert.deepEqual(changedFunctions([3], fns), ["applyDiscount"]);
  assert.deepEqual(changedFunctions([10], fns), ["inner"]);
  assert.deepEqual(changedFunctions([11], fns), ["add"]);
  assert.deepEqual(changedFunctions([1, 14], fns), [MODULE]);
  assert.equal(MODULE, "<module>");
});

test("several lines in one function give that name once, mixed with <module> when some lines are outside", () => {
  const fns = functionsIn("cart.ts", source);

  assert.deepEqual(changedFunctions([5, 6, 7, 14], fns).sort(), [MODULE, "shippingFee"].sort());
});

test("innermost picks the smallest range holding the line, and nothing outside every range", () => {
  // Arrange: an outer function with an inner one on lines 3-4.
  const fns = [
    { name: "outer", start: 1, end: 6 },
    { name: "inner", start: 3, end: 4 },
  ];

  // Act / Assert
  assert.equal(innermost(3, fns)?.name, "inner");
  assert.equal(innermost(5, fns)?.name, "outer");
  assert.equal(innermost(9, fns), undefined);
});
