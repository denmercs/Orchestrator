import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { historyStore } from "./history.ts";
import { OrchestratorConfigError, type HistoryRun } from "./types.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "history-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const run = (at: string, testId: string): HistoryRun => ({
  at,
  kind: "changes",
  commit: "abc1234",
  codeHash: "abc1234",
  base: "main",
  results: [{ testId, status: "failed", failureId: "f1" }],
});

test("two runs make two JSON lines, the first untouched, and the folder ignores itself", () => {
  // Arrange
  const dir = join(tmp, "data");
  const store = historyStore(dir);
  const file = join(dir, "history.jsonl");

  // Act
  store.appendRun(run("2026-01-01T00:00:00Z", "a.spec.js > a"));
  const firstLine = readFileSync(file, "utf8");
  store.appendRun(run("2026-01-02T00:00:00Z", "b.spec.js > b"));

  // Assert: append-only, one JSON object per line, readRuns returns both in order.
  const text = readFileSync(file, "utf8");
  assert.equal(text.split("\n").filter(Boolean).length, 2);
  assert.ok(text.startsWith(firstLine), "first line must stay byte-identical");
  assert.deepEqual(store.readRuns().map((r) => r.results[0].testId), ["a.spec.js > a", "b.spec.js > b"]);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8").trim(), "*");
});

test("a corrupt line is skipped, not fatal; a missing file reads as empty", () => {
  // Arrange
  const dir = join(tmp, "data");
  const store = historyStore(dir);
  assert.deepEqual(store.readRuns(), []);
  store.appendRun(run("2026-01-01T00:00:00Z", "a.spec.js > a"));
  appendFileSync(join(dir, "history.jsonl"), "{not json\n");
  store.appendRun(run("2026-01-02T00:00:00Z", "b.spec.js > b"));

  // Act + Assert
  assert.equal(store.readRuns().length, 2);
});

test("an unwritable data dir throws OrchestratorConfigError", () => {
  // Arrange: the data dir path sits under a regular file, so it cannot be created.
  const blocker = join(tmp, "file");
  writeFileSync(blocker, "x");
  const store = historyStore(join(blocker, "data"));

  // Act + Assert
  assert.throws(() => store.appendRun(run("2026-01-01T00:00:00Z", "a")), OrchestratorConfigError);
});
