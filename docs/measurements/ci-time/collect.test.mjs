// Collector pure parts: CI run trend per day, step split with queue time, growth per file and per area.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runTrend, stepSplit } from "./collect.mjs";

const run = (conclusion, startedAt, seconds) => ({
  conclusion,
  createdAt: startedAt,
  startedAt,
  updatedAt: new Date(Date.parse(startedAt) + seconds * 1000).toISOString(),
});

test("runTrend: groups successful runs by UTC day with count, median and mean, and counts the rest as left out", () => {
  // Arrange: three successes on Dec 8 (one just before midnight UTC), one on Dec 9, plus a failure and a cancel that must not count
  const runs = [
    run("success", "2026-12-08T10:00:00Z", 100),
    run("success", "2026-12-08T11:00:00Z", 110),
    run("success", "2026-12-08T23:59:59Z", 180),
    run("success", "2026-12-09T00:00:00Z", 130),
    run("failure", "2026-12-08T12:00:00Z", 999),
    run("cancelled", "2026-12-09T12:00:00Z", 5),
  ];
  // Act
  const trend = runTrend(runs);
  // Assert
  assert.deepEqual(trend.days, [
    { day: "2026-12-08", count: 3, medianSeconds: 110, meanSeconds: 130 },
    { day: "2026-12-09", count: 1, medianSeconds: 130, meanSeconds: 130 },
  ]);
  assert.deepEqual(trend.leftOut, { failure: 1, cancelled: 1 });
});

test("runTrend: an even number of runs takes the middle pair's average; no runs gives no days", () => {
  const even = runTrend([run("success", "2026-12-08T10:00:00Z", 100), run("success", "2026-12-08T11:00:00Z", 120)]);
  assert.equal(even.days[0].medianSeconds, 110);
  assert.deepEqual(runTrend([]), { days: [], leftOut: {} });
});

test("stepSplit: seconds per named step, plus queue time from run creation to job start", () => {
  // Arrange: a job that waited 12s in the queue, with two timed steps and one that never ran
  const jobs = [{
    startedAt: "2026-12-08T10:00:12Z",
    steps: [
      { name: "npm ci", startedAt: "2026-12-08T10:00:20Z", completedAt: "2026-12-08T10:00:27Z" },
      { name: "npm test", startedAt: "2026-12-08T10:00:40Z", completedAt: "2026-12-08T10:02:08Z" },
      { name: "Post checkout", startedAt: null, completedAt: null },
    ],
  }];
  // Act + Assert
  assert.deepEqual(stepSplit(jobs, "2026-12-08T10:00:00Z"), { queueSeconds: 12, steps: { "npm ci": 7, "npm test": 88 } });
});

import { growth, byArea } from "./collect.mjs";

test("growth: lists seconds added per file, biggest first, with new files from 0 and removed files negative", () => {
  // Arrange: one file grew, one is new, one was removed, one is unchanged
  const base = { "server/a.test.ts": 10, "server/gone.test.ts": 4, "skills/same.test.mjs": 2 };
  const head = { "server/a.test.ts": 25, "client/new.test.ts": 6, "skills/same.test.mjs": 2 };
  // Act + Assert
  assert.deepEqual(growth(base, head), [
    { file: "server/a.test.ts", baseSeconds: 10, headSeconds: 25, addedSeconds: 15 },
    { file: "client/new.test.ts", baseSeconds: 0, headSeconds: 6, addedSeconds: 6 },
    { file: "skills/same.test.mjs", baseSeconds: 2, headSeconds: 2, addedSeconds: 0 },
    { file: "server/gone.test.ts", baseSeconds: 4, headSeconds: 0, addedSeconds: -4 },
  ]);
});

test("byArea: rolls files up by top-level folder and puts root files under (root)", () => {
  const rows = [
    { file: "server/a.test.ts", baseSeconds: 10, headSeconds: 25, addedSeconds: 15 },
    { file: "server/b/c.test.ts", baseSeconds: 1, headSeconds: 2, addedSeconds: 1 },
    { file: "client/new.test.ts", baseSeconds: 0, headSeconds: 6, addedSeconds: 6 },
    { file: "x.test.mjs", baseSeconds: 1, headSeconds: 1, addedSeconds: 0 },
  ];
  assert.deepEqual(byArea(rows), [
    { area: "server/", files: 2, baseSeconds: 11, headSeconds: 27, addedSeconds: 16 },
    { area: "client/", files: 1, baseSeconds: 0, headSeconds: 6, addedSeconds: 6 },
    { area: "(root)", files: 1, baseSeconds: 1, headSeconds: 1, addedSeconds: 0 },
  ]);
});
