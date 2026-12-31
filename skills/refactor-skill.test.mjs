import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const text = readFileSync(join(import.meta.dirname, "implement", "refactor", "SKILL.md"), "utf8");

test("refactor pins behaviour through the public interface, commits the pins alone, keeps assertions and ends net-negative or flat", () => {
  assert.match(text, /characterization tests?/i);
  assert.match(text, /public interface/i);
  assert.match(text, /commit[^\n]*alone[^\n]*before/i);
  assert.match(text, /never edit an existing assertion/i);
  assert.match(text, /net-negative or flat/i);
  assert.match(text, /tests-pinned/);
  assert.match(text, /no-growth/);
});
