// Collector pure parts: failed CI runs in a PR window, activity-log counts per story, and the committed row shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { failedCiRuns, activityCounts, snapshotRow } from "./collect.mjs";

const PR = { createdAt: "2026-12-01T10:00:00Z", mergedAt: "2026-12-01T12:00:00Z" };
const runAt = (conclusion, createdAt) => ({ conclusion, createdAt, headSha: "abc" });

test("failedCiRuns: counts only failure runs inside the PR window", () => {
  // Arrange: a failure before the PR opened, two inside (one on each edge), a failure after merge, plus non-failures inside
  const runs = [
    runAt("failure", "2026-12-01T09:59:59Z"),
    runAt("failure", PR.createdAt),
    runAt("failure", "2026-12-01T11:00:00Z"),
    runAt("failure", PR.mergedAt),
    runAt("failure", "2026-12-01T12:00:01Z"),
    runAt("success", "2026-12-01T10:30:00Z"),
    runAt("cancelled", "2026-12-01T10:40:00Z"),
    runAt("skipped", "2026-12-01T10:50:00Z"),
  ];
  // Act + Assert
  assert.equal(failedCiRuns(runs, PR), 3);
  assert.equal(failedCiRuns([], PR), 0);
});

test("activityCounts: counts Fix CI started and Verify failed on per initiative and story", () => {
  const entries = [
    { initiative: "a", story: "S1", text: "Fix CI started S1" },
    { initiative: "a", story: "S1", text: "Fix CI started S1" },
    { initiative: "a", story: "S1", text: "Verify failed on 55b4729" },
    { initiative: "b", story: "S1", text: "Verify failed on 3eda852" },
    { initiative: "a", story: "S2", text: "Review started" },
    { text: "Fix CI started with no story" },
  ];
  assert.deepEqual(activityCounts(entries), {
    "a/S1": { fixCiStarted: 2, verifyFailed: 1 },
    "b/S1": { fixCiStarted: 0, verifyFailed: 1 },
  });
});

test("snapshotRow: keeps only ids, pr, mergedAt, counts and flags", () => {
  const row = snapshotRow({
    initiative: "i",
    fm: { id: "S1", title: "Secret title", pr: "7", review_rounds: "2", fix_attempts: "1", worktree: "C:\\Users\\x", merged_verified: "true" },
    pr: { number: 7, mergedAt: PR.mergedAt },
    failedCi: 2,
    counts: { fixCiStarted: 1, verifyFailed: 3 },
    verifyRecord: false,
  });
  assert.deepEqual(row, {
    initiative: "i", id: "S1", pr: 7, mergedAt: PR.mergedAt,
    failedCi: 2, fixCiStarted: 1, fixAttempts: 1, reviewRounds: 2, verifyFailed: 3, verifyRan: true,
  });
});

test("snapshotRow: missing numbers become null for review rounds and 0 for counts", () => {
  const row = snapshotRow({ initiative: "i", fm: { id: "S2" }, pr: { number: 8, mergedAt: PR.mergedAt }, failedCi: 0, counts: undefined, verifyRecord: true });
  assert.equal(row.reviewRounds, null);
  assert.deepEqual([row.fixAttempts, row.fixCiStarted, row.verifyFailed, row.verifyRan], [0, 0, 0, true]);
});

test("snapshotRow: merged_verified counts only when it says yes or true", () => {
  const ran = (v) => snapshotRow({ initiative: "i", fm: { id: "S3", merged_verified: v }, pr: { number: 9, mergedAt: PR.mergedAt }, failedCi: 0, counts: undefined, verifyRecord: false }).verifyRan;
  assert.deepEqual(["yes", "true", "false", "no", ""].map(ran), [true, true, false, false, false]);
});
