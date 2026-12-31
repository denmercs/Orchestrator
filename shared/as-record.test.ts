import assert from "node:assert/strict";
import { test } from "node:test";
import { asRecord, asString } from "./as-record";

test("asRecord returns an object as the same object", () => {
  const value = { a: 1 };
  assert.equal(asRecord(value), value);
});

// Pins what the removed copies (jira, orchestration, bible-verse, agent-profiles) did.
// server/host-mcp.ts keeps its own array-excluding variant on purpose.
test("asRecord returns an array as a record", () => {
  const value = [1, 2];
  assert.equal(asRecord(value), value as unknown);
});

test("asRecord returns null for null and primitives", () => {
  assert.equal(asRecord(null), null);
  assert.equal(asRecord(undefined), null);
  assert.equal(asRecord(3), null);
  assert.equal(asRecord("text"), null);
});

test("asString returns a non-empty string as itself", () => {
  assert.equal(asString("abc"), "abc");
});

test("asString returns null for an empty string and non-strings", () => {
  assert.equal(asString(""), null);
  assert.equal(asString(null), null);
  assert.equal(asString(4), null);
  assert.equal(asString({}), null);
});
