// The reporter turns a node:test event stream into one JSON line per test file.
import { test } from "node:test";
import assert from "node:assert/strict";
import reporter from "./file-times-reporter.mjs";

const ev = (type, file, nesting, duration_ms, extra = {}) => ({ type, data: { file, nesting, details: { duration_ms, ...extra } } });

async function* events(list) {
  yield* list;
}

async function lines(list) {
  const out = [];
  for await (const chunk of reporter(events(list))) out.push(chunk);
  return out.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("reporter: sums top-level durations per file and counts every test, failures included", async () => {
  // Arrange: file a has a suite (nesting 0) with two nested tests, plus a failing top-level test; file b has one test
  const list = [
    ev("test:pass", "a.test.ts", 1, 40),
    ev("test:pass", "a.test.ts", 1, 50),
    ev("test:pass", "a.test.ts", 0, 100, { type: "suite" }),
    ev("test:fail", "a.test.ts", 0, 25),
    ev("test:pass", "b.test.ts", 0, 7.5),
    ev("test:diagnostic", "b.test.ts", 0, undefined),
  ];
  // Act + Assert: nested durations are inside the suite's already; the suite itself is not a test
  assert.deepEqual(await lines(list), [
    { file: "a.test.ts", durationMs: 125, tests: 3 },
    { file: "b.test.ts", durationMs: 7.5, tests: 1 },
  ]);
});

test("reporter: events with no file are ignored and an empty run writes nothing", async () => {
  // Arrange: one pass event that carries no file name
  const list = [ev("test:pass", undefined, 0, 5)];
  // Act
  const rows = await lines(list);
  // Assert
  assert.deepEqual(rows, []);
});
