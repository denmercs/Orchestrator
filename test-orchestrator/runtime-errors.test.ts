import assert from "node:assert/strict";
import { test } from "node:test";
import { applyRuntimeErrors } from "./runtime-errors.ts";
import type { RuntimeEntry, TestResult } from "./types.ts";

const result = (name: string, status: TestResult["status"], runtime?: RuntimeEntry[], message?: string): TestResult => ({
  file: "e2e/shop.e2e.js",
  line: 1,
  name,
  status,
  durationMs: 1,
  ...(message !== undefined && { message }),
  ...(runtime && { runtime }),
});
const consoleEntry: RuntimeEntry = { kind: "CONSOLE", text: "boom" };
const networkEntry: RuntimeEntry = { kind: "NETWORK", text: "GET /api 500" };

test("under fail a passing test with entries becomes failed with a CONSOLE or NETWORK message", () => {
  // Arrange: one test per kind, one with both (CONSOLE wins), one clean passing test.
  const results = [
    result("logs", "passed", [consoleEntry]),
    result("requests", "passed", [networkEntry]),
    result("both", "passed", [networkEntry, consoleEntry]),
    result("clean", "passed"),
  ];

  // Act
  const applied = applyRuntimeErrors(results, "fail");

  // Assert
  assert.deepEqual(
    applied.map((r) => [r.name, r.status, r.message]),
    [
      ["logs", "failed", "CONSOLE boom"],
      ["requests", "failed", "NETWORK GET /api 500"],
      ["both", "failed", "CONSOLE boom"],
      ["clean", "passed", undefined],
    ],
  );
});

test("under warn nothing changes", () => {
  // Arrange: a passing and a failing test, both with entries.
  const results = [result("logs", "passed", [consoleEntry]), result("broken", "failed", [networkEntry], "expected 1 to be 2")];

  // Act
  const applied = applyRuntimeErrors(results, "warn");

  // Assert: statuses and messages are untouched.
  assert.deepEqual(applied, results);
});

test("under fail a failed or skipped test keeps its own status and message", () => {
  // Arrange
  const results = [result("broken", "failed", [consoleEntry], "expected 1 to be 2"), result("later", "skipped", [consoleEntry])];

  // Act
  const applied = applyRuntimeErrors(results, "fail");

  // Assert: only passing tests are turned into failures.
  assert.deepEqual(
    applied.map((r) => [r.status, r.message]),
    [
      ["failed", "expected 1 to be 2"],
      ["skipped", undefined],
    ],
  );
});
