import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isTestorchCommand, readTestorch } from "./verify-testorch";

const failure = (id: string, file: string, name: string) => ({ id, file, line: 1, name, expected: "a", actual: "b" });

const summary = {
  failed: 3,
  failures: [failure("f1", "a.test.ts", "adds"), failure("f2", "e2e/flow.spec.ts", "checkout"), failure("f3", "b.test.ts", "alone")],
  rootCauses: [{ failure: "f1", functions: ["a#add"], links: [{ failure: "f2", confidence: "high", via: ["a#add"] }] }],
  flaky: [{ testId: "c.test.ts > wobbles", passed: 1, runs: 2 }],
};

function checkoutWith(content: string | null, mtimeMs?: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "testorch-"));
  if (content !== null) {
    fs.mkdirSync(path.join(dir, ".test-orchestrator"));
    const file = path.join(dir, ".test-orchestrator", "last-summary.json");
    fs.writeFileSync(file, content);
    if (mtimeMs !== undefined) fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  }
  return dir;
}

const NOW_MINUS_MIN = () => Date.now() - 60_000;

test("a root cause becomes a group of its anchor plus linked failures, and flaky tests are listed by testId", () => {
  // Arrange: one root cause (anchor + linked e2e failure), one unlinked failure, one flaky test
  const dir = checkoutWith(JSON.stringify(summary));
  // Act
  const result = readTestorch(fs, dir, NOW_MINUS_MIN());
  // Assert
  assert.deepEqual(result, {
    failed: 3,
    flaky: ["c.test.ts > wobbles"],
    groups: [
      { cause: "a.test.ts > adds", tests: ["a.test.ts > adds", "e2e/flow.spec.ts > checkout"] },
      { cause: "b.test.ts > alone", tests: ["b.test.ts > alone"] },
    ],
  });
});

test("a failure with no root cause becomes its own group", () => {
  // Arrange
  const dir = checkoutWith(JSON.stringify({ failed: 1, failures: [failure("f3", "b.test.ts", "alone")], rootCauses: [], flaky: [] }));
  // Act
  const result = readTestorch(fs, dir, NOW_MINUS_MIN());
  // Assert
  assert.deepEqual(result?.groups, [{ cause: "b.test.ts > alone", tests: ["b.test.ts > alone"] }]);
});

test("a failure linked from one root cause that is itself another root cause's anchor is listed only under its own group", () => {
  // Arrange: f1 links f2, but f2 is the anchor of its own root cause
  const dir = checkoutWith(JSON.stringify({
    failed: 2,
    failures: [failure("f1", "a.test.ts", "one"), failure("f2", "b.test.ts", "two")],
    rootCauses: [
      { failure: "f1", functions: [], links: [{ failure: "f2", confidence: "high", via: [] }] },
      { failure: "f2", functions: [], links: [] },
    ],
    flaky: [],
  }));
  // Act
  const result = readTestorch(fs, dir, NOW_MINUS_MIN());
  // Assert: no overlap between groups
  assert.deepEqual(result?.groups, [
    { cause: "a.test.ts > one", tests: ["a.test.ts > one"] },
    { cause: "b.test.ts > two", tests: ["b.test.ts > two"] },
  ]);
});

test("a failure linked from two root causes is listed in the first group only", () => {
  // Arrange
  const dir = checkoutWith(JSON.stringify({
    failed: 3,
    failures: [failure("f1", "a.test.ts", "one"), failure("f2", "b.test.ts", "two"), failure("f3", "c.test.ts", "shared")],
    rootCauses: [
      { failure: "f1", functions: [], links: [{ failure: "f3", confidence: "high", via: [] }] },
      { failure: "f2", functions: [], links: [{ failure: "f3", confidence: "low", via: [] }] },
    ],
    flaky: [],
  }));
  // Act
  const groups = readTestorch(fs, dir, NOW_MINUS_MIN())?.groups ?? [];
  // Assert
  assert.deepEqual(groups.map((g) => g.tests), [["a.test.ts > one", "c.test.ts > shared"], ["b.test.ts > two"]]);
});

test("a missing summary file gives null", () => {
  // Arrange and act
  const result = readTestorch(fs, checkoutWith(null), 0);
  // Assert
  assert.equal(result, null);
});

test("a malformed summary file gives null", () => {
  // Arrange and act
  const result = readTestorch(fs, checkoutWith("{not json"), 0);
  // Assert
  assert.equal(result, null);
});

test("a summary written before the command started is stale and gives null", () => {
  // Arrange: the file is an hour old, the command started a minute ago
  const dir = checkoutWith(JSON.stringify(summary), Date.now() - 3_600_000);
  // Act
  const result = readTestorch(fs, dir, NOW_MINUS_MIN());
  // Assert
  assert.equal(result, null);
});

test("isTestorchCommand matches the npm script and the bin, not npm test", () => {
  // Arrange and act and assert
  assert.equal(isTestorchCommand("npm run testorch -- test"), true);
  assert.equal(isTestorchCommand("node node_modules/.bin/testorch test"), true);
  assert.equal(isTestorchCommand("npm test"), false);
});
