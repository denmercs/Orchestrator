import assert from "node:assert/strict";
import { test } from "node:test";
import * as phases from "./factory-phases";

test("factory-phases keeps the moved helpers other files use", () => {
  for (const name of ["TEST_DONE", "deltaReviewLines", "startSeat", "UNDO_GUARD", "confirmDead"]) {
    assert.ok(name in phases, `${name} should still be exported`);
  }
});

test("factory-phases does not re-export helpers that were private before the split", () => {
  for (const name of ["readText", "short", "sliceFields", "LIVE", "isDead", "launcher"]) {
    assert.ok(!(name in phases), `${name} should stay private to its module`);
  }
});
