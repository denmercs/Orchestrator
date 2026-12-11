import assert from "node:assert/strict";
import { test } from "node:test";
import { atHead } from "./head-check";

const head = { sha: "aaa", tree: "ttt" };

test("atHead: a matching SHA is at head, with or without the tree option", () => {
  // Arrange/Assert: the record was taken at this exact commit
  assert.equal(atHead({ sha: "aaa" }, head, { tree: false }), true);
  assert.equal(atHead({ sha: "aaa", tree: "other" }, head, { tree: true }), true);
});

test("atHead: a matching tree counts only when the tree option is set", () => {
  // A rebase or amend changes the SHA but not the tree; callers opt in to accept that.
  assert.equal(atHead({ sha: "old", tree: "ttt" }, head, { tree: true }), true);
  assert.equal(atHead({ sha: "old", tree: "ttt" }, head, { tree: false }), false);
});

test("atHead: a record with missing fields never matches, even against empty head fields", () => {
  assert.equal(atHead({}, head, { tree: true }), false);
  assert.equal(atHead({ sha: "old" }, head, { tree: true }), false);
  assert.equal(atHead({}, { sha: "", tree: "" }, { tree: true }), false);
});
