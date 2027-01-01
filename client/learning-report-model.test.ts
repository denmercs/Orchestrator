import assert from "node:assert/strict";
import { test } from "node:test";
import type { RepoLearningReport } from "../shared/learning-report";
import { learningRows } from "./learning-report-model";

const tally = { hit: 0, missed: 0, none: 0, worst: [] };
const noSeatSide = { n: 0, costUsd: null, meanRounds: null, successShare: null };
const noSide = { n: 0, costRatio: null, extraRounds: null, successShare: null };
const empty: RepoLearningReport = {
  repo: "/work/empty",
  targets: { costUsd: tally, reviewRounds: tally, fixAttempts: tally, minutes: tally },
  settings: [],
  promotions: [],
  memory: { off: null, memoryStories: 0, holdoutStories: 0, bar: null, progress: null },
  mistakes: { shown: { n: 0, recurred: 0 }, held: { n: 0, recurred: 0 }, enough: false },
  corrections: [],
  trend: { points: [], costUsd: { then: null, now: null }, reviewRounds: { then: null, now: null }, exploration: { then: null, now: null } },
  untracked: { count: 0, total: 0, all: false },
  expectedResult: { enough: false, shown: { n: 0, costUsd: null, reviewRounds: null }, holdout: { n: 0, costUsd: null, reviewRounds: null } },
  relatedStory: { enough: false, shown: { n: 0, costUsd: null, reviewRounds: null, successShare: null }, held: { n: 0, costUsd: null, reviewRounds: null, successShare: null } },
  routing: Object.fromEntries(["plan", "implement", "review", "fix"].map((step) => [step, { trial: noSide, usual: noSide, enough: false }])) as RepoLearningReport["routing"],
  seatRouting: Object.fromEntries(["ladder", "small", "r2"].map((lever) => [lever, { routed: noSeatSide, usual: noSeatSide, enough: false }])) as RepoLearningReport["seatRouting"],
  overhead: { weeks: [], direction: "not enough data yet" },
  sc: [
    {
      provider: "unknown",
      n: { memory: 0, holdout: 0 },
      sc1: { memory: null, holdout: null, verdict: "not enough data yet" },
      sc2: { memory: null, holdout: null, verdict: "not enough data yet" },
      sc3: { memory: null, holdout: null, verdict: "not enough data yet" },
      sc4: { memory: null, holdout: null, verdict: "not enough data yet", outside: { memory: 0, holdout: 0 } },
    },
  ],
};
const numbers = { successShare: 0.9, medianCost: 2.5, meanRounds: 1.5, count: 4 };
const full: RepoLearningReport = {
  ...empty,
  repo: "/work/app",
  promotions: [{ at: "2026-12-20T10:00:00Z", key: "profile.review", from: "a", to: "b", why: "cheaper", after: numbers, before: { ...numbers, successShare: 0.7, count: 3 } }],
  memory: { off: null, memoryStories: 5, holdoutStories: 3, bar: null, progress: "5 of 12 each" },
  trend: {
    points: [{ id: "s1", costUsd: 4, reviewRounds: 2, exploration: 10 }, { id: "s2", costUsd: 2, reviewRounds: 1, exploration: 8 }],
    costUsd: { then: 4, now: 2 },
    reviewRounds: { then: 2, now: 1 },
    exploration: { then: null, now: null },
  },
};

test("Known mistakes line shows recurrence when enough data, else how little there is", () => {
  const enough = { ...empty, memory: full.memory, mistakes: { shown: { n: 6, recurred: 1 }, held: { n: 5, recurred: 3 }, enough: true } };
  const few = { ...empty, memory: full.memory, mistakes: { shown: { n: 3, recurred: 1 }, held: { n: 2, recurred: 0 }, enough: false } };
  const [a] = learningRows([enough]);
  const [b] = learningRows([few]);
  assert.equal(a.mistakes, "Known mistakes: recurred 1/6 shown vs 3/5 held");
  assert.equal(b.mistakes, "Known mistakes: not enough data (3 shown, 2 held)");
});

test("learningRows gives a repo its promotion with date and numbers since, memory status and trend then to now", () => {
  const [row] = learningRows([full]);
  assert.equal(row.repo, "/work/app");
  assert.match(row.promotions[0], /2026-12-20/);
  assert.match(row.promotions[0], /profile\.review/);
  assert.match(row.promotions[0], /90%/);
  assert.match(row.memory, /5 of 12 each/);
  assert.deepEqual(row.trend.find((t) => t.label === "Cost")?.shift, "$4 → $2");
  assert.deepEqual(row.trend.find((t) => t.label === "Review rounds")?.shift, "2 → 1");
  assert.ok(row.spark.length > 0);
});

test("learningRows ends a rolled-back promotion with its rollback date and reason, and lists the rollback itself", () => {
  // Arrange: a promotion rolled back on 12-22, and the rollback entry (back to the default).
  const rolledBack = { ...full.promotions[0], rolledBack: { at: "2026-12-22T09:00:00Z", why: "success 0.5 against 0.9" } };
  const rollback = { at: "2026-12-22T09:00:00Z", key: "profile.review", from: "b", to: null, why: "success 0.5 against 0.9", rollback: true as const, after: null, before: null };

  // Act
  const [row] = learningRows([{ ...full, promotions: [rollback, rolledBack] }]);

  // Assert
  assert.ok(row.promotions[1].endsWith("rolled back 2026-12-22: success 0.5 against 0.9"), row.promotions[1]);
  assert.match(row.promotions[0], /2026-12-22 profile\.review rolled back b → default: success 0\.5 against 0\.9/);
});

test("learningRows hides repos with no data and keeps those with some", () => {
  const rows = learningRows([empty, full]);
  assert.deepEqual(rows.map((r) => r.repo), ["/work/app"]);
  assert.deepEqual(learningRows([empty]), []);
});

test("learningRows is read-only: no action or button fields on a row", () => {
  const [row] = learningRows([full]);
  const keys = Object.keys(row).join(" ").toLowerCase();
  assert.doesNotMatch(keys, /action|button|onpress|click/);
});

test("learningRows adds targets, settings with their state, corrections and the factory/pipeline sentence", () => {
  // Arrange: some stories untracked, a rolled-back setting and a correction.
  const some: RepoLearningReport = {
    ...full,
    targets: { ...full.targets, costUsd: { hit: 3, missed: 2, none: 0, worst: [] } },
    settings: [{ at: "2026-12-12T00:00:00Z", key: "maxFixAttempts", from: 2, to: 3, why: "w", state: "rollback" }],
    corrections: [{ repo: "app", id: "a", kind: "promoted", category: "style", area: null, phrase: "Prefer early returns", count: 2, at: "2026-12-20" }],
    untracked: { count: 2, total: 8, all: false },
  };
  const [row] = learningRows([some]);
  assert.ok(row.targets.includes("cost: 3 hit, 2 missed"));
  assert.deepEqual(row.settings, ["2026-12-12 maxFixAttempts 2 → 3 (rollback)"]);
  assert.deepEqual(row.corrections, ["promoted style: Prefer early returns"]);
  assert.match(row.notice ?? "", /2 of 8 stories came through paths that don't record targets/);

  // Act: every story untracked.
  const [all] = learningRows([{ ...some, untracked: { count: 8, total: 8, all: true } }]);

  // Assert: one sentence, no zero numbers for targets, settings or promotions.
  assert.match(all.notice ?? "", /factory or pipeline merges/);
  assert.deepEqual([all.targets, all.settings, all.promotions], [[], [], []]);
});

test("Related story line shows both sides when enough data, else how little there is", () => {
  const side = { n: 5, costUsd: 2, reviewRounds: 1, successShare: 0.5 };
  const [row] = learningRows([{ ...full, relatedStory: { shown: side, held: { ...side, costUsd: null }, enough: true } }]);
  const [few] = learningRows([{ ...full, relatedStory: { shown: { ...side, n: 2 }, held: side, enough: false } }]);

  assert.equal(row.relatedStory, "Related story: shown 5 stories, cost $2.00, 1 rounds, 50% success; held 5 stories, cost none, 1 rounds, 50% success");
  assert.equal(few.relatedStory, "Related story: not enough data yet (2 shown, 5 held)");
});
