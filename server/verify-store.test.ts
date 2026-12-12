import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { VerifyRun } from "../shared/verify";
import { appendVerifyRun, readVerifyRuns } from "./verify-store";

const run = (n: number): VerifyRun => ({ sha: `sha${n}`, tree: `tree${n}`, ok: n % 2 === 0, commands: [{ cmd: "npm test", exit: 0, ms: n, tail: "ok" }], reason: null, scope: "off", storyId: "T2", trigger: "pr", base: "origin/main", at: `2026-01-01T00:00:${String(n).padStart(2, "0")}Z` });

function withDir(body: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "verify-store-"));
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("verify store: a run appended is read back", () => {
  withDir((dir) => {
    appendVerifyRun(dir, "T2", run(1));
    assert.deepEqual(readVerifyRuns(dir, "T2"), [run(1)]);
    assert.deepEqual(readVerifyRuns(dir, "T9"), []);
  });
});

test("verify store: 11 appends keep the newest 10, newest first", () => {
  withDir((dir) => {
    for (let n = 1; n <= 11; n++) appendVerifyRun(dir, "T2", run(n));
    const runs = readVerifyRuns(dir, "T2");
    assert.equal(runs.length, 10);
    assert.deepEqual(runs.map((r) => r.sha), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map((n) => `sha${n}`));
  });
});

test("verify store: an unreadable file reads as no runs, and the next append starts fresh", () => {
  withDir((dir) => {
    mkdirSync(join(dir, "verify"), { recursive: true });
    writeFileSync(join(dir, "verify", "T2.json"), "{ not json");
    assert.deepEqual(readVerifyRuns(dir, "T2"), []);
    appendVerifyRun(dir, "T2", run(3));
    assert.deepEqual(readVerifyRuns(dir, "T2"), [run(3)]);
  });
});
