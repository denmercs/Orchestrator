import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TelemetryRow } from "./context-telemetry";
import { learningReport, readLearningReport } from "./learning-report";
import type { VetoItem } from "../shared/veto-list";
import type { StoryInput } from "./repo-targets";

// A merged story; `variance` is the raw JSON the loop writes to frontmatter, omitted for factory/pipeline merges.
function story(id: string, variance?: object | null, initiative = "init"): StoryInput {
  const meta = variance === undefined ? "" : `variance: ${JSON.stringify(variance)}\n`;
  return { initiative, id, mergedAt: "2026-12-01T00:00:00.000Z", text: `---\ntitle: ${id}\n${meta}---\n\n## Outcome\n` };
}

const ok = { costUsd: 0.9, reviewRounds: 1, fixAttempts: 1, minutes: 1 };

test("targets count hit, missed and no-target per metric and list the worst misses", () => {
  // Arrange: one on-target story, three that miss cost by different amounts, one with a null cost target.
  const stories = [
    story("a", ok),
    story("b", { ...ok, costUsd: 1.5 }),
    story("c", { ...ok, costUsd: 3 }),
    story("d", { ...ok, costUsd: 2, minutes: 2.5 }),
    story("e", { ...ok, costUsd: null }),
  ];

  // Act
  const { targets, untracked } = learningReport({ stories, initiative: null });

  // Assert: variance of exactly 1 is a hit; null is "no target"; misses are worst first and capped at 3.
  assert.deepEqual(targets.costUsd, {
    hit: 1,
    missed: 3,
    none: 1,
    worst: [
      { id: "c", variance: 3 },
      { id: "d", variance: 2 },
      { id: "b", variance: 1.5 },
    ],
  });
  assert.deepEqual(targets.minutes, { hit: 4, missed: 1, none: 0, worst: [{ id: "d", variance: 2.5 }] });
  assert.deepEqual(targets.reviewRounds, { hit: 5, missed: 0, none: 0, worst: [] });
  assert.deepEqual(untracked, { count: 0, total: 5, all: false });
});

test("stories without variance are untracked, not zeros", () => {
  // Arrange: two stories from the loop, three from factory or pipeline merges (no variance key; a null variance counts as recorded).
  const stories = [story("a", ok), story("b", null), story("c"), story("d"), story("e")];

  // Act
  const { targets, untracked } = learningReport({ stories, initiative: null });

  // Assert: only the three without the key are untracked, and they add nothing to the target counts.
  assert.deepEqual(untracked, { count: 3, total: 5, all: false });
  assert.deepEqual(targets.costUsd, { hit: 1, missed: 0, none: 1, worst: [] });
});

test("when every merged story is untracked the flag is set, and an initiative narrows the targets", () => {
  // Arrange and act
  const allLoop = learningReport({ stories: [story("a"), story("b")], initiative: null });
  const narrowed = learningReport({ stories: [story("a", { ...ok, costUsd: 2 }), story("b", ok, "other")], initiative: "init" });
  const empty = learningReport({ stories: [], initiative: null });

  // Assert: all-untracked is set only when there is at least one story; targets only count the initiative's stories.
  assert.deepEqual(allLoop.untracked, { count: 2, total: 2, all: true });
  assert.deepEqual(narrowed.targets.costUsd, { hit: 0, missed: 1, none: 0, worst: [{ id: "a", variance: 2 }] });
  assert.deepEqual(narrowed.untracked, { count: 0, total: 1, all: false });
  assert.deepEqual(empty.untracked, { count: 0, total: 0, all: false });
});

// A merged story on `day` of December; `rounds` > 1 means failed reviews, `arm` is the memory arm.
function dated(id: string, day: number, rounds = 1, arm?: string): StoryInput {
  const meta = `${rounds > 1 ? `review_rounds: ${rounds - 1}\n` : ""}${arm ? `memory_arm: ${arm}\n` : ""}`;
  return { initiative: "init", id, mergedAt: `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`, text: `---\ntitle: ${id}\n${meta}---\n\n## Outcome\n` };
}

// One telemetry row that charges `cost` to a story.
const costRow = (id: string, cost: number): TelemetryRow => ({ initiative: "init", story: id, at: "2026-11-01T00:00:00.000Z", turnCostUsd: cost }) as TelemetryRow;

test("settings list tuner changes newest first with their state, and promotions compare before and after without holdout", () => {
  // Arrange: a kept change, a rolled-back one, an open trial, and a review promotion at 12-10 with holdout stories after it.
  const tuning = {
    settings: {
      "contextBudget": {
        value: 80,
        history: [
          { at: "2026-12-01T00:00:00.000Z", from: 100, to: 90, why: "cost ran over" },
          { at: "2026-12-02T00:00:00.000Z", from: 90, to: 100, why: "trial did not help" },
        ],
      },
      // A rollback whose block was pruned later: only the history shows it.
      "maxReviewRounds": {
        value: 3,
        history: [
          { at: "2026-11-01T00:00:00.000Z", from: 3, to: 2, why: "rounds ran over" },
          { at: "2026-11-03T00:00:00.000Z", from: 2, to: 3, why: "trial did not help" },
        ],
      },
      "profileX": { value: 1, history: [{ at: "2026-12-03T00:00:00.000Z", from: 0, to: 1, why: "odd key" }] },
      "maxFixAttempts": { value: 2, history: [{ at: "2026-12-12T00:00:00.000Z", from: 3, to: 2, why: "fixes ran over" }] },
      "profile.review": { value: "fast", history: [{ at: "2026-12-10T00:00:00.000Z", from: "default", to: "fast", why: "cheaper reviews" }] },
    },
  };
  const tuner = {
    trial: { key: "maxFixAttempts", from: 3, to: 2, at: "2026-12-12T00:00:00.000Z", baseline: { successShare: 1, medianCost: null, meanRounds: 1 } },
    blocked: [{ key: "contextBudget", direction: -1 as const, at: "2026-12-02T00:00:00.000Z" }],
    lastAt: "2026-12-12T00:00:00.000Z",
  };
  const stories = [
    dated("b1", 5, 2), dated("b2", 6), dated("b3", 7), dated("b4", 8),
    dated("a1", 11), dated("a2", 12), dated("a3", 13, 3),
    dated("h1", 14, 5, "holdout"), dated("h2", 15, 5, "holdout"),
  ];
  const rows = [costRow("b3", 4), costRow("b4", 6), costRow("a1", 1), costRow("a2", 3), costRow("a3", 5), costRow("h1", 90)];

  // Act
  const { settings, promotions } = learningReport({ stories, initiative: null, tuning, tuner, rows });

  // Assert: newest first; a trial start that was later reversed reads "rolled back" and its revert "rollback" (even with the block pruned);
  // the open trial reads "trial"; a `profileX` key is no promotion, so it is listed here.
  assert.deepEqual(
    settings.map((s) => [s.at, s.key, s.from, s.to, s.why, s.state]),
    [
      ["2026-12-12T00:00:00.000Z", "maxFixAttempts", 3, 2, "fixes ran over", "trial"],
      ["2026-12-03T00:00:00.000Z", "profileX", 0, 1, "odd key", "kept"],
      ["2026-12-02T00:00:00.000Z", "contextBudget", 90, 100, "trial did not help", "rollback"],
      ["2026-12-01T00:00:00.000Z", "contextBudget", 100, 90, "cost ran over", "rolled back"],
      ["2026-11-03T00:00:00.000Z", "maxReviewRounds", 2, 3, "trial did not help", "rollback"],
      ["2026-11-01T00:00:00.000Z", "maxReviewRounds", 3, 2, "rounds ran over", "rolled back"],
    ],
  );
  // Assert: three non-holdout stories after the promotion against the last three before it; holdout stories (cost 90, 5 rounds) leave no trace.
  assert.deepEqual(promotions, [
    {
      at: "2026-12-10T00:00:00.000Z",
      key: "profile.review",
      from: "default",
      to: "fast",
      why: "cheaper reviews",
      after: { count: 3, successShare: 2 / 3, medianCost: 3, meanRounds: 5 / 3 },
      before: { count: 3, successShare: 1, medianCost: 5, meanRounds: 1 },
    },
  ]);
});

test("a rolled-back promotion carries when and why, and the rollback entry is listed with rollback: true", () => {
  // Arrange: a promotion on 12-10 and its rollback on 12-14 (the key was set back to the default).
  const tuning = {
    settings: {
      "profile.review": {
        history: [
          { at: "2026-12-10T00:00:00.000Z", from: null, to: "fast", why: "cheaper reviews" },
          { at: "2026-12-14T00:00:00.000Z", from: "fast", to: null, why: "success 0.5 against 1", rollback: true },
        ],
      },
    },
  };

  // Act
  const { promotions, settings } = learningReport({ stories: [], initiative: null, tuning });

  // Assert: newest first; the promotion says it was rolled back, the rollback is flagged, and neither is a setting change.
  assert.deepEqual(promotions, [
    { at: "2026-12-14T00:00:00.000Z", key: "profile.review", from: "fast", to: null, why: "success 0.5 against 1", rollback: true, after: null, before: null },
    { at: "2026-12-10T00:00:00.000Z", key: "profile.review", from: null, to: "fast", why: "cheaper reviews", rolledBack: { at: "2026-12-14T00:00:00.000Z", why: "success 0.5 against 1" }, after: null, before: null },
  ]);
  assert.deepEqual(settings, []);
});

test("a promotion with no stories after it has no numbers yet, and no settings means empty lists", () => {
  // Arrange and act
  const tuning = { settings: { "profileHighRisk.build": { history: [{ at: "2026-12-20T00:00:00.000Z", from: "a", to: "b", why: "w" }] } } };
  const fresh = learningReport({ stories: [dated("s", 5)], initiative: null, tuning });
  const none = learningReport({ stories: [], initiative: null });

  // Assert
  assert.equal(fresh.promotions[0].key, "profileHighRisk.build");
  assert.equal(fresh.promotions[0].after, null);
  assert.equal(fresh.promotions[0].before, null);
  assert.deepEqual([none.settings, none.promotions], [[], []]);
});

// A merged story the arm comparison can see (`status: merged`), `n` days after 12-01 (30 days a month is enough for ordering), with `rounds` review rounds and an arm.
function armed(id: string, n: number, arm: "memory" | "holdout", rounds = 1): StoryInput {
  const day = new Date(Date.UTC(2026, 0, 1 + n)).toISOString();
  const meta = `status: merged\nmemory_arm: ${arm}\n${rounds > 1 ? `review_rounds: ${rounds - 1}\n` : ""}`;
  return { initiative: "init", id, mergedAt: day, text: `---\ntitle: ${id}\n${meta}---\n\n## Outcome\n` };
}

// A turn row for a story with the tokens it used and its exploration characters.
const turnRow = (id: string, cost: number, explore: number): TelemetryRow =>
  ({ initiative: "init", story: id, event: "turn", agentId: "a", at: "2026-01-01T00:00:00.000Z", turnCostUsd: cost, used: 100, explore: { chars: explore } }) as TelemetryRow;

test("memory counts both arms with holdout, says how far the pass bar is, and shows an off record", () => {
  // Arrange: 3 memory stories and 1 holdout story; the off record names a missed line.
  const stories = [armed("m1", 1, "memory"), armed("m2", 2, "memory"), armed("m3", 3, "memory"), armed("h1", 4, "holdout")];
  const off = { at: "2026-12-05T00:00:00.000Z", missed: ["More CI fixes with memory"] } as never;

  // Act
  const early = learningReport({ stories, initiative: null });
  const disabled = learningReport({ stories, initiative: null, off });
  // Twelve in each arm: memory is clearly worse on rounds, so the bar is judged and a line is missed.
  const full = [
    ...Array.from({ length: 12 }, (_, i) => armed(`fm${i}`, i, "memory", 3)),
    ...Array.from({ length: 12 }, (_, i) => armed(`fh${i}`, i, "holdout", 1)),
  ];
  const judged = learningReport({ stories: full, initiative: null });

  // Assert
  assert.deepEqual(early.memory, { off: null, memoryStories: 3, holdoutStories: 1, bar: null, progress: "1 of 12 each" });
  assert.deepEqual(disabled.memory.off, { at: "2026-12-05T00:00:00.000Z", missed: ["More CI fixes with memory"] });
  assert.equal(judged.memory.progress, null);
  assert.deepEqual(judged.memory.bar, ["Task success is lower with memory", "Extra review rounds are not at least 30% lower with memory"]);
});

test("corrections keep activated and promoted items, newest first, at most five", () => {
  // Arrange: two rewritten items (left out), and six others on different days.
  const item = (id: string, kind: VetoItem["kind"], at: string): VetoItem => ({ repo: "r", id, kind, category: "c", area: null, phrase: id, count: 1, at });
  const veto = [
    item("r1", "rewritten", "2026-12-28"),
    item("a1", "activated", "2026-12-23"),
    item("p1", "promoted", "2026-12-27"),
    item("a2", "activated", "2026-12-26"),
    item("r2", "rewritten", "2026-12-29"),
    item("p2", "promoted", "2026-12-25"),
    item("a3", "activated", "2026-12-24"),
    item("a4", "activated", "2026-12-22"),
  ];

  // Act
  const { corrections } = learningReport({ stories: [], initiative: null, veto });

  // Assert
  assert.deepEqual(corrections.map((c) => c.id), ["p1", "a2", "p2", "a3", "a1"]);
});

test("trend holds the last 50 merged stories oldest first with then and now as half medians", () => {
  // Arrange: 60 stories, story i costing i dollars and taking i rounds up to 3, holdout every fourth.
  const stories = Array.from({ length: 60 }, (_, i) => armed(`s${i}`, i, i % 4 === 0 ? "holdout" : "memory", 1 + (i % 3)));
  const rows = stories.flatMap((s, i) => [turnRow(s.id, i, 40 * (i + 1))]);

  // Act
  const { trend } = learningReport({ stories: [...stories].reverse(), initiative: null, rows });

  // Assert: stories 10..59, oldest first, holdout included; cost then is the median of 10..34 (22), now of 35..59 (47).
  assert.equal(trend.points.length, 50);
  assert.deepEqual([trend.points[0].id, trend.points[49].id], ["s10", "s59"]);
  assert.deepEqual(trend.points.slice(0, 2).map((p) => [p.costUsd, p.reviewRounds, p.exploration]), [[10, 2, 110], [11, 3, 120]]);
  assert.deepEqual(trend.costUsd, { then: 22, now: 47 });
  assert.deepEqual(trend.exploration, { then: 22 * 10 + 10, now: 47 * 10 + 10 });
  assert.deepEqual(trend.reviewRounds, { then: 2, now: 2 });
  // Assert: no stories means no points and no medians.
  assert.deepEqual(learningReport({ stories: [], initiative: null }).trend.costUsd, { then: null, now: null });
});

// A repo whose memory folder holds a tuning history, an open tuner trial and an off record; `files` overrides any of them as raw text.
function readerRepo(files: Partial<Record<"tuning.json" | "tuner.json" | "auto-off.json", string>> = {}) {
  const root = mkdtempSync(join(tmpdir(), "learning-"));
  const dir = join(root, ".harness", "memory");
  mkdirSync(dir, { recursive: true });
  const at = "2026-12-20T00:00:00.000Z";
  const arm = { n: 12, success: 1, tokens: 100, exploration: 10, rounds: 1, fixes: 0 };
  const defaults = {
    "tuning.json": JSON.stringify({ settings: { reviewRounds: { history: [{ at, from: 3, to: 2, why: "fewer rounds" }] } } }),
    "tuner.json": JSON.stringify({ trial: { key: "reviewRounds", from: 3, to: 2, at, baseline: { costUsd: null, reviewRounds: 1 } }, blocked: [], lastAt: at }),
    "auto-off.json": JSON.stringify({ at, memory: arm, holdout: arm, missed: ["More review rounds with memory"] }),
  };
  for (const [name, text] of Object.entries({ ...defaults, ...files })) writeFileSync(join(dir, name), text);
  const source = { stories: () => [armed("a", 0, "memory"), armed("b", 1, "holdout")], telemetry: async () => [turnRow("a", 2, 50)] };
  return { root, source };
}

test("readLearningReport reads the repo's files into the parts", async () => {
  // Arrange
  const { root, source } = readerRepo();

  // Act
  const report = await readLearningReport(root, "init", source, "2026-12-29");

  // Assert: each file reached its part, and the story and telemetry came from the source.
  assert.deepEqual(report.settings.map((s) => [s.key, s.state]), [["reviewRounds", "trial"]]);
  assert.deepEqual(report.memory.off?.missed, ["More review rounds with memory"]);
  assert.equal(report.memory.memoryStories, 1);
  assert.equal(report.trend.points[0].costUsd, 2);
});

test("an unreadable file empties only its own part", async () => {
  // Arrange and act: one repo with a broken off record, one with a broken tuning file.
  const brokenOff = await readLearningReport(readerRepo({ "auto-off.json": "{" }).root, "init", readerRepo().source, "2026-12-29");
  const brokenTuning = await readLearningReport(readerRepo({ "tuning.json": "{" }).root, "init", readerRepo().source, "2026-12-29");

  // Assert: the broken part is empty and its neighbours still read.
  assert.equal(brokenOff.memory.off, null);
  assert.deepEqual(brokenOff.settings.map((s) => s.state), ["trial"]);
  assert.deepEqual(brokenTuning.settings, []);
  assert.deepEqual(brokenTuning.memory.off?.missed, ["More review rounds with memory"]);
});

test("a failing source empties the stories and rows without throwing", async () => {
  // Arrange
  const { root } = readerRepo();
  const source = { stories: () => { throw new Error("boom"); }, telemetry: async () => { throw new Error("boom"); } };

  // Act
  const report = await readLearningReport(root, "init", source, "2026-12-29");

  // Assert: file-based parts survive.
  assert.deepEqual(report.untracked, { count: 0, total: 0, all: false });
  assert.equal(report.settings.length, 1);
});

// A merged story with the correction fields the Plan step and capture write.
function withCorrections(id: string, meta: { loaded?: string; held?: string; recurred?: string }): StoryInput {
  const lines = [
    meta.loaded ? `loaded_corrections: ${meta.loaded}\n` : "",
    meta.held ? `held_corrections: ${meta.held}\n` : "",
    meta.recurred ? `recurred_corrections: ${meta.recurred}\n` : "",
  ].join("");
  return { initiative: "init", id, mergedAt: "2026-12-01T00:00:00.000Z", text: `---\ntitle: ${id}\nstatus: merged\n${lines}---\n\n## Outcome\n` };
}

test("Known mistakes tallies shown and held stories with how many recurred, and is enough at 5 each", () => {
  // Arrange: 5 shown stories (2 recurred), 5 held (1 recurred), and a story with neither.
  const shown = Array.from({ length: 5 }, (_, i) => withCorrections(`s${i}`, { loaded: "corrections/a/b", recurred: i < 2 ? "corrections/a/b" : undefined }));
  const held = Array.from({ length: 5 }, (_, i) => withCorrections(`h${i}`, { held: "corrections/a/b", recurred: i < 1 ? "corrections/a/b" : undefined }));

  // Act
  const { mistakes } = learningReport({ stories: [...shown, ...held, story("plain", ok)], initiative: null });

  // Assert
  assert.deepEqual(mistakes, { shown: { n: 5, recurred: 2 }, held: { n: 5, recurred: 1 }, enough: true });
});

test("Known mistakes is not enough when either side has under 5 stories", () => {
  // Arrange: 5 shown but only 4 held.
  const shown = Array.from({ length: 5 }, (_, i) => withCorrections(`s${i}`, { loaded: "corrections/a/b" }));
  const held = Array.from({ length: 4 }, (_, i) => withCorrections(`h${i}`, { held: "corrections/a/b" }));

  // Act
  const { mistakes } = learningReport({ stories: [...shown, ...held], initiative: null });

  // Assert
  assert.deepEqual(mistakes, { shown: { n: 5, recurred: 0 }, held: { n: 4, recurred: 0 }, enough: false });
});

// A merged story with the arm and expected-section stamps the loop writes, and a variance of its own.
function stamped(id: string, stamp: "expected_shown: true" | "memory_arm: holdout", variance: object | null): StoryInput {
  return { initiative: "init", id, mergedAt: "2026-12-01T00:00:00.000Z", text: `---\ntitle: ${id}\n${stamp}\nvariance: ${JSON.stringify(variance)}\n---\n\n## Outcome\n` };
}

test("Expected result gives per-side n and median cost and rounds variance once both sides have five", () => {
  // Arrange: five stories that saw the section and five holdouts; one shown story has a null cost, which is ignored.
  const shown = [0.5, 1, 1.5, 2, null].map((costUsd, i) => stamped(`s${i}`, "expected_shown: true", { ...ok, costUsd, reviewRounds: i + 1 }));
  const holdout = [2, 3, 4, 5, 6].map((costUsd, i) => stamped(`h${i}`, "memory_arm: holdout", { ...ok, costUsd, reviewRounds: 2 }));

  // Act
  const { expectedResult } = learningReport({ stories: [...shown, ...holdout], initiative: null });

  // Assert: n counts stories with a variance, medians skip nulls (cost of the shown side is the median of 4 values).
  assert.deepEqual(expectedResult, {
    enough: true,
    shown: { n: 5, costUsd: 1.25, reviewRounds: 3 },
    holdout: { n: 5, costUsd: 4, reviewRounds: 2 },
  });
});

test("Expected result is not enough under five stories on either side", () => {
  // Arrange: five shown stories but only four holdouts, plus a plain story that counts for neither side.
  const shown = [1, 2, 3, 4, 5].map((costUsd, i) => stamped(`s${i}`, "expected_shown: true", { ...ok, costUsd }));
  const holdout = [1, 2, 3, 4].map((costUsd, i) => stamped(`h${i}`, "memory_arm: holdout", { ...ok, costUsd }));

  // Act
  const { expectedResult } = learningReport({ stories: [...shown, ...holdout, story("plain", ok)], initiative: null });

  // Assert: the numbers still show, but the flag says they are too few to compare.
  assert.equal(expectedResult.enough, false);
  assert.equal(expectedResult.shown.n, 5);
  assert.equal(expectedResult.holdout.n, 4);
  assert.equal(expectedResult.holdout.costUsd, 2.5);
});

// A merged story with the related-story stamp the loop writes and the rounds and fixes it took.
function related(id: string, shown: boolean, opts: { rounds?: number; fixes?: number } = {}): StoryInput {
  const meta = `related_story: init/prior\nrelated_shown: ${shown}\nreview_rounds: ${opts.rounds ?? 0}\nfix_attempts: ${opts.fixes ?? 0}\n`;
  return { initiative: "init", id, mergedAt: "2026-12-01T00:00:00.000Z", text: `---\ntitle: ${id}\n${meta}---\n\n## Outcome\n` };
}

test("Related story puts shown and held stories side by side with n, median cost, mean rounds and success share", () => {
  // Arrange: five shown stories (costs 1-5, rounds 0,0,0,1,2, one with a fix) and five held (costs 2-10, one round each), plus a plain story.
  const shown = [0, 0, 0, 1, 2].map((rounds, i) => related(`s${i}`, true, { rounds, fixes: i === 1 ? 1 : 0 }));
  const held = Array.from({ length: 5 }, (_, i) => related(`h${i}`, false, { rounds: 1 }));
  const rows = [...shown.map((s, i) => costRow(s.id, i + 1)), ...held.map((s, i) => costRow(s.id, (i + 1) * 2))];

  // Act
  const { relatedStory } = learningReport({ stories: [...shown, ...held, story("plain", ok)], initiative: null, rows });

  // Assert: shown succeeded on s0 and s2 of five; held never did.
  assert.deepEqual(relatedStory, {
    shown: { n: 5, costUsd: 3, reviewRounds: 0.6, successShare: 0.4 },
    held: { n: 5, costUsd: 6, reviewRounds: 1, successShare: 0 },
    enough: true,
  });
});

test("Related story is not enough under five stories on either side", () => {
  // Arrange: five shown but only four held.
  const shown = Array.from({ length: 5 }, (_, i) => related(`s${i}`, true));
  const held = Array.from({ length: 4 }, (_, i) => related(`h${i}`, false));

  // Act
  const { relatedStory } = learningReport({ stories: [...shown, ...held], initiative: null });

  // Assert: the numbers still show, with null cost when no telemetry exists.
  assert.equal(relatedStory.enough, false);
  assert.deepEqual(relatedStory.held, { n: 4, costUsd: null, reviewRounds: 0, successShare: 1 });
});

// A merged story with the frontmatter routing reads: an optional route trial, the rounds, and a variance of its own.
function routed(id: string, opts: { step?: string; cost: number; rounds?: number; fixes?: number; holdout?: boolean }): StoryInput {
  const trial = opts.step ? `route_trial: ${JSON.stringify({ step: opts.step, dir: "cheaper", profile: "cheap", from: "usual" })}\n` : "";
  const arm = opts.holdout ? "memory_arm: holdout\n" : "";
  const meta = `${trial}${arm}review_rounds: ${opts.rounds ?? 1}\nfix_attempts: ${opts.fixes ?? 0}\nvariance: ${JSON.stringify({ ...ok, costUsd: opts.cost })}\n`;
  return { initiative: "init", id, mergedAt: "2026-12-01T00:00:00.000Z", text: `---\ntitle: ${id}\n${meta}---\n\n## Outcome\n` };
}

test("Routing puts each step's trial stories next to the usual stories, without holdout, and needs 10 trials", () => {
  // Arrange: ten Implement trials (two needed a fix), one Plan trial, four usual stories (one needed two fixes) and a costly holdout story.
  const trials = Array.from({ length: 10 }, (_, i) => routed(`t${i}`, { step: "implement", cost: 0.5, fixes: i < 2 ? 1 : 0 }));
  const usual = [1, 1, 2, 2].map((cost, i) => routed(`u${i}`, { cost, rounds: 2, fixes: i === 0 ? 2 : 0 }));
  const stories = [...trials, routed("p0", { step: "plan", cost: 0.7 }), ...usual, routed("h0", { cost: 99, rounds: 9, holdout: true })];

  // Act
  const { routing } = learningReport({ stories, initiative: null });

  // Assert: Implement has enough trials, and holdout leaves no trace on the usual side; Plan has one trial, so not enough.
  assert.deepEqual(routing.implement, {
    trial: { n: 10, costRatio: 0.5, extraRounds: 1.2, successShare: 0.8 },
    usual: { n: 4, costRatio: 1.5, extraRounds: 2.5, successShare: 0.75 },
    enough: true,
  });
  assert.equal(routing.plan.trial.n, 1);
  assert.equal(routing.plan.enough, false);
  assert.deepEqual(routing.review.trial, { n: 0, costRatio: null, extraRounds: null, successShare: null });
});

test("learningReport returns the SC report, counting human lines from the activity it is given", () => {
  // Arrange: 12 memory stories and 12 holdout stories, one memory story with a human line.
  const stories = [
    ...Array.from({ length: 12 }, (_, i) => armed(`m${i}`, i, "memory")),
    ...Array.from({ length: 12 }, (_, i) => armed(`h${i}`, i, "holdout")),
  ];
  const activity = [{ at: "2026-12-01T00:00:00.000Z", who: "you" as const, text: "You approved m0", story: "m0", initiative: "init" }];

  // Act
  const [sc] = learningReport({ stories, initiative: null, activity }).sc;

  // Assert: both arms are counted and the human line lowers the memory arm's no-human share.
  assert.deepEqual(sc.n, { memory: 12, holdout: 12 });
  assert.equal(sc.sc4.memory, 11 / 12);
  assert.equal(sc.sc4.holdout, 1);
});

test("learningReport splits the SC report per provider, each with its own n", () => {
  // Arrange: two memory stories run by claude, one holdout story run by antigravity.
  const stories = [armed("m1", 1, "memory"), armed("m2", 2, "memory"), armed("h1", 3, "holdout")];
  const rows = ["m1", "m2", "h1"].map((id) => ({ ...turnRow(id, 1, 0), provider: id === "h1" ? "antigravity" : "claude" }));

  // Act
  const { sc } = learningReport({ stories, initiative: null, rows });

  // Assert
  assert.deepEqual(sc.map((g) => [g.provider, g.n]), [["antigravity", { memory: 0, holdout: 1 }], ["claude", { memory: 2, holdout: 0 }]]);
});

test("readLearningReport reads human lines from each initiative's activity.jsonl", async () => {
  // Arrange: the reader repo plus an activity file for the initiative with a merged story.
  const { root, source } = readerRepo();
  const dir = join(root, ".harness", "initiatives", "init");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "activity.jsonl"), `${JSON.stringify({ at: "2026-12-01T00:00:00.000Z", who: "you", text: "You approved a", story: "a" })}\n`);

  // Act
  const [sc] = (await readLearningReport(root, "init", source, "2026-12-29")).sc;

  // Assert: story a (memory arm) counts as human-involved, so its arm's no-human share is 0.
  assert.equal(sc.sc4.memory, 0);
  assert.equal(sc.sc4.holdout, 1);
});

// A merged factory story: no variance, only the seat-routing markers the launcher writes, with its rounds and fixes.
function seated(id: string, opts: { marks?: string; rounds?: number; fixes?: number; holdout?: boolean; loop?: boolean }): StoryInput {
  const arm = opts.holdout ? "memory_arm: holdout\n" : "";
  const kind = opts.loop ? "" : "route_kind: factory-seat\n";
  const meta = `${kind}${opts.marks ?? ""}${arm}review_rounds: ${opts.rounds ?? 0}\nfix_attempts: ${opts.fixes ?? 0}\n`;
  return { initiative: "init", id, mergedAt: "2026-12-01T00:00:00.000Z", text: `---\ntitle: ${id}\n${meta}---\n\n## Outcome\n` };
}

test("seatRouting compares each lever's routed stories with unrouted non-holdout stories by cost, rounds and success", () => {
  // Arrange: 12 small-routed stories (cost 0.5, one round, two fixed), 12 usual (cost 2, two rounds, one fixed), two ladder trials,
  // and a costly holdout story that carries a small marker and a costly usual holdout story, both of which must be left out.
  const small = Array.from({ length: 12 }, (_, i) => seated(`s${i}`, { marks: "seat_route_small: true\n", fixes: i < 2 ? 1 : 0 }));
  const usual = Array.from({ length: 12 }, (_, i) => seated(`u${i}`, { rounds: 1, fixes: i === 0 ? 1 : 0 }));
  const trialMark = `route_trial: ${JSON.stringify({ step: "implement", dir: "cheaper", profile: "cheap", from: "usual" })}\n`;
  const ladder = [seated("l0", { marks: trialMark }), seated("l1", { marks: trialMark })];
  const held = [seated("h0", { marks: "seat_route_small: true\n", holdout: true }), seated("h1", { holdout: true })];
  const stories = [...small, ...usual, ...ladder, ...held];
  const rows = stories.map((s) => costRow(s.id, s.id.startsWith("s") ? 0.5 : s.id === "h0" || s.id === "h1" ? 99 : 2));

  // Act
  const { seatRouting } = learningReport({ stories, initiative: null, rows });

  // Assert: small has enough on both sides and holdout leaves no trace; ladder has 2 trials so it is not enough; r2 has none.
  assert.deepEqual(seatRouting.small, {
    routed: { n: 12, costUsd: 0.5, meanRounds: 1, successShare: 10 / 12 },
    usual: { n: 12, costUsd: 2, meanRounds: 2, successShare: 11 / 12 },
    enough: true,
  });
  assert.equal(seatRouting.ladder.routed.n, 2);
  assert.equal(seatRouting.ladder.enough, false);
  assert.deepEqual(seatRouting.r2.routed, { n: 0, costUsd: null, meanRounds: null, successShare: null });
  assert.equal(seatRouting.r2.enough, false);
});

test("seatRouting counts a story with seat_route_r2 as routed for the r2 lever only", () => {
  // Arrange: 12 r2 stories and 12 usual stories.
  const r2 = Array.from({ length: 12 }, (_, i) => seated(`r${i}`, { marks: "seat_route_r2: claude-sonnet\n" }));
  const usual = Array.from({ length: 12 }, (_, i) => seated(`u${i}`, {}));

  // Act
  const { seatRouting } = learningReport({ stories: [...r2, ...usual], initiative: null });

  // Assert: r2 is compared and enough; the other levers have no routed stories, and the cost is null without telemetry.
  assert.equal(seatRouting.r2.routed.n, 12);
  assert.equal(seatRouting.r2.usual.n, 12);
  assert.equal(seatRouting.r2.routed.costUsd, null);
  assert.equal(seatRouting.r2.enough, true);
  assert.equal(seatRouting.small.routed.n, 0);
  assert.equal(seatRouting.ladder.routed.n, 0);
});

test("seatRouting leaves out loop stories, even ones that carry route_trial", () => {
  // Arrange: 12 factory ladder trials and 12 usual factory stories, plus loop stories (a trial and usual ones) that must not count.
  const trialMark = `route_trial: ${JSON.stringify({ step: "implement", dir: "cheaper", profile: "cheap", from: "usual" })}\n`;
  const factoryTrials = Array.from({ length: 12 }, (_, i) => seated(`f${i}`, { marks: trialMark }));
  const factoryUsual = Array.from({ length: 12 }, (_, i) => seated(`u${i}`, {}));
  const loopTrials = Array.from({ length: 5 }, (_, i) => seated(`lt${i}`, { marks: trialMark, loop: true }));
  const loopUsual = Array.from({ length: 5 }, (_, i) => seated(`lu${i}`, { loop: true }));

  // Act
  const { seatRouting } = learningReport({ stories: [...factoryTrials, ...factoryUsual, ...loopTrials, ...loopUsual], initiative: null });

  // Assert: only the factory stories are counted, on both sides.
  assert.equal(seatRouting.ladder.routed.n, 12);
  assert.equal(seatRouting.ladder.usual.n, 12);
});

test("the report carries the weekly loop overhead trend over the repo's rows, and the reader passes its date", async () => {
  // Arrange: one loop-caused failed attempt on 2026-12-29.
  const failed: TelemetryRow = { agentId: "a", provider: "p", step: "implement", used: null, max: null, at: "2026-12-29T10:10:00.000Z", event: "step.end", story: "s1", initiative: "init", startedAt: "2026-12-29T10:00:00.000Z", durationMs: 600_000, outcome: "failed", errors: [], cause: "idle" };

  // Act
  const built = learningReport({ stories: [], initiative: null, rows: [failed], today: "2026-12-31" });
  const read = await readLearningReport(readerRepo().root, "init", { stories: () => [], telemetry: async () => [failed] }, "2026-12-31");

  // Assert
  assert.equal(built.overhead.weeks.length, 8);
  assert.deepEqual(built.overhead.weeks[7], { start: "2026-12-25", spend: null, wall: 1, failures: 1, hasData: true });
  assert.deepEqual(read.overhead, built.overhead);
});
