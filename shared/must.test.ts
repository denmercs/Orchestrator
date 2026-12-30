import assert from "node:assert/strict";
import { test } from "node:test";
import { must } from "./must";

test("throws naming the value when it is undefined or null", () => {
  assert.throws(() => must(undefined, "x"), /^Error: x is missing$/);
  assert.throws(() => must(null, "x"), /^Error: x is missing$/);
});

test("returns falsy values that are present", () => {
  assert.equal(must(0, "x"), 0);
  assert.equal(must("", "x"), "");
});
