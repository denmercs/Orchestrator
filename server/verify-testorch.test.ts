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

test("maps rootCauses to {cause, tests} groups and flaky to testIds; unlinked failures become their own group; missing, malformed or stale files give null; isTestorchCommand matches `npm run testorch -- test` and the bin, not `npm test`", () => {
  // Arrange and act: a fresh file with one root cause (anchor plus a linked e2e failure), one unlinked failure and one flaky test.
  const result = readTestorch(fs, checkoutWith(JSON.stringify(summary)), Date.now() - 60_000);
  assert.deepEqual(result, {
    failed: 3,
    flaky: ["c.test.ts > wobbles"],
    groups: [
      { cause: "a.test.ts > adds", tests: ["a.test.ts > adds", "e2e/flow.spec.ts > checkout"] },
      { cause: "b.test.ts > alone", tests: ["b.test.ts > alone"] },
    ],
  });
  // Missing, malformed and stale files are never used.
  assert.equal(readTestorch(fs, checkoutWith(null), 0), null);
  assert.equal(readTestorch(fs, checkoutWith("{not json"), 0), null);
  assert.equal(readTestorch(fs, checkoutWith(JSON.stringify(summary), Date.now() - 3_600_000), Date.now() - 60_000), null);
  // Only testorch commands are read.
  assert.equal(isTestorchCommand("npm run testorch -- test"), true);
  assert.equal(isTestorchCommand("node node_modules/.bin/testorch test"), true);
  assert.equal(isTestorchCommand("npm test"), false);
});
