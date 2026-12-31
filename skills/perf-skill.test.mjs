import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const text = readFileSync(join(import.meta.dirname, "implement", "perf", "SKILL.md"), "utf8");

test("perf records a baseline over several runs, compares medians with the same script and commits the baseline alone", () => {
  assert.match(text, /baseline/i);
  assert.match(text, /--runs 7/);
  assert.match(text, /several runs/i);
  assert.match(text, /median/i);
  assert.match(text, /same script/i);
  assert.match(text, /commit[^\n]*baseline[^\n]*alone[^\n]*before/i);
});

test("perf names the kit proof line and the verdict it expects, and never loosens the bar", () => {
  assert.ok(text.includes("node {kit}/implement/perf/scripts/bench.mjs --compare .harness/perf/baseline.json"));
  assert.match(text, /^\*\*Expect:\*\* verdict=faster$/m);
  assert.match(text, /no-gain/);
  assert.match(text, /never loosen/i);
});
