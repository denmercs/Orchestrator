// The report renderer: every section the story asks for comes out of one snapshot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { render } from "./report.mjs";

const snapshot = {
  baselineCommit: "0c986eb",
  headCommit: "abc1234",
  measuredOn: "win32",
  trend: {
    days: [
      { day: "2026-12-08", count: 56, medianSeconds: 90.5, meanSeconds: 94.5 },
      { day: "2026-12-13", count: 31, medianSeconds: 173, meanSeconds: 184.9 },
    ],
    leftOut: { failure: 17, cancelled: 2 },
  },
  stepSplit: {
    old: { runs: 9, day: "2026-12-08", queueSeconds: 3, steps: { "Run npm test": 88, "Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1": 1 } },
    new: { runs: 9, day: "2026-12-13", queueSeconds: 2, steps: { "Run npm test": 109, "Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1": 1, "Run npx playwright-core install": 11 } },
  },
  tests: { base: 3440, head: 4778 },
  slowest: [{ file: "server/slow.test.ts", seconds: 83.186 }],
  growth: [{ file: "server/new.test.ts", baseSeconds: 0, headSeconds: 43.2, addedSeconds: 43.2 }],
  areas: [{ area: "server/", files: 182, baseSeconds: 100, headSeconds: 330, addedSeconds: 230 }],
  justification: "Most added time is new test files for new features.",
  candidates: [{ name: "Concurrency 4 in CI", saving: "up to ~30s", risk: "shared ports", decision: "do: 3 clean local runs" }],
};

test("render: trend, step split, slowest files, growth, areas and candidates all appear with their numbers", () => {
  // Act
  const md = render(snapshot);
  // Assert: one visible row or line from each section
  assert.match(md, /\| 2026-12-08 \| 56 \| 90\.5s \| 94\.5s \|/);
  assert.match(md, /17 failed and 2 cancelled runs are left out/);
  assert.match(md, /\| npm test \| 88s \| 109s \| \+21s \|/);
  assert.match(md, /\| Queue before the job starts \| 3s \| 2s \| -1s \|/);
  assert.match(md, /\| npx playwright-core install \| 0s \| 11s \| \+11s \|/);
  assert.match(md, /\| 1 \| server\/slow\.test\.ts \| 83\.2s \|/);
  assert.match(md, /\| server\/new\.test\.ts \| 0s \| 43\.2s \| \+43\.2s \|/);
  assert.match(md, /\| server\/ \| 182 \| 100s \| 330s \| \+230s \|/);
  assert.match(md, /\| Concurrency 4 in CI \| up to ~30s \| shared ports \| do: 3 clean local runs \|/);
  assert.match(md, /Median of each step over the latest 9 successful main runs on 2026-12-08 against the latest 9 on 2026-12-13/);
  assert.match(md, /## Is the growth justified\?\nMost added time is new test files/);
  assert.match(md, /2026-12-09 05:52 UTC/);
  assert.match(md, /module import and setup before the first test are not in it/);
  assert.match(md, /3440 tests at `0c986eb`, 4778 at `abc1234`/);
});

test("render: step names lose their pinned action SHAs and the Before/After section shows only when an after block exists", () => {
  // Arrange + Act: the same snapshot without and with an after block
  const plain = render(snapshot);
  const withAfter = render({ ...snapshot, after: { runs: 5, beforeRuns: 10, testStepMedian: { before: 109, after: 80 }, runMedian: { before: 173, after: 140 }, tests: { before: 4778, after: 4778 } } });
  // Assert
  assert.doesNotMatch(plain, /3d3c42e5/);
  assert.doesNotMatch(plain, /## After/);
  assert.match(withAfter, /## After/);
  assert.match(withAfter, /\| `npm test` step, median \| 109s \| 80s \| -29s \|/);
  assert.match(withAfter, /\| Run time, median \| 173s \| 140s \| -33s \|/);
  assert.match(withAfter, /\| Tests passed \| 4778 \| 4778 \| 0 \|/);
});
