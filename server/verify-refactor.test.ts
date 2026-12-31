import assert from "node:assert/strict";
import { test } from "node:test";
import { refactorCheck } from "./verify-refactor";

const BOTH = ["tests-pinned", "no-growth"];
const run = (over: Partial<Parameters<typeof refactorCheck>[0]> = {}) =>
  refactorCheck({ checks: BOTH, numstat: "", removed: {}, added: {}, ...over });

test("net source growth fails with the number of lines", () => {
  const result = run({ numstat: "10\t4\tserver/a.ts\n3\t1\tserver/b.ts\n" });
  assert.deepEqual(result, { ok: false, reason: "refactor grew net source lines by 8" });
});

test("shrinking or an exact zero passes; tests, docs and lockfiles do not count as growth", () => {
  assert.equal(run({ numstat: "1\t9\tserver/a.ts\n" }).ok, true);
  assert.equal(run({ numstat: "5\t5\tserver/a.ts\n" }).ok, true);
  assert.deepEqual(run({ numstat: "40\t0\tserver/a.test.ts\n9\t0\tdocs/x.md\n20\t0\tpackage-lock.json\n-\t-\tlogo.png\n" }), { ok: true, reason: null });
});

test("a removed assertion in an existing test file fails and names the file", () => {
  const removed = { "server/a.test.ts": ["expect(add(1, 2)).toBe(3);"] };
  assert.deepEqual(run({ removed }), { ok: false, reason: "refactor changed existing test assertions: server/a.test.ts" });
});

test("every assertion style is recognised", () => {
  for (const line of ["expect(x).toBe(1)", "assert(x)", "assert.equal(x, 1)", "assertEquals(x, 1)"]) {
    assert.equal(run({ removed: { "a.test.ts": [line] } }).ok, false, line);
  }
  assert.equal(run({ removed: { "a.test.ts": ["const expected = 1;", "test('x', () => {"] } }).ok, true);
});

test("the same assertion re-added, trimmed, in another test file is a move and passes", () => {
  const removed = { "server/a.test.ts": ["    expect(add(1, 2)).toBe(3);"] };
  const added = { "server/b.test.ts": ["expect(add(1, 2)).toBe(3);  "] };
  assert.deepEqual(run({ removed, added }), { ok: true, reason: null });
  // A changed expectation is not the same line.
  assert.equal(run({ removed, added: { "server/b.test.ts": ["expect(add(1, 2)).toBe(4);"] } }).ok, false);
});

test("a new test file (only added lines) passes", () => {
  assert.deepEqual(run({ added: { "server/new.test.ts": ["expect(1).toBe(1);"] } }), { ok: true, reason: null });
});

test("both broken: both reasons, growth first, joined with a semicolon", () => {
  const result = run({ numstat: "5\t0\tserver/a.ts\n", removed: { "x.test.ts": ["expect(1)"], "y.test.ts": ["assert(1)"] } });
  assert.deepEqual(result, { ok: false, reason: "refactor grew net source lines by 5; refactor changed existing test assertions: x.test.ts, y.test.ts" });
});

test("only the named checks run; no checks means ok", () => {
  const input = { numstat: "5\t0\tserver/a.ts\n", removed: { "x.test.ts": ["expect(1)"] } };
  assert.deepEqual(run({ ...input, checks: ["no-growth"] }), { ok: false, reason: "refactor grew net source lines by 5" });
  assert.deepEqual(run({ ...input, checks: ["tests-pinned"] }), { ok: false, reason: "refactor changed existing test assertions: x.test.ts" });
  assert.deepEqual(run({ ...input, checks: [] }), { ok: true, reason: null });
  assert.deepEqual(run({ ...input, checks: undefined }), { ok: true, reason: null });
});
