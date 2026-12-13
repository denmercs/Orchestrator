import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { testorchView } from "./testorch-view";

function worktree(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "testorch-view-"));
  if (Object.keys(files).length > 0) mkdirSync(join(dir, ".test-orchestrator"));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, ".test-orchestrator", name), typeof body === "string" ? body : JSON.stringify(body));
  }
  return dir;
}

test("testorchView is null when the worktree has no .test-orchestrator folder", () => {
  const dir = worktree({});
  try {
    assert.equal(testorchView(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("testorchView marks a test flaky from history alone, with no test map", () => {
  // Arrange: one test passed and failed at the same code hash.
  const run = (status: string) => JSON.stringify({ at: "t", kind: "full", commit: null, codeHash: "h1", results: [{ testId: "a.test.ts > wobbles", status }] });
  const dir = worktree({ "history.jsonl": `${run("passed")}\n${run("failed")}\n` });
  try {
    assert.deepEqual(testorchView(dir), { flaky: ["a.test.ts > wobbles"], groups: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("testorchView folds a root cause with a link into one group and leaves lone failures out", () => {
  // Arrange: a root cause (anchor + one linked failure) and one unrelated failure.
  const summary = {
    failed: 3,
    failures: [
      { id: "1", file: "b.test.ts", name: "saves" },
      { id: "2", file: "b.test.ts", name: "loads" },
      { id: "3", file: "c.test.ts", name: "alone" },
    ],
    rootCauses: [{ failure: "1", links: [{ failure: "2" }] }],
    flaky: [],
  };
  const dir = worktree({ "last-summary.json": summary });
  try {
    assert.deepEqual(testorchView(dir), { flaky: [], groups: [{ cause: "b.test.ts > saves", tests: ["b.test.ts > saves", "b.test.ts > loads"] }] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
