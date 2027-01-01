import assert from "node:assert/strict";
import { test } from "node:test";
import type { TelemetryRow } from "./context-telemetry";
import { loopOverhead, overheadShares, overheadTrend, overLine, SC6_LINE } from "./loop-overhead";

const base = { agentId: "a", provider: "p", step: "implement", used: null, max: null };

function turn(at: string, story: string, cost: number | null, initiative = "init-a"): TelemetryRow {
  return { ...base, at, event: "turn", story, initiative, turnCostUsd: cost };
}

function end(
  story: string,
  startedAt: string,
  at: string,
  durationMs: number,
  outcome: "done" | "blocked" | "failed",
  cause?: TelemetryRow["cause"],
  initiative = "init-a",
): TelemetryRow {
  return { ...base, at, event: "step.end", story, initiative, startedAt, durationMs, outcome, errors: [], ...(cause ? { cause } : {}) };
}

// Two stories in init-a; s1 has a loop-caused failed attempt (10:00-10:10), a story-caused blocked attempt
// (10:20-10:30), and a done attempt (10:40-10:50); s2 has a legacy failed row (11:00-11:10, no cause) and a blocked
// legacy row (11:20-11:30, no cause). Another initiative's rows share story ids and must not count.
const rows: TelemetryRow[] = [
  turn("2026-10-01T10:05:00.000Z", "s1", 2),
  end("s1", "2026-10-01T10:00:00.000Z", "2026-10-01T10:10:00.000Z", 600_000, "failed", "session-died"),
  turn("2026-10-01T10:25:00.000Z", "s1", 3),
  end("s1", "2026-10-01T10:20:00.000Z", "2026-10-01T10:30:00.000Z", 600_000, "blocked", "verify"),
  turn("2026-10-01T10:35:00.000Z", "s1", 1), // between attempts: outside every window
  turn("2026-10-01T10:45:00.000Z", "s1", 4),
  end("s1", "2026-10-01T10:40:00.000Z", "2026-10-01T10:50:00.000Z", 600_000, "done"),
  turn("2026-10-01T11:05:00.000Z", "s2", 1),
  end("s2", "2026-10-01T11:00:00.000Z", "2026-10-01T11:10:00.000Z", 600_000, "failed"),
  turn("2026-10-01T11:25:00.000Z", "s2", 5),
  end("s2", "2026-10-01T11:20:00.000Z", "2026-10-01T11:30:00.000Z", 600_000, "blocked"),
  turn("2026-10-01T10:05:00.000Z", "s1", 100, "init-b"),
  end("s1", "2026-10-01T10:00:00.000Z", "2026-10-01T10:10:00.000Z", 600_000, "failed", "idle", "init-b"),
];
const inA = (row: TelemetryRow) => row.initiative === "init-a";

test("loopOverhead counts loop-caused and legacy failed attempts, not story-caused or legacy blocked ones", () => {
  // Act
  const overhead = loopOverhead(rows, inA);

  // Assert: wasted = s1 session-died + s2 legacy failed
  assert.deepEqual(overhead, { wastedUsd: 3, totalUsd: 16, wastedMs: 1_200_000, totalMs: 3_000_000, failures: 2 });
});

test("overheadShares divides wasted by total for spend and wall time", () => {
  // Act
  const shares = overheadShares(loopOverhead(rows, inA));

  // Assert
  assert.equal(shares.spend, 3 / 16);
  assert.equal(shares.wall, 0.4);
});

test("empty rows give null shares, never 0 or NaN", () => {
  // Act
  const shares = overheadShares(loopOverhead([], inA));

  // Assert
  assert.deepEqual(shares, { spend: null, wall: null });
  assert.equal(overLine(shares), false);
});

test("a zero total gives a null share", () => {
  // Arrange: attempts with durations but turns that report no cost.
  const free = [turn("2026-10-01T10:05:00.000Z", "s1", null), end("s1", "2026-10-01T10:00:00.000Z", "2026-10-01T10:10:00.000Z", 600_000, "failed", "idle")];

  // Act
  const shares = overheadShares(loopOverhead(free, inA));

  // Assert
  assert.equal(shares.spend, null);
  assert.equal(shares.wall, 1);
});

test("overLine is true when either share exceeds the line, false at or under it", () => {
  // Arrange/Act/Assert per case: a loop that spends exactly 15% is on the line, not over it, so no warning;
  // either share above it, even with the other null, warns.
  assert.equal(SC6_LINE, 0.15);
  assert.equal(overLine({ spend: 0.2, wall: 0.01 }), true);
  assert.equal(overLine({ spend: 0.01, wall: 0.2 }), true);
  assert.equal(overLine({ spend: null, wall: 0.2 }), true);
  assert.equal(overLine({ spend: 0.15, wall: 0.1 }), false);
  assert.equal(overLine({ spend: null, wall: null }), false);
});

test("overheadTrend gives 8 week buckets oldest first, with shares and failures, and today lands in the last week", () => {
  // Arrange: a failed attempt on today (2026-12-31) and a done one in the first week (2026-11-06 .. 2026-11-12).
  const week = [
    turn("2026-12-31T10:05:00.000Z", "s1", 1),
    end("s1", "2026-12-31T10:00:00.000Z", "2026-12-31T10:10:00.000Z", 600_000, "failed", "idle"),
    turn("2026-11-06T10:05:00.000Z", "s2", 4),
    end("s2", "2026-11-06T10:00:00.000Z", "2026-11-06T10:10:00.000Z", 600_000, "done"),
  ];

  // Act
  const { weeks } = overheadTrend(week, "2026-12-31");

  // Assert
  assert.equal(weeks.length, 8);
  assert.equal(weeks[0]?.start, "2026-11-06");
  assert.equal(weeks[7]?.start, "2026-12-25");
  assert.deepEqual(weeks[7], { start: "2026-12-25", spend: 1, wall: 1, failures: 1, hasData: true });
  assert.deepEqual(weeks[0], { start: "2026-11-06", spend: 0, wall: 0, failures: 0, hasData: true });
  assert.deepEqual(weeks[3], { start: "2026-11-27", spend: null, wall: null, failures: 0, hasData: false });
});

// One failed attempt per entry of `failed` (a week index, 0 = oldest; repeats add more) and one done attempt per entry of `done`.
function weekRows(failed: number[], done: number[]): TelemetryRow[] {
  const day = (week: number) => new Date(Date.parse("2026-11-06T10:00:00.000Z") + week * 7 * 86_400_000).toISOString();
  return [
    ...failed.map((w) => end("s", day(w), day(w), 600_000, "failed", "idle")),
    ...done.map((w) => end("s", day(w), day(w), 600_000, "done")),
  ];
}

test("overheadTrend says down when the newer weeks fail less than the older ones", () => {
  // Arrange: 2 failures in each of the two oldest data weeks, none in the two newest.
  const data = weekRows([0, 0, 1, 1], [2, 3]);

  // Act
  const trend = overheadTrend(data, "2026-12-31");

  // Assert
  assert.equal(trend.direction, "down");
});

test("overheadTrend says up when the newer weeks fail more than the older ones", () => {
  // Arrange: weeks 0 and 1 have a done attempt only, weeks 2 and 3 fail once and twice.
  const data = weekRows([2, 3, 3], [0, 1]);

  // Act
  const trend = overheadTrend(data, "2026-12-31");

  // Assert
  assert.equal(trend.direction, "up");
});

test("overheadTrend says flat when old and new weeks fail the same", () => {
  // Arrange: one failure in each of four data weeks, so both halves average the same.
  const data = weekRows([0, 1, 2, 3], []);

  // Act
  const trend = overheadTrend(data, "2026-12-31");

  // Assert
  assert.equal(trend.direction, "flat");
});

test("overheadTrend leaves the middle of an odd number of data weeks out of the comparison", () => {
  // Arrange: five data weeks; weeks 0-1 fail once each, weeks 3-4 once each, and only the middle week 2 varies.
  const quiet = weekRows([0, 1, 3, 4], [2]);
  const busy = weekRows([0, 1, 2, 2, 2, 2, 3, 4], []);

  // Act
  const directions = [quiet, busy].map((data) => overheadTrend(data, "2026-12-31").direction);

  // Assert: the middle week's failures do not change the verdict
  assert.deepEqual(directions, ["flat", "flat"]);
});

test("overheadTrend says not enough data with fewer than 4 weeks with data", () => {
  // Arrange: three data weeks
  const trend = overheadTrend(weekRows([0, 1], [2]), "2026-12-31");

  // Assert
  assert.equal(trend.direction, "not enough data yet");
});
