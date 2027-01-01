import assert from "node:assert/strict";
import { test } from "node:test";
import { learningReportRpc, overheadTrendLines, relatedLine, repoLearningReport, scLines, seatRoutingLines, sparkPath } from "./learning-report";

const tally = { hit: 3, missed: 1, none: 0, worst: [{ id: "S-1", variance: 1.4 }] };
const shift = { then: 2, now: 1 };
const side = { n: 5, costRatio: 0.9, extraRounds: 1, successShare: 0.8 };
const route = { trial: side, usual: { ...side, costRatio: null }, enough: false };
const relatedSide = { n: 5, costUsd: 1.5, reviewRounds: 0.6, successShare: 0.4 };
const seatSide = { n: 12, costUsd: 0.5, meanRounds: 1.5, successShare: 0.9 };
const seatLever = { routed: seatSide, usual: { ...seatSide, costUsd: 1 }, enough: true };
const numbers = { successShare: 0.8, medianCost: 1.5, meanRounds: 1.2, count: 5 };

const report = {
  repo: "demo",
  targets: { costUsd: tally, reviewRounds: tally, fixAttempts: tally, minutes: tally },
  settings: [{ at: "2026-12-01", key: "profile.plan", from: 1, to: 2, why: "cheaper", state: "kept" }],
  promotions: [{ at: "2026-12-02", key: "profile.plan", from: 1, to: 2, why: "cheaper", after: numbers, before: null }],
  memory: { off: { at: "2026-12-03", missed: ["success"] }, memoryStories: 4, holdoutStories: 2, bar: null, progress: "2 of 12 each" },
  mistakes: { shown: { n: 6, recurred: 2 }, held: { n: 5, recurred: 0 }, enough: true },
  corrections: [{ repo: "demo", id: "a/b", kind: "activated", category: "c", area: null, phrase: "p", count: 1, at: "2026-12-04" }],
  trend: { points: [{ id: "S-1", costUsd: null, reviewRounds: 1, exploration: 5 }], costUsd: shift, reviewRounds: shift, exploration: { then: null, now: null } },
  untracked: { count: 1, total: 2, all: false },
  expectedResult: { shown: { n: 5, costUsd: 1.2, reviewRounds: 1 }, holdout: { n: 5, costUsd: null, reviewRounds: null }, enough: true },
  relatedStory: { shown: relatedSide, held: { ...relatedSide, costUsd: null, successShare: 0 }, enough: true },
  routing: { plan: route, implement: route, review: route, fix: route },
  seatRouting: { ladder: seatLever, small: seatLever, r2: seatLever },
  overhead: { weeks: [{ start: "2026-12-25", spend: 0.2, wall: null, failures: 1, hasData: true }], direction: "not enough data yet" },
  sc: [
    {
      provider: "claude",
      n: { memory: 12, holdout: 12 },
      sc1: { memory: 0.5, holdout: 1, verdict: "met" },
      sc2: { memory: 0, holdout: 0.5, verdict: "met" },
      sc3: { memory: 0.9, holdout: 0.8, verdict: "met" },
      sc4: { memory: 0.95, holdout: 0.9, verdict: "met", outside: { memory: 0, holdout: 1 } },
    },
  ],
};

test("the report schema parses a full learning report and the rpc names its route", () => {
  // Arrange and act: a report with every section filled, nulls where the section allows them.
  const parsed = repoLearningReport.parse(report);

  // Assert: nothing is dropped, and the rpc carries the same report per repo.
  assert.deepEqual(parsed, report);
  assert.equal(learningReportRpc.name, "orchestration.memory.learned");
  assert.deepEqual(learningReportRpc.output.parse({ repos: [report] }), { repos: [report] });
  assert.deepEqual(learningReportRpc.input.parse({ repos: ["demo"] }), { repos: ["demo"] });
});

test("the report schema rejects a report missing a section", () => {
  const { trend: _trend, ...partial } = report;
  assert.equal(repoLearningReport.safeParse(partial).success, false);
});

test("sparkPath draws one point per value, scaled to the box, highest value at the top", () => {
  // Three values across 100x20: x spreads evenly, y is flipped so the biggest is at 0.
  assert.equal(sparkPath([0, 5, 10], 100, 20), "M0,20 L50,10 L100,0");
  // Same input, same output.
  assert.equal(sparkPath([0, 5, 10], 100, 20), sparkPath([0, 5, 10], 100, 20));
});

test("sparkPath is empty for no values, a flat mid-line for one value or all-equal values", () => {
  assert.equal(sparkPath([], 100, 20), "");
  assert.equal(sparkPath([7], 100, 20), "M0,10 L100,10");
  assert.equal(sparkPath([3, 3, 3], 100, 20), "M0,10 L50,10 L100,10");
});

test("sparkPath does not change the values it is given", () => {
  const values = [3, 1, 2];
  sparkPath(values, 10, 10);
  assert.deepEqual(values, [3, 1, 2]);
});

const crit = (memory: number | null, holdout: number | null, verdict: "met" | "missed" | "not enough data yet") => ({ memory, holdout, verdict });

test("scLines says how far off the data is while an arm is short", () => {
  // Arrange: memory 3 stories, holdout 2.
  const sc = { provider: "claude", n: { memory: 3, holdout: 2 }, sc1: crit(null, null, "not enough data yet"), sc2: crit(null, null, "not enough data yet"), sc3: crit(null, null, "not enough data yet"), sc4: { ...crit(null, null, "not enough data yet"), outside: { memory: 0, holdout: 0 } } };

  // Act
  const lines = scLines([sc]);

  // Assert
  assert.equal(lines[0], "SC-1 cost per story: not enough data yet (memory 3, holdout 2 of 12 each)");
  assert.equal(lines.filter((line) => line.includes("not enough data yet (memory 3, holdout 2 of 12 each)")).length, 4);
});

test("scLines gives the met and missed lines and the human-detection note", () => {
  // Arrange: SC-1 met, SC-2 missed, SC-3 met, SC-4 missed with 2 outside exceptions in memory.
  const sc = { provider: "claude", n: { memory: 12, holdout: 12 }, sc1: crit(0.5, 1, "met"), sc2: crit(0.5, 0.5, "missed"), sc3: crit(0.9, 0.8, "met"), sc4: { ...crit(0.8, 0.9, "missed"), outside: { memory: 2, holdout: 1 } } };

  // Act
  const lines = scLines([sc]);

  // Assert
  assert.deepEqual(lines, [
    "SC-1 cost per story: met (memory $0.50 vs holdout $1.00)",
    "SC-2 extra review rounds: missed (memory 0.5 vs holdout 0.5)",
    "SC-3 success share: met (memory 90% vs holdout 80%)",
    "SC-4 no human involvement: missed (memory 80% vs holdout 90%, outside an exception: memory 2, holdout 1)",
    "human = a `you` line in the story's decision log; exception = the story also has an alert",
  ]);
});

test("scLines prefixes each provider's lines and prints the human note once", () => {
  // Arrange: two providers, the first short of data, the second meeting SC-1.
  const short = { provider: "antigravity", n: { memory: 3, holdout: 2 }, sc1: crit(null, null, "not enough data yet"), sc2: crit(null, null, "not enough data yet"), sc3: crit(null, null, "not enough data yet"), sc4: { ...crit(null, null, "not enough data yet"), outside: { memory: 0, holdout: 0 } } };
  const full = { provider: "claude", n: { memory: 12, holdout: 12 }, sc1: crit(0.5, 1, "met"), sc2: crit(0.5, 0.5, "missed"), sc3: crit(0.9, 0.8, "met"), sc4: { ...crit(0.8, 0.9, "missed"), outside: { memory: 2, holdout: 1 } } };

  // Act
  const lines = scLines([short, full]);

  // Assert
  assert.equal(lines.length, 9);
  assert.equal(lines[0], "antigravity: SC-1 cost per story: not enough data yet (memory 3, holdout 2 of 12 each)");
  assert.equal(lines[4], "claude: SC-1 cost per story: met (memory $0.50 vs holdout $1.00)");
  assert.equal(lines.filter((line) => line.startsWith("human = ")).length, 1);
  assert.ok(lines[8].startsWith("human = "));
});

test("relatedLine gives shown against held, or how little data there is under five a side", () => {
  const { relatedStory } = report;
  assert.equal(relatedLine(relatedStory), "Related story: shown 5 stories, cost $1.50, 0.6 rounds, 40% success; held 5 stories, cost none, 0.6 rounds, 0% success");
  assert.equal(relatedLine({ ...relatedStory, enough: false }), "Related story: not enough data yet (5 shown, 5 held)");
});

test("seatRoutingLines gives one line per lever with routed against usual, or how short the data is", () => {
  // Arrange: ladder has enough data, small is short on the routed side, r2 has no cost for the routed side.
  const short = { routed: { ...seatSide, n: 3 }, usual: seatSide, enough: false };
  const noCost = { routed: { ...seatSide, costUsd: null }, usual: seatSide, enough: true };

  // Act
  const lines = seatRoutingLines({ ladder: seatLever, small: short, r2: noCost });

  // Assert
  assert.deepEqual(lines, [
    "Seat routing, cheaper ladder: routed 12 stories, median $0.50, 1.5 rounds, 90% success vs usual 12 stories, median $1.00, 1.5 rounds, 90% success",
    "Seat routing, small story: not enough data yet (routed 3, usual 12 of 12 each)",
    "Seat routing, review round 2 step-down: routed 12 stories, median n/a, 1.5 rounds, 90% success vs usual 12 stories, median $0.50, 1.5 rounds, 90% success",
  ]);
});

const wk = (start: string, spend: number | null, wall: number | null, failures: number, hasData = true) => ({ start, spend, wall, failures, hasData });

test("overheadTrendLines gives one line per week with the 15% marker, then the direction", () => {
  // Arrange
  const trend = { weeks: [wk("2026-12-11", 0.3, 0.1, 3), wk("2026-12-18", null, null, 0, false), wk("2026-12-25", 0.05, 0.08, 1)], direction: "down" as const };

  // Act
  const lines = overheadTrendLines(trend);

  // Assert
  assert.deepEqual(lines, [
    "Loop overhead, week of 2026-12-11: spend 30%, wall 10%, 3 failures, over 15%",
    "Loop overhead, week of 2026-12-18: no data",
    "Loop overhead, week of 2026-12-25: spend 5%, wall 8%, 1 failure",
    "Loop overhead is trending down (15% line)",
  ]);
});

test("overheadTrendLines says how many weeks with data there are while there are under 4", () => {
  // Arrange
  const trend = { weeks: [wk("2026-12-18", null, null, 1), wk("2026-12-25", 0, 0, 0)], direction: "not enough data yet" as const };

  // Act
  const lines = overheadTrendLines(trend);

  // Assert
  assert.equal(lines.at(-1), "Loop overhead trend: not enough data yet (2 of 4 weeks)");
  assert.equal(lines[0], "Loop overhead, week of 2026-12-18: spend n/a, wall n/a, 1 failure");
});
